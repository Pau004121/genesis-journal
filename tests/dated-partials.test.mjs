import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir,mkdir,unlink} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {replayTrades,normalizePartialCloses} from '../worker/domain.js';
import {handleApi} from '../worker/api.js';
import {D1Database} from '../scripts/sqlite-d1.mjs';

const parent=(id,extra={})=>({id,date:'2026-01-15',time:'12:00',symbol:'EURUSD',side:'long',planned_rr:1,
  actual_planned_rr_input:null,created_at:`2026-02-01T00:00:0${id==='a'?0:1}.000Z`,...extra});

test('old undated partials remain one atomic settlement without invented drawdown',()=>{
  const undated=[{tp_hit:1,pnl:10},{tp_hit:2,pnl:-5}];
  assert.deepEqual(normalizePartialCloses(undated),undated);
  const legacy=parent('b',{risk_percent:1,planned_rr:2,outcome:'win'});
  const r=replayTrades({starting_balance:1000},[legacy,parent('a',{partial_closes:undated})]);
  const equivalent=replayTrades({starting_balance:1000},[legacy,parent('a',{actual_pnl_input:5})]);
  assert.equal(r.close_events.length,2);assert.equal(r.close_events[0].pnl,5);
  assert.deepEqual(r.close_events[0].partial_indices,[0,1]);assert.equal(r.close_events[0].close_count,2);
  assert.equal(r.summary.max_drawdown,0);assert.equal(r.final_balance,1025.1);
  assert.deepEqual(r.equity.map(p=>p.value),equivalent.equity.map(p=>p.value));
  assert.equal(r.trades.find(t=>t.id==='b').risk_amount,10.05);
});

test('legacy percentage risk uses cash realized before its event, interleaving another parent closes',()=>{
  const a=parent('a',{date:'2026-11-01',time:'09:00',partial_closes:[
    {tp_hit:1,pnl:100,date:'2026-11-01',time:'09:00'},
    {tp_hit:2,pnl:200,date:'2026-11-03',time:'09:00'},
  ]});
  const b=parent('b',{date:'2026-11-02',time:'09:00',risk_percent:1,planned_rr:2,outcome:'win'});
  const r=replayTrades({starting_balance:1000},[b,a]);
  assert.deepEqual(r.close_events.map(e=>[e.trade_id,e.pnl,e.balance_after]),[['a',100,1100],['b',22,1122],['a',200,1322]]);
  assert.equal(r.trades.find(t=>t.id==='b').risk_amount,11);assert.equal(r.final_balance,1322);
  assert.equal(r.summary.total_trades,2);assert.equal(r.trades.find(t=>t.id==='a').pnl,300);
  assert.equal(r.trades.find(t=>t.id==='a').first_close_time,'2026-11-01T09:00:00');
  assert.equal(r.trades.find(t=>t.id==='a').last_close_time,'2026-11-03T09:00:00');
});

test('distinct close clocks preserve event drawdown even when the parent nets to breakeven',()=>{
  const r=replayTrades({starting_balance:100},[parent('a',{partial_closes:[
    {tp_hit:1,pnl:100,date:'2026-01-15',time:'10:00'},
    {tp_hit:0,pnl:-100,date:'2026-01-15',time:'11:00'},
  ]})]);
  assert.equal(r.close_events.length,2);assert.deepEqual(r.close_events.map(e=>e.balance_after),[200,100]);
  assert.equal(r.summary.total_trades,1);assert.equal(r.summary.breakeven,1);assert.equal(r.summary.net_profit,0);
  assert.equal(r.summary.max_drawdown,100);assert.equal(r.summary.max_drawdown_pct,50);
});

test('same-parent same resolved clock groups rows, and zero results retain their close dates',()=>{
  const r=replayTrades({starting_balance:100},[parent('a',{partial_closes:[
    {tp_hit:1,pnl:3,date:'2026-01-31',time:'23:59'},
    {tp_hit:2,pnl:-3,date:'2026-01-31',time:'23:59'},
    {tp_hit:3,pnl:0,date:'2026-02-01',time:'00:01'},
  ]})]);
  assert.equal(r.close_events.length,2);assert.deepEqual(r.close_events.map(e=>e.pnl),[0,0]);
  assert.deepEqual(r.close_events.map(e=>e.date),['2026-01-31','2026-02-01']);
  assert.deepEqual(r.close_events[0].partial_indices,[0,1]);assert.deepEqual(r.close_events[1].partial_indices,[2]);
  assert.equal(r.summary.max_drawdown,0);assert.equal(r.summary.total_trades,1);
});

