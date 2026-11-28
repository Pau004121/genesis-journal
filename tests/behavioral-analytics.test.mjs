import test from 'node:test';
import assert from 'node:assert/strict';
import {buildBehavioralAnalytics} from '../worker/behavioral-analytics.js';
const trade=(id,pnl,extra={})=>({id,pnl,status:'closed',has_realized_pnl:true,...extra});
const sum=rows=>Math.round(rows.reduce((n,row)=>n+row.net_profit,0)*100)/100;

test('entry weekday/hour/matrix use explicit entry metadata and retain unknown coverage',()=>{
  const r=buildBehavioralAnalytics([trade('a',5.4,{opened_at:'2026-11-23T09:15',duration_minutes:10}),
    trade('b',-2.25,{opened_at:'2026-11-23T09:30',duration_minutes:30}),trade('c',3.2,{entry_time:'2026-11-24T10:00:00',date:'2026-11-24',time:'10:00'})]);
  assert.equal(r.weekdays.length,7);assert.equal(r.hours.length,24);assert.equal(r.day_hours.length,168);
  assert.deepEqual(r.entry_coverage,{trade_count:3,known_count:2,unknown_count:1,known_net_profit:3.15,unknown_net_profit:3.2});
  const monday=r.weekdays[0];assert.equal(monday.key,'mon');assert.equal(monday.trade_count,2);assert.equal(monday.win_rate,50);assert.equal(monday.net_profit,3.15);
  assert.equal(r.hours[9].net_profit,3.15);assert.equal(r.day_hours.find(row=>row.key==='mon-09').trade_count,2);
  assert.equal(sum(r.weekdays)+r.entry_coverage.unknown_net_profit,6.35);assert.equal(sum(r.hours),3.15);assert.equal(sum(r.day_hours),3.15);
});

test('partial results contribute month cash but never closed win/loss or duration statistics',()=>{
  const r=buildBehavioralAnalytics([trade('a',5.4,{status:'partial',opened_at:'2026-11-28T12:00',duration_minutes:30}),
    trade('b',null,{status:'open',has_realized_pnl:false,opened_at:'2026-11-28T12:00'})]);
  assert.equal(r.hours[12].trade_count,2);assert.equal(r.hours[12].closed_trades,0);assert.equal(r.hours[12].wins,0);assert.equal(r.hours[12].breakeven,0);assert.equal(r.hours[12].net_profit,5.4);
  assert.equal(r.duration_coverage.closed_trades,0);assert.equal(r.duration_coverage.known_count,0);assert.equal(sum(r.durations),0);
});

test('duration boundaries use full-parent duration metadata and selected portion P&L',()=>{
  const times=[0,14.99,15,59.99,60,239.99,240,1439.99,1440,10079.99,10080,20000];
  const trades=times.map((duration_minutes,i)=>trade(String(i),0.1,{opened_at:'2026-01-01T00:00',duration_minutes,exit_time:'2026-11-01T00:01:00',lifetime_pnl:99}));
  const r=buildBehavioralAnalytics(trades);assert.deepEqual(r.durations.map(row=>row.trade_count),[2,2,2,2,2,2]);
  assert.equal(sum(r.durations),1.2);assert.equal(r.duration_coverage.known_count,12);assert.equal(r.duration_coverage.known_net_profit,1.2);
});

test('missing or invalid entry/duration stays unknown rather than zero minutes',()=>{
  const r=buildBehavioralAnalytics([trade('a',1,{duration_minutes:0}),trade('b',2,{opened_at:'2026-02-30T12:00',duration_minutes:10}),
    trade('c',3,{opened_at:'2026-11-28T12:00',duration_minutes:null}),trade('d',4,{opened_at:'2026-11-28T12:00',duration_minutes:-1})]);
  assert.equal(r.entry_coverage.known_count,2);assert.equal(r.duration_coverage.unknown_count,4);assert.equal(r.duration_coverage.known_count,0);assert.equal(r.durations[0].trade_count,0);
});

test('wall-clock metadata is stable across timezone offsets and month/year boundaries',()=>{
  const r=buildBehavioralAnalytics([trade('a',1,{opened_at:'2026-12-31T23:59',duration_minutes:2}),trade('b',0,{opened_at:'2027-01-01T00:00',duration_minutes:1})]);
  assert.equal(r.weekdays.find(row=>row.key==='thu').wins,1);assert.equal(r.weekdays.find(row=>row.key==='fri').breakeven,1);
  assert.equal(r.hours[23].trade_count,1);assert.equal(r.hours[0].trade_count,1);
});

test('empty analytics is complete, deterministic, nonmutating and rejects duplicate projections',()=>{
  const r=buildBehavioralAnalytics();assert.equal(r.weekdays.length,7);assert.equal(r.hours.length,24);assert.equal(r.durations.length,6);assert.equal(r.entry_coverage.trade_count,0);
  const input=Object.freeze([Object.freeze(trade('a',1,{opened_at:'2026-11-28T12:00',duration_minutes:15}))]);assert.deepEqual(buildBehavioralAnalytics(input),buildBehavioralAnalytics(input));
  assert.throws(()=>buildBehavioralAnalytics([trade('x',1),trade('x',2)]),/one selected-month projection/);
});
