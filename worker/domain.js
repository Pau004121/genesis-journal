// Pure journal accounting. All settled money uses integer cents, with decimal
// half-up rounding. The database keeps raw inputs; replay derives the ledger.

function finite(value, label, min = -Infinity, max = Infinity) {
  const number = Number(value);
  if (value === null || value === '' || !Number.isFinite(number) || number < min || number > max)
    throw new Error(`${label} must be a finite number between ${min} and ${max}.`);
  return number;
}

function decimalRatio(value) {
  const text = String(value).toLowerCase();
  const [mantissa, exponent = '0'] = text.split('e');
  const negative = mantissa.startsWith('-');
  const digits = mantissa.replace(/^[+-]/, '').split('.');
  const places = (digits[1] || '').length - Number(exponent);
  let numerator = BigInt((digits[0] || '0') + (digits[1] || ''));
  let denominator = 1n;
  if (places >= 0) denominator = 10n ** BigInt(places);
  else numerator *= 10n ** BigInt(-places);
  return [negative ? -numerator : numerator, denominator];
}

function roundedRatio(numerator, denominator) {
  const negative = numerator < 0n;
  const absolute = negative ? -numerator : numerator;
  const rounded = (absolute + denominator / 2n) / denominator;
  const result = Number(negative ? -rounded : rounded);
  if (!Number.isSafeInteger(result)) throw new Error('Balance exceeds the supported money range.');
  return result;
}

export function moneyCents(value) {
  const numeric = finite(value, 'Money');
  const [numerator, denominator] = decimalRatio(numeric);
  return roundedRatio(numerator * 100n, denominator);
}

export function multiplyCents(cents, factor, divisor = 1) {
  const numeric = finite(factor, 'Multiplier');
  const [numerator, denominator] = decimalRatio(numeric);
  return roundedRatio(BigInt(cents) * numerator, denominator * BigInt(divisor));
}

export const roundMoney = value => moneyCents(value) / 100;
const MAX_CASH_CENTS = 2 ** 52 - 1;
export const MAX_CASH_RISK = MAX_CASH_CENTS / 100;
const round = (value, digits = 3) => Number(value.toFixed(digits));

function knownNumber(value) {
  if (!['number', 'string'].includes(typeof value) || (typeof value === 'string' && !value.trim())) return null;
  if (typeof value === 'string' && !/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function takeProfit(value) {
  if (value === null || value === undefined) return null;
  const numeric = knownNumber(value);
  if (numeric === null || !Number.isInteger(numeric) || numeric < 0 || numeric > 1000)
    throw new Error('TP hit must be a whole number between 0 and 1000, or unrecorded.');
  return numeric;
}

function fibTarget(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.length > 80 || /[\u0000-\u001f\u007f]/.test(value))
    throw new Error('Fib target must be a single line of up to 80 characters.');
  return value.trim() || null;
}

export function normalizeTradeStatus(status = 'closed', remaining) {
  if (!['open', 'partial', 'closed'].includes(status)) throw new Error('Status must be open, partial, or closed.');
  const numeric = remaining === undefined ? status === 'open' ? 100 : status === 'closed' ? 0 : null : knownNumber(remaining);
  const value = numeric === null || numeric < 0 || numeric > 100 ? null : roundMoney(numeric);
  if (value === null || (status === 'open' && value !== 100) || (status === 'closed' && value !== 0)
      || (status === 'partial' && !(value > 0 && value < 100)))
    throw new Error('Remaining percent must be 100 for open, 0 for closed, or between 0 and 100 for partial trades.');
  return {status, remaining_percent: value};
}

export function normalizeSetupTags(value) {
  if (value === null || value === undefined) return [];
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch { throw new Error('Setup tags must be a valid array.'); } }
  if (!Array.isArray(value) || value.length > 10) throw new Error('Choose up to 10 setup tags.');
  const seen = new Set(), result = [];
  for (const tag of value) {
    if (typeof tag !== 'string' || !tag.trim() || tag.trim().length > 40 || /[\u0000-\u001f\u007f]/.test(tag)) throw new Error('Each setup tag must contain 1–40 characters on one line.');
    const label = tag.trim(), key = label.toLowerCase();
    if (!seen.has(key)) { seen.add(key); result.push(label); }
  }
  return result;
}

