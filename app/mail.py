import base64
import email
import imaplib
import io
import zipfile
from pathlib import Path, PurePosixPath
import re
import threading
from html.parser import HTMLParser
from email.header import decode_header, make_header
from email.utils import parsedate_to_datetime
from urllib.parse import parse_qs, urlsplit
from .db import connect
from .download import candidates, download
from .email_html import HTML_VERSION, prepare_html
from .service import DUPLICATE_REASON, cipher, find_matching_mail_original, import_file, mail_invoice_status, now
from .notifications import queue_notification
from .merging import merge_records

locks_guard = threading.Lock()
account_locks = {}

class MailReprocessError(Exception):
    pass

def account_lock(account_id):
    with locks_guard:
        return account_locks.setdefault(account_id, threading.Lock())

def decode(value):
    try:
        parts = []
        for part, charset in decode_header(value or ''):
            if isinstance(part, bytes) and charset == 'unknown-8bit':
                for encoding in ('utf-8', 'gb18030'):
                    try:
                        part = part.decode(encoding)
                        break
                    except UnicodeDecodeError: pass
                if isinstance(part, bytes): part = part.decode('utf-8', errors='replace')
                charset = None
            parts.append((part, charset))
        return str(make_header(parts))
    except Exception: return str(value or '')

def decode_folder(raw):
    def part(match):
        value = match.group(1)
        if not value: return '&'
        try:
            data = value.replace(',', '/')
            return base64.b64decode(data + '=' * (-len(data) % 4)).decode('utf-16-be')
        except Exception: return '&' + value + '-'
    return re.sub(r'&([^-]*)-', part, raw)

def folders(mail):
    status, data = mail.list()
    if status != 'OK': raise RuntimeError('无法读取邮箱文件夹')
    result = []
    for line in data or []:
        if not isinstance(line, bytes) or b'\\noselect' in line.lower():
            continue
        match = re.match(rb'^\([^)]*\)\s+(?:"(?:[^"\\]|\\.)*"|NIL)\s+(.+)$', line, re.I)
        if not match: continue
        token = match.group(1).strip()
        raw = token[1:-1].replace(b'\\"',b'"').replace(b'\\\\',b'\\') if token.startswith(b'"') and token.endswith(b'"') else token
        try: display = decode_folder(raw.decode('ascii'))
        except UnicodeDecodeError: display = raw.decode('utf-8',errors='replace')
        result.append((token,display))
    return result

class PlainText(HTMLParser):
    def __init__(self):
        super().__init__(); self.parts=[]; self.hidden=0
    def handle_starttag(self,tag,attrs):
        if tag in ('style','script'): self.hidden+=1
        elif tag in ('p','br','div','tr'): self.parts.append('\n')
        elif tag == 'a':
            url = dict(attrs).get('href') or ''
            if url.startswith(('https://','http://')): self.parts.append(' 链接：' + url + ' ')
    def handle_endtag(self,tag):
        if tag in ('style','script') and self.hidden: self.hidden-=1
    def handle_data(self,data):
        if not self.hidden: self.parts.append(data)

def text_part(part):
    payload = part.get_payload(decode=True) or b''
    for encoding in (part.get_content_charset(), 'utf-8', 'gb18030'):
        if not encoding: continue
        try: return payload.decode(encoding)
        except (LookupError, UnicodeDecodeError): continue
    return payload.decode('utf-8', errors='replace')

def unpack_attachments(content):
    if len(content)>30*1024*1024: raise ValueError('附件过大')
    try:
        with zipfile.ZipFile(io.BytesIO(content)) as archive:
            infos=archive.infolist()
            if len(infos)>100 or sum(i.file_size for i in infos)>60*1024*1024:
                raise ValueError('附件内容过大')
            result=[]
            for info in infos:
                path=PurePosixPath(info.filename)
                if info.flag_bits & 1 or path.is_absolute() or '..' in path.parts or '\\' in info.filename:
                    raise ValueError('附件结构无效')
                if not info.is_dir() and path.suffix.lower() in ('.pdf','.ofd','.xml','.jpg','.jpeg','.png'):
                    if info.file_size > 30*1024*1024: raise ValueError('附件过大')
                    result.append((path.name,archive.read(info)))
            return result
    except (zipfile.BadZipFile, RuntimeError, OSError) as exc:
        raise ValueError('无法读取压缩附件') from exc

