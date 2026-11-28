import test from 'node:test';
import assert from 'node:assert/strict';
import {replayTrades, summarizeTrades, roundMoney, projectTradesForEvents} from '../worker/domain.js';

const profile = {starting_balance: 10000, risk_percent: 1};
const trade = (id, date, outcome, extra = {}) => ({id, date, time:'09:00', symbol:'EURUSD', side:'long',
  outcome, risk_percent:1, planned_rr:2, notes:'A setup', ...extra});

test('entry metadata is independent of accounting anchors and full duration survives monthly projection',()=>{
  const input=trade('known','2026-01-25','win',{opened_at:'2025-12-31T23:30',actual_pnl_input:10,
    partial_closes:[{date:'2026-01-01',time:'00:30',tp_hit:1,pnl:5},{date:'2026-02-01',time:'00:30',tp_hit:2,pnl:5}]});
  const plain=replayTrades(profile,[{...input,opened_at:null}]),known=replayTrades(profile,[input]);
  assert.deepEqual(known.close_events,plain.close_events);assert.deepEqual(known.summary,plain.summary);
  assert.equal(known.trades[0].entry_time,'2026-01-25T09:00:00');assert.equal(known.trades[0].duration_minutes,44700);
  const january=projectTradesForEvents(known.trades,known.close_events.filter(event=>event.date.startsWith('2026-01')))[0];
  assert.equal(january.duration_minutes,44700);assert.equal(january.opened_at,input.opened_at);
  assert.equal(replayTrades(profile,[{...input,status:'partial',remaining_percent:50}]).trades[0].duration_minutes,null);
  assert.equal(replayTrades(profile,[trade('legacy','2026-01-01','win')]).trades[0].duration_minutes,null);
  for(const opened_at of ['2026-01-01T00:31','2026-02-30T00:00','2026-01-01T24:00',true])
    assert.throws(()=>replayTrades(profile,[{...input,opened_at}]),/Opened at|calendar|date|Time|time/);
});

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

const actual = (id, date, pnl, extra = {}) => ({id, date, time: '12:30', symbol: 'EURUSD', side: 'long',
  actual_pnl_input: pnl, actual_planned_rr_input: null, ...extra});

test('actual TradingView net profit adds directly without inventing risk or realized R', () => {
  const result = replayTrades({starting_balance: 100}, [actual('a', '2026-01-01', 5.40, {tp_hit: 2, fib_target: '1.618', outcome: 'loss', risk_amount_input: 99})]);
  const row = result.trades[0];
  assert.equal(result.final_balance, 105.40);
  assert.equal(row.pnl, 5.40); assert.equal(row.actual_pnl_input, 5.40); assert.equal(row.outcome, 'win');
  assert.equal(row.risk_amount, null); assert.equal(row.risk_percent, null); assert.equal(row.r_multiple, null);
  assert.equal(row.planned_rr, null); assert.equal(row.risk_amount_input, null);
  assert.equal(result.summary.total_r, null); assert.equal(result.summary.avg_r, null);
  assert.equal(result.summary.r_trades_count, 0); assert.equal(result.summary.rr_trades_count, 0);
  assert.equal(row.tp_hit, 2); assert.equal(row.fib_target, '1.618');
  const withRR = replayTrades({starting_balance: 100}, [actual('a', '2026-01-01', 5.40, {actual_planned_rr_input: 100})]);
  assert.equal(withRR.final_balance, 105.40); assert.equal(withRR.summary.avg_rr, 100);
  assert.equal(withRR.summary.r_trades_count, 0); assert.equal(withRR.summary.rr_trades_count, 1);
});