export function normalizeReview(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch { throw new Error('Review must be a valid object.'); } }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Review must be an object.');
  const result = {};
  for (const [field, maximum] of [['entry_reason', 1000], ['mistakes', 1000], ['lessons', 2000]]) {
    const input = value[field] ?? '';
    if (typeof input !== 'string' || input.length > maximum) throw new Error(`${field.replaceAll('_', ' ')} supports up to ${maximum} characters.`);
    result[field] = input.trim();
  }
  result.plan_followed = value.plan_followed ?? null;
  if (![null, 'yes', 'partly', 'no'].includes(result.plan_followed)) throw new Error('Plan followed must be yes, partly, no, or unrecorded.');
  return result;
}

export function summarizeCashFlows(flows = []) {
  let deposits = 0n, withdrawals = 0n, depositCount = 0, withdrawalCount = 0;
  for (const flow of flows) {
    const cents = BigInt(moneyCents(finite(flow.amount, 'Cash-flow amount', 0.01, MAX_CASH_RISK)));
    if (flow.type === 'deposit') { deposits += cents; depositCount++; }
    else if (flow.type === 'withdrawal') { withdrawals += cents; withdrawalCount++; }
    else throw new Error('Cash-flow type must be deposit or withdrawal.');
  }
  return {deposits: boundedCents(deposits, 'Deposits') / 100, withdrawals: boundedCents(withdrawals, 'Withdrawals') / 100,
    net_funding: boundedCents(deposits - withdrawals, 'Net funding') / 100,
    count: flows.length, deposit_count: depositCount, withdrawal_count: withdrawalCount};
}

function closeDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || +value.slice(0, 4) < 1 || +value.slice(0, 4) > 2100)
    throw new Error('Partial close date must be a valid YYYY-MM-DD date no later than 2100-12-31.');
  const parsed = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) throw new Error('Partial close date is invalid.');
  return value;
}

function closeTime(value) {
  if (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new Error('Partial close time must use HH:MM from 00:00 to 23:59.');
  return value;
}

export function normalizePartialCloses(value) {
  if (value === null || value === undefined) return [];
  if (typeof value === 'string') {
    if (value.length > 20000) throw new Error('Partial closes exceed the supported size.');
    try { value = JSON.parse(value); } catch { throw new Error('Partial closes must contain valid JSON.'); }
  }
  if (!Array.isArray(value) || value.length > 50) throw new Error('Record up to 50 partial closes as an array.');
  return value.map(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row) || knownNumber(row.pnl) === null)
      throw new Error('Each partial close needs a finite signed P&L amount.');
    return {tp_hit: takeProfit(row.tp_hit), pnl: roundMoney(finite(row.pnl, 'Partial close P&L', -MAX_CASH_RISK, MAX_CASH_RISK)),
      ...(row.date !== undefined ? {date: closeDate(row.date)} : {}), ...(row.time !== undefined ? {time: closeTime(row.time)} : {})};
  });
}

function boundedCents(value, label) {
  if (value > BigInt(MAX_CASH_CENTS) || value < -BigInt(MAX_CASH_CENTS)) throw new Error(`${label} exceeds the supported money range.`);
  return Number(value);
}

export function partialCloseTotal(rows) {
  const cents = rows.reduce((sum, row) => sum + BigInt(moneyCents(row.pnl)), 0n);
  return boundedCents(cents, 'Partial close total') / 100;
}

function partialRows(trade) {
  return normalizePartialCloses(trade.partial_closes_json ?? trade.partial_closes);
}

