import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {createHash,randomBytes} from 'node:crypto';
import {D1Database} from '../scripts/sqlite-d1.mjs';
import {handleApi} from '../worker/api.js';

const ORIGIN='https://flows-test.example';
async function fixture(t){
  const DB=new D1Database(':memory:');
  for(const name of (await readdir(new URL('../drizzle/',import.meta.url))).filter(n=>n.endsWith('.sql')).sort())
    await DB.exec(await readFile(new URL('../drizzle/'+name,import.meta.url),'utf8'));
  t.after(()=>DB.close());const cookies={};
  for(const who of ['alice','bob']){
    const token=randomBytes(32).toString('base64url'),hash=createHash('sha256').update(token).digest('hex'),now=Date.now(),id='flow-credential-'+who;
    await DB.prepare(`INSERT INTO auth_credentials(id,owner_id,username,password_salt,password_hash,recovery_hash,auth_version,created_at,updated_at)
      VALUES(?,?,?,?,?,?,0,?,?)`).bind(id,'flow-owner-'+who,'flows-'+who,Buffer.alloc(16,1).toString('base64url'),Buffer.alloc(32,2).toString('base64url'),'3'.repeat(64),now,now).run();
    await DB.prepare('INSERT INTO auth_sessions(token_hash,credential_id,auth_version,expires_at,created_at) VALUES(?,?,0,?,?)').bind(hash,id,now+86400000,now).run();
    cookies[who]='__Host-genesis_session='+token;
  }
  async function request(path,{user,payload,headers={}}={}){
    const h=new Headers(headers);if(user)h.set('cookie',cookies[user]);if(payload!==undefined){if(!h.has('origin'))h.set('origin',ORIGIN);h.set('content-type','application/json');}
    const response=await handleApi(new Request(ORIGIN+path,{method:payload===undefined?'GET':'POST',headers:h,body:payload===undefined?undefined:JSON.stringify(payload)}),{DB});
    const body=response.headers.get('content-type')?.includes('json')?await response.json():await response.text();return{status:response.status,body,response};
  }
  async function profile(user,extra={}){const r=await request('/api/profile',{user,payload:{handle:'flows-'+user,display_name:'Flow '+user,starting_balance:100,is_public:true,...extra}});assert.equal(r.status,201,JSON.stringify(r.body));return r.body.profile;}
  async function detail(user,month='2026-11'){const r=await request(`/api/profile?handle=flows-${user}&month=${month}`,{user});assert.equal(r.status,200,JSON.stringify(r.body));return r.body;}
  async function cash(user,extra={}){const p=await detail(user);const r=await request('/api/cash-flows',{user,payload:{date:'2026-11-28',time:'11:00',type:'deposit',amount:50,notes:'Private funding fixture',revision:p.profile.revision,...extra}});assert.equal(r.status,201,JSON.stringify(r.body));return r.body.cash_flow;}
  return{DB,request,profile,detail,cash};
}

test('dated deposits and withdrawals update cash and later risk without becoming trading profit or drawdown',async t=>{
  const f=await fixture(t);await f.profile('alice');const deposit=await f.cash('alice');
  const trade=await f.request('/api/trades',{user:'alice',payload:{date:'2026-11-28',time:'12:00',symbol:'EURUSD',side:'long',risk_percent:1,planned_rr:2,outcome:'win'}});
  assert.equal(trade.status,201,JSON.stringify(trade.body));assert.equal(trade.body.trade.risk_amount,1.5);assert.equal(trade.body.trade.pnl,3);
  await f.cash('alice',{type:'withdrawal',amount:10,time:'13:00'});const d=await f.detail('alice');
  assert.equal(d.profile.balance,143);assert.equal(d.summary.net_profit,3);assert.equal(d.lifetime_summary.net_profit,3);assert.equal(d.summary.max_drawdown,0);
  assert.equal(d.daily.length,1);assert.equal(d.daily[0].pnl,3);assert.equal(d.daily[0].trades,1);
  assert.equal(d.cash_flows.length,2);assert.equal(d.cash_flows.find(x=>x.id===deposit.id).notes,'Private funding fixture');
  assert.equal(d.performance_equity.at(-1).value,103);assert.equal(d.equity.at(-1).value,143);
  assert.equal(d.close_events.length,1);assert.equal(d.cash_events.filter(x=>x.kind==='cash_flow').length,2);
});

