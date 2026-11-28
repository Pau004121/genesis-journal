import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import vm from 'node:vm';
import {createMonthlyReport} from '../public/report.js';

// Run the actual vendored browser build, not a PDF mock.
const library={};vm.runInNewContext(await readFile(new URL('../public/vendor/jspdf.umd.min.js',import.meta.url),'utf8'),
  {exports:library,module:{exports:library},atob,btoa,TextEncoder,TextDecoder,Uint8Array,ArrayBuffer,console,Buffer});
const jsPDF=library.jsPDF;
const PNG=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABgAAAAMCAIAAAD3UuoiAAAAH0lEQVR4nGN8+/09AzUAE1VMYRg1iBgwGtiEweALIwDRXwLrtveGwQAAAABJRU5ErkJggg==','base64');
const base=()=>({selected_month:'2026-11',is_owner:true,profile:{handle:'test-account',display_name:'Demo account',account_type:'demo'},
  summary:{net_profit:3.15,total_trades:2,win_rate:50,profit_factor:2.4,max_drawdown:2.25,avg_r:null,r_trades_count:0,final_balance:153.15},
  period_cash_flow_summary:{deposits:50,withdrawals:0},daily:[{date:'2026-11-28',pnl:3.15,trades:2,closed_trades:2,wins:1,losses:1,breakeven:0}],
  performance_equity:[{date:'2026-11-01T00:00:00',value:100},{date:'2026-11-28T12:00:00',value:105.4},{date:'2026-11-28T13:00:00',value:103.15}],
  period_trades:[{id:'a',symbol:'EURUSD',side:'long',status:'closed',exit_time:'2026-11-28T12:00:00',pnl:5.4,lifetime_pnl:8.6,r_multiple:null,planned_rr:null,tp_hits:[1],images:[]},
    {id:'b',symbol:'GBPUSD',side:'short',status:'closed',exit_time:'2026-11-28T13:00:00',pnl:-2.25,r_multiple:null,planned_rr:2,tp_hits:[0],images:[]}]});
const output=bytes=>Buffer.from(bytes).toString('latin1');
const pageCount=text=>(text.match(/\/Type \/Page\b/g)||[]).length;

test('monthly PDF is actual PDF with financial separation, calendar, ledger and unknown R',async()=>{
  const input=base(),before=structuredClone(input),bytes=await createMonthlyReport(input,'2026-11',{jsPDF}),text=output(bytes);
  assert.equal(text.slice(0,8),'%PDF-1.3');assert.ok(text.endsWith('%%EOF'));assert.ok(pageCount(text)>=2);
  for(const phrase of ['November 2026','Demo account','REALIZED NET P&L','Daily realized closes','Selected-month trade ledger','EURUSD','GBPUSD','Period funding: deposits','N/A','Full +$8.60'])assert.ok(text.includes(phrase),phrase);
  assert.ok(text.includes('+$3.15'));assert.ok(text.includes('$153.15'));assert.doesNotMatch(text,/0\.00R|NaN|undefined|\[object Object\]/);assert.deepEqual(input,before);
});

test('long names, non-Latin fallback, large ledgers, and repeating headers paginate correctly',async()=>{
  const detail=base();detail.profile.display_name='Long portfolio name '.repeat(4)+'東京';
  detail.period_trades=Array.from({length:120},(_,i)=>({...detail.period_trades[0],id:'x'+i,symbol:'TEST'+i,tp_hits:Array.from({length:12},(_,j)=>j+1)}));
  const bytes=await createMonthlyReport(detail,'2026-11',{jsPDF}),text=output(bytes);
  assert.ok(pageCount(text)>=6);assert.ok(text.includes('TEST0'));assert.ok(text.includes('TEST119'));assert.ok((text.match(/Trade ledger - continued/g)||[]).length>=3);
  assert.ok(text.includes('unsupported characters'));assert.doesNotMatch(text,/\[object Object\]|NaN/);
});