function targetHits(rows, fallback) {
  const tags = [...new Set(rows.length ? rows.map(row => row.tp_hit).filter(tag => tag !== null) : fallback === null ? [] : [fallback])];
  const positive = tags.filter(tag => tag > 0).sort((a, b) => a - b);
  return positive.length ? positive : tags.includes(0) ? [0] : [];
}

function stamp(trade) {
  let value = trade.exit_time || trade.entry_time;
  if (!value) {
    const date = String(trade.date || '');
    let time = String(trade.time || '00:00:00');
    if (/^\d{2}:\d{2}$/.test(time)) time += ':00';
    value = `${date}T${time}`;
  }
  const text = String(value);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/.test(text))
    throw new Error('Trade date and time must be valid ISO date/time values.');
  const parsed = new Date(/[Zz]|[+-]\d{2}:\d{2}$/.test(text) ? text : `${text}Z`);
  if (!Number.isFinite(parsed.getTime())) throw new Error('Trade date and time are invalid.');
  // Date parses February 30 by rolling to March. Reject impossible local dates.
  const datePart = text.slice(0, 10);
  const dateCheck = new Date(`${datePart}T00:00:00Z`);
  if (dateCheck.toISOString().slice(0, 10) !== datePart) throw new Error('Trade date is invalid.');
  return parsed.toISOString().slice(0, 19);
}

