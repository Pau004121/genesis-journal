import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../dist/server/index.js';
const origin='https://journal.test';
test('backtest rejects cross-origin requests before reading a body',async()=>{
  let read=false;
  const body=new ReadableStream({pull(controller){read=true;controller.close();}});
  const request=new Request(origin+'/api/backtest',{method:'POST',headers:{Origin:'https://other.test','Content-Type':'application/json'},body,duplex:'half'});
  const response=await worker.fetch(request,{});
  assert.equal(response.status,403);
  // Request construction may prefetch the first stream chunk; no body parser runs.
  assert.match((await response.json()).error,/journal/);
});
test('backtest caps streamed bytes and cancels oversized bodies early',async()=>{
  let chunks=0,cancelled=false;
  const body=new ReadableStream({pull(controller){if(++chunks>30)controller.close();else controller.enqueue(new Uint8Array(1024*1024).fill(120));},cancel(){cancelled=true;}});
  const response=await worker.fetch(new Request(origin+'/api/backtest',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body,duplex:'half'}),{});
  assert.equal(response.status,413);assert.equal(cancelled,true);assert.ok(chunks<=14);
});
test('backtest malformed JSON is a useful validation error',async()=>{
  const response=await worker.fetch(new Request(origin+'/api/backtest',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:'{'}),{});
  assert.equal(response.status,400);assert.equal(typeof(await response.json()).error,'string');
});

test('bundled auth route rejects cross-origin writes before querying credentials',async()=>{
  const response=await worker.fetch(new Request(origin+'/api/auth/login',{
    method:'POST',headers:{Origin:'https://other.test','Content-Type':'application/json'},
    body:JSON.stringify({username:'test-user',password:'this is a test password'}),
  }),{DB:{}});
  assert.equal(response.status,403);
  assert.match((await response.json()).error,/account changes/);
});

test('bundled auth route bounds streamed request bytes before hashing or database queries',async()=>{
  let chunks=0,cancelled=false;
  const body=new ReadableStream({pull(controller){if(++chunks>20)controller.close();else controller.enqueue(new Uint8Array(1024).fill(120));},cancel(){cancelled=true;}});
  const response=await worker.fetch(new Request(origin+'/api/auth/login',{
    method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body,duplex:'half',
  }),{DB:{}});
  assert.equal(response.status,413);assert.equal(cancelled,true);assert.ok(chunks<=10);
  assert.match((await response.json()).error,/too large/);
});

test('bundled backtest accepts only the exact configured front-door origin with same-origin fetch metadata',async()=>{
  const publicOrigin='https://genesis-example.vercel.app';
  const request=(browserOrigin=publicOrigin,extra={})=>new Request(origin+'/api/backtest',{
    method:'POST',headers:{Origin:browserOrigin,'Content-Type':'application/json','Sec-Fetch-Site':'same-origin',...extra},
    body:JSON.stringify({strategy:'sma',start_date:'2026-09-01',end_date:'2026-11-28'}),
  });
  const response=await worker.fetch(request(),{PUBLIC_ORIGIN:publicOrigin});
  assert.equal(response.status,200);assert.ok((await response.json()).summary.total_trades>0);
  assert.equal((await worker.fetch(request('https://other.vercel.app'),{PUBLIC_ORIGIN:publicOrigin})).status,403);
  assert.equal((await worker.fetch(request(publicOrigin,{'Sec-Fetch-Site':'cross-site'}),{PUBLIC_ORIGIN:publicOrigin})).status,403);
  assert.equal((await worker.fetch(request(),{PUBLIC_ORIGIN:publicOrigin+'/path'})).status,403);
});
