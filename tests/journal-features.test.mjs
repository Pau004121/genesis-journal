import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {createHash,randomBytes} from 'node:crypto';
import {D1Database} from '../scripts/sqlite-d1.mjs';
import {handleApi} from '../worker/api.js';
import {replayTrades} from '../worker/domain.js';

const ORIGIN='https://journal-features-test.example';
async function fixture(t){
  const DB=new D1Database(':memory:');
  for(const name of (await readdir(new URL('../drizzle/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort())
    await DB.exec(await readFile(new URL('../drizzle/'+name,import.meta.url),'utf8'));
  t.after(()=>DB.close());const cookies={};
  for(const actor of ['alice','bob']){
    const token=randomBytes(32).toString('base64url'),now=Date.now(),id='feature-credential-'+actor;
    await DB.prepare(`INSERT INTO auth_credentials(id,owner_id,username,password_salt,password_hash,recovery_hash,auth_version,created_at,updated_at)
      VALUES(?,?,?,?,?,?,0,?,?)`).bind(id,'feature-owner-'+actor,'features-'+actor,Buffer.alloc(16,1).toString('base64url'),Buffer.alloc(32,2).toString('base64url'),'3'.repeat(64),now,now).run();
    await DB.prepare('INSERT INTO auth_sessions(token_hash,credential_id,auth_version,expires_at,created_at) VALUES(?,?,0,?,?)')
      .bind(createHash('sha256').update(token).digest('hex'),id,now+86400000,now).run();
    cookies[actor]='__Host-genesis_session='+token;
  }
  async function request(path,{user,payload,headers={}}={}){
    const h=new Headers(headers);if(user)h.set('cookie',cookies[user]);
    if(payload!==undefined){h.set('content-type','application/json');if(!h.has('origin'))h.set('origin',ORIGIN);}
    const response=await handleApi(new Request(ORIGIN+path,{method:payload===undefined?'GET':'POST',headers:h,
      body:payload===undefined?undefined:JSON.stringify(payload)}),{DB});
    assert.ok(response,'The fixture API route exists: '+path);
    const body=response.headers.get('content-type')?.includes('json')?await response.json():await response.text();
    return{status:response.status,body,response};
  }
  async function profile(user,extra={}){
    const r=await request('/api/profile',{user,payload:{handle:'features-'+user,display_name:'Feature '+user,starting_balance:100,is_public:true,...extra}});
    assert.equal(r.status,201,JSON.stringify(r.body));return r.body.profile;
  }
  async function detail(user,month='2026-11',viewer=user){
    const r=await request(`/api/profile?handle=features-${user}&month=${month}`,{user:viewer});assert.equal(r.status,200,JSON.stringify(r.body));return r.body;
  }
  async function trade(user,extra={}){
    const r=await request('/api/trades',{user,payload:{date:'2026-11-28',time:'12:00',symbol:'EURUSD',side:'long',actual_pnl:5.4,...extra}});
    assert.equal(r.status,201,JSON.stringify(r.body));return r.body.trade;
  }
  return {DB,request,profile,detail,trade};
}

test('new open position has no fabricated result/event, partial cash settles, and final close counts one parent',async t=>{
  const f=await fixture(t);await f.profile('alice');
  const open=await f.trade('alice',{actual_pnl:undefined,status:'open',remaining_percent:100});
  assert.equal(open.status,'open');assert.equal(open.outcome,null);assert.equal(open.has_realized_pnl,false);
  let d=await f.detail('alice');assert.equal(d.profile.balance,100);assert.equal(d.close_events.length,0);assert.equal(d.summary.total_trades,0);assert.equal(d.summary.breakeven,0);
  let update=await f.request('/api/trades/update',{user:'alice',payload:{trade_id:open.id,status:'partial',remaining_percent:40,
    partial_closes:[{date:'2026-11-28',time:'12:01',tp_hit:1,pnl:5.4}],revision:d.profile.revision}});
  assert.equal(update.status,200,JSON.stringify(update.body));d=await f.detail('alice');
  assert.equal(d.profile.balance,105.4);assert.equal(d.summary.net_profit,5.4);assert.equal(d.summary.total_trades,0);assert.equal(d.summary.wins,0);assert.equal(d.summary.breakeven,0);
  assert.equal(d.summary.partial_trades_count,1);assert.equal(d.close_events.length,1);
  update=await f.request('/api/trades/update',{user:'alice',payload:{trade_id:open.id,status:'closed',remaining_percent:0,
    partial_closes:[{date:'2026-11-28',time:'12:01',tp_hit:1,pnl:5.4},{date:'2026-11-29',time:'08:00',tp_hit:2,pnl:3.2}],revision:d.profile.revision}});
  assert.equal(update.status,200,JSON.stringify(update.body));d=await f.detail('alice');
  assert.equal(d.trades.length,1);assert.equal(d.trades[0].id,open.id);assert.equal(d.profile.balance,108.6);assert.equal(d.summary.total_trades,1);assert.equal(d.summary.wins,1);assert.equal(d.summary.win_rate,100);assert.equal(d.close_events.length,2);
});

test('invalid remaining percentages and invalid metadata reject without financial or revision changes',async t=>{
  const f=await fixture(t);await f.profile('alice');const before=await f.detail('alice');
  for(const extra of [{status:'open',remaining_percent:0},{status:'closed',remaining_percent:1},{status:'partial',remaining_percent:0},
    {status:'partial',remaining_percent:100},{status:'partial',remaining_percent:99.999},{status:'partial',remaining_percent:40,setup_tags:['x'.repeat(41)]},
    {setup_tags:Array.from({length:11},(_,i)=>'tag'+i)},{setup_tags:['bad\nline']},
    {review:{plan_followed:'always'}},{review:{lessons:'x'.repeat(2001)}}]){
    const r=await f.request('/api/trades',{user:'alice',payload:{date:'2026-11-28',time:'12:00',symbol:'EURUSD',side:'long',actual_pnl:1,...extra}});
    assert.equal(r.status,400,JSON.stringify({extra,body:r.body}));
  }
  assert.deepEqual(await f.detail('alice'),before);
});

test('setup labels dedupe while full/period/CSV public views omit all structured review data',async t=>{
  const f=await fixture(t);await f.profile('alice');
  const review={entry_reason:'PRIVATE_ENTRY_REASON',plan_followed:'partly',mistakes:'PRIVATE_MISTAKE',lessons:'PRIVATE_LESSON'};
  const parent=await f.trade('alice',{actual_pnl:undefined,setup_tags:[' Breakout ','breakout','Fib pullback'],review,notes:'PRIVATE_NOTES',
    partial_closes:[{date:'2026-11-30',time:'23:59',tp_hit:1,pnl:5.4},{date:'2026-12-01',time:'00:01',tp_hit:2,pnl:3.2}]});
  assert.deepEqual(parent.setup_tags,['Breakout','Fib pullback']);assert.deepEqual(parent.review,review);
  const own=await f.detail('alice');assert.deepEqual(own.trades[0].review,review);assert.deepEqual(own.period_trades[0].review,review);
  for(const month of ['2026-11','2026-12']){
    const publicRead=await f.detail('alice',month,null),csv=await f.request('/api/trades.csv?handle=features-alice&month='+month);
    assert.deepEqual(publicRead.trades[0].setup_tags,['Breakout','Fib pullback']);assert.equal(csv.status,200);
    assert.doesNotMatch(JSON.stringify(publicRead),/PRIVATE_|review_json|setup_tags_json|import_key/);
    assert.doesNotMatch(csv.body,/PRIVATE_|review_json|review_entry_reason/);
  }
  const d=await f.detail('alice');const edit=await f.request('/api/trades/update',{user:'alice',payload:{trade_id:parent.id,notes:'Edited',revision:d.profile.revision}});
  assert.equal(edit.status,200);assert.deepEqual(edit.body.trade.review,review);assert.deepEqual(edit.body.trade.setup_tags,['Breakout','Fib pullback']);
});

test('analytics group the selected portions by session/instrument/setup without counting unfinished wins',async t=>{
  const f=await fixture(t);await f.profile('alice');
  await f.trade('alice',{actual_pnl:10,session:'london',setup_tags:['Breakout'],time:'10:00'});
  await f.trade('alice',{actual_pnl:-4,symbol:'GBPUSD',session:'london',setup_tags:['Breakout','Pullback'],time:'11:00'});
  await f.trade('alice',{actual_pnl:2,status:'partial',remaining_percent:50,session:'asia',setup_tags:['Pullback'],time:'12:00'});
  const d=await f.detail('alice'),find=(group,key)=>d.analytics[group].find(row=>String(row.key??row.name??row.label).toLowerCase()===key.toLowerCase()),stats=row=>row.summary??row;
  assert.equal(stats(find('sessions','london')).net_profit,6);assert.equal(stats(find('sessions','london')).total_trades,2);
  assert.equal(stats(find('sessions','london')).win_rate,50);assert.equal(stats(find('sessions','asia')).net_profit,2);assert.equal(stats(find('sessions','asia')).total_trades,0);
  assert.equal(stats(find('instruments','EURUSD')).net_profit,12);assert.equal(stats(find('setups','Breakout')).net_profit,6);assert.equal(stats(find('setups','Pullback')).net_profit,-2);
  assert.equal(d.summary.net_profit,8);assert.equal(d.summary.closed_net_profit,6);assert.equal(d.summary.expectancy,3);
});

const CSV='Position ID,Date,Time,Symbol,Side,Net P&L,TP\np1,2026-11-30,23:59,EURUSD,long,5.40,TP1\np1,2026-12-01,00:01,EURUSD,long,3.20,TP2\np2,2026-11-29,11:00,GBPUSD,short,-2.25,SL';

test('import preview is read-only; commit is atomic, dated, deduplicated and scoped to the password owner',async t=>{
  const f=await fixture(t);await f.profile('alice');await f.profile('bob');const before=await f.detail('alice'),bob=await f.detail('bob');
  const preview=await f.request('/api/trades/import/preview',{user:'alice',payload:{csv:CSV}});assert.equal(preview.status,200,JSON.stringify(preview.body));
  assert.equal(preview.body.importable_count,2);assert.equal(preview.body.net_total,6.35);assert.equal(preview.body.can_import,true);assert.equal(preview.body.revision,before.profile.revision);
  assert.deepEqual(await f.detail('alice'),before);
  const forbidden=await f.request('/api/trades/import',{user:'alice',payload:{csv:CSV,confirmation:'IMPORT',revision:preview.body.revision,profile_id:bob.profile.id,owner_id:'feature-owner-bob'}});
  assert.equal(forbidden.status,404);assert.deepEqual(await f.detail('alice'),before);assert.deepEqual(await f.detail('bob'),bob);
  const commit=await f.request('/api/trades/import',{user:'alice',payload:{csv:CSV,confirmation:'IMPORT',revision:preview.body.revision,profile_id:before.profile.id,owner_id:'feature-owner-bob'}});
  assert.ok([200,201].includes(commit.status),JSON.stringify(commit.body));assert.equal(commit.body.imported,2);
  const nov=await f.detail('alice'),dec=await f.detail('alice','2026-12');assert.equal(nov.trades.length,2);assert.equal(nov.profile.balance,106.35);assert.equal(nov.summary.net_profit,3.15);assert.equal(dec.summary.net_profit,3.2);
  assert.deepEqual(await f.detail('bob'),bob);assert.doesNotMatch(JSON.stringify(nov),/import_key_seed|import_lines|"import_key"/);
  const repeated=await f.request('/api/trades/import/preview',{user:'alice',payload:{csv:CSV}});assert.equal(repeated.status,200);assert.equal(repeated.body.importable_count,0);assert.equal(repeated.body.duplicate_count,2);
  const revision=nov.profile.revision;const duplicateCommit=await f.request('/api/trades/import',{user:'alice',payload:{csv:CSV,confirmation:'IMPORT',revision}});
  assert.ok([200,201].includes(duplicateCommit.status),JSON.stringify(duplicateCommit.body));assert.equal(duplicateCommit.body.imported,0);assert.equal((await f.detail('alice')).profile.revision,revision);
});

test('import confirmation, authentication, fresh revision and complete validation are required',async t=>{
  const f=await fixture(t);await f.profile('alice');let d=await f.detail('alice');
  assert.equal((await f.request('/api/trades/import/preview',{payload:{csv:CSV}})).status,401);
  assert.equal((await f.request('/api/trades/import',{payload:{csv:CSV,confirmation:'IMPORT',revision:0}})).status,401);
  assert.equal((await f.request('/api/trades/import/preview',{user:'alice',headers:{origin:'https://evil.example'},payload:{csv:CSV}})).status,403);
  for(const extra of [{confirmation:'import',revision:d.profile.revision},{confirmation:'IMPORT'},{confirmation:'IMPORT',revision:-1}]){
    const r=await f.request('/api/trades/import',{user:'alice',payload:{csv:CSV,...extra}});assert.equal(r.status,400,JSON.stringify(r.body));
  }
  assert.deepEqual(await f.detail('alice'),d);
  const preview=await f.request('/api/trades/import/preview',{user:'alice',payload:{csv:CSV}});assert.equal(preview.status,200);
  await f.trade('alice');d=await f.detail('alice');const stale=await f.request('/api/trades/import',{user:'alice',payload:{csv:CSV,confirmation:'IMPORT',revision:preview.body.revision}});
  assert.equal(stale.status,409);assert.deepEqual(await f.detail('alice'),d);
  const invalid=CSV+'\np3,2026-02-30,12:00,EURUSD,long,99,TP1';
  const rejected=await f.request('/api/trades/import',{user:'alice',payload:{csv:invalid,confirmation:'IMPORT',revision:d.profile.revision}});assert.equal(rejected.status,400,JSON.stringify(rejected.body));assert.deepEqual(await f.detail('alice'),d);
});

test('same-number different-window imports remain distinct while changed existing groups do not overwrite',async t=>{
  const f=await fixture(t);await f.profile('alice');
  const csv=date=>`Trade #,Type,Date/Time,Net P&L USD\n1,Exit long,${date} 10:30,5.40`;
  for(const date of ['2026-11-01','2026-11-20']){
    const d=await f.detail('alice');const r=await f.request('/api/trades/import',{user:'alice',payload:{csv:csv(date),default_symbol:'EURUSD',confirmation:'IMPORT',revision:d.profile.revision}});assert.ok([200,201].includes(r.status),JSON.stringify(r.body));assert.equal(r.body.imported,1);
  }
  const d=await f.detail('alice');assert.equal(d.profile.balance,110.8);assert.equal(d.trades.length,2);
  const changed=await f.request('/api/trades/import/preview',{user:'alice',payload:{csv:csv('2026-11-01').replace('5.40','99'),default_symbol:'EURUSD'}});assert.equal(changed.status,200);assert.equal(changed.body.importable_count,0);assert.equal(changed.body.duplicate_count,1);assert.deepEqual(await f.detail('alice'),d);
});

test('failed import batch rolls back all rows, identities, and journal revision',async t=>{
  const f=await fixture(t);await f.profile('alice');const before=await f.detail('alice');
  await f.DB.exec("CREATE TRIGGER fail_second_import BEFORE INSERT ON trades WHEN NEW.symbol = 'GBPUSD' BEGIN SELECT RAISE(ABORT,'Synthetic import failure'); END;");
  const r=await f.request('/api/trades/import',{user:'alice',payload:{csv:CSV,confirmation:'IMPORT',revision:before.profile.revision}});assert.equal(r.status,500,JSON.stringify(r.body));assert.deepEqual(await f.detail('alice'),before);
  assert.equal((await f.DB.prepare('SELECT COUNT(*) AS count FROM trades').first()).count,0);
});

test('schema-only feature migration preserves old raw financials and closes legacy journal rows',async t=>{
  const DB=new D1Database(':memory:');t.after(()=>DB.close());
  const names=(await readdir(new URL('../drizzle/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort();
  for(const name of names.filter(name=>name<'0007'))await DB.exec(await readFile(new URL('../drizzle/'+name,import.meta.url),'utf8'));
  await DB.prepare("INSERT INTO profiles(id,owner_id,handle,display_name,starting_balance,risk_percent,created_at,updated_at)VALUES('p','owner','legacy','Legacy',1000,1,'2026-01-01','2026-01-01')").run();
  await DB.prepare(`INSERT INTO trades(id,profile_id,date,time,symbol,side,planned_rr,risk_percent,outcome,notes,created_at,updated_at)
    VALUES('old','p','2026-11-01','10:00','EURUSD','long',2,1,'win','preserved','2026-01-01','2026-01-01')`).run();
  const profile=await DB.prepare("SELECT * FROM profiles WHERE id='p'").first(),old=await DB.prepare('SELECT * FROM trades').first(),before=replayTrades(profile,[old]);
  for(const name of names.filter(name=>name>='0007'))await DB.exec(await readFile(new URL('../drizzle/'+name,import.meta.url),'utf8'));
  const row=await DB.prepare('SELECT * FROM trades').first(),after=replayTrades(profile,[row]);
  for(const [key,value]of Object.entries(old))assert.deepEqual(row[key],value,key);
  assert.equal(row.status,'closed');assert.equal(row.remaining_percent,0);assert.equal(row.has_realized_pnl,1);assert.equal(row.review_json,null);assert.equal(row.import_key,null);
  assert.equal(after.final_balance,before.final_balance);assert.equal(after.summary.net_profit,before.summary.net_profit);assert.equal(after.summary.total_trades,1);assert.equal(after.trades[0].r_multiple,before.trades[0].r_multiple);
});
