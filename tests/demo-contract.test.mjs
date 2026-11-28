import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {getDemoDetail} from '../worker/demo.js';

const total = values => Math.round(values.reduce((sum, value) => sum + value, 0) * 100) / 100;
const financialFields = ['id','date','time','side','session','planned_rr','risk_percent','pnl','r_multiple','outcome','balance_before','balance_after','exit_time'];
const fingerprint = detail => createHash('sha256').update(JSON.stringify(detail.trades.map(row => financialFields.map(field => row[field])))).digest('hex');

test('demo contract upgrade preserves every seeded financial row and fixed public totals', () => {
  const detail = getDemoDetail('2026-11');
  assert.equal(fingerprint(detail), '4a18fcb8c2c32df99679c433fc1dce7e9c3be66c1f13286f0bd23b14ea6cb6e1');
  assert.ok(detail.trades.every(trade => trade.symbol === 'XAUUSD'));
  assert.equal(detail.trades.length, 332); assert.equal(detail.profile.balance, 54877.48);
  assert.equal(detail.lifetime_summary.net_profit, 29877.48); assert.equal(detail.lifetime_summary.max_drawdown, 1065.68);
  assert.equal(detail.summary.total_trades, 26); assert.equal(detail.summary.net_profit, 1808.18);
  assert.equal(detail.summary.wins, 11); assert.equal(detail.summary.losses, 14); assert.equal(detail.summary.breakeven, 1);
  assert.equal(detail.is_owner, false); assert.equal(detail.profile.id, 'demo');
});

test('explicit synthetic demo entries populate entry and duration comparisons without changing monthly money', () => {
  const detail = getDemoDetail('2026-11'), behavioral = detail.analytics.behavioral;
  assert.equal(behavioral.entry_coverage.known_count, detail.period_trades.length);
  assert.equal(behavioral.duration_coverage.known_count, detail.summary.total_trades);
  assert.equal(total(behavioral.weekdays.map(row => row.net_profit)), detail.summary.net_profit);
  assert.equal(total(behavioral.hours.map(row => row.net_profit)), detail.summary.net_profit);
  assert.equal(total(behavioral.durations.map(row => row.net_profit)), detail.summary.net_profit);
  assert.ok(behavioral.durations.filter(row => row.trade_count > 0).length >= 5);
  assert.ok(detail.trades.every(trade => trade.opened_at && !Object.hasOwn(trade, 'bookmarked')));
});

test('public sample supplies current period, events, performance and empty funding/open-position fields', () => {
  const detail = getDemoDetail('2026-11');
  for (const field of ['trades','period_trades','close_events','cash_events','performance_equity','open_trades','cash_flows']) assert.ok(Array.isArray(detail[field]), field);
  assert.deepEqual(detail.open_trades, []); assert.deepEqual(detail.cash_flows, []);
  assert.equal(detail.close_events.length, 332); assert.deepEqual(detail.cash_events, detail.close_events);
  assert.deepEqual(detail.performance_equity, detail.equity);
  assert.equal(detail.cash_flow_summary.deposits, 0); assert.equal(detail.cash_flow_summary.withdrawals, 0);
  assert.equal(detail.cash_flow_summary.net_funding, 0); assert.equal(detail.cash_flow_summary.count, 0);
  assert.deepEqual(detail.period_cash_flow_summary, detail.cash_flow_summary);
  assert.equal(detail.profile.closed_trade_count, 332); assert.equal(detail.profile.open_trade_count, 0);
  assert.equal(detail.profile.deposits, 0); assert.equal(detail.profile.withdrawals, 0); assert.equal(detail.profile.net_funding, 0);
  const parentIds = new Set(detail.trades.map(row => row.id));
  assert.ok(detail.close_events.every(event => event.kind === 'trade' && parentIds.has(event.trade_id) && event.close_count === 1));
});

