import { replayTrades, summarizeTrades, roundMoney, projectTradesForEvents, closeEventDrawdown } from './domain.js';
import { buildAnalytics } from './analytics.js';
import { buildBehavioralAnalytics } from './behavioral-analytics.js';

// This public sample is generated from a fixed seed. It contains no user data.
function randomGenerator(seed) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

const PROFILE = Object.freeze({
  id: 'demo', handle: 'demo', display_name: 'Growth portfolio', name: 'Growth portfolio',
  starting_balance: 25000, initial_balance: 25000, risk_percent: 0.4,
  currency: 'USD', is_public: true, source: 'demo', type: 'demo',
  created_at: '2026-01-01T00:00:00', symbol: 'XAUUSD', strategy: 'Illustrative journal',
});

function sampleInputs() {
  const random = randomGenerator(24891);
  // Keep the four seeded choices so this label change never changes money.
  const symbols = ['XAUUSD', 'XAUUSD', 'XAUUSD', 'XAUUSD'];
  const rewards = [1.5, 2, 2, 2.5, 3];
  const trades = [];
  let sequence = 1;
  for (let month = 0; month < 11; month++) {
    const last = month === 10 ? 28 : new Date(Date.UTC(2026, month + 1, 0)).getUTCDate();
    for (let day = 1; day <= last; day++) {
      const date = new Date(Date.UTC(2026, month, day));
      if ([0, 6].includes(date.getUTCDay())) continue;
      const countRoll = random();
      const count = countRoll < 0.16 ? 0 : countRoll < 0.66 ? 1 : countRoll < 0.91 ? 2 : 3;
      for (let index = 0; index < count; index++) {
        const roll = random();
        const winProbability = [2, 6, 9].includes(month) ? 0.44 : 0.54;
        trades.push({
          id: `DEMO-${String(sequence++).padStart(4, '0')}`,
          date: date.toISOString().slice(0, 10), time: `${String(7 + index * 4).padStart(2, '0')}:${String(Math.floor(random() * 60)).padStart(2, '0')}`,
          symbol: symbols[Math.floor(random() * symbols.length)], side: random() < 0.5 ? 'long' : 'short',
          session: ['asia','london','overlap'][index % 3],
          planned_rr: rewards[Math.floor(random() * rewards.length)], risk_percent: 0.4,
          outcome: roll < winProbability ? 'win' : roll > 0.975 ? 'breakeven' : 'loss',
          source: 'demo', strategy: 'Illustrative journal', commission_paid: 0,
          notes: 'Synthetic demo entry. These are illustrative results, not historical market trades.',
        });
      }
    }
  }
  // Entry clocks are explicitly synthetic, like the rest of this sample journal.
  // No random draws are added, so every previously published result stays fixed.
  const durations = [10, 35, 90, 300, 1500, 4800, 12000];
  return trades.map((trade, index) => ({...trade, opened_at: new Date(
    Date.parse(`${trade.date}T${trade.time}:00Z`) - durations[index % durations.length] * 60000
  ).toISOString().slice(0, 16)}));
}

const LEDGER = replayTrades(PROFILE, sampleInputs());

export function getDemoDetail(month = '2026-11') {
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('Choose a valid month in YYYY-MM format.');
  const events = LEDGER.close_events;
  const selectedEvents = events.filter(event => event.exit_time.startsWith(month));
  const selected = projectTradesForEvents(LEDGER.trades, selectedEvents);
  const previous = events.filter(event => event.exit_time.slice(0, 7) < month);
  const opening = previous.at(-1)?.performance_after ?? PROFILE.starting_balance;
  const equity = [{ date: `${month}-01T00:00:00`, value: opening }];
  const days = new Map();
  let running = opening;
  for (const trade of selected) {
    running = roundMoney(running + trade.pnl);
    equity.push({ date: trade.exit_time, value: running });
    const day = days.get(trade.date) || { date: trade.date, pnl: 0, trades: 0, closed_trades: 0,
      wins: 0, losses: 0, breakeven: 0, close_count: 0, r_multiple: 0, r_trades_count: 0 };
    day.pnl = roundMoney(day.pnl + trade.pnl);
    day.trades++;
    day.closed_trades++;
    day.wins += Number(trade.pnl > 0);
    day.losses += Number(trade.pnl < 0);
    day.breakeven += Number(trade.pnl === 0);
    day.close_count += trade.close_count;
    day.r_multiple = Math.round((day.r_multiple + trade.r_multiple) * 10000) / 10000;
    day.r_trades_count += Number(typeof trade.r_multiple === 'number');
    days.set(trade.date, day);
  }
  const visibleTrade = trade => {
    const { risk_outcome, bookmarked, ...result } = trade;
    return { ...result, images: [] };
  };
  const funding = { ...LEDGER.cash_flow_summary };
  return structuredClone({
    profile: { ...PROFILE, balance: LEDGER.final_balance, equity: LEDGER.final_balance,
      performance_balance: LEDGER.summary.performance_balance,
      trade_count: LEDGER.trades.length, closed_trade_count: LEDGER.summary.total_trades, open_trade_count: 0,
      deposits: 0, withdrawals: 0, net_funding: 0, cash_flow_count: 0 },
    summary: { ...summarizeTrades(selected, opening), ...closeEventDrawdown(selectedEvents, opening),
      ...funding, cash_flow_count: 0, performance_balance: running }, lifetime_summary: { ...LEDGER.summary },
    trades: LEDGER.trades.map(visibleTrade), period_trades: selected.map(visibleTrade),
    open_trades: [], cash_flows: [], cash_flow_summary: funding, period_cash_flow_summary: { ...funding },
    close_events: events.map(event => ({ ...event })), cash_events: events.map(event => ({ ...event })),
    analytics: {...buildAnalytics(selected, opening, selectedEvents), behavioral: buildBehavioralAnalytics(selected)},
    daily: [...days.values()], equity, performance_equity: equity.map(point => ({ ...point })),
    months: [...new Set([...LEDGER.trades.map(trade => trade.date.slice(0, 7)), month])].sort(),
    selected_month: month, config: {}, is_owner: false,
  });
}
