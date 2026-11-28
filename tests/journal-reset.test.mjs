import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import {createHash, randomBytes} from 'node:crypto';
import {D1Database} from '../scripts/sqlite-d1.mjs';
import {handleApi} from '../worker/api.js';

const ORIGIN='https://reset-test.example';
const PNG=new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==','base64'));

class Bucket {
  objects=new Map();
  deleted=[];
  async put(key,data){this.objects.set(key,new Uint8Array(data).slice());}
  async get(key){const bytes=this.objects.get(key);return bytes?{body:bytes.slice()}:null;}
  async delete(keys){
    if(this.failDelete)throw new Error('Synthetic private-object cleanup failure');
    for(const key of Array.isArray(keys)?keys:[keys]){this.deleted.push(key);this.objects.delete(key);}
  }
}

async function fixture(t){
  const DB=new D1Database(':memory:');
  const directory=new URL('../drizzle/',import.meta.url);
  for(const filename of (await readdir(directory)).filter(name=>name.endsWith('.sql')).sort())
    await DB.exec(await readFile(new URL(filename,directory),'utf8'));
  t.after(()=>DB.close());
  const BUCKET=new Bucket(),cookies={};
  // Test-only opaque sessions exercise real ownership checks without running a
  // password KDF. These records exist only in the disposable in-memory DB.
  for(const actor of ['alice','bob']){
    const token=randomBytes(32).toString('base64url'),hash=createHash('sha256').update(token).digest('hex'),now=Date.now();
    const id=`reset-credential-${actor}`;
    await DB.prepare(`INSERT INTO auth_credentials
      (id,owner_id,username,password_salt,password_hash,recovery_hash,auth_version,created_at,updated_at)
      VALUES(?,?,?,?,?,?,0,?,?)`).bind(id,`reset-owner-${actor}`,`reset-${actor}`,Buffer.alloc(16,1).toString('base64url'),
      Buffer.alloc(32,2).toString('base64url'),'3'.repeat(64),now,now).run();
    await DB.prepare(`INSERT INTO auth_sessions(token_hash,credential_id,auth_version,expires_at,created_at)
      VALUES(?,?,0,?,?)`).bind(hash,id,now+86400000,now).run();
    cookies[actor]=`__Host-genesis_session=${token}`;
  }
  async function request(path,{user,payload,headers={},method,form}={}){
    const verb=method??(payload!==undefined||form?'POST':'GET'),h=new Headers(headers);
    if(user)h.set('cookie',cookies[user]);
    if(verb==='POST'){
      if(!h.has('origin'))h.set('origin',ORIGIN);
      if(!form&&!h.has('content-type'))h.set('content-type','application/json');
    }
    const response=await handleApi(new Request(ORIGIN+path,{method:verb,headers:h,
      ...(form?{body:form}:payload===undefined?{}:{body:JSON.stringify(payload)})}),{DB,BUCKET});
    const body=response.headers.get('content-type')?.includes('application/json')?await response.json():await response.text();
    return {status:response.status,body,response};
  }
  async function profile(user,extra={}){
    const r=await request('/api/profile',{user,payload:{handle:`reset-${user}`,display_name:`${user} journal`,bio:`${user} profile stays`,
      starting_balance:100,is_public:false,...extra}});
    assert.equal(r.status,201,JSON.stringify(r.body));return r.body.profile;
  }
  async function trade(user,extra={}){
    const r=await request('/api/trades',{user,payload:{date:'2026-11-28',time:'12:00',symbol:'EURUSD',side:'long',
      actual_pnl:5.4,tp_hit:1,fib_target:'1.618',planned_rr:null,notes:'Synthetic reset fixture',...extra}});
    assert.equal(r.status,201,JSON.stringify(r.body));return r.body.trade;
  }
  async function detail(user){
    const r=await request(`/api/profile?handle=reset-${user}&month=2026-11`,{user});
    assert.equal(r.status,200,JSON.stringify(r.body));return r.body;
  }
  async function image(user,tradeId,isPublic=false){
    const form=new FormData();form.set('trade_id',tradeId);form.set('file',new File([PNG],'fixture.png',{type:'image/png'}));
    form.set('is_public',String(isPublic));
    const r=await request('/api/images',{user,form});assert.equal(r.status,201,JSON.stringify(r.body));return r.body.image;
  }
  return {DB,BUCKET,request,profile,trade,detail,image};
}