test('actual P&L settles before outcome classification and can record a negative balance', () => {
  const rounded = replayTrades({starting_balance: 100}, [actual('a', '2026-01-01', 0.004),
    actual('b', '2026-01-02', -0.005), actual('c', '2026-01-03', 0.005)]);
  assert.deepEqual(rounded.trades.map(row => [row.pnl, row.outcome]), [[0, 'breakeven'], [-0.01, 'loss'], [0.01, 'win']]);
  assert.equal(rounded.final_balance, 100);
  const negative = replayTrades({starting_balance: 100}, [actual('a', '2026-01-01', -150), actual('b', '2026-01-02', 10)]);
  assert.equal(negative.final_balance, -40);
  assert.throws(() => replayTrades({starting_balance: 100}, [actual('a', '2026-01-01', -150),
    trade('b', '2026-01-02', 'win', {risk_amount_input: 1})]), /available balance/);
});

test('R and planned RR summaries use known subsets and report coverage', () => {
  const result = replayTrades({starting_balance: 100}, [trade('a', '2026-01-01', 'win', {risk_amount_input: 10}),
    actual('b', '2026-01-02', 5.4), actual('c', '2026-01-03', -3, {actual_planned_rr_input: 3}),
    trade('d', '2026-01-04', 'loss')]);
  assert.equal(result.summary.r_trades_count, 2); assert.equal(result.summary.total_r, 1); assert.equal(result.summary.avg_r, 0.5);
  assert.equal(result.summary.rr_trades_count, 3); assert.equal(result.summary.avg_rr, 2.333);
  const invalid = summarizeTrades([{pnl: 1, r_multiple: null, planned_rr: null},
    {pnl: 1, r_multiple: Infinity, planned_rr: NaN}, {pnl: 0, r_multiple: 0, planned_rr: 2}], 100);
  assert.equal(invalid.r_trades_count, 1); assert.equal(invalid.rr_trades_count, 1); assert.equal(invalid.total_r, 0);
  assert.equal(summarizeTrades([], 100).total_r, 0);
});

test('TP statistics count only the exact recorded highest target and keep no-TP separate from unknown', () => {
  const tags = [null, 0, 1, 2, 20, 2];
  const result = replayTrades({starting_balance: 100}, tags.map((tp_hit, index) => actual(String(index), `2026-01-0${index + 1}`, 1, {tp_hit})));
  assert.deepEqual(result.summary.tp_hit_counts, {'0': 1, '1': 1, '2': 2, '20': 1});
  assert.equal(result.summary.tp_recorded_count, 5);
  assert.equal(result.summary.tp_hit_counts['3'], undefined);
});

test('actual values and TP/Fib metadata reject nonfinite, fractional, unsafe, or malformed inputs', () => {
  for (const pnl of [true, Infinity, 1e20]) assert.throws(() => replayTrades({starting_balance: 100}, [actual('a', '2026-01-01', pnl)]), /Actual P&L/);
  for (const tp_hit of [-1, 1.5, 1001, true, '1<script>']) assert.throws(() => replayTrades({starting_balance: 100}, [actual('a', '2026-01-01', 1, {tp_hit})]), /TP hit/);
  for (const fib_target of ['x'.repeat(81), '1.618\n2.618', {}]) assert.throws(() => replayTrades({starting_balance: 100}, [actual('a', '2026-01-01', 1, {fib_target})]), /Fib target/);
  assert.throws(() => replayTrades({starting_balance: 100}, [actual('a', '2026-01-01', 1, {actual_planned_rr_input: true})]), /Planned R:R/);
});

test('multiple partial closes form one actual trade without double counting a supplied scalar total', () => {
  const result = replayTrades({starting_balance: 100}, [actual('a', '2026-01-01', 999, {
    partial_closes: [{tp_hit: 1, pnl: 5.40}, {tp_hit: 2, pnl: 3.20}], tp_hit: 99,
  })]);
  assert.equal(result.trades.length, 1); assert.equal(result.final_balance, 108.60);
  const row = result.trades[0]; assert.equal(row.pnl, 8.60); assert.equal(row.actual_pnl_input, 8.60);
  assert.equal(row.outcome, 'win'); assert.equal(row.r_multiple, null);
  assert.deepEqual(row.tp_hits, [1, 2]); assert.equal(row.tp_hit, 2);
  assert.deepEqual(result.summary.tp_hit_counts, {'1': 1, '2': 1});
  assert.equal(result.summary.tp_recorded_count, 1);
  assert.deepEqual(result.summary.tp_partial_pnl, {'1': 5.40, '2': 3.20});
  assert.deepEqual(result.summary.tp_partial_count, {'1': 1, '2': 1});
});

