import test from 'node:test';
import assert from 'node:assert/strict';
import {replayTrades, summarizeTrades, roundMoney} from '../worker/domain.js';

const profile = {starting_balance: 10000, risk_percent: 1};
const trade = (id, date, outcome, extra = {}) => ({id, date, time:'09:00', symbol:'EURUSD', side:'long',
  outcome, risk_percent:1, planned_rr:2, notes:'A setup', ...extra});

test('chronological replay compounds risk, returns ledger cents and retains raw inputs', () => {
  const r = replayTrades(profile, [trade('b','2026-02-02','loss'), trade('a','2026-02-01','win')]);
  assert.deepEqual(r.trades.map(t => [t.id,t.risk_amount,t.pnl,t.balance_before,t.balance_after]),
    [['a',100,200,10000,10200],['b',102,-102,10200,10098]]);
  assert.equal(r.final_balance, 10098); assert.equal(r.summary.net_profit,98);
  assert.equal(r.summary.wins,1); assert.equal(r.summary.losses,1); assert.equal(r.summary.win_rate,50);
  assert.equal(r.trades[0].notes,'A setup'); assert.equal(r.trades[0].quantity,null);
  assert.equal(r.equity.at(-1).value,r.final_balance);
});

test('half-up decimal money and risk settlement are exact', () => {
  assert.equal(roundMoney(1.005),1.01); assert.equal(roundMoney(-1.005),-1.01);
  const r = replayTrades({starting_balance:100.50,risk_percent:1},[trade('a','2026-01-01','win',{planned_rr:0.5})]);
  assert.equal(r.trades[0].risk_amount,1.01); assert.equal(r.trades[0].pnl,0.51); assert.equal(r.final_balance,101.01);
});

test('starting balance edits replay every risk while stored trade percentages stay captured', () => {
  const rows=[trade('a','2026-01-01','win'),trade('b','2026-01-02','loss',{risk_percent:2})];
  const first=replayTrades(profile,rows),second=replayTrades({...profile,starting_balance:20000,risk_percent:5},rows);
  assert.equal(second.trades[0].risk_amount,first.trades[0].risk_amount*2);
  assert.equal(second.trades[1].risk_percent,2); assert.equal(second.trades[0].risk_percent,1);
});

test('same-clock trades replay in creation order before using ID as final tiebreaker', () => {
  const earlier=trade('z','2026-02-01','win',{created_at:'2026-03-01T10:00:00.000Z'});
  const later=trade('a','2026-02-01','loss',{created_at:'2026-03-01T11:00:00.000Z'});
  const r=replayTrades(profile,[later,earlier]);
  assert.deepEqual(r.trades.map(t=>[t.id,t.risk_amount,t.balance_after]),[['z',100,10200],['a',102,10098]]);
  assert.equal(r.trades[0].created_at,earlier.created_at);
  const edited=replayTrades(profile,[{...later,planned_rr:3},earlier]);
  assert.deepEqual(edited.trades.map(t=>t.id),['z','a']);
  const noCreation=replayTrades(profile,[trade('z','2026-02-01','loss'),trade('a','2026-02-01','win')]);
  assert.deepEqual(noCreation.trades.map(t=>t.id),['a','z']);
});

test('large or invalid risk inputs fail before replay and balances cannot overflow safe cents',()=>{
  assert.throws(()=>replayTrades(profile,Array(5001).fill(trade('a','2026-02-01','win'))),/5,000/);
  assert.throws(()=>replayTrades(profile,[trade('a','2026-02-01','win',{risk_percent:Infinity})]),/Risk/);
  const explosive=Array.from({length:30},(_,i)=>trade(String(i).padStart(2,'0'),'2026-02-01','win',{risk_percent:10,planned_rr:100}));
  assert.throws(()=>replayTrades(profile,explosive),/supported money range/);
});

test('summary handles zero quantities, breakeven, R, drawdown and streaks', () => {
  const result=summarizeTrades([20,20,-10,-10,0,20].map(pnl=>({pnl,r_multiple:pnl/10,planned_rr:2,quantity:null})),100);
  assert.equal(result.wins,3); assert.equal(result.losses,2); assert.equal(result.breakeven,1);
  assert.equal(result.profit_factor,3); assert.equal(result.max_drawdown,20);
  assert.equal(result.consecutive_wins,2); assert.equal(result.consecutive_losses,2);
  assert.equal(result.total_r,4); assert.equal(result.avg_rr,2); assert.equal(result.final_balance,140);
  assert.equal(result.total_volume,0); assert.equal(result.realized_rr,2);
});