test('journal reset deletes only the authenticated owner history/images and preserves profile/login',async t=>{
  const f=await fixture(t);
  await f.profile('alice',{is_public:true});await f.profile('bob',{starting_balance:500});
  const a=await f.trade('alice');
  // Include a pre-actual-P&L cash-risk row: reset must clear every mode.
  await f.trade('alice',{actual_pnl:undefined,risk_amount:10,planned_rr:2,outcome:'loss',time:'13:00'});
  await f.trade('bob',{actual_pnl:-2.25});
  const ownImage=await f.image('alice',a.id,true);await f.image('alice',a.id,false);
  const b=(await f.detail('bob')).trades[0];await f.image('bob',b.id);
  const before=await f.detail('alice'),foreignBefore=await f.detail('bob');
  const ownKeys=(await f.DB.prepare('SELECT object_key FROM trade_images WHERE profile_id=?').bind(before.profile.id).all()).results.map(x=>x.object_key);
  const foreignKeys=(await f.DB.prepare('SELECT object_key FROM trade_images WHERE profile_id=?').bind(foreignBefore.profile.id).all()).results.map(x=>x.object_key);
  const forbidden=await f.request('/api/journal/reset',{user:'alice',payload:{confirmation:'RESET',revision:before.profile.revision,
    profile_id:foreignBefore.profile.id,owner_id:'reset-owner-bob'}});
  assert.equal(forbidden.status,404);assert.deepEqual(await f.detail('alice'),before);assert.deepEqual(await f.detail('bob'),foreignBefore);
  const reset=await f.request('/api/journal/reset',{user:'alice',payload:{confirmation:'RESET',revision:before.profile.revision,
    profile_id:before.profile.id,owner_id:'reset-owner-bob'}});
  assert.equal(reset.status,200,JSON.stringify(reset.body));
  const after=await f.detail('alice'),foreignAfter=await f.detail('bob');
  for(const key of ['id','handle','display_name','bio','starting_balance','is_public'])assert.equal(after.profile[key],before.profile[key],key);
  assert.equal(after.profile.revision,before.profile.revision+1);assert.ok(after.profile.updated_at>=before.profile.updated_at);
  assert.equal(after.profile.balance,100);assert.equal(after.summary.total_trades,0);assert.equal(after.summary.net_profit,0);
  assert.deepEqual(after.trades,[]);assert.deepEqual(after.daily,[]);assert.deepEqual(after.equity,[{date:'2026-11-01T00:00:00',value:100}]);
  assert.deepEqual(foreignAfter,foreignBefore);
  assert.equal((await f.DB.prepare('SELECT COUNT(*) AS n FROM trades WHERE profile_id=?').bind(before.profile.id).first()).n,0);
  assert.equal((await f.DB.prepare('SELECT COUNT(*) AS n FROM trade_images WHERE profile_id=?').bind(before.profile.id).first()).n,0);
  assert.deepEqual([...f.BUCKET.deleted].sort(),ownKeys.sort());
  assert.ok(foreignKeys.every(key=>f.BUCKET.objects.has(key)));assert.equal(f.BUCKET.objects.size,foreignKeys.length);
  assert.equal((await f.request(ownImage.url,{user:'alice'})).status,404);
  const session=await f.request('/api/session',{user:'alice'});assert.equal(session.body.user.username,'reset-alice');assert.equal(session.body.profile.id,before.profile.id);
  assert.equal((await f.DB.prepare('SELECT COUNT(*) AS n FROM auth_credentials WHERE owner_id=?').bind('reset-owner-alice').first()).n,1);
  assert.equal((await f.DB.prepare('SELECT COUNT(*) AS n FROM auth_sessions WHERE credential_id=?').bind('reset-credential-alice').first()).n,1);
});