test('duplicate targets count once per trade while all partial allocations and stop-loss money remain exact', () => {
  const result = replayTrades({starting_balance: 100}, [actual('a', '2026-01-01', 0, {
    partial_closes: [{tp_hit: 1, pnl: 5.4}, {tp_hit: 1, pnl: 1}, {tp_hit: 2, pnl: 3.2}, {tp_hit: 0, pnl: -10}],
  })]);
  assert.equal(result.final_balance, 99.60); assert.equal(result.trades[0].outcome, 'loss');
  assert.deepEqual(result.trades[0].tp_hits, [1, 2]);
  assert.deepEqual(result.summary.tp_hit_counts, {'1': 1, '2': 1});
  assert.deepEqual(result.summary.tp_partial_count, {'0': 1, '1': 2, '2': 1});
  assert.deepEqual(result.summary.tp_partial_pnl, {'0': -10, '1': 6.4, '2': 3.2});
  const onlyOther = replayTrades({starting_balance: 100}, [actual('a', '2026-01-01', 0, {
    partial_closes: [{tp_hit: 0, pnl: -1}, {tp_hit: null, pnl: 1}],
  })]);
  assert.equal(onlyOther.trades[0].outcome, 'breakeven'); assert.deepEqual(onlyOther.trades[0].tp_hits, [0]);
  assert.deepEqual(onlyOther.summary.tp_hit_counts, {'0': 1});
});

test('partial rows settle individually before summing, including offsetting large cents', () => {
  const rounded = replayTrades({starting_balance: 100}, [actual('a', '2026-01-01', 0, {
    partial_closes: [{tp_hit: 1, pnl: 0.105}, {tp_hit: 2, pnl: 0.105}],
  })]);
  assert.deepEqual(rounded.trades[0].partial_closes.map(row => row.pnl), [0.11, 0.11]);
  assert.equal(rounded.trades[0].pnl, 0.22); assert.equal(rounded.final_balance, 100.22);
  const tiny = replayTrades({starting_balance: 100}, [actual('a', '2026-01-01', 0, {
    partial_closes: [{tp_hit: null, pnl: 0.004}, {tp_hit: null, pnl: 0.004}],
  })]);
  assert.equal(tiny.trades[0].pnl, 0); assert.equal(tiny.trades[0].outcome, 'breakeven');
  const large = 45035996273704.95;
  const cancel = replayTrades({starting_balance: 100}, [actual('a', '2026-01-01', 0, {
    partial_closes: [large, large, large, -large, -large, -large].map(pnl => ({tp_hit: null, pnl})),
  })]);
  assert.equal(cancel.final_balance, 100); assert.equal(cancel.summary.net_profit, 0);
});

test('legacy tag-only trades receive no fabricated partial dollar allocation', () => {
  const result = replayTrades({starting_balance: 100}, [actual('a', '2026-01-01', 5.4, {tp_hit: 1}),
    actual('b', '2026-01-02', 1, {partial_closes: [{tp_hit: 1, pnl: 1}, {tp_hit: 2, pnl: 2}]}),
    actual('c', '2026-01-03', -1, {tp_hit: 2})]);
  assert.deepEqual(result.summary.tp_hit_counts, {'1': 2, '2': 2});
  assert.equal(result.summary.tp_recorded_count, 3);
  assert.deepEqual(result.summary.tp_partial_pnl, {'1': 1, '2': 2});
  assert.deepEqual(result.summary.tp_partial_count, {'1': 1, '2': 1});
});