def merge_existing_formats(email_id, unverified_ofds=()):
    """Consolidate untouched duplicate candidates when reprocessing this email."""
    merged = {}
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        candidates = db.execute("""SELECT i.* FROM invoices i JOIN invoice_emails ie ON ie.invoice_id=i.id
            WHERE ie.email_id=? AND i.duplicate_state='pending' AND i.recognition_status<>'已排除'
            AND i.reimbursed=0 AND i.has_local_upload=0 AND i.export_name=''
            AND NOT EXISTS (SELECT 1 FROM group_invoices g WHERE g.invoice_id=i.id)
            AND NOT EXISTS (SELECT 1 FROM invoice_originals o WHERE o.invoice_id=i.id)""", (email_id,)).fetchall()
        for candidate in candidates:
            if candidate['id'] in unverified_ofds: continue
            parts = candidate['failure_reason'].split('；')
            if DUPLICATE_REASON not in parts: continue
            reason = '；'.join(part for part in parts if part != DUPLICATE_REASON)
            ext = Path(candidate['stored_name']).suffix.lower()
            fields = dict(candidate)
            if candidate['ai_suggestion'] != '{}':
                if ext != '.ofd': continue
                # An older AI-assisted result must be independently verified from the original.
                from .recognition import recognize_ofd
                from .db import FILES
                fields, reason = recognize_ofd(FILES / candidate['stored_name'])
                keys = ('invoice_number','buyer','seller','amount_cents','invoice_date')
                if reason or any(fields.get(key) in (None,'') or fields[key] != candidate[key] for key in keys): continue
            target = find_matching_mail_original(db, email_id, fields, reason, ext)
            if not target: continue
            if db.execute('SELECT 1 FROM invoices WHERE duplicate_of=?',(candidate['id'],)).fetchone(): continue
            merge_records(db, candidate, target)
            merged[candidate['id']] = target['id']
    return merged


def refresh_native_mail_invoices(email_id):
    """Reparse untouched OFD and AI-assisted mail imports before reconciling their formats."""
    from .db import FILES
    from .recognition import recognize
    from .service import duplicate_invoice, fill_tax_ids, UNVERIFIED_REASON
    with connect() as db:
        rows = db.execute("""SELECT i.* FROM invoices i JOIN invoice_emails ie ON ie.invoice_id=i.id
            WHERE ie.email_id=? AND i.recognition_status='识别失败'
            AND (i.ai_suggestion<>'{}' OR (i.stored_name LIKE '%.ofd' AND EXISTS (
                SELECT 1 FROM invoice_emails other WHERE other.email_id=ie.email_id AND other.invoice_id<>i.id)))
            AND i.duplicate_state IN ('','pending','unverified')
            AND i.reimbursed=0 AND i.has_local_upload=0 AND i.export_name=''
            AND NOT EXISTS (SELECT 1 FROM group_invoices g WHERE g.invoice_id=i.id)
            ORDER BY i.id""", (email_id,)).fetchall()
    keys = ('buyer','seller','amount_cents','invoice_date','invoice_number')
    known_keys = (*keys, 'buyer_tax_id', 'seller_tax_id')
    unverified_ofds = set()
    for row in rows:
        ext = Path(row['stored_name']).suffix.lower()
        if ext == '.ofd': unverified_ofds.add(row['id'])
        parts = set(row['failure_reason'].split('；'))
        ai_assisted = row['ai_suggestion'] != '{}'
        if ai_assisted and ('AI 建议已生成，请人工核对' not in parts
                            or parts - {'AI 建议已生成，请人工核对', DUPLICATE_REASON, UNVERIFIED_REASON}):
            continue
        if not ai_assisted and any(part.startswith('未填写：') for part in parts): continue
        fields, reason = recognize(FILES / row['stored_name'])
        if ai_assisted:
            if any(fields.get(key) in (None,'') for key in keys): continue
        else:
            if any(row[key] not in (None,'') and fields.get(key) not in (None,'',row[key]) for key in known_keys): continue
        with connect() as db:
            db.execute('BEGIN IMMEDIATE')
            latest = db.execute('SELECT * FROM invoices WHERE id=?', (row['id'],)).fetchone()
            if not latest or dict(latest) != dict(row): continue
            if db.execute('SELECT 1 FROM group_invoices WHERE invoice_id=?', (row['id'],)).fetchone(): continue
            duplicate = find_matching_mail_original(db, email_id, fields, reason, ext)
            if not duplicate and (reason or any(fields.get(key) in (None,'') for key in keys)): continue
            # Only a complete native read may replace previously saved AI estimates.
            if duplicate and (not ai_assisted or reason) and any(
                    row[key] not in (None,'',duplicate[key]) and duplicate[key] not in (None,'') for key in known_keys): continue
            values = [row[key] if fields.get(key) in (None,'') else fields[key] for key in keys]
            duplicate = duplicate or duplicate_invoice(db, fields['invoice_number'], row['id'])
            failure = '；'.join(part for part in (reason, DUPLICATE_REASON if duplicate else '') if part)
            db.execute('''UPDATE invoices SET buyer=?,seller=?,amount_cents=?,invoice_date=?,invoice_number=?,
                recognition_status=?,failure_reason=?,ai_suggestion='{}',duplicate_of=?,duplicate_state=? WHERE id=?''',
                       (*values, '识别失败' if failure else '已识别',
                        failure, duplicate['id'] if duplicate else None,
                        'pending' if duplicate else '', row['id']))
            fill_tax_ids(db, row['id'], fields)
        unverified_ofds.discard(row['id'])
    return unverified_ofds


