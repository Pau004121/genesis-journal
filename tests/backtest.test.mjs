import test from 'node:test';
import assert from 'node:assert/strict';
import {runBacktest,parseCsv,generateBars} from '../worker/backtest.js';

const bars=closes=>closes.map((c,i)=>({time:`2026-01-${String(i+1).padStart(2,'0')}T00:00:00`,open:c,close:c,high:c*1.001,low:c*.999}));
const config=extra=>({start_date:'2026-01-01',end_date:'2026-01-31',initial_balance:10000,risk_percent:1,
  fast_period:2,slow_period:3,stop_loss_pct:10,reward_risk:2,slippage_bps:0,...extra});
const crossing=()=>bars([100,99,98,101,101,101,101]);

test('signals fill following open, never the signal close',()=>{
  const data=crossing(),r=runBacktest(config(),data);
  assert.equal(r.trades[0].entry_time,data[4].time);assert.equal(r.trades[0].entry_price,101);
  data[4].close=105;data[4].high=105;
  assert.equal(runBacktest(config(),data).trades[0].entry_price,101);
});

test('both intrabar levels touched: stop first; costs included in realized R',()=>{
  const data=crossing();data[4].high=140;data[4].low=80;
  const t=runBacktest(config({commission:2}),data).trades[0];
  assert.equal(t.exit_reason,'stop_loss');assert.equal(t.pnl,-104);assert.equal(t.r_multiple,-1.04);
});

test('target reward and symmetric short gap stop',()=>{
  const data=crossing();data[4].high=125;
  const winner=runBacktest(config({commission:2}),data).trades[0];
  assert.equal(winner.pnl,196);assert.equal(winner.exit_reason,'take_profit');
  const short=bars([100,101,102,99,99,99,99]);short[5]={...short[5],open:120,close:120,high:121,low:119};
  const loser=runBacktest(config(),short).trades[0];
  assert.equal(loser.side,'short');assert.equal(loser.exit_price,120);assert.ok(loser.r_multiple< -1);
});

test('ending cash equals stored cent trades for RSI and SMA samples',()=>{
  for(const strategy of ['sma','rsi']) {
    const r=runBacktest({strategy,start_date:'2026-09-01',end_date:'2026-11-28'});
    assert.ok(r.trades.length>0);
    const net=Number(r.trades.reduce((sum,t)=>sum+t.pnl,0).toFixed(2));
    assert.equal(r.summary.net_profit,net);assert.equal(r.equity.at(-1).value,r.summary.final_balance);
    assert.equal(r.summary.final_balance,Number((r.config.initial_balance+net).toFixed(2)));
  }
});

test('synthetic ranges are deterministic, subset consistent and skip forex weekends',()=>{
  const full=generateBars('EURUSD','2026-01-01','2026-01-31');
  assert.deepEqual(generateBars('EURUSD','2026-01-10','2026-01-20'),full.filter(b=>b.time.slice(0,10)>='2026-01-10'&&b.time.slice(0,10)<='2026-01-20'));
  assert.ok(full.every(b=>![0,6].includes(new Date(b.time+'Z').getUTCDay())));
  assert.throws(()=>generateBars('EURUSD','2023-01-01','2026-01-01'),/2024/);
});

test('CSV supports BOM, date+time, delimiter, quotes, unix ms and rejects invalid data',()=>{
  const csv='\uFEFFDate;Time;Open;High;Low;Close\n2026-01-01;04:00:00;10;12;9;11\n2026-01-02;04:00:00;11;12;10;11';
  assert.equal(parseCsv(csv)[0].time,'2026-01-01T04:00:00');
  assert.equal(parseCsv('timestamp,open,high,low,close\n1767225600000,"10",12,9,11')[0].time,'2026-01-01T00:00:00');
  assert.throws(()=>parseCsv('date,open,high,low,close\n2026-01-02,10,12,9,11\n2026-01-01,10,12,9,11'),/ascending/);
  assert.throws(()=>parseCsv('date,open,high,low,close\n2026-02-30,10,12,9,11'),/calendar/);
  assert.throws(()=>parseCsv('date,open,high,low,close\n2026-01-01,10,9,8,11'),/high\/low/);
  assert.throws(()=>parseCsv('date,open,high,low,close\n2026-01-01,NaN,12,9,11'),/finite/);
});

test('RSI ignores unused SMA relationship; unsupported settings reject',()=>{
  assert.doesNotThrow(()=>runBacktest(config({strategy:'rsi',rsi_period:2,fast_period:30,slow_period:10}),crossing()));
  assert.throws(()=>runBacktest(config({fast_period:30,slow_period:10}),crossing()),/Fast SMA/);
  assert.throws(()=>runBacktest(config({initial_balance:0}),crossing()),/Initial/);
  assert.throws(()=>runBacktest(config(),bars([100,101])),/longer/);
});