export function summarizeTrades(trades = [], initialBalance = 25000) {
  const initial = moneyCents(initialBalance);
  let running = initial, peak = initial, drawdown = 0, drawdownPct = peak > 0 ? 0 : null;
  let wins = 0, losses = 0, grossWin = 0, grossLoss = 0, winStreak = 0, lossStreak = 0;
  let longestWin = 0, longestLoss = 0, sumR = 0, sumRR = 0, totalVolume = 0;
  let rCount = 0, rrCount = 0, tpCount = 0;
  const tpCounts = {};
  const partialPnl = {}, partialCount = {};
  let best = null, worst = null, net = 0, closedNet = 0, closedCount = 0, realizedCount = 0;
  const statusCounts = {open: 0, partial: 0, closed: 0};
  for (const trade of trades) {
    const status = trade.status ?? 'closed', closed = status === 'closed';
    if (Object.hasOwn(statusCounts, status)) statusCounts[status]++;
    const realized = trade.has_realized_pnl !== false && trade.has_realized_pnl !== 0 && trade.pnl !== null;
    const pnl = realized ? moneyCents(trade.pnl ?? 0) : 0;
    if (realized) realizedCount++;
    net += pnl;
    if (closed) {
      closedCount++; closedNet += pnl;
      if (pnl > 0) { wins++; grossWin += pnl; winStreak++; lossStreak = 0; }
      else if (pnl < 0) { losses++; grossLoss -= pnl; lossStreak++; winStreak = 0; }
      else { winStreak = 0; lossStreak = 0; }
      longestWin = Math.max(longestWin, winStreak); longestLoss = Math.max(longestLoss, lossStreak);
      best = best === null ? pnl : Math.max(best, pnl); worst = worst === null ? pnl : Math.min(worst, pnl);
    }
    running += pnl; peak = Math.max(peak, running); drawdown = Math.max(drawdown, peak - running);
    if (peak > 0) drawdownPct = Math.max(drawdownPct || 0, (peak - running) / peak * 100);
    const r = knownNumber(trade.r_multiple), rr = knownNumber(trade.planned_rr);
    if (closed && r !== null) { sumR += r; rCount++; }
    if (closed && rr !== null && rr > 0) { sumRR += rr; rrCount++; }
    if (!realized) continue;
    const closes = partialRows(trade);
    const tp = typeof trade.tp_hit === 'number' && Number.isInteger(trade.tp_hit) && trade.tp_hit >= 0 && trade.tp_hit <= 1000 ? trade.tp_hit : null;
    const hits = targetHits(closes, tp);
    for (const tag of hits) tpCounts[tag] = (tpCounts[tag] || 0) + 1;
    if (hits.length) tpCount++;
    for (const close of closes) if (close.tp_hit !== null) {
      partialPnl[close.tp_hit] = (partialPnl[close.tp_hit] ?? 0n) + BigInt(moneyCents(close.pnl));
      partialCount[close.tp_hit] = (partialCount[close.tp_hit] || 0) + 1;
    }
    totalVolume += finite(trade.quantity ?? 0, 'Quantity');
  }
  const count = closedCount;
  const averageWin = wins ? grossWin / wins / 100 : 0;
  const averageLoss = losses ? -grossLoss / losses / 100 : 0;
  return {
    total_trades: count, journal_trade_count: trades.length, realized_trade_count: realizedCount,
    status_counts: statusCounts, closed_trades_count: count, open_trades_count: statusCounts.open, partial_trades_count: statusCounts.partial,
    wins, losses, breakeven: count - wins - losses,
    win_rate: count ? round(wins / count * 100, 2) : 0,
    net_profit: net / 100, closed_net_profit: closedNet / 100, profit_factor: grossLoss ? round(grossWin / grossLoss) : null,
    avg_win: roundMoney(averageWin), avg_loss: roundMoney(averageLoss),
    best_trade: (best || 0) / 100, worst_trade: (worst || 0) / 100,
    expectancy: count ? roundMoney(closedNet / count / 100) : 0,
    avg_r: rCount ? round(sumR / rCount) : trades.length ? null : 0,
    avg_rr: rrCount ? round(sumRR / rrCount) : trades.length ? null : 0,
    total_r: rCount ? round(sumR, 4) : trades.length ? null : 0,
    r_trades_count: rCount, rr_trades_count: rrCount,
    tp_hit_counts: tpCounts, tp_recorded_count: tpCount,
    tp_partial_pnl: Object.fromEntries(Object.entries(partialPnl).map(([tag, value]) => [tag, boundedCents(value, 'Partial TP P&L') / 100])),
    tp_partial_count: partialCount,
    max_drawdown: drawdown / 100,
    max_drawdown_pct: drawdownPct === null ? null : round(drawdownPct, 2),
    consecutive_wins: longestWin, consecutive_losses: longestLoss,
    total_volume: round(totalVolume, 6), final_balance: (initial + net) / 100,
    return_pct: initial > 0 ? round(net / initial * 100, 2) : null,
    gross_profit: grossWin / 100, gross_loss: grossLoss / 100,
    realized_rr: wins && losses ? round(averageWin / Math.abs(averageLoss)) : null,
  };
}

export function closeEventDrawdown(events, initialBalance) {
  let cash = moneyCents(initialBalance), peak = cash, drawdown = 0, percentage = peak > 0 ? 0 : null;
  for (const event of events) {
    cash += moneyCents(event.pnl); peak = Math.max(peak, cash); drawdown = Math.max(drawdown, peak - cash);
    if (peak > 0) percentage = Math.max(percentage || 0, (peak - cash) / peak * 100);
  }
  return {max_drawdown: drawdown / 100, max_drawdown_pct: percentage === null ? null : round(percentage, 2)};
}

function parentStamp(trade) {
  // Derived exit_time can be the last dated partial. The original form clock
  // remains the inheritance anchor when replay receives API response rows.
  return trade.date !== undefined ? stamp({date: trade.date, time: trade.time}) : stamp(trade);
}

export function normalizeOpenedAt(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value))
    throw new Error('Opened at must use YYYY-MM-DDTHH:MM, or be null when unknown.');
  closeDate(value.slice(0, 10)); closeTime(value.slice(11));
  return value;
}

const parentTie = (a, b) => String(a.input.created_at || '').localeCompare(String(b.input.created_at || '')) || a.id.localeCompare(b.id);

