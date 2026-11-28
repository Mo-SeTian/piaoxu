const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const source=fs.readFileSync(require('node:path').join(__dirname,'../static/app.js'),'utf8');
function section(start,end){return source.slice(source.indexOf(start),source.indexOf(end,source.indexOf(start)))}
const tagSource=fs.readFileSync(require('node:path').join(__dirname,'../static/tags.js'),'utf8');
const tagContexts=new WeakSet();
function withTagHelpers(context){if(!tagContexts.has(context)){vm.runInContext(tagSource.slice(0,tagSource.indexOf("\ndocument.addEventListener('click'")),context);tagContexts.add(context)}}
test('invoice search waits for IME composition and runs only the latest full query',async()=>{
  const calls=[];
  let pending;
  const context=vm.createContext({loadSequence:0,state:{query:'',invoicePage:1},
    setTimeout:callback=>{pending=callback;return 1},clearTimeout:()=>{pending=undefined},
    load:async()=>calls.push(context.state.query)});
  vm.runInContext(section('let searchTimer;',"\ncontent.addEventListener('input'"),context);
  const input={id:'search',value:'海德',closest:()=>null};
  context.updateInvoiceSearch({target:input});
  assert.equal(typeof pending,'function');
  input.value='海德 128.50 shi';
  context.updateInvoiceSearch({target:input,isComposing:true});
  assert.equal(pending,undefined);
  assert.equal(context.loadSequence,2);
  assert.equal(context.state.query,'海德');
  input.value='海德 128.50 示例科技';
  context.updateInvoiceSearch({target:input});
  await pending();
  assert.deepEqual(calls,['海德 128.50 示例科技']);
  assert.equal(context.state.invoicePage,0);
});
function dateSelectionHarness(total=55){
  const calls=[],items=Array.from({length:Math.min(total,500)},(_,i)=>({id:i+1,amount_cents:100}));
  const context=vm.createContext({Set,URLSearchParams,selectingDates:false,
    state:{page:'invoices',query:'餐饮',filter:'未报销',selected:new Set([1000]),selectedRecords:new Map([[1000,{id:1000}]])},
    api:async url=>{calls.push(url);return {json:async()=>({items,total})}}});
  withTagHelpers(context);vm.runInContext(section('function isImportDaySelected(', '\nfunction invoicePage('),context);
  withTagHelpers(context);vm.runInContext(section('async function selectInvoiceDates(', '\nasync function submitInvoiceDateSelection('),context);
  return {context,calls,run:()=>context.selectInvoiceDates('2026-11-09','2026-11-10')};
}
test('date selection includes invoices beyond the visible page and preserves earlier choices',async()=>{
  const h=dateSelectionHarness();assert.equal(await h.run(),55);
  const query=new URL(h.calls[0],'http://localhost').searchParams;
  assert.equal(query.get('limit'),'500');assert.equal(query.get('query'),'餐饮');assert.equal(query.get('reimbursement'),'unreimbursed');
  assert.equal(query.get('imported_from'),'2026-11-09');assert.equal(query.get('imported_to'),'2026-11-10');
  assert.equal(h.context.state.selected.size,56);assert.equal(h.context.state.selectedRecords.size,56);
});
test('day toggle selects and cancels every matching page while preserving other dates',async()=>{
  const h=dateSelectionHarness();
  h.context.state.invoiceDayIds={'2026-11-10':Array.from({length:55},(_,i)=>i+1)};
  const first=await h.context.toggleImportDay('2026-11-10');
  assert.equal(first.selected,true);assert.equal(first.count,55);assert.equal(h.context.isImportDaySelected('2026-11-10'),true);
  const second=await h.context.toggleImportDay('2026-11-10');
  assert.equal(second.selected,false);assert.equal(second.count,55);
  assert.deepEqual([...h.context.state.selected],[1000]);assert.deepEqual([...h.context.state.selectedRecords.keys()],[1000]);
  assert.equal(h.context.isImportDaySelected('2026-11-10'),false);assert.equal(h.calls.length,1);
  await h.context.toggleImportDay('2026-11-10');
  h.context.state.selected.delete(1);h.context.state.selectedRecords.delete(1);
  assert.equal(h.context.isImportDaySelected('2026-11-10'),false);
  const partial=await h.context.toggleImportDay('2026-11-10');
  assert.equal(partial.selected,true);assert.equal(h.context.state.selected.size,56);
  h.context.selectingDates=true;
  await assert.rejects(h.context.toggleImportDay('2026-11-10'),/正在选择/);
  assert.equal(h.context.state.selected.size,56);
});
test('excessive date matches and changed filters leave the existing selection intact',async()=>{
  const excessive=dateSelectionHarness(501);await assert.rejects(excessive.run(),/500/);
  assert.equal(excessive.context.state.selected.size,1);assert.equal(excessive.context.selectingDates,false);
  const h=dateSelectionHarness();let resolve;
  h.context.api=()=>new Promise(done=>resolve=done);
  const pending=h.run();h.context.state.query='其他';resolve({json:async()=>({items:[{id:1}],total:1})});
  await assert.rejects(pending,/筛选条件已变化/);assert.equal(h.context.state.selected.size,1);
});
test('date selection respects tag filters and rejects a response after those filters change',async()=>{
  const h=dateSelectionHarness();h.context.state.tagIds=[2,5];h.context.state.untagged=true;
  await h.run();const query=new URL(h.calls[0],'http://localhost').searchParams;
  assert.deepEqual(query.getAll('tag_id'),['2','5']);assert.equal(query.get('untagged'),'true');
  const stale=dateSelectionHarness();let release;
  stale.context.api=()=>new Promise(resolve=>release=resolve);
  const pending=stale.run();stale.context.state.tagIds=[9];release({json:async()=>({items:[{id:1}],total:1})});
  await assert.rejects(pending,/筛选条件已变化/);assert.deepEqual([...stale.context.state.selected],[1000]);
});
test('amount display preserves global server order instead of regrouping by date',()=>{
  const rows=[1,2,3].map(id=>({id,stored_name:id+'.pdf',original_name:id+'.pdf',seller:'商户'+id,amount_cents:id*100,imported_at:id===2?'2026-11-10':'2026-11-09'}));
  const context=vm.createContext({Map,state:{invoices:rows,selectedRecords:new Map(),selected:new Set(),invoiceSort:'amount_asc',filter:'全部',query:'',invoiceCount:3,invoiceTotal:3},
    esc:String,cash:n=>'¥'+n/100,date:String,sourceSummary:()=>'',uiIcon:()=>'',header:()=>'',invoicePreview:()=>'',invoiceNoteSummary:()=>'',listPager:()=>''});
  withTagHelpers(context);vm.runInContext(section('function invoiceStatusBadge(', '\nfunction isImportDaySelected('),context);
  vm.runInContext(section('function invoicePage(', '\nfunction groupPage('),context);
  const html=context.invoicePage();
  assert.ok(html.indexOf('data-preview="1"')<html.indexOf('data-preview="2"'));
  assert.ok(html.indexOf('data-preview="2"')<html.indexOf('data-preview="3"'));
  assert.doesNotMatch(html,/class="date-row"/);assert.match(html,/金额从低到高/);
  assert.match(html,/class="invoice-sort export-menu"/);assert.doesNotMatch(html,/<select id="invoice-sort"/);
  assert.match(html,/data-invoice-sort="amount_asc" aria-pressed="true"/);
});
test('invoice list uses a separate tags column and only opens previews in a modal',()=>{
  const rows=[
    {id:1,stored_name:'1.pdf',original_name:'1.pdf',seller:'商户1',amount_cents:100,invoice_date:'2026-11-16',imported_at:'2026-11-16',reimbursed:0,group_name:'11 月差旅',tags:[{id:1,name:'差旅'}]},
    {id:2,stored_name:'2.pdf',original_name:'2.pdf',seller:'商户2',amount_cents:100,invoice_date:'2026-11-16',imported_at:'2026-11-16',reimbursed:1,group_name:'11 月差旅',tags:[]}
  ];
  const context=vm.createContext({Map,state:{invoices:rows,selectedRecords:new Map(),selected:new Set(),preview:2,filter:'不在报销组',query:'',invoiceCount:2,invoiceTotal:2,unpaidCount:2,unpaidAmount:200,reviewCount:0},
    esc:String,cash:n=>'¥'+n/100,date:String,uiIcon:()=>'',header:()=>'',invoiceNoteSummary:()=>'',listPager:()=>''});
  withTagHelpers(context);vm.runInContext(section('function invoiceStatusBadge(', '\nfunction groupPage('),context);
  const html=context.invoicePage();
  assert.doesNotMatch(html,/\bfocused\b|class="invoice-preview"|invoice-source/);
  assert.match(html,/<th>标签<\/th>/);assert.match(html,/data-invoice-tag-cell="1"/);assert.match(html,/class="tag-chip" title="差旅"/);
  assert.ok(html.indexOf('<th>标签</th>')<html.indexOf('>开票日期</th>'));
  assert.match(html,/data-filter="不在报销组" aria-pressed="true"/);
  assert.match(html,/status grouped" title="所属报销组：11 月差旅">.*已在报销组但未报销/);
  assert.match(html,/status done">.*已报销/);
  context.state.selected.add(1);context.state.selectedRecords.set(1,rows[0]);
  assert.match(context.invoicePage(),/\bis-selected\b/);
});
test('ungrouped filter tab queries ungrouped invoices cleanly',async()=>{
  const h=dateSelectionHarness(1);
  h.context.state.filter='不在报销组';
  await h.run();
  const query=new URL(h.calls[0],'http://localhost').searchParams;
  assert.equal(query.get('reimbursement'),'all');
  assert.equal(query.get('ungrouped'),'true');
});
test('sort choices reset pagination, preserve filters and selection, and close the menu',async()=>{
  const menu={open:true},calls=[],button={dataset:{invoiceSort:'amount_asc'},closest:()=>menu,matches:()=>false};
  const context=vm.createContext({state:{invoiceSort:'imported_desc',invoicePage:3,query:'餐饮',filter:'未报销',selected:new Set([9])},
    load:async()=>calls.push('load'),content:{querySelector:()=>({focus:()=>calls.push('focus')})},toast:message=>calls.push(message)});
  withTagHelpers(context);vm.runInContext(section('async function handleClick(', "\ndocument.addEventListener('click',handleClick)"),context);
  await context.handleClick({target:{closest:()=>button}});
  assert.equal(menu.open,false);assert.equal(context.state.invoiceSort,'amount_asc');assert.equal(context.state.invoicePage,0);
  assert.equal(context.state.query,'餐饮');assert.equal(context.state.filter,'未报销');assert.deepEqual([...context.state.selected],[9]);
  assert.deepEqual(calls,['load','focus']);
  menu.open=true;await context.handleClick({target:{closest:()=>button}});
  assert.equal(menu.open,false);assert.deepEqual(calls,['load','focus','focus']);
});
function exportHarness(){
  const controls=[{disabled:false},{disabled:true}],link={clicks:0,click(){this.clicks++}},done={},messages=[],calls=[];
  const context=vm.createContext({exporting:false,state:{selected:new Set([1,2])},
    document:{querySelectorAll:()=>controls},form:{dataset:{submit:'old'},querySelector:s=>s==='[data-export-download]'?link:done},
    toast:message=>messages.push(message),esc:String,uiIcon:()=>'',openDialog:(title,html)=>{context.html=html},
    api:async(url,options)=>{calls.push({url,payload:JSON.parse(options.body)});return {json:async()=>({download_id:'a'.repeat(48),filename:'发票_2张_20261110_153012.zip'})}}});
  withTagHelpers(context);vm.runInContext(section('async function exportInvoices(', '\nasync function action('),context);
  return {context,controls,link,done,messages,calls};
}
test('invoice export uses a native HTTP download and keeps a retry link',async()=>{
  const h=exportHarness();await h.context.exportInvoices(true);
  assert.equal(h.calls[0].url,'/api/invoices/export/prepare');assert.equal(h.calls[0].payload.pdf_only,true);
  assert.deepEqual(h.calls[0].payload.ids,[1,2]);
  assert.match(h.context.html,/href="\/api\/invoices\/export\/download\/[a-f0-9]{48}" download="发票_2张_20261110_153012.zip"/);
  assert.equal(h.link.clicks,1);assert.equal(h.done.textContent,'完成');
  assert.equal(h.context.exporting,false);assert.equal(h.controls[0].disabled,false);assert.equal(h.controls[1].disabled,true);
});
test('group export prepares full-group and selective-invoice downloads',async()=>{
  const h=exportHarness();
  h.context.state.groups=[{id:7,name:'11 月差旅',invoices:[{id:11},{id:12},{id:13}]}];
  await h.context.exportGroupInvoices(7,false,null);
  assert.equal(h.calls[0].url,'/api/groups/7/export/prepare');
  assert.deepEqual(h.calls[0].payload,{pdf_only:false});
  assert.match(h.context.html,/已打包报销组「11 月差旅」的 3 张发票/);
  await h.context.exportGroupInvoices(7,true,[11,13]);
  assert.equal(h.calls[1].url,'/api/groups/7/export/prepare');
  assert.deepEqual(h.calls[1].payload,{ids:[11,13],pdf_only:true});
  assert.match(h.context.html,/已打包报销组「11 月差旅」的 2 张发票/);
  await h.context.exportGroupInvoices(7,false,[]);
  assert.equal(h.calls.length,2);
  assert.equal(h.messages.at(-1),'请先选择要导出的发票');
});
test('export blocks repeat requests and recovers after a failed preparation',async()=>{
  const h=exportHarness();let reject,calls=0;
  h.context.api=()=>{calls++;return new Promise((resolve,fail)=>reject=fail)};
  const first=h.context.exportInvoices();await h.context.exportInvoices();
  assert.equal(calls,1);assert.equal(h.controls[0].disabled,true);
  reject(Error('打包失败'));await assert.rejects(first,/打包失败/);
  assert.equal(h.context.exporting,false);assert.equal(h.controls[0].disabled,false);assert.equal(h.link.clicks,0);
  assert.equal(h.context.state.selected.size,2);
});
function previewHarness(expanded=true){
  const image={style:{}},previous={},next={},label={},scale={},scroll={calls:0,scrollTo(){this.calls++}};
  const viewer={dataset:{pdfViewer:'9',pdfCurrent:'1',pdfTotal:'2',previewScale:'100'},
    hasAttribute:()=>expanded,querySelector:selector=>({'img':image,'[data-pdf-step="-1"]':previous,'[data-pdf-step="1"]':next,'[data-pdf-page]':label,'[data-preview-scale-label]':scale,'[data-preview-zoom="-25"]':previous,'[data-preview-zoom="25"]':next,'.document-scroll':scroll}[selector])};
  const context=vm.createContext({Map,Number,uiMotion:()=>{}});
  withTagHelpers(context);vm.runInContext(section('const pdfPages=new Map();','\nfunction manualInvoicePreview('),context);
  return {context,viewer,image,previous,next,label,scale,scroll,
    zoom:value=>context.zoomInvoicePreview({dataset:{previewZoom:String(value)},closest:()=>viewer}),
    turn:step=>context.turnPdfPage({dataset:{pdfStep:String(step)},closest:()=>viewer})};
}
test('large preview zoom is bounded and fit resets the scroll position',()=>{
  const h=previewHarness();
  h.zoom(25);assert.equal(h.image.style.width,'125%');assert.equal(h.scale.textContent,'125%');
  for(let i=0;i<20;i++)h.zoom(25);
  assert.equal(h.image.style.width,'300%');assert.equal(h.next.disabled,true);
  for(let i=0;i<20;i++)h.zoom(-25);
  assert.equal(h.image.style.width,'50%');assert.equal(h.previous.disabled,true);
  h.zoom('fit');assert.equal(h.image.style.width,'100%');assert.equal(h.scroll.calls,1);
  assert.equal(h.previous.disabled,false);assert.equal(h.next.disabled,false);
});
test('large PDF pagination retains zoom and resolution and stops at the last page',()=>{
  const h=previewHarness();h.zoom(25);h.turn(1);
  assert.equal(h.image.src,'/api/invoices/9/preview?page=2&width=3000');
  assert.equal(h.image.style.width,'125%');assert.equal(h.label.textContent,'第 2 / 2 页');
  assert.equal(h.next.disabled,true);assert.equal(h.scroll.calls,1);
  h.turn(1);assert.equal(h.viewer.dataset.pdfCurrent,2);assert.equal(h.scroll.calls,1);
  const sidebar=previewHarness(false);sidebar.turn(1);
  assert.equal(sidebar.image.src,'/api/invoices/9/preview?page=2');
});
test('desktop invoice clicks open the modal and preserve the row for focus return',()=>{
  const calls=[],invoice={id:9};
  const context=vm.createContext({state:{page:'invoices'},dialog:{open:false},
    content:{querySelector:()=>({focus:()=>calls.push('focus')})},
    form:{dataset:{submit:'old-action'},querySelector:()=>({remove:()=>calls.push('footer removed')})},
    render:()=>calls.push('render'),invoicePreview:(value,expanded)=>{assert.equal(value,invoice);assert.equal(expanded,true);return 'large preview'},
    openDialog:(title,body)=>calls.push([title,body])});
  withTagHelpers(context);vm.runInContext(section('function openInvoicePreview(', '\nfunction zoomInvoicePreview('),context);
  context.openInvoicePreview(invoice);
  assert.equal(context.state.preview,9);assert.equal(context.form.dataset.submit,undefined);
  assert.deepEqual(calls,['render','focus',['发票预览','large preview'],'footer removed']);
});
function invoiceNoteHarness(){
  const invoice={id:9,note:'已保存的备注',seller:'示例商户'},calls=[],input={value:''};
  const sectionElement={dataset:{invoiceNote:'9'},closest:()=>null,querySelector:()=>input};
  const context=vm.createContext({Map,Number,
    state:{invoices:[invoice],selectedRecords:new Map([[9,{...invoice}]])},loadSequence:1,
    content:{querySelector:selector=>selector.startsWith('.invoice-title-btn')?null:{focus(){}}},
    document:{querySelectorAll:()=>[]},uiIcon:()=>'',
    api:async(url,options)=>{calls.push({url,payload:JSON.parse(options.body)});return {json:async()=>({note:JSON.parse(options.body).note.trim()})}}
  });
  withTagHelpers(context);vm.runInContext(section('const esc=', '\nconst cash')+'\n'+section('const invoiceNoteEditors=', '\nfunction invoicePreview('),context);
  return {context,invoice,input,calls,run:action=>context.handleInvoiceNote({closest:()=>sectionElement,hasAttribute:name=>name==='data-note-'+action})};
}
test('invoice notes escape markup and only update local records after a successful save',async()=>{
  const h=invoiceNoteHarness();h.invoice.note='<img src=x onerror=alert(1)>\n备注';
  assert.doesNotMatch(h.context.invoiceNoteSection(h.invoice),/<img /);
  assert.match(h.context.invoiceNoteSummary(h.invoice),/&lt;img/);
  await h.run('edit');h.input.value='  新备注\n保留换行  ';
  let release;h.context.api=async(url,options)=>{h.calls.push({url,payload:JSON.parse(options.body)});await new Promise(resolve=>release=resolve);return {json:async()=>({note:'新备注\n保留换行'})}};
  const pending=h.run('save');await h.run('save');
  assert.equal(h.calls.length,1);assert.equal(h.calls[0].url,'/api/invoices/9/note');
  assert.deepEqual(h.calls[0].payload,{note:'  新备注\n保留换行  '});
  assert.match(h.context.invoiceNoteSection(h.invoice),/disabled/);
  assert.equal(h.invoice.note,'<img src=x onerror=alert(1)>\n备注');
  release();await pending;
  assert.equal(h.invoice.note,'新备注\n保留换行');assert.equal(h.invoice.seller,'示例商户');
  assert.equal(h.context.state.selectedRecords.get(9).note,h.invoice.note);
  assert.equal(h.context.loadSequence,2);
  assert.doesNotMatch(h.context.invoiceNoteSection(h.invoice),/<textarea/);
});
test('failed note saves retain the draft for retry and cancel leaves the saved note intact',async()=>{
  const h=invoiceNoteHarness();await h.run('edit');h.input.value='断网时的草稿';
  h.context.api=async()=>{throw Error('连接中断，请重试')};await h.run('save');
  assert.equal(h.invoice.note,'已保存的备注');
  const failed=h.context.invoiceNoteSection(h.invoice);
  assert.match(failed,/断网时的草稿/);assert.match(failed,/role="alert"/);assert.match(failed,/连接中断/);assert.doesNotMatch(failed,/ disabled/);
  await h.run('cancel');assert.equal(h.invoice.note,'已保存的备注');
  assert.doesNotMatch(h.context.invoiceNoteSection(h.invoice),/<textarea/);
  await h.run('edit');h.input.value='';
  h.context.api=async()=>({json:async()=>({note:''})});await h.run('save');
  assert.equal(h.invoice.note,'');assert.match(h.context.invoiceNoteSection(h.invoice),/添加备注/);
});
function loadHarness(){
  const counters={renders:0},summary={invoices:0,unreimbursed:0,unreimbursed_amount_cents:0,failed_invoices:0,pending_emails:0};
  const context=vm.createContext({Date,URLSearchParams,Map,Set,console,summary,
    state:{page:'emails',emailPage:0,emailFilter:'all',accounts:[]},
    dialog:{open:false},mailReprocessBusy:new Set(),
    document:{activeElement:{tagName:'BODY'},querySelector:()=>({textContent:''})},
    content:{querySelector:()=>null},render:()=>counters.renders++,
    api:async url=>({json:async()=>url==='/api/summary'?summary:url==='/api/accounts'?[]:{items:[],total:0}})
  });
  withTagHelpers(context);vm.runInContext(section('let loadSequence=','\nconst uiIcon'),context);
  return {context,counters,load:options=>context.load(options)};
}
test('unchanged background refresh keeps existing buttons in the DOM',async()=>{
  const h=loadHarness();await h.load();await h.load({background:true});assert.equal(h.counters.renders,1);
  h.context.summary.pending_emails=1;await h.load({background:true});assert.equal(h.counters.renders,2);
});
test('background responses cannot replace controls during a pointer press',async()=>{
  const h=loadHarness();await h.load();h.context.summary.pending_emails=1;
  let release;const gate=new Promise(resolve=>release=resolve),api=h.context.api;
  h.context.api=async url=>{await gate;return api(url)};
  const pending=h.load({background:true});vm.runInContext('pointerActive=true',h.context);release();await pending;
  assert.equal(h.counters.renders,1);
  vm.runInContext('pointerActive=false',h.context);await h.load({background:true});assert.equal(h.counters.renders,2);
});
function reprocessHarness(){
  const button={dataset:{reprocess:'1'},disabled:false,textContent:'',setAttribute(){},removeAttribute(){},closest:()=>false};
  const status={textContent:''},toasts=[];
  const context=vm.createContext({Map,Set,Number,console,button,currentStatus:status,
    state:{page:'emails'},mailReprocessBusy:new Set(),mailReprocessFeedback:new Map(),dialog:{open:false},form:{dataset:{}},
    document:{querySelectorAll:selector=>selector.includes('data-reprocess-status')?[context.currentStatus]:[button]},
    load:async()=>{},toast:message=>toasts.push(message)});
  withTagHelpers(context);vm.runInContext(section('function reprocessFeedback(', '\nasync function showEmail('),context);
  return {context,button,status,toasts,run:()=>context.reprocessMessage(button)};
}
test('a reopened email shows errors from the pending request and can retry',async()=>{
  const h=reprocessHarness();let reject;
  h.context.api=()=>new Promise((resolve,fail)=>reject=fail);
  const pending=h.run();assert.equal(h.button.disabled,true);
  const reopened={textContent:'正在处理'};h.context.currentStatus=reopened;
  reject(Error('该邮箱正在同步，请稍后重试'));await pending;
  assert.match(reopened.textContent,/正在同步/);assert.equal(h.button.disabled,false);assert.equal(h.context.mailReprocessBusy.size,0);
  assert.equal(h.toasts.length,1);
});
test('successful processing stays successful if only the list refresh fails',async()=>{
  const h=reprocessHarness();h.context.api=async()=>({json:async()=>({created:1,existing:0,errors:0,retry_failed:0,files_found:1})});
  h.context.load=async()=>{throw Error('连接中断')};await h.run();
  assert.match(h.status.textContent,/新增 1 张/);assert.match(h.status.textContent,/页面更新失败/);assert.equal(h.button.disabled,false);
});
test('repeated clicks submit only one request while processing',async()=>{
  const h=reprocessHarness();let resolve,calls=0;
  h.context.api=()=>{calls++;return new Promise(done=>resolve=done)};
  const first=h.run();await h.run();assert.equal(calls,1);
  resolve({json:async()=>({created:0,existing:1,errors:0,retry_failed:0,files_found:1})});await first;
  assert.match(h.status.textContent,/已存在 1 张/);assert.equal(h.button.disabled,false);
});
test('finishing mail recognition does not replace an open settings form',async()=>{
  const h=reprocessHarness();h.context.state.page='settings';
  h.context.api=async()=>({json:async()=>({existing:1,files_found:1})});
  h.context.load=async()=>assert.fail('Settings must preserve unfinished edits');
  await h.run();assert.equal(h.status.textContent,'已存在 1 张');
});
test('new mail filters keep server results and their pagination total',()=>{
  const context=vm.createContext({Map,Set,
    state:{account:'7',emailFilter:'deleted',accounts:[{id:7,name:'工作邮箱'}],emails:[{id:23,account_id:7,status:'发票已删除',invoice_count:0,recognized_count:0,failed_count:0,duplicate_count:0,sender:'测试发件人',subject:'保留邮件以重新识别',folder:'INBOX',account_name:'工作邮箱',received_at:'2026-11-03'}],emailTotal:51,emailPage:1},
    esc:value=>String(value??''),uiIcon:name=>`<svg data-icon="${name}"></svg>`,date:value=>value,
    header:()=>'',empty:message=>message,listPager:(total,page)=>`pager:${total}:${page}`,
    mailReprocessBusy:new Set(),mailReprocessFeedback:new Map()});
  withTagHelpers(context);vm.runInContext(section('function emailLabels(', '\nfunction failedPage('),context);
  const html=context.emailsPage();
  assert.match(html,/data-email="23"/);assert.match(html,/pager:51:1/);
  assert.match(html,/<option value="deleted" selected>发票已删除<\/option>/);
  assert.match(html,/<option value="has" >有发票<\/option>/);
});

function mergeHarness(){
  const submit={disabled:false,textContent:''},error={textContent:''},buttons=[submit],calls=[],messages=[];
  const invoice={id:1,sha256:'a'.repeat(64),original_name:'base.xml',buyer:'星辰公司',seller:'远航公司',amount_cents:1690,invoice_date:'2026-11-09',invoice_number:'12345678'};
  const context=vm.createContext({Number,console,pendingMerge:null,
    state:{invoices:[invoice,{...invoice,id:2,sha256:'b'.repeat(64),duplicate_of:1,original_name:'copy.xml'}],selected:new Set([2]),selectedRecords:new Map([[2,{}]])},
    form:{dataset:{},querySelector:selector=>selector==='.inline-error'?error:submit,querySelectorAll:()=>buttons},
    dialog:{close:()=>{context.pendingMerge=null}},pdfPages:new Map([[2,1]]),invoiceNoteEditors:new Map(),
    esc:String,cash:value=>'¥'+value/100,toast:message=>messages.push(message),load:async()=>{},
    openDialog:(title,body,label)=>{context.body=body;submit.textContent=label},
    api:async(url,options)=>{calls.push({url,payload:JSON.parse(options.body)})}
  });
  withTagHelpers(context);vm.runInContext(section('function showMergeDialog(', '\nfunction showUploadPreview('),context);
  return {context,submit,error,calls,messages};
}
test('merge captures both record identities and blocks double submission',async()=>{
  const h=mergeHarness();h.context.showMergeDialog(2);assert.equal(h.submit.disabled,false);
  h.context.state.invoices[0].sha256='c'.repeat(64);
  let release;h.context.api=async(url,options)=>{h.calls.push({url,payload:JSON.parse(options.body)});await new Promise(resolve=>release=resolve)};
  const pending=h.context.submitInvoiceMerge();await h.context.submitInvoiceMerge();
  assert.equal(h.calls.length,1);assert.equal(h.calls[0].url,'/api/invoices/2/merge');
  assert.equal(h.calls[0].payload.target_sha256,'a'.repeat(64));assert.equal(h.calls[0].payload.sha256,'b'.repeat(64));
  release();await pending;
  assert.equal(h.context.state.selected.has(2),false);assert.equal(h.context.pdfPages.has(2),false);
  assert.equal(h.submit.disabled,false);assert.match(h.messages[0],/已合并/);
});
test('merge shows conflicts and keeps the dialog usable after a failed request',async()=>{
  const h=mergeHarness();h.context.state.invoices[1].amount_cents=2190;h.context.showMergeDialog(2);
  assert.equal(h.submit.disabled,true);assert.match(h.context.body,/merge-conflict/);
  h.context.state.invoices[1].amount_cents=1690;
  h.context.state.invoices[0].buyer_tax_id='T'.repeat(18);h.context.state.invoices[1].buyer_tax_id='S'.repeat(18);h.context.showMergeDialog(2);
  assert.equal(h.submit.disabled,true);assert.match(h.context.body,/购买方税号/);
  h.context.state.invoices[1].buyer_tax_id='T'.repeat(18);h.context.showMergeDialog(2);
  h.context.api=async()=>{throw Error('发票已发生变化')};
  await assert.rejects(h.context.submitInvoiceMerge(),/发票已发生变化/);
  assert.equal(h.submit.disabled,false);assert.ok(h.context.pendingMerge);assert.equal(h.context.form.dataset.uploading,undefined);
});

test('mail retry separates redundant links from real processing failures',async()=>{
  const h=reprocessHarness();
  h.context.api=async()=>({json:async()=>({existing:1,files_found:1,skipped_links:1,errors:0})});
  await h.run();assert.equal(h.status.textContent,'已存在 1 张 · 跳过 1 个重复下载入口');
  h.context.api=async()=>({json:async()=>({existing:1,files_found:1,errors:1,error_reasons:['链接下载失败']})});
  await h.run();assert.equal(h.status.textContent,'已存在 1 张 · 1 项处理失败（链接下载失败）');
});

function tagEditorHarness(){
  const invoice={id:9,tags:[{id:1,name:'差旅'}],note:'保留备注'},calls=[];
  const context=vm.createContext({Set,Map,Number,JSON,invoice,loadSequence:0,
    state:{invoices:[invoice],selectedRecords:new Map([[9,{...invoice}]]),tags:[]},
    form:{querySelector:selector=>selector.startsWith('[data-invoice-tags=')?null:{focus(){}}},
    esc:String,uiIcon:()=>'',load:async()=>{},toast:()=>{},
    api:async(url,options)=>{calls.push({url,options});return {json:async()=>url==='/api/tags'?[{id:1,name:'差旅'},{id:2,name:'项目 <设计稿>'}]:{tags:[{id:2,name:'项目 <设计稿>'}]}}}});
  withTagHelpers(context);vm.runInContext('previewInvoiceRecord=invoice',context);
  return {context,invoice,calls,run:name=>context.handleInvoiceTags({hasAttribute:attr=>attr==='data-tag-'+name})};
}
test('invoice tag saves block duplicate writes and update records only after success',async()=>{
  const h=tagEditorHarness();await h.run('edit');
  vm.runInContext('invoiceTagEditor.ids=new Set([2])',h.context);
  let release,writes=0;
  h.context.api=async(url,options)=>{
    writes++;
    assert.deepEqual(JSON.parse(options.body),{tag_ids:[2],base_tag_ids:[1]});
    return new Promise(resolve=>release=()=>resolve({json:async()=>({tags:[{id:2,name:'项目 <设计稿>'}]})}));
  };
  const pending=h.run('save');await h.run('save');assert.equal(writes,1);assert.equal(h.invoice.tags[0].id,1);
  release();await pending;
  assert.equal(h.invoice.tags[0].id,2);assert.equal(h.context.state.selectedRecords.get(9).tags[0].id,2);
  assert.equal(h.invoice.note,'保留备注');assert.equal(h.context.loadSequence,1);
  assert.equal(vm.runInContext('invoiceTagEditor',h.context),null);
});
test('failed invoice tag saves retain the selected draft and cancel preserves saved associations',async()=>{
  const h=tagEditorHarness();await h.run('edit');vm.runInContext('invoiceTagEditor.ids.add(2)',h.context);
  h.context.api=async()=>{throw Error('连接中断')};await h.run('save');
  assert.equal(vm.runInContext('invoiceTagEditor.saving',h.context),false);
  assert.equal(vm.runInContext('invoiceTagEditor.error',h.context),'连接中断');
  assert.equal(vm.runInContext('invoiceTagEditor.ids.has(2)',h.context),true);
  assert.equal(h.invoice.tags.length,1);await h.run('cancel');assert.equal(h.invoice.tags.length,1);
});
test('tag deletion blocks repeat requests and restores the confirmation after failure',async()=>{
  const submit={disabled:false},close={disabled:false};let release,calls=0,closed=0;
  const context=vm.createContext({Number,state:{tagIds:[2,5],invoicePage:3},
    form:{dataset:{tagId:'2'},querySelector:()=>submit,querySelectorAll:()=>[submit,close]},
    dialog:{close:()=>closed++},load:async()=>{},toast:()=>{},
    api:()=>{calls++;return new Promise((resolve,reject)=>release={resolve,reject})}});
  withTagHelpers(context);
  const pending=context.submitTagDelete();await context.submitTagDelete();assert.equal(calls,1);assert.equal(close.disabled,true);
  release.reject(Error('连接中断'));await assert.rejects(pending,/连接中断/);
  assert.equal(submit.disabled,false);assert.equal(close.disabled,false);assert.deepEqual([...context.state.tagIds],[2,5]);assert.equal(closed,0);
  const retried=context.submitTagDelete();release.resolve({});await retried;
  assert.deepEqual([...context.state.tagIds],[5]);assert.equal(context.state.invoicePage,0);assert.equal(closed,1);
});

test('upload preview and results highlight duplicates inside excluded invoices',()=>{
  const cancelBtn={textContent:''},submitBtn={disabled:false,textContent:''};
  let renderedTitle='',renderedBody='';
  const context=vm.createContext({Set,Map,esc:String,cash:n=>'¥'+n/100,
    openDialog:(title,body)=>{renderedTitle=title;renderedBody=body},
    updateUploadSelection:()=>{},
    form:{dataset:{},querySelector:s=>s==='.dialog-actions button'?cancelBtn:submitBtn}});
  vm.runInContext(section('function uploadSummary(', '\nfunction showDeleteDialog('),context);
  vm.runInContext(section('function showUploadPreview(', '\nconst pdfPages='),context);
  context.showUploadPreview([
    {name:'copy.xml',duplicate:'excluded_file',matched_name:'old.xml',fields:{}},
    {name:'num.xml',duplicate:'excluded_invoice',matched_name:'old.xml',fields:{invoice_number:'123'}}
  ]);
  assert.equal(renderedTitle,'选择要导入的发票');
  assert.match(renderedBody,/已存在，位于已排除发票中：old\.xml/);
  assert.match(renderedBody,/发票号码与已排除发票相同，位于已排除发票中：old\.xml/);
  context.showUploadResults([
    {name:'copy.xml',created:false,recognition_status:'已排除',duplicate_excluded:true},
    {name:'num.xml',created:true,recognition_status:'识别失败',failure_reason:'发票号码与已有发票相同，请核对是否重复',duplicate_excluded:true}
  ]);
  assert.match(renderedBody,/位于已排除发票中/);
  assert.match(renderedBody,/涉及已排除发票 2 个/);
  assert.match(renderedBody,/重复发票位于已排除发票中/);
  assert.match(renderedBody,/data-go="failed"/);
});

test('group detail supports removing invoices in place and locks when reimbursed',async()=>{
  const cancelBtn={textContent:''},submitBtn={disabled:false},calls=[],statusEl={textContent:''},badgeEl={textContent:''};
  const selectAll={checked:false,indeterminate:false};
  const choices=[{checked:true,dataset:{groupDetailChoice:'11'}},{checked:true,dataset:{groupDetailChoice:'12'}}];
  const exportButtons=[{disabled:false},{disabled:false}];
  const menu={open:false,dataset:{}},toggle={attributes:{},setAttribute(k,v){this.attributes[k]=v}};
  const group={id:3,name:'11 月差旅',reimbursed:0,invoices:[
    {id:11,seller:'餐饮店',original_name:'a.pdf',invoice_date:'2026-11-01',amount_cents:1250},
    {id:12,seller:'打车行',original_name:'b.pdf',invoice_date:'2026-11-02',amount_cents:2300}
  ]};
  const context=vm.createContext({Number,Set,esc:String,cash:n=>'¥'+(n/100).toFixed(2),date:s=>s,uiIcon:()=>'',
    state:{groups:[group]},render:()=>calls.push('render'),toast:msg=>calls.push(['toast',msg]),
    form:{dataset:{},
      querySelector:s=>({
        '.dialog-actions button':cancelBtn,
        '.inline-error':{textContent:''},
        '#group-detail-select-all':selectAll,
        '.group-detail-selected-status':statusEl,
        '[data-group-detail-count]':badgeEl,
        '.group-detail-export-menu':menu,
        '#group-detail-export-toggle':toggle
      }[s]||submitBtn),
      querySelectorAll:s=>s==='[data-group-detail-choice]'?choices:s==='[data-group-export-scope="selected"]'?exportButtons:[cancelBtn]},
    openDialog:(title,body)=>{calls.push(['dialog',title,body])},
    api:async(url,options)=>{calls.push(['api',url,options.method]);return {json:async()=>({...group,invoices:group.invoices.filter(i=>i.id===12)})}}});
  vm.runInContext(section('let groupAddDraft=null', '\nfunction emailLabels('),context);
  context.openGroupDetail(3);
  const firstBody=calls.find(c=>c[0]==='dialog')[2];
  assert.match(firstBody,/data-group-add="3"/);assert.match(firstBody,/data-group-remove="11"/);
  assert.match(firstBody,/data-group-detail-choice="11"/);assert.match(firstBody,/data-group-export-scope="selected"/);
  assert.equal(selectAll.checked,true);assert.equal(badgeEl.textContent,'2');assert.equal(statusEl.textContent,'已选 2 张 · ¥35.50');
  context.setGroupDetailSelected(11,false);
  assert.equal(selectAll.checked,false);assert.equal(selectAll.indeterminate,true);
  assert.equal(badgeEl.textContent,'1');assert.equal(statusEl.textContent,'已选 1 张 · ¥23.00');
  context.setGroupDetailSelected(12,false);
  assert.equal(menu.dataset.empty,'true');assert.equal(toggle.attributes['aria-disabled'],'true');
  assert.equal(exportButtons[0].disabled,true);assert.equal(exportButtons[1].disabled,true);
  await context.removeInvoiceFromGroup({dataset:{groupId:'3',groupRemove:'11'},textContent:'移出'});
  assert.equal(context.state.groups[0].invoices.length,1);
  context.state.groups[0].reimbursed=1;
  context.openGroupDetail(3);
  const lockedDialog=calls.filter(c=>c[0]==='dialog').pop()[2];
  assert.doesNotMatch(lockedDialog,/data-group-add="3"/);assert.match(lockedDialog,/data-group-export-scope="selected"/);assert.match(lockedDialog,/已报销的报销组不能增删发票/);
  context.state.groups[0].invoices=[];
  context.api=async(url,options)=>{calls.push(['api',url,options.method]);return {json:async()=>({...group,invoices:[]})}};
  context.openGroupDetail(3);
  const emptyDialog=calls.filter(c=>c[0]==='dialog').pop()[2];
  assert.match(emptyDialog,/组内暂无发票/);assert.doesNotMatch(emptyDialog,/data-group-export-scope="selected"/);
});
test('group page renders batch export menu and empty group disabled state',()=>{
  const context=vm.createContext({esc:String,cash:n=>'¥'+(n/100).toFixed(2),date:s=>s,uiIcon:()=>'',header:()=>'',empty:()=>'',
    state:{groups:[
      {id:1,name:'有票组',created_at:'2026-11-01',reimbursed:0,invoices:[{id:5,amount_cents:100}]},
      {id:2,name:'空组',created_at:'2026-11-02',reimbursed:1,invoices:[]}
    ]}});
  vm.runInContext(section('function groupPage(', '\nlet groupAddDraft=null'),context);
  const html=context.groupPage();
  assert.match(html,/data-group-export="1" data-pdf-only="0"/);
  assert.match(html,/data-group-export="1" data-pdf-only="1"/);
  assert.match(html,/disabled>导出发票<\/button>/);
});
