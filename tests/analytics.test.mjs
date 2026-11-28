import test from 'node:test';
import assert from 'node:assert/strict';
import {buildAnalytics} from '../worker/analytics.js';

const trade = (id,extra={}) => ({id,symbol:'XAUUSD',session:'london',status:'closed',pnl:10,r_multiple:null,planned_rr:null,setup_tags:[],...extra});
const event = (trade_id,time,pnl) => ({trade_id,exit_time:'2026-11-28T'+time+':00',pnl});

test('session and instrument analytics reconcile realized money with distinct parent trade counts',()=>{
  const trades=[trade('one',{pnl:5.4}),trade('two',{pnl:-2,session:'asia',symbol:'EURUSD'}),trade('three',{pnl:3.2,session:'london'})];
  const events=[event('one','10:00',5.4),event('two','11:00',-2),event('three','12:00',3.2)];
  const result=buildAnalytics(trades,100,events);
  assert.equal(result.sessions.reduce((sum,row)=>sum+row.net_profit,0),6.6);
  assert.equal(result.instruments.reduce((sum,row)=>sum+row.trade_count,0),3);
  const london=result.sessions.find(row=>row.key==='london');assert.equal(london.trade_count,2);assert.equal(london.closed_trades,2);assert.equal(london.net_profit,8.6);assert.equal(london.win_rate,100);
  assert.equal(result.sessions.find(row=>row.key==='asia').profit_factor,0);
});

test('partial profits belong to realized P&L while fully closed trades alone determine group win rates',()=>{
  const result=buildAnalytics([trade('closed',{pnl:-2}),trade('partial',{status:'partial',remaining_percent:40,pnl:5.4}),trade('open',{status:'open',remaining_percent:100,pnl:null})],100,[event('closed','10:00',-2),event('partial','11:00',5.4)]);
  const row=result.sessions[0];assert.equal(row.net_profit,3.4);assert.equal(row.trade_count,2);assert.equal(row.closed_trades,1);assert.equal(row.total_trades,1);assert.equal(row.win_rate,0);assert.equal(row.losses,1);assert.equal(row.wins,0);
});

test('setup labels group case-insensitively once per parent and explicitly allow overlapping groups',()=>{
  const result=buildAnalytics([trade('one',{setup_tags:['Fib 1.618','fib 1.618','Breakout'],pnl:10}),trade('two',{setup_tags:['FIB 1.618'],pnl:-3}),trade('three',{setup_tags:[],pnl:1})],100,[]);
  const fib=result.setups.find(row=>row.key==='fib 1.618');assert.equal(fib.label,'Fib 1.618');assert.equal(fib.trade_count,2);assert.equal(fib.net_profit,7);assert.equal(fib.win_rate,50);
  assert.equal(result.setups.find(row=>row.key==='breakout').net_profit,10);assert.equal(result.setups.find(row=>row.key==='').label,'Untagged');
  assert.equal(result.instruments[0].net_profit,8);assert.equal(result.setups.reduce((sum,row)=>sum+row.net_profit,0),18);
});

test('analytics drawdown follows close events, preserving partial peaks that parent net values conceal',()=>{
  const result=buildAnalytics([trade('flat',{pnl:0})],100,[event('flat','10:00',20),event('flat','11:00',-20)]);
  assert.equal(result.sessions[0].net_profit,0);assert.equal(result.sessions[0].max_drawdown,20);assert.equal(result.sessions[0].max_drawdown_pct,16.67);
});

test('analytics ignores private review content and uses only the supplied period projections',()=>{
  const result=buildAnalytics([trade('one',{pnl:3.2,lifetime_pnl:40,setup_tags:['London sweep'],review:{mistakes:'Private sentence'},notes:'Secret'})],100,[event('one','10:00',3.2)]);
  assert.equal(result.sessions[0].net_profit,3.2);assert.equal(JSON.stringify(result).includes('Private sentence'),false);assert.equal(JSON.stringify(result).includes('Secret'),false);
  const empty=buildAnalytics([],100,[]);assert.deepEqual(empty.sessions,[]);assert.deepEqual(empty.instruments,[]);assert.deepEqual(empty.setups,[]);
});

test('large setup universes return the most active groups with an explicit truncation signal',()=>{
  const trades=Array.from({length:205},(_,i)=>trade('t'+i,{setup_tags:['Setup '+i]}));
  const result=buildAnalytics(trades,100,[]);assert.equal(result.setups.length,200);assert.equal(result.group_totals.setups,205);assert.equal(result.truncated.setups,true);
});