test('editing and deleting an owned cash flow replays subsequent trade sizing and preserves other records',async t=>{
  const f=await fixture(t);await f.profile('alice');const row=await f.cash('alice');
  await f.request('/api/trades',{user:'alice',payload:{date:'2026-11-28',time:'12:00',side:'long',symbol:'EURUSD',risk_percent:1,planned_rr:2,outcome:'win'}});
  let d=await f.detail('alice');let r=await f.request('/api/cash-flows/update',{user:'alice',payload:{cash_flow_id:row.id,amount:100,notes:'Adjusted private note',revision:d.profile.revision}});
  assert.equal(r.status,200,JSON.stringify(r.body));d=await f.detail('alice');assert.equal(d.profile.balance,204);assert.equal(d.trades[0].pnl,4);
  r=await f.request('/api/cash-flows/update',{user:'alice',payload:{cash_flow_id:row.id,date:'2026-12-01',revision:d.profile.revision}});
  assert.equal(r.status,200,JSON.stringify(r.body));d=await f.detail('alice');assert.equal(d.trades[0].pnl,2);assert.equal(d.profile.balance,202);
  r=await f.request('/api/cash-flows/delete',{user:'alice',payload:{cash_flow_id:row.id,revision:d.profile.revision}});
  assert.equal(r.status,200,JSON.stringify(r.body));d=await f.detail('alice');assert.equal(d.profile.balance,102);assert.equal(d.cash_flows.length,0);assert.equal(d.trades.length,1);
});

test('cash-flow writes and exports require password identity, correct origin, and ownership',async t=>{
  const f=await fixture(t);await f.profile('alice');await f.profile('bob');const row=await f.cash('alice');
  const a=await f.detail('alice'),b=await f.detail('bob');
  assert.equal((await f.request('/api/cash-flows',{payload:{date:'2026-11-28',type:'deposit',amount:1,revision:0}})).status,401);
  assert.equal((await f.request('/api/cash-flows.csv')).status,401);
  assert.equal((await f.request('/api/cash-flows',{user:'alice',headers:{origin:'https://evil.example'},payload:{date:'2026-11-28',type:'deposit',amount:1,revision:a.profile.revision}})).status,403);
  for(const operation of ['update','delete'])assert.equal((await f.request('/api/cash-flows/'+operation,{user:'bob',payload:{cash_flow_id:row.id,profile_id:a.profile.id,amount:9,revision:b.profile.revision}})).status,404);
  assert.deepEqual(await f.detail('alice'),a);assert.deepEqual(await f.detail('bob'),b);
  const publicRead=await f.request('/api/profile?handle=flows-alice&month=2026-11');
  assert.equal(publicRead.status,200);assert.equal(JSON.stringify(publicRead.body).includes('Private funding fixture'),false);assert.equal((publicRead.body.cash_flows||[]).length,0);
  assert.equal(publicRead.body.cash_events.some(x=>x.cash_flow_id===row.id),false);
  assert.equal(publicRead.body.performance_equity.some(point=>String(point.date).includes('T11:00')),false);
  assert.equal(publicRead.body.equity.some(point=>String(point.date).includes('T11:00')),false);
});

test('cash amounts and timestamps validate before saving; stale revisions cannot overwrite new flows',async t=>{
  const f=await fixture(t);await f.profile('alice');const before=await f.detail('alice');
  const base={date:'2026-11-28',time:'11:00',type:'deposit',amount:1,revision:before.profile.revision};
  for(const change of [{amount:0},{amount:-1},{amount:true},{amount:''},{amount:'Infinity'},{amount:1e18},{date:'2026-02-30'},{time:'24:00'},{time:null},{type:'profit'},{notes:'x'.repeat(2001)},{revision:undefined},{revision:0.5}]){
    const r=await f.request('/api/cash-flows',{user:'alice',payload:{...base,...change}});assert.equal(r.status,400,JSON.stringify({change,body:r.body}));
  }
  assert.deepEqual(await f.detail('alice'),before);await f.cash('alice');
  assert.equal((await f.request('/api/cash-flows',{user:'alice',payload:base})).status,409);assert.equal((await f.detail('alice')).cash_flows.length,1);
});