test('empty months, exact selected-trade scope, and report-month mismatches are safe',async()=>{
  const empty=base();empty.period_trades=[];empty.daily=[];empty.performance_equity=[];const text=output(await createMonthlyReport(empty,'2026-11',{jsPDF}));
  assert.ok(text.includes('No closes recorded in this month.'));assert.ok(text.includes('No selected-month trades to list.'));
  const selected=output(await createMonthlyReport(base(),'2026-11',{jsPDF,selectedTradeIds:['a']}));assert.ok(selected.includes('EURUSD'));assert.ok(!selected.includes('GBPUSD'));assert.ok(selected.includes('1 parent trades'));
  await assert.rejects(createMonthlyReport(base(),'2026-12',{jsPDF}),/month changed/);
  await assert.rejects(createMonthlyReport(base(),'2026-11',{jsPDF:null}),/library did not load/);
});

test('selected screenshots embed locally with captions and point labels; failures do not erase the report',async()=>{
  const detail=base();detail.period_trades[0].images=[{id:'image-1',url:'/api/images/image-1',caption:'Entry setup caption',stage:'before',annotations:[{x:.5,y:.5,text:'Entry point'}]}];
  const calls=[],fetch=async(url,options)=>{calls.push({url,options});return new Response(PNG,{headers:{'content-type':'image/png'}});};
  const bytes=await createMonthlyReport(detail,'2026-11',{jsPDF,includeScreenshots:true,fetch}),text=output(bytes);
  assert.ok(text.includes('/Subtype /Image'));assert.ok(text.includes('Entry setup caption'));assert.ok(text.includes('Entry point'));assert.equal(calls.length,1);assert.equal(calls[0].options.credentials,'same-origin');assert.equal(calls[0].options.redirect,'error');
  detail.period_trades[0].images.push({id:'private',url:'/api/images/private',caption:'Missing private screenshot',annotations:[]});
  const warnings=[],broken=output(await createMonthlyReport(detail,'2026-11',{jsPDF,includeScreenshots:true,fetch:async()=>new Response('Not found',{status:404}),onWarning:message=>warnings.push(message)}));
  assert.ok(broken.includes('Image unavailable'));assert.ok(broken.includes('Selected-month trade ledger'));assert.equal(warnings.length,2);
});

test('external screenshot URLs are never fetched and selection cap bounds requests',async()=>{
  const detail=base();detail.period_trades[0].images=[{url:'https://external.example/private.png',caption:'External'}];let calls=0;
  await createMonthlyReport(detail,'2026-11',{jsPDF,includeScreenshots:true,fetch:async()=>{calls++;return new Response(PNG,{headers:{'content-type':'image/png'}});}});assert.equal(calls,0);
  detail.period_trades[0].images=Array.from({length:13},(_,i)=>({url:'/api/images/image-'+i,caption:'Chart '+i}));const warnings=[];
  const bytes=await createMonthlyReport(detail,'2026-11',{jsPDF,includeScreenshots:true,onWarning:message=>warnings.push(message),fetch:async()=>{calls++;return new Response(PNG,{headers:{'content-type':'image/png'}});}});
  assert.equal(calls,12);assert.ok(warnings.some(message=>message.includes('first 12')));assert.ok(pageCount(output(bytes))>=14);
});

test('generated fixture can be independently rendered for visual QA',async()=>{
  const detail=base();detail.profile.display_name='Genesis Monthly Review';detail.period_trades[0].images=[{url:'/api/images/image-1',caption:'Selected chart - entry and TP markers',stage:'tp',annotations:[{x:.25,y:.5,text:'Entry'},{x:.75,y:.3,text:'TP1 partial close'}]}];
  const bytes=await createMonthlyReport(detail,'2026-11',{jsPDF,includeScreenshots:true,fetch:async()=>new Response(PNG,{headers:{'content-type':'image/png'}})});
  await mkdir(new URL('../.local/report-qa/',import.meta.url),{recursive:true});await writeFile(new URL('../.local/report-qa/monthly-report.pdf',import.meta.url),bytes);
  assert.ok(bytes.length>5000);
});