export function replayTrades(profile, trades = [], cashFlows = []) {
  const starting = moneyCents(finite(profile.starting_balance, 'Starting balance', 100, 100000000));
  const defaultRisk = finite(profile.risk_percent ?? 1, 'Risk percent', 0.01, 10);
  if (!Array.isArray(trades) || trades.length > 5000) throw new Error('A journal supports at most 5,000 trades.');
  const ids = new Set();
  const parents = trades.map((input, index) => {
    const id = String(input.id ?? `trade-${index}`), anchor = parentStamp(input), closes = partialRows(input);
    if (ids.has(id)) throw new Error('Each journal trade must have a unique ID.'); ids.add(id);
    const state = normalizeTradeStatus(input.status, input.remaining_percent);
    const specified = closes.length > 0 || input.actual_pnl_input != null || input.risk_amount_input != null || (input.risk_percent != null && input.outcome != null);
    const realized = input.has_realized_pnl === undefined ? state.status !== 'open' || specified : input.has_realized_pnl === true || input.has_realized_pnl === 1;
    if (!realized && state.status !== 'open') throw new Error('Partial and closed trades need a recorded realized P&L result.');
    const actual = realized && (closes.length > 0 || (input.actual_pnl_input !== null && input.actual_pnl_input !== undefined));
    const cashRisk = !actual && input.risk_amount_input !== null && input.risk_amount_input !== undefined;
    let riskPercent = null, rr = null, outcome = null, fixedRisk = null, actualPnl = null;
    if (actual || !realized) {
      if (realized) {
        if (!closes.length && knownNumber(input.actual_pnl_input) === null) throw new Error('Actual P&L must be a finite signed dollar amount.');
        actualPnl = closes.length ? moneyCents(partialCloseTotal(closes)) : moneyCents(finite(input.actual_pnl_input, 'Actual P&L', -MAX_CASH_RISK, MAX_CASH_RISK));
      }
      if (input.actual_planned_rr_input !== null && input.actual_planned_rr_input !== undefined) {
        if (knownNumber(input.actual_planned_rr_input) === null) throw new Error('Planned R:R must be a finite positive number.');
        rr = finite(input.actual_planned_rr_input, 'Planned R:R', 0.01, 100);
      }
    } else {
      riskPercent = cashRisk ? null : finite(input.risk_percent ?? defaultRisk, 'Risk percent', 0.01, 10);
      rr = finite(input.planned_rr, 'Planned R:R', 0.01, 100); outcome = String(input.risk_outcome ?? input.outcome ?? input.realized_outcome ?? '').toLowerCase();
      if (!['win', 'loss', 'breakeven'].includes(outcome)) throw new Error('Outcome must be win, loss, or breakeven.');
      if (cashRisk && (typeof input.risk_amount_input === 'boolean' || typeof input.risk_amount_input === 'object')) throw new Error('Risk amount must be a positive dollar amount.');
      if (cashRisk) fixedRisk = moneyCents(finite(input.risk_amount_input, 'Risk amount', 0.01, MAX_CASH_RISK));
    }
    const fallback = closes.length ? null : takeProfit(input.tp_hit), groups = new Map();
    closes.forEach((close, partialIndex) => {
      const clock = stamp({date: close.date ?? anchor.slice(0, 10), time: close.time ?? anchor.slice(11, 19)});
      if (!groups.has(clock)) groups.set(clock, {clock, indices: [], rows: []});
      const group = groups.get(clock); group.indices.push(partialIndex); group.rows.push(close);
    });
    const monthTotals = new Map();
    for (const group of groups.values()) {
      group.pnl = moneyCents(partialCloseTotal(group.rows));
      const month = group.clock.slice(0, 7); monthTotals.set(month, (monthTotals.get(month) ?? 0n) + BigInt(group.pnl));
    }
    for (const total of monthTotals.values()) boundedCents(total, 'Period P&L');
    if (!groups.size && realized) groups.set(anchor, {clock: anchor, indices: [], rows: [], pnl: actualPnl});
    const openedAt = normalizeOpenedAt(input.opened_at);
    const firstClose = [...groups.keys()].sort()[0];
    if (openedAt && firstClose && `${openedAt}:00` > firstClose) throw new Error('Opened at cannot be after the first realized close.');
    return {id, input, anchor, closes, openedAt, actual, cashRisk: realized && cashRisk, realized, ...state,
      setupTags: normalizeSetupTags(input.setup_tags_json ?? input.setup_tags), review: normalizeReview(input.review_json ?? input.review),
      riskPercent, rr, outcome, fixedRisk, actualPnl,
      fallback, groups: [...groups.values()], events: [], risk: null, pnl: 0n};
  });
  if (!Array.isArray(cashFlows) || cashFlows.length > 5000) throw new Error('A journal supports up to 5,000 cash flows.');
  const flows = cashFlows.map((input, index) => {
    if (!['deposit', 'withdrawal'].includes(input.type) || knownNumber(input.amount) === null) throw new Error('Cash flows need a valid type and positive amount.');
    const amount = moneyCents(finite(input.amount, 'Cash-flow amount', 0.005, MAX_CASH_RISK));
    if (amount < 1) throw new Error('Cash-flow amount must settle to at least $0.01.');
    const date = closeDate(input.date), time = closeTime(input.time ?? '12:00');
    return {id: String(input.id ?? `flow-${index}`), type: input.type, amount: amount / 100, cents: amount,
      clock: `${date}T${time}:00`, created_at: input.created_at ?? ''};
  });
  const settlements = [...parents.flatMap(parent => parent.groups.map(group => ({kind: 'trade', parent, group, clock: group.clock,
    created: parent.input.created_at || '', key: parent.id, index: group.indices[0] ?? -1}))),
    ...flows.map(flow => ({kind: 'cash_flow', flow, clock: flow.clock, created: flow.created_at, key: flow.id, index: -1}))]
    .sort((a, b) => a.clock.localeCompare(b.clock) || (a.kind === b.kind ? 0 : a.kind === 'cash_flow' ? -1 : 1)
      || String(a.created).localeCompare(String(b.created)) || a.key.localeCompare(b.key) || a.index - b.index);
  let cash = starting, performance = starting;
  const events = [], cashEvents = [], equity = [], performanceEquity = [];
  if (settlements.length) {
    const date = settlements[0].clock.slice(0, 10) + 'T00:00:00';
    equity.push({date, value: starting / 100}); performanceEquity.push({date, value: starting / 100});
  }
  for (const settlement of settlements) {
    if (settlement.kind === 'cash_flow') {
      const flow = settlement.flow, before = cash, change = flow.type === 'deposit' ? flow.cents : -flow.cents;
      cash += change;
      if (!Number.isSafeInteger(cash) || Math.abs(cash) > MAX_CASH_CENTS) throw new Error('Balance exceeds the supported money range.');
      cashEvents.push({id: `cash:${flow.id}`, kind: 'cash_flow', cash_flow_id: flow.id, trade_id: null, type: flow.type,
        date: flow.clock.slice(0, 10), time: flow.clock.slice(11, 16), exit_time: flow.clock, amount: flow.amount,
        cash_change: change / 100, pnl: 0, close_count: 0, partial_index: null, partial_indices: [],
        balance_before: before / 100, balance_after: cash / 100, performance_before: performance / 100, performance_after: performance / 100});
      equity.push({date: flow.clock, value: cash / 100}); performanceEquity.push({date: flow.clock, value: performance / 100});
      continue;
    }
    const {parent, group} = settlement;
    let pnl = group.pnl;
    if (!parent.actual) {
      parent.risk = parent.cashRisk ? parent.fixedRisk : cash > 0 ? multiplyCents(cash, parent.riskPercent, 100) : 0;
      if (parent.cashRisk && parent.risk > cash) throw new Error(`Risk amount exceeds the available balance before the trade on ${group.clock.slice(0, 10)}. Choose a smaller amount or adjust earlier trades.`);
      pnl = parent.outcome === 'win' ? multiplyCents(parent.risk, parent.rr) : parent.outcome === 'loss' ? -parent.risk : 0;
    }
    const before = cash, performanceBefore = performance; cash += pnl; performance += pnl;
    if (!Number.isSafeInteger(cash) || !Number.isSafeInteger(performance)
      || ((parent.actual || parent.cashRisk) && (Math.abs(cash) > MAX_CASH_CENTS || Math.abs(performance) > MAX_CASH_CENTS))) throw new Error('Balance exceeds the supported money range.');
    parent.pnl += BigInt(pnl);
    const hits = targetHits(group.rows, parent.fallback), partialIndex = group.indices.length === 1 ? group.indices[0] : null;
    const event = {id: `${parent.id}:${group.indices.length ? group.indices.join('-') : 'single'}`, kind: 'trade', cash_flow_id: null, trade_id: parent.id,
      partial_index: partialIndex, partial_indices: group.indices.slice(), close_count: group.rows.length || 1,
      date: group.clock.slice(0, 10), time: group.clock.slice(11, 16), exit_time: group.clock,
      pnl: pnl / 100, amount: pnl / 100, cash_change: pnl / 100, tp_hit: hits.length ? hits.at(-1) : null, tp_hits: hits,
      symbol: parent.input.symbol, side: ({buy: 'long', sell: 'short'})[parent.input.side] || parent.input.side || 'long',
      session: parent.input.session ?? 'unspecified', planned_rr: parent.rr,
      risk_amount: parent.actual ? null : parent.risk / 100, risk_percent: parent.riskPercent,
      r_multiple: parent.actual ? null : parent.risk ? round(pnl / parent.risk, 4) : 0,
      balance_before: before / 100, balance_after: cash / 100, performance_before: performanceBefore / 100, performance_after: performance / 100};
    events.push(event); cashEvents.push(event); parent.events.push(event); equity.push({date: group.clock, value: cash / 100});
    performanceEquity.push({date: group.clock, value: performance / 100});
  }
  const result = parents.map(parent => {
    const {partial_closes_json: _storedCloses, setup_tags_json: _tags, review_json: _review, import_key: _importKey, ...inputs} = parent.input;
    const first = parent.events[0], last = parent.events.at(-1), pnl = Number(parent.pnl);
    if (!Number.isSafeInteger(pnl)) throw new Error('Trade P&L exceeds the supported money range.');
    const hits = targetHits(parent.closes, parent.fallback);
    const realizedOutcome = parent.realized ? pnl > 0 ? 'win' : pnl < 0 ? 'loss' : 'breakeven' : null;
    return {...inputs, id: parent.id, source: parent.input.import_key ? 'csv' : parent.input.source || 'manual',
      status: parent.status, remaining_percent: parent.remaining_percent, has_realized_pnl: parent.realized,
      setup_tags: parent.setupTags, review: parent.review, realized_outcome: realizedOutcome,
      opened_at: parent.openedAt, bookmarked: parent.input.bookmarked === true || parent.input.bookmarked === 1,
      duration_minutes: parent.status === 'closed' && parent.openedAt && last
        ? (Date.parse(`${last.exit_time}Z`) - Date.parse(`${parent.openedAt}:00Z`)) / 60000 : null,
      risk_outcome: parent.actual || !parent.realized ? null : parent.outcome,
      outcome: parent.status === 'closed' ? realizedOutcome : null,
      side: first?.side ?? parent.input.side ?? 'long', date: parent.anchor.slice(0, 10), time: parent.anchor.slice(11, 16),
      risk_percent: parent.riskPercent, risk_amount_input: parent.cashRisk ? parent.risk / 100 : null,
      actual_pnl_input: parent.actual ? pnl / 100 : null, actual_planned_rr_input: parent.actual || !parent.realized ? parent.rr : null,
      partial_closes: parent.closes, tp_hits: hits, tp_hit: hits.length ? hits.at(-1) : null, fib_target: fibTarget(parent.input.fib_target),
      planned_rr: parent.rr, risk_amount: parent.actual || !parent.realized ? null : parent.risk / 100, pnl: parent.realized ? pnl / 100 : null,
      r_multiple: parent.actual || !parent.realized ? null : parent.risk ? round(pnl / parent.risk, 4) : 0,
      balance_before: first?.balance_before ?? null, balance_after: last?.balance_after ?? null,
      entry_time: parent.anchor, exit_time: last?.exit_time ?? parent.anchor, first_close_time: first?.exit_time ?? null, last_close_time: last?.exit_time ?? null,
      close_count: parent.realized ? parent.closes.length || 1 : 0, entry_price: null, exit_price: null, stop_loss: null, take_profit: null, quantity: null};
  }).sort((a, b) => a.exit_time.localeCompare(b.exit_time) || String(a.created_at || '').localeCompare(String(b.created_at || '')) || a.id.localeCompare(b.id));
  const funding = summarizeCashFlows(flows);
  const summary = {...summarizeTrades(result, starting / 100), ...closeEventDrawdown(events, starting / 100),
    final_balance: cash / 100, performance_balance: performance / 100, ...funding, cash_flow_count: funding.count};
  if (funding.count) summary.return_pct = null;
  return {trades: result, close_events: events, cash_events: cashEvents, equity, performance_equity: performanceEquity,
    cash_flow_summary: funding, summary, final_balance: cash / 100};
}