test('reset requires authentication, exact confirmation, origin and explicit current revision without changes',async t=>{
  const f=await fixture(t);await f.profile('alice');await f.trade('alice');
  const before=await f.detail('alice'),valid={confirmation:'RESET',revision:before.profile.revision};
  const requests=[
    [{payload:valid},401],
    [{user:'alice',payload:{...valid,confirmation:'reset'}},400],
    [{user:'alice',payload:{...valid,confirmation:''}},400],
    [{user:'alice',payload:{...valid,confirmation:null}},400],
    [{user:'alice',payload:{confirmation:'RESET'}},400],
    [{user:'alice',payload:{...valid,revision:null}},400],
    [{user:'alice',payload:{...valid,revision:before.profile.revision-1}},409],
    [{user:'alice',payload:valid,headers:{origin:'https://other.example'}},403],
  ];
  for(const [options,status]of requests){
    const r=await f.request('/api/journal/reset',options);assert.equal(r.status,status,JSON.stringify(r.body));
    assert.deepEqual(await f.detail('alice'),before);
  }
});

test('a trade added after the reset confirmation snapshot is not erased by a stale request',async t=>{
  const f=await fixture(t);await f.profile('alice');await f.trade('alice');const snapshot=await f.detail('alice');
  await f.trade('alice',{actual_pnl:3.2,time:'13:00'});const changed=await f.detail('alice');
  const stale=await f.request('/api/journal/reset',{user:'alice',payload:{confirmation:'RESET',revision:snapshot.profile.revision}});
  assert.equal(stale.status,409);assert.deepEqual(await f.detail('alice'),changed);assert.equal(changed.trades.length,2);
  const current=await f.request('/api/journal/reset',{user:'alice',payload:{confirmation:'RESET',revision:changed.profile.revision}});
  assert.equal(current.status,200);const cleared=await f.detail('alice');assert.equal(cleared.trades.length,0);
  assert.equal(cleared.profile.revision,changed.profile.revision+1);
});

test('concurrent reset and trade insert with the same explicit revision cannot both commit',async t=>{
  const f=await fixture(t);await f.profile('alice');await f.trade('alice');const before=await f.detail('alice');
  const [reset,add]=await Promise.all([
    f.request('/api/journal/reset',{user:'alice',payload:{confirmation:'RESET',revision:before.profile.revision}}),
    f.request('/api/trades',{user:'alice',payload:{date:'2026-11-28',time:'13:00',symbol:'EURUSD',side:'long',actual_pnl:1,revision:before.profile.revision}}),
  ]);
  assert.ok((reset.status===200&&add.status===409)||(reset.status===409&&add.status===201),JSON.stringify({reset,add}));
  const after=await f.detail('alice');assert.equal(after.profile.revision,before.profile.revision+1);
  assert.equal(after.trades.length,reset.status===200?0:2);assert.equal(after.profile.balance,reset.status===200?100:106.4);
});

test('empty journal reset succeeds once with the current revision and retains its initial equity',async t=>{
  const f=await fixture(t);await f.profile('alice',{starting_balance:250});const before=await f.detail('alice');
  const r=await f.request('/api/journal/reset',{user:'alice',payload:{confirmation:'RESET',revision:before.profile.revision}});
  assert.equal(r.status,200,JSON.stringify(r.body));const after=await f.detail('alice');
  assert.equal(after.profile.balance,250);assert.equal(after.profile.revision,before.profile.revision+1);assert.deepEqual(after.trades,[]);
  assert.deepEqual(after.equity,[{date:'2026-11-01T00:00:00',value:250}]);
});

test('failed private-object cleanup cannot keep reset metadata or expose old images',async t=>{
  const f=await fixture(t);await f.profile('alice',{is_public:true});const trade=await f.trade('alice');
  const image=await f.image('alice',trade.id,true),before=await f.detail('alice');
  f.BUCKET.failDelete=true;t.mock.method(console,'error',()=>{});
  const r=await f.request('/api/journal/reset',{user:'alice',payload:{confirmation:'RESET',revision:before.profile.revision}});
  assert.equal(r.status,200,JSON.stringify(r.body));assert.equal(f.BUCKET.objects.size,1);
  assert.equal((await f.detail('alice')).trades.length,0);
  assert.equal((await f.DB.prepare('SELECT COUNT(*) AS n FROM trade_images').first()).n,0);
  assert.equal((await f.request(image.url)).status,404);assert.equal((await f.request(image.url,{user:'alice'})).status,404);
});