test('stored partial JSON parses safely and rejects excessive or invalid allocations', () => {
  const stored = replayTrades({starting_balance: 100}, [actual('a', '2026-01-01', 0, {
    partial_closes_json: JSON.stringify([{tp_hit: 20, pnl: 2.15}]),
  })]);
  assert.deepEqual(stored.trades[0].partial_closes, [{tp_hit: 20, pnl: 2.15}]);
  assert.equal('partial_closes_json' in stored.trades[0], false);
  for (const rows of [[...Array(51)].map(() => ({tp_hit: 1, pnl: 1})), [{tp_hit: -1, pnl: 1}],
    [{tp_hit: 1.5, pnl: 1}], [{tp_hit: 1001, pnl: 1}], [{tp_hit: 1, pnl: true}], [{tp_hit: 1, pnl: '0x10'}],
    [{tp_hit: 1, pnl: Infinity}], [null]]) {
    assert.throws(() => replayTrades({starting_balance: 100}, [actual('a', '2026-01-01', 0, {partial_closes: rows})]));
  }
  const limit = [...Array(50)].map(() => ({tp_hit: null, pnl: 0}));
  assert.equal(replayTrades({starting_balance: 100}, [actual('a', '2026-01-01', 0, {partial_closes: limit})]).final_balance, 100);
});

test('replaying derived parents keeps their original inheritance anchor and interleaved percentage sizing', () => {
  const partial = actual('a', '2026-01-15', 0, {time: '12:30', partial_closes: [
    {tp_hit: 2, pnl: 2, date: '2026-02-01', time: '09:00'}, {tp_hit: 1, pnl: 1},
  ]});
  const legacy = trade('b', '2026-01-20', 'win');
  const first = replayTrades({starting_balance: 100}, [partial, legacy]);
  const replayed = replayTrades({starting_balance: 100}, first.trades);
  const parent = first.trades.find(row => row.id === 'a');
  assert.equal(parent.date, '2026-01-15'); assert.equal(parent.time, '12:30');
  assert.equal(parent.exit_time, '2026-02-01T09:00:00');
  assert.deepEqual(first.close_events.map(event => [event.trade_id, event.date, event.pnl]),
    [['a', '2026-01-15', 1], ['b', '2026-01-20', 2.02], ['a', '2026-02-01', 2]]);
  assert.equal(first.trades.find(row => row.id === 'b').risk_amount, 1.01);
  assert.deepEqual(replayed.equity, first.equity); assert.deepEqual(replayed.summary, first.summary);
  assert.deepEqual(replayed.close_events, first.close_events);
});

test('out-of-order partial rows span a year boundary without moving parent inputs or double counting', () => {
  const result = replayTrades({starting_balance: 100}, [actual('a', '2026-02-15', 0, {partial_closes: [
    {tp_hit: 2, pnl: 3, date: '2026-01-01', time: '00:01'},
    {tp_hit: 1, pnl: 2, date: '2025-12-31', time: '23:59'},
  ]})]);
  assert.deepEqual(result.close_events.map(event => [event.date, event.partial_indices, event.balance_after]),
    [['2025-12-31', [1], 102], ['2026-01-01', [0], 105]]);
  assert.equal(result.trades[0].date, '2026-02-15'); assert.equal(result.summary.total_trades, 1);
  const december = projectTradesForEvents(result.trades, result.close_events.filter(event => event.date.startsWith('2025-12')));
  const january = projectTradesForEvents(result.trades, result.close_events.filter(event => event.date.startsWith('2026-01')));
  assert.equal(december[0].pnl, 2); assert.equal(january[0].pnl, 3);
  assert.equal(december[0].lifetime_pnl, 5); assert.deepEqual(december[0].tp_hits, [1]);
  assert.deepEqual(january[0].partial_closes, [{tp_hit: 2, pnl: 3, date: '2026-01-01', time: '00:01'}]);
});