export function projectTradesForEvents(trades, events) {
  const parents = new Map(trades.map(trade => [String(trade.id), trade])), grouped = new Map();
  for (const event of events) {
    if (!grouped.has(event.trade_id)) grouped.set(event.trade_id, []);
    grouped.get(event.trade_id).push(event);
  }
  return [...grouped].map(([id, closes]) => {
    const parent = parents.get(String(id));
    if (!parent) throw new Error('Close event parent trade is missing.');
    const indices = [...new Set(closes.flatMap(event => event.partial_indices))].sort((a, b) => a - b);
    const rows = indices.map(index => parent.partial_closes[index]);
    const cents = closes.reduce((sum, event) => sum + BigInt(moneyCents(event.pnl)), 0n), numeric = Number(cents);
    if (!Number.isSafeInteger(numeric)) throw new Error('Period P&L exceeds the supported money range.');
    const pnl = numeric / 100, first = closes[0], last = closes.at(-1), hits = targetHits(rows, parent.partial_closes.length ? null : parent.tp_hit);
    return {...parent, parent_date: parent.date, parent_time: parent.time, date: last.date, time: last.time,
      pnl, period_pnl: pnl, lifetime_pnl: parent.pnl, realized_outcome: pnl > 0 ? 'win' : pnl < 0 ? 'loss' : 'breakeven',
      outcome: (parent.status ?? 'closed') === 'closed' ? pnl > 0 ? 'win' : pnl < 0 ? 'loss' : 'breakeven' : null,
      actual_pnl_input: parent.actual_pnl_input !== null ? pnl : null,
      partial_closes: rows, partial_indices: indices, close_count: closes.reduce((sum, event) => sum + event.close_count, 0),
      tp_hits: hits, tp_hit: hits.length ? hits.at(-1) : null,
      exit_time: last.exit_time, first_close_time: first.exit_time, last_close_time: last.exit_time,
      balance_before: first.balance_before, balance_after: last.balance_after};
  }).sort((a, b) => a.exit_time.localeCompare(b.exit_time) || String(a.created_at || '').localeCompare(String(b.created_at || '')) || a.id.localeCompare(b.id));
}