test('same-revision concurrent cash-flow additions commit only once',async t=>{
  const f=await fixture(t);await f.profile('alice');const before=await f.detail('alice');
  const payload={date:'2026-11-28',time:'11:00',type:'deposit',amount:50,revision:before.profile.revision};
  const results=await Promise.all([f.request('/api/cash-flows',{user:'alice',payload}),f.request('/api/cash-flows',{user:'alice',payload})]);
  assert.deepEqual(results.map(r=>r.status).sort(),[201,409]);const after=await f.detail('alice');assert.equal(after.profile.balance,150);assert.equal(after.cash_flows.length,1);
});

test('cash-flow CSV is month-scoped, reconciles signed values, and protects private text from formulas',async t=>{
  const f=await fixture(t);await f.profile('alice');await f.profile('bob');await f.cash('alice',{notes:'=private formula'});
  await f.cash('alice',{date:'2026-12-01',type:'withdrawal',amount:12.34,notes:'Next month'});
  const csv=await f.request('/api/cash-flows.csv?month=2026-11',{user:'alice'});assert.equal(csv.status,200);assert.match(csv.body,/signed_amount/);assert.match(csv.body,/'=private formula/);assert.doesNotMatch(csv.body,/Next month/);
  const december=await f.request('/api/cash-flows.csv?month=2026-12',{user:'alice'});assert.match(december.body,/-12.34/);assert.match(december.body,/137.66/);
  const other=await f.request('/api/cash-flows.csv?handle=flows-alice&month=all',{user:'bob'});assert.equal(other.status,200);assert.doesNotMatch(other.body,/private formula|Next month/);
  assert.equal((await f.request('/api/cash-flows.csv?month=2026-13',{user:'alice'})).status,400);
});

test('failed atomic cash-flow save rolls back the profile revision and funding record',async t=>{
  const f=await fixture(t);await f.profile('alice');const before=await f.detail('alice');
  await f.DB.exec("CREATE TRIGGER fail_flow BEFORE INSERT ON cash_flows BEGIN SELECT RAISE(ABORT, 'Synthetic cash-flow failure'); END;");
  const r=await f.request('/api/cash-flows',{user:'alice',payload:{date:'2026-11-28',time:'12:00',type:'deposit',amount:50,revision:before.profile.revision}});
  assert.equal(r.status,500);assert.deepEqual(await f.detail('alice'),before);
});

test('journal reset clears funding together with trades while retaining the original starting balance',async t=>{
  const f=await fixture(t);await f.profile('alice');await f.profile('bob');await f.cash('alice');await f.cash('bob',{amount:25});
  const before=await f.detail('alice'),other=await f.detail('bob');
  const r=await f.request('/api/journal/reset',{user:'alice',payload:{confirmation:'RESET',revision:before.profile.revision}});assert.equal(r.status,200,JSON.stringify(r.body));
  const after=await f.detail('alice');assert.equal(after.profile.balance,100);assert.equal(after.cash_flows.length,0);assert.equal(after.profile.starting_balance,100);assert.deepEqual(await f.detail('bob'),other);
});

test('cash-flow edits cannot turn an existing simulated win into an unrecordable rounded-zero result',async t=>{
  const f=await fixture(t);await f.profile('alice');
  const added=await f.request('/api/trades',{user:'alice',payload:{date:'2026-11-28',time:'12:00',symbol:'EURUSD',side:'long',risk_percent:1,planned_rr:0.01,outcome:'win'}});
  assert.equal(added.status,201,JSON.stringify(added.body));assert.equal(added.body.trade.pnl,.01);
  const before=await f.detail('alice');
  const r=await f.request('/api/cash-flows',{user:'alice',payload:{date:'2026-11-28',time:'11:00',type:'withdrawal',amount:60,revision:before.profile.revision}});
  assert.equal(r.status,400,JSON.stringify(r.body));assert.deepEqual(await f.detail('alice'),before);
});