test('empty and insolvent summaries are JSON safe', () => {
  const empty=summarizeTrades([], -100);
  assert.equal(empty.final_balance,-100); assert.equal(empty.return_pct,null); assert.equal(empty.max_drawdown_pct,null);
  assert.equal(empty.profit_factor,null); assert.doesNotThrow(()=>JSON.stringify(empty));
});

test('input validation rejects impossible dates and invalid risk/RR', () => {
  assert.throws(()=>replayTrades(profile,[trade('a','2026-02-30','win')]),/date/i);
  assert.throws(()=>replayTrades(profile,[trade('a','2026-02-01','win',{risk_percent:11})]),/Risk/);
  assert.throws(()=>replayTrades(profile,[trade('a','2026-02-01','win',{planned_rr:101})]),/R:R/);
  assert.throws(()=>replayTrades(profile,[trade('a','2026-02-01','other')]),/Outcome/);
  assert.equal(replayTrades(profile,[trade('a','2026-02-01','win',{planned_rr:100})]).summary.net_profit,10000);
});

test('chosen dollar risk stays fixed when cash balances or starting balance change', () => {
  const rows = [trade('a', '2026-01-01', 'win', {risk_amount_input: 250}),
    trade('b', '2026-02-01', 'loss', {risk_amount_input: 500})];
  const original = replayTrades(profile, rows);
  const changed = replayTrades({...profile, starting_balance: 20000}, rows);
  assert.deepEqual(original.trades.map(row => [row.risk_amount_input, row.risk_amount, row.risk_percent, row.pnl]),
    [[250, 250, null, 500], [500, 500, null, -500]]);
  assert.deepEqual(changed.trades.map(row => [row.risk_amount, row.pnl]), [[250, 500], [500, -500]]);
  assert.equal(original.final_balance, 10000);
  assert.equal(changed.final_balance, 20000);
});

test('cash risk has no ten percent cap, supports all available cash, and blocks unaffordable later trades', () => {
  const large = replayTrades(profile, [trade('a', '2026-01-01', 'win', {risk_amount_input: 5000})]);
  assert.equal(large.trades[0].pnl, 10000);
  const allCash = trade('a', '2026-01-01', 'loss', {risk_amount_input: 10000});
  assert.equal(replayTrades(profile, [allCash]).final_balance, 0);
  assert.throws(() => replayTrades(profile, [allCash, trade('b', '2026-01-02', 'win', {risk_amount_input: 0.01})]), /available balance/);
  assert.throws(() => replayTrades(profile, [trade('a', '2026-01-01', 'win', {risk_amount_input: 10000.01})]), /available balance/);
});

test('mixed legacy percentages and fixed cash risk replay independently without mistaking derived amounts for inputs', () => {
  const rows = [trade('a', '2026-01-01', 'win', {risk_amount_input: 500}),
    trade('b', '2026-01-02', 'loss', {risk_amount_input: null, risk_amount: 9999}),
    trade('c', '2026-01-03', 'loss', {risk_amount_input: 700})];
  const original = replayTrades(profile, rows);
  assert.deepEqual(original.trades.map(row => [row.risk_amount_input, row.risk_amount, row.pnl]),
    [[500, 500, 1000], [null, 110, -110], [700, 700, -700]]);
  assert.equal(original.final_balance, 10190);
  const changed = replayTrades({...profile, starting_balance: 20000}, rows);
  assert.deepEqual(changed.trades.map(row => row.risk_amount), [500, 210, 700]);
  assert.equal(changed.final_balance, 20090);
});

test('cash amount and reward settle to exact cents and reject invalid or imprecise money ranges', () => {
  const result = replayTrades({starting_balance: 100}, [trade('a', '2026-01-01', 'win', {risk_amount_input: 0.29, planned_rr: 0.5})]);
  assert.equal(result.trades[0].pnl, 0.15);
  assert.equal(result.final_balance, 100.15);
  for (const amount of [0, -1, true, Infinity, 1e20])
    assert.throws(() => replayTrades(profile, [trade('a', '2026-01-01', 'win', {risk_amount_input: amount})]), /Risk amount/);
  const huge = [trade('a', '2026-01-01', 'win', {risk_amount_input: 100000000, planned_rr: 100}),
    trade('b', '2026-01-02', 'win', {risk_amount_input: 10100000000, planned_rr: 100}),
    trade('c', '2026-01-03', 'win', {risk_amount_input: 1020100000000, planned_rr: 80})];
  assert.throws(() => replayTrades({starting_balance: 100000000}, huge), /supported money range/);
});