test('each omitted row date/time component inherits the parent, explicit invalid components reject',()=>{
  const r=replayTrades({starting_balance:100},[parent('a',{date:'2026-01-15',time:'12:30',partial_closes:[
    {tp_hit:1,pnl:1,time:'09:00'},{tp_hit:2,pnl:2,date:'2026-01-16'},
  ]})]);
  assert.deepEqual(r.close_events.map(e=>e.exit_time),['2026-01-15T09:00:00','2026-01-16T12:30:00']);
  for(const extra of [{date:null},{time:null},{date:''},{time:''},{date:'2026-02-30'},{time:'24:00'},{time:'12:61'}])
    assert.throws(()=>normalizePartialCloses([{tp_hit:1,pnl:1,...extra}]),/date|time|clock|calendar/i);
});

async function apiFixture(t){
  const directory=new URL('../.local/',import.meta.url);await mkdir(directory,{recursive:true});
  const filename=fileURLToPath(new URL(`dated-partials-test-${randomUUID()}.db`,directory));
  let db=new D1Database(filename);
  for(const file of(await readdir(new URL('../drizzle/',import.meta.url))).filter(f=>f.endsWith('.sql')).sort())
    await db.exec(await readFile(new URL('../drizzle/'+file,import.meta.url),'utf8'));
  t.after(async()=>{db.close();await unlink(filename);});
  const token=randomBytes(32).toString('base64url'),hash=createHash('sha256').update(token).digest('hex'),now=Date.now();
  await db.prepare(`INSERT INTO auth_credentials(id,owner_id,username,password_salt,password_hash,recovery_hash,auth_version,created_at,updated_at)
    VALUES(?,?,?,?,?,?,0,?,?)`).bind('dated-c','dated-owner','dated-user',Buffer.alloc(16,1).toString('base64url'),
    Buffer.alloc(32,2).toString('base64url'),'3'.repeat(64),now,now).run();
  await db.prepare('INSERT INTO auth_sessions(token_hash,credential_id,auth_version,expires_at,created_at) VALUES(?,?,0,?,?)')
    .bind(hash,'dated-c',now+86400000,now).run();
  async function request(path,payload,{owner=true}={}){
    const headers={'content-type':'application/json',origin:'https://dated.test'};
    if(owner)headers.cookie='__Host-genesis_session='+token;
    const response=await handleApi(new Request('https://dated.test'+path,{method:payload===undefined?'GET':'POST',headers,
      ...(payload===undefined?{}:{body:JSON.stringify(payload)})}),{DB:db});
    return {status:response.status,body:await response.json()};
  }
  async function detail(month,owner=true){const r=await request(`/api/profile?handle=dated-user&month=${month}`,undefined,{owner});assert.equal(r.status,200,JSON.stringify(r.body));return r.body;}
  await request('/api/profile',{handle:'dated-user',display_name:'Dated journal',starting_balance:100,is_public:true});
  return {request,detail,restart(){db.close();db=new D1Database(filename);}};
}

test('cross-month API groups each parent once per month, scopes TP allocations, hides notes and survives restart',async t=>{
  const f=await apiFixture(t);
  const made=await f.request('/api/trades',{date:'2025-12-01',time:'12:00',symbol:'EURUSD',side:'long',
    notes:'PRIVATE DATED NOTE',planned_rr:null,partial_closes:[
      {tp_hit:1,pnl:5.4,date:'2026-01-31',time:'23:59'},
      {tp_hit:2,pnl:3.2,date:'2026-02-01',time:'00:01'},
    ]});
  assert.equal(made.status,201,JSON.stringify(made.body));
  const jan=await f.detail('2026-01'),feb=await f.detail('2026-02');
  assert.equal(jan.trades.length,1);assert.equal(jan.trades[0].pnl,8.6);assert.equal(jan.lifetime_summary.total_trades,1);
  assert.equal(jan.period_trades.length,1);assert.equal(jan.period_trades[0].pnl,5.4);assert.equal(jan.period_trades[0].period_pnl,5.4);
  assert.equal(jan.period_trades[0].lifetime_pnl,8.6);assert.deepEqual(jan.period_trades[0].tp_hits,[1]);
  assert.equal(jan.period_trades[0].partial_closes.length,1);assert.equal(jan.period_trades[0].notes,'PRIVATE DATED NOTE');
  assert.equal(jan.summary.total_trades,1);assert.equal(jan.summary.net_profit,5.4);assert.equal(jan.summary.total_r,null);
  assert.deepEqual(jan.summary.tp_hit_counts,{'1':1});assert.deepEqual(jan.summary.tp_partial_pnl,{'1':5.4});
  assert.deepEqual(jan.daily.map(d=>[d.date,d.pnl,d.trades]),[['2026-01-31',5.4,1]]);
  assert.equal(jan.daily[0].r_multiple,null);assert.deepEqual(jan.equity.map(p=>p.value),[100,105.4]);
  assert.deepEqual(jan.months,['2026-01','2026-02']);
  assert.equal(feb.summary.total_trades,1);assert.equal(feb.summary.net_profit,3.2);assert.deepEqual(feb.period_trades[0].tp_hits,[2]);
  assert.deepEqual(feb.summary.tp_partial_pnl,{'2':3.2});assert.deepEqual(feb.equity.map(p=>p.value),[105.4,108.6]);
  const anonymous=await f.detail('2026-01',false);assert.ok(!JSON.stringify(anonymous).includes('PRIVATE DATED NOTE'));
  assert.ok(!/"(?:owner_id|profile_id|partial_closes_json)"/.test(JSON.stringify(anonymous)));
  f.restart();assert.deepEqual(await f.detail('2026-02'),feb);
  await f.request('/api/profile',{is_public:false});
  assert.equal((await f.request('/api/profile?handle=dated-user&month=2026-01',undefined,{owner:false})).status,404);
  assert.equal((await f.detail('2026-01')).period_trades[0].pnl,5.4);
});