def process_message(mail, account_id, uid, namespace, folder, old=None, force=False):
    uid_bytes=uid.encode()
    status, payload=mail.uid('fetch',uid_bytes,'(BODY.PEEK[])')
    raw=next((p[1] for p in (payload or []) if isinstance(p,tuple) and isinstance(p[1],bytes)),None)
    if status != 'OK' or not raw:
        if force: raise MailReprocessError('邮箱中找不到原邮件，可能已被删除或移动')
        raise RuntimeError('获取邮件失败')
    message=email.message_from_bytes(raw)
    subject,sender=decode(message.get('Subject')),decode(message.get('From'))
    try: received=parsedate_to_datetime(message.get('Date')).isoformat()
    except (TypeError,ValueError,OverflowError): received=''
    body,html,attachments,metadata=[],[],[],[]
    archive_errors=[]
    image_attachments=[]
    for part in message.walk():
        if part.is_multipart(): continue
        filename=decode(part.get_filename())
        if filename:
            content=part.get_payload(decode=True) or b''
            metadata.append((filename,part.get_content_type(),len(content)))
            if filename.lower().endswith(('.pdf','.ofd','.xml')): attachments.append((filename,content))
            elif filename.lower().endswith(('.jpg','.jpeg','.png')) and part.get_content_disposition() == 'attachment':
                image_attachments.append((filename,content))
            elif filename.lower().endswith('.zip'):
                try:
                    for entry in unpack_attachments(content):
                        (image_attachments if entry[0].lower().endswith(('.jpg','.jpeg','.png')) else attachments).append(entry)
                except ValueError: archive_errors.append('压缩附件处理失败')
        elif not filename and part.get_content_type()=='text/plain': body.append(text_part(part))
        elif not filename and part.get_content_type()=='text/html': html.append(text_part(part))
    parser=PlainText()
    try: parser.feed('\n'.join(html)); html_text=''.join(parser.parts)
    except Exception: html_text=''
    if not body and html_text: body=[html_text]
    body_text='\n'.join(body)[:100000]
    invoice_hint=force or bool(re.search(r'发票|票据|invoice',subject+'\n'+body_text+'\n'+html_text,re.I))
    attachments.extend((name,content) for name,content in image_attachments if invoice_hint or re.search(r'发票|票据|invoice',name,re.I))
    rich_html=prepare_html(message,html)
    links=candidates(subject+'\n'+body_text, '\n'.join(html)) if invoice_hint else []
    with connect() as db:
        if old: email_id=old[0]
        else:
            email_id=db.execute('INSERT INTO emails(account_id,uidvalidity,uid,sender,subject,received_at,body,status,folder,html_body,html_checked,html_version) VALUES(?,?,?,?,?,?,?,?,?,?,1,?)',(account_id,namespace,uid,sender,subject,received,body_text,'待处理',folder,rich_html,HTML_VERSION)).lastrowid
            db.executemany('INSERT INTO email_attachments(email_id,name,content_type,size) VALUES(?,?,?,?)',[(email_id,*item) for item in metadata])
        if old:
            db.execute('UPDATE emails SET html_body=?,html_checked=1,html_version=? WHERE id=? AND (html_checked=0 OR html_version<?)',(rich_html,HTML_VERSION,email_id,HTML_VERSION))
    errors=archive_errors
    created_ids, existing_ids = set(), set()
    def import_attachment(item):
        name,content=item
        try:
            ident, created=import_file(name,content,'邮件',email_id)
            if created: created_ids.add(ident)
            elif ident not in created_ids: existing_ids.add(ident)
        except Exception: errors.append('附件导入失败')
    pending=attachments.copy()
    remaining_links=links
    # This provider's email button opens the same invoice that is listed in the mail body.
    # Leave unrelated links, ambiguous messages, and missing invoice numbers on the normal path.
    portal=urlsplit(links[0]) if len(links)==1 else None
    if (portal and portal.netloc.lower()=='webapp.crestv.com' and portal.path=='/qrscan/staticclick'
            and parse_qs(portal.query).get('Type')==['invmaildesktop']):
        mail_text=subject+'\n'+body_text+'\n'+html_text
        expected=set(re.findall(r'发\s*票\s*号\s*码[：:\s]*([0-9]{8,20})(?![0-9])',mail_text))
        counts=re.findall(r'发票数量\s*(?:共计|共|为)?[：:\s]*([0-9]{1,6})\s*张',mail_text)
        if expected and all(int(count)==len(expected) for count in counts):
            pending=[]
            for item in attachments:
                if item[0].lower().endswith('.pdf'): import_attachment(item)
                else: pending.append(item)
            with connect() as db:
                covered={row['invoice_number']:row['id'] for row in db.execute("""SELECT i.id,i.invoice_number
                    FROM invoices i JOIN invoice_emails ie ON ie.invoice_id=i.id
                    WHERE ie.email_id=? AND i.recognition_status='已识别' AND i.duplicate_state IN ('','dismissed')""",(email_id,))}
            if expected.issubset(covered):
                remaining_links=[]
                existing_ids.update(covered[number] for number in expected if covered[number] not in created_ids)
    for link in remaining_links:
        try:
            item=download(link)
            attachments.append(item);pending.append(item)
        except Exception: errors.append('链接下载失败')
    format_order = {'.pdf':0, '.xml':1, '.ofd':2}
    pending.sort(key=lambda item: format_order.get(PurePosixPath(item[0]).suffix.lower(), 3))
    for item in pending: import_attachment(item)
    if force:
        unverified_ofds = refresh_native_mail_invoices(email_id)
        merged = merge_existing_formats(email_id, unverified_ofds)
        created_ids = {merged.get(ident,ident) for ident in created_ids}
        existing_ids = {merged.get(ident,ident) for ident in existing_ids} - created_ids
    with connect() as db:
        statuses=db.execute('SELECT i.id,i.recognition_status,i.duplicate_state FROM invoices i JOIN invoice_emails ie ON ie.invoice_id=i.id WHERE ie.email_id=?',(email_id,)).fetchall()
        state=('发票链接待处理' if links and not attachments else '导入失败') if errors else (
            mail_invoice_status(statuses) or ('发票链接待处理' if '发票' in subject and 'http' in body_text else '普通邮件'))
        db.execute('UPDATE emails SET status=? WHERE id=?',(state,email_id))
        if not force:
            fresh = [row for row in statuses if row['id'] in created_ids]
            recognized = [row['id'] for row in fresh if row['recognition_status'] == '已识别']
            if recognized:
                queue_notification(db, email_id, 'received', recognized)
            if (any(row['recognition_status'] == '识别失败' for row in fresh)
                    or (state in ('导入失败', '发票链接待处理') and (invoice_hint or attachments or links))):
                queue_notification(db, email_id, 'failed', [row['id'] for row in fresh if row['recognition_status']=='识别失败'])
    return {'email_id':email_id,'created_ids':sorted(created_ids),'existing_ids':sorted(existing_ids),'files_found':len(attachments),'links_found':len(links),'skipped_links':len(links)-len(remaining_links),'errors':len(errors),'error_reasons':list(dict.fromkeys(errors)),'status':state}