test('drawdown percentages follow realized close-event peaks rather than completed parent net order', () => {
  const partial = actual('a', '2026-11-01', 0, {partial_closes: [
    {tp_hit: 1, pnl: 100, date: '2026-11-01', time: '09:00'},
    {tp_hit: 2, pnl: 200, date: '2026-11-03', time: '09:00'},
  ]});
  const result = replayTrades({starting_balance: 1000}, [partial, trade('b', '2026-11-02', 'loss')]);
  assert.equal(result.summary.max_drawdown, 11); assert.equal(result.summary.max_drawdown_pct, 1);
  assert.equal(result.final_balance, 1289); assert.equal(result.trades.length, 2);
});

test('unrealized open metadata has no cash event and unfinished profits do not enter closed outcome statistics', () => {
  const rows = [{id: 'open', date: '2026-01-01', time: '09:00', status: 'open', remaining_percent: 100,
    setup_tags: ['Breakout', ' breakout '], actual_planned_rr_input: 2},
  actual('partial', '2026-01-02', 5.4, {status: 'partial', remaining_percent: 40}),
  actual('closed', '2026-01-03', -2)];
  const ledger = replayTrades({starting_balance: 100}, rows);
  assert.equal(ledger.trades.find(row => row.id === 'open').pnl, null);
  assert.equal(ledger.close_events.length, 2); assert.equal(ledger.final_balance, 103.4);
  assert.deepEqual(ledger.trades.find(row => row.id === 'open').setup_tags, ['Breakout']);
  assert.equal(ledger.summary.net_profit, 3.4); assert.equal(ledger.summary.closed_net_profit, -2);
  assert.equal(ledger.summary.total_trades, 1); assert.equal(ledger.summary.realized_trade_count, 2);
  assert.equal(ledger.summary.wins, 0); assert.equal(ledger.summary.losses, 1); assert.equal(ledger.summary.profit_factor, 0);
  assert.equal(ledger.summary.expectancy, -2); assert.deepEqual(ledger.summary.status_counts, {open: 1, partial: 1, closed: 1});
  assert.equal(ledger.summary.total_r, null);
});

test('funding changes cash sizing while trading performance, drawdown and return claims stay separate', () => {
  const ledger = replayTrades({starting_balance: 100}, [actual('a', '2026-01-10', 5.4, {status: 'partial', remaining_percent: 50})],
    [{id: 'deposit', date: '2026-01-02', time: '09:00', type: 'deposit', amount: 50},
      {id: 'withdrawal', date: '2026-01-20', time: '09:00', type: 'withdrawal', amount: 10}]);
  assert.equal(ledger.final_balance, 145.4); assert.equal(ledger.summary.net_profit, 5.4); assert.equal(ledger.summary.return_pct, null);
  assert.equal(ledger.summary.max_drawdown, 0); assert.equal(ledger.summary.total_trades, 0);
  assert.deepEqual(ledger.cash_events.map(event => event.balance_after), [150, 155.4, 145.4]);
  assert.deepEqual(ledger.cash_events.map(event => event.performance_after), [100, 105.4, 105.4]);
  assert.equal(ledger.cash_flow_summary.net_funding, 40); assert.equal(ledger.close_events.length, 1);
});

test('replaying an unfinished legacy parent preserves realized sizing without requiring a closed outcome badge', () => {
  const first = replayTrades({starting_balance: 100}, [trade('a', '2026-01-01', 'win', {status: 'partial', remaining_percent: 40})]);
  assert.equal(first.trades[0].outcome, null); assert.equal(first.trades[0].realized_outcome, 'win');
  const {risk_outcome: _privateSimulationValue, ...publicParent} = first.trades[0];
  const second = replayTrades({starting_balance: 100}, [publicParent]);
  assert.equal(second.final_balance, 102); assert.equal(second.summary.net_profit, 2); assert.equal(second.summary.total_trades, 0);
  assert.deepEqual(second.equity, first.equity);
});