test('daily and monthly trade counts use a parent once while drawdown follows its dated events',async t=>{
  const f=await apiFixture(t);
  const made=await f.request('/api/trades',{date:'2026-01-01',time:'12:00',symbol:'EURUSD',side:'long',partial_closes:[
    {tp_hit:1,pnl:2,date:'2026-01-31',time:'10:00'},
    {tp_hit:2,pnl:-1,date:'2026-01-31',time:'11:00'},
    {tp_hit:3,pnl:0,date:'2026-02-01',time:'00:00'},
  ]});assert.equal(made.status,201,JSON.stringify(made.body));
  const jan=await f.detail('2026-01'),feb=await f.detail('2026-02');
  assert.equal(jan.summary.total_trades,1);assert.equal(jan.summary.wins,1);assert.equal(jan.summary.losses,0);
  assert.equal(jan.summary.net_profit,1);assert.equal(jan.summary.max_drawdown,1);
  assert.deepEqual(jan.equity.map(p=>p.value),[100,102,101]);
  assert.deepEqual(jan.daily.map(d=>[d.date,d.pnl,d.trades,d.wins,d.losses]),[['2026-01-31',1,1,1,0]]);
  assert.equal(feb.summary.total_trades,1);assert.equal(feb.summary.breakeven,1);assert.equal(feb.summary.net_profit,0);
  assert.equal(feb.daily[0].date,'2026-02-01');assert.equal(feb.daily[0].trades,1);
  assert.deepEqual(feb.summary.tp_hit_counts,{'3':1});assert.equal(feb.lifetime_summary.total_trades,1);
});

test('monthly outcomes and TP tags describe that months portion while lifetime counts the whole parent once',async t=>{
  const f=await apiFixture(t);
  const made=await f.request('/api/trades',{date:'2026-01-01',time:'12:00',symbol:'EURUSD',side:'long',partial_closes:[
    {tp_hit:1,pnl:5,date:'2026-01-31',time:'23:00'},
    {tp_hit:0,pnl:-5,date:'2026-02-01',time:'01:00'},
  ]});assert.equal(made.status,201,JSON.stringify(made.body));
  const jan=await f.detail('2026-01'),feb=await f.detail('2026-02');
  assert.equal(jan.summary.total_trades,1);assert.equal(jan.summary.wins,1);assert.equal(jan.summary.net_profit,5);
  assert.equal(feb.summary.total_trades,1);assert.equal(feb.summary.losses,1);assert.equal(feb.summary.net_profit,-5);
  assert.equal(jan.lifetime_summary.total_trades,1);assert.equal(jan.lifetime_summary.breakeven,1);assert.equal(jan.lifetime_summary.net_profit,0);
  assert.deepEqual(jan.lifetime_summary.tp_hit_counts,{'1':1});assert.deepEqual(jan.summary.tp_hit_counts,{'1':1});
  assert.deepEqual(feb.summary.tp_hit_counts,{'0':1});assert.deepEqual(feb.summary.tp_partial_pnl,{'0':-5});
  assert.equal(jan.period_trades[0].lifetime_pnl,0);assert.equal(feb.period_trades[0].lifetime_pnl,0);
});