def sync_folder(mail, account_id, token, folder):
    status, _ = mail.select(token, readonly=True)
    if status != 'OK': raise RuntimeError('无法读取文件夹')
    validity = (mail.response('UIDVALIDITY')[1] or [b''])[0].decode()
    if not validity: raise RuntimeError('邮箱未返回 UIDVALIDITY')
    namespace = folder + '\x00' + validity
    with connect() as db:
        existing = {r['uid']:(r['id'],r['status'],r['review_excluded']) for r in db.execute('SELECT id,uid,status,review_excluded FROM emails WHERE account_id=? AND uidvalidity=?', (account_id, namespace))}
        failed = {r['uid'] for r in db.execute('SELECT uid FROM email_sync_failures WHERE account_id=? AND uidvalidity=?',(account_id,namespace))}
    highest = max((int(uid) for uid in existing if uid.isdigit()), default=0)
    query = ('UID', f'{highest+1}:*') if highest else ('ALL',)
    status, data = mail.uid('search', None, *query)
    if status != 'OK': raise RuntimeError('无法搜索邮件')
    discovered = data[0].split() if data and data[0] else []
    uids = sorted({int(uid) for uid in discovered if uid.isdigit() and int(uid) > highest} |
                  {int(uid) for uid in failed if uid.isdigit()} |
                  {int(uid) for uid,(_,state,excluded) in existing.items() if uid.isdigit() and not excluded and state in ('待处理','导入失败','发票链接待处理')})
    processed=0; errors=0
    for uid_number in uids:
        uid=str(uid_number)
        old=existing.get(uid)
        if old and (old[2] or (old[1] not in ('待处理','导入失败','发票链接待处理') and uid not in failed)): continue
        try:
            process_message(mail,account_id,uid,namespace,folder,old)
            with connect() as db: db.execute('DELETE FROM email_sync_failures WHERE account_id=? AND uidvalidity=? AND uid=?',(account_id,namespace,uid))
            processed+=1
        except Exception:
            errors+=1
            with connect() as db:
                db.execute('INSERT OR IGNORE INTO email_sync_failures(account_id,uidvalidity,uid) VALUES(?,?,?)',(account_id,namespace,uid))
                if old: db.execute("UPDATE emails SET status='导入失败' WHERE id=?",(old[0],))
    if errors: raise RuntimeError('部分邮件同步失败，稍后重试')
    return processed