test('sample monthly projections, daily counts and close-event equity reconcile across the seeded year', () => {
  for (const [month, expectedNet, expectedCount, opening, ending] of [
    ['2026-01',1425.71,28,25000,26425.71], ['2026-05',1878.2,23,30645.94,32524.14], ['2026-11',1808.18,26,53069.3,54877.48],
  ]) {
    const detail = getDemoDetail(month), events = detail.close_events.filter(event => event.exit_time.startsWith(month));
    assert.equal(detail.period_trades.length, expectedCount); assert.equal(detail.summary.net_profit, expectedNet);
    assert.equal(total(detail.period_trades.map(row => row.period_pnl)), expectedNet);
    assert.equal(total(events.map(event => event.pnl)), expectedNet); assert.equal(total(detail.daily.map(day => day.pnl)), expectedNet);
    assert.equal(detail.performance_equity[0].value, opening); assert.equal(detail.performance_equity.at(-1).value, ending);
    assert.ok(detail.period_trades.every(row => row.pnl === row.period_pnl && row.pnl === row.lifetime_pnl && row.status === 'closed'));
    for (const day of detail.daily) {
      const closes = events.filter(event => event.date === day.date);
      assert.equal(day.close_count, closes.length); assert.equal(day.closed_trades, day.trades);
      assert.equal(day.breakeven, day.closed_trades - day.wins - day.losses); assert.equal(day.r_trades_count, day.trades);
    }
  }
});

test('demo analytics group only the selected period and reconcile without inventing setup labels', () => {
  const detail = getDemoDetail('2026-11');
  for (const dimension of ['sessions','instruments']) {
    const rows = detail.analytics[dimension]; assert.ok(rows.length > 0);
    assert.equal(total(rows.map(row => row.net_profit)), detail.summary.net_profit);
    assert.equal(rows.reduce((sum, row) => sum + row.trade_count, 0), detail.period_trades.length);
    assert.equal(rows.reduce((sum, row) => sum + row.closed_trades, 0), detail.summary.total_trades);
  }
  assert.equal(detail.analytics.setups.length, 1); assert.equal(detail.analytics.setups[0].key, '');
  assert.equal(detail.analytics.setups[0].label, 'Untagged');
  assert.equal(detail.analytics.setups[0].net_profit, detail.summary.net_profit);
  assert.ok(detail.trades.every(row => row.setup_tags.length === 0));
});

test('empty sample periods retain correct opening cash and expose empty current-contract collections', () => {
  for (const [month, value] of [['2025-12',25000], ['2027-01',54877.48]]) {
    const detail = getDemoDetail(month);
    assert.deepEqual(detail.period_trades, []); assert.deepEqual(detail.daily, []);
    assert.deepEqual(detail.performance_equity.map(point => point.value), [value]);
    assert.equal(detail.summary.net_profit, 0); assert.equal(detail.summary.total_trades, 0);
    for (const dimension of ['sessions','instruments','setups']) assert.deepEqual(detail.analytics[dimension], []);
    assert.equal(detail.cash_flow_summary.count, 0); assert.ok(detail.months.includes(month));
    assert.doesNotThrow(() => JSON.stringify(detail));
  }
});

test('sample responses contain no ownership/storage internals and cannot mutate the shared seeded ledger', () => {
  const original = getDemoDetail('2026-11'), expected = JSON.stringify(original), mutated = getDemoDetail('2026-11');
  assert.equal(/"(?:owner_id|profile_id|user_id|review_json|setup_tags_json|partial_closes_json|import_key|risk_outcome|mutation_token)"\s*:/.test(expected), false);
  assert.ok(original.trades.every(row => !row.review && row.notes.includes('Synthetic demo entry')));
  mutated.trades[0].pnl = 123456;
  mutated.trades[0].partial_closes.push({tp_hit: 1, pnl: 999});
  mutated.close_events[0].pnl = 999; mutated.close_events[0].partial_indices.push(99);
  mutated.lifetime_summary.status_counts.closed = 0; mutated.analytics.sessions[0].net_profit = 0;
  assert.equal(JSON.stringify(getDemoDetail('2026-11')), expected);
});