def reprocess_email(email_id):
    with connect() as db:
        entry=db.execute('SELECT account_id FROM emails WHERE id=?',(email_id,)).fetchone()
    if not entry: raise MailReprocessError('邮件不存在')
    lock=account_lock(entry['account_id'])
    if not lock.acquire(blocking=False):
        raise MailReprocessError('该邮箱正在同步或处理其他邮件，请稍后重试')
    try:
        with connect() as db:
            row=db.execute('''SELECT e.id,e.uid,e.uidvalidity,e.folder,e.status,e.review_excluded,a.id account_id,a.email,a.secret
                              FROM emails e JOIN accounts a ON a.id=e.account_id WHERE e.id=?''',(email_id,)).fetchone()
        if not row: raise MailReprocessError('邮件不存在')
        if row['review_excluded']: raise MailReprocessError('请先在「已排除邮件」中恢复这封邮件')
        mail=None
        try:
            mail=imaplib.IMAP4_SSL('imap.qq.com',993,timeout=30)
            status,_=mail.login(row['email'],cipher().decrypt(row['secret'].encode()).decode())
            if status != 'OK': raise RuntimeError('邮箱登录失败')
            token=next((token for token,name in folders(mail) if name==row['folder']),None)
            if token is None: raise MailReprocessError('原邮件所在文件夹不存在，可能已被删除或移动')
            status,_=mail.select(token,readonly=True)
            if status != 'OK': raise MailReprocessError('无法读取原邮件所在的文件夹')
            validity=(mail.response('UIDVALIDITY')[1] or [b''])[0].decode()
            if not validity or row['uidvalidity'] != row['folder']+'\x00'+validity:
                raise MailReprocessError('邮箱文件夹已变化，无法安全定位原邮件')
            if not row['uid'].isdigit(): raise MailReprocessError('邮件标识无效，无法重新识别')
            return process_message(mail,row['account_id'],row['uid'],row['uidvalidity'],row['folder'],(row['id'],row['status']),force=True)
        finally:
            if mail:
                try: mail.logout()
                except Exception: pass
    finally:
        lock.release()

def refresh_email_html(email_id):
    with connect() as db:
        row = db.execute('''SELECT e.id,e.uid,e.uidvalidity,e.folder,e.html_checked,e.html_version,a.id account_id,a.email,a.secret
                            FROM emails e JOIN accounts a ON a.id=e.account_id WHERE e.id=?''',(email_id,)).fetchone()
    if not row: raise ValueError('邮件不存在')
    if row['html_checked'] and row['html_version']>=HTML_VERSION: return
    with account_lock(row['account_id']):
        with connect() as db:
            current=db.execute('SELECT html_checked,html_version FROM emails WHERE id=?',(email_id,)).fetchone()
        if not current: raise ValueError('邮件不存在')
        if current['html_checked'] and current['html_version']>=HTML_VERSION: return
        mail = None
        try:
            mail = imaplib.IMAP4_SSL('imap.qq.com',993,timeout=30)
            mail.login(row['email'],cipher().decrypt(row['secret'].encode()).decode())
            token = next((token for token,name in folders(mail) if name==row['folder']),None)
            if token is None: raise RuntimeError('邮件文件夹不存在')
            status,_ = mail.select(token,readonly=True)
            validity = (mail.response('UIDVALIDITY')[1] or [b''])[0].decode()
            if status != 'OK' or row['uidvalidity'] != row['folder']+'\x00'+validity: raise RuntimeError('邮件文件夹已变化')
            status,payload = mail.uid('fetch',row['uid'].encode(),'(BODY.PEEK[])')
            raw = next((p[1] for p in (payload or []) if isinstance(p,tuple) and isinstance(p[1],bytes)),None)
            if status != 'OK' or not raw: raise RuntimeError('无法读取邮件')
            message = email.message_from_bytes(raw)
            parts = [text_part(part) for part in message.walk() if not part.is_multipart() and not part.get_filename() and part.get_content_type()=='text/html']
            rich_html = prepare_html(message,parts)
            with connect() as db:
                db.execute('UPDATE emails SET html_body=?,html_checked=1,html_version=? WHERE id=? AND (html_checked=0 OR html_version<?)',(rich_html,HTML_VERSION,email_id,HTML_VERSION))
        finally:
            if mail:
                try: mail.logout()
                except Exception: pass

def sync_account(account_id):
    with account_lock(account_id):
        with connect() as db:
            row=db.execute('SELECT * FROM accounts WHERE id=?',(account_id,)).fetchone()
            if not row: raise ValueError('邮箱不存在')
            account=dict(row)
        mail=None
        try:
            mail=imaplib.IMAP4_SSL('imap.qq.com',993,timeout=30)
            mail.login(account['email'],cipher().decrypt(account['secret'].encode()).decode())
            mailboxes=folders(mail)
            if not mailboxes: raise RuntimeError('没有可读取的邮箱文件夹')
            count, failed=0,0
            for token,folder in mailboxes:
                try: count+=sync_folder(mail,account_id,token,folder)
                except Exception: failed+=1
            with connect() as db:
                db.execute('UPDATE accounts SET last_sync=?,last_error=? WHERE id=?',(now(),f'{failed} 个文件夹同步失败，稍后重试' if failed else None,account_id))
            if failed==len(mailboxes): raise RuntimeError('所有文件夹同步失败')
            return count
        except Exception as exc:
            with connect() as db: db.execute('UPDATE accounts SET last_error=? WHERE id=?',('连接或同步失败，请检查邮箱授权及网络',account_id))
            raise RuntimeError('邮箱同步失败，请检查邮箱授权及网络') from exc
        finally:
            if mail:
                try: mail.logout()
                except Exception: pass
