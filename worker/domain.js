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
    return {tp_hit: takeProfit(row.tp_hit), pnl: roundMoney(finite(row.pnl, 'Partial close P&L', -MAX_CASH_RISK, MAX_CASH_RISK))};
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
  let best = null, worst = null, net = 0;
  for (const trade of trades) {
    const pnl = moneyCents(trade.pnl ?? 0);
    net += pnl;
    if (pnl > 0) { wins++; grossWin += pnl; winStreak++; lossStreak = 0; }
    else if (pnl < 0) { losses++; grossLoss -= pnl; lossStreak++; winStreak = 0; }
    else { winStreak = 0; lossStreak = 0; }
    longestWin = Math.max(longestWin, winStreak); longestLoss = Math.max(longestLoss, lossStreak);
    best = best === null ? pnl : Math.max(best, pnl); worst = worst === null ? pnl : Math.min(worst, pnl);
    running += pnl; peak = Math.max(peak, running); drawdown = Math.max(drawdown, peak - running);
    if (peak > 0) drawdownPct = Math.max(drawdownPct || 0, (peak - running) / peak * 100);
    const r = knownNumber(trade.r_multiple), rr = knownNumber(trade.planned_rr);
    if (r !== null) { sumR += r; rCount++; }
    if (rr !== null && rr > 0) { sumRR += rr; rrCount++; }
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
  const count = trades.length;
  const averageWin = wins ? grossWin / wins / 100 : 0;
  const averageLoss = losses ? -grossLoss / losses / 100 : 0;
  return {
    total_trades: count, wins, losses, breakeven: count - wins - losses,
    win_rate: count ? round(wins / count * 100, 2) : 0,
    net_profit: net / 100, profit_factor: grossLoss ? round(grossWin / grossLoss) : null,
    avg_win: roundMoney(averageWin), avg_loss: roundMoney(averageLoss),
    best_trade: (best || 0) / 100, worst_trade: (worst || 0) / 100,
    expectancy: count ? roundMoney(net / count / 100) : 0,
    avg_r: rCount ? round(sumR / rCount) : count ? null : 0,
    avg_rr: rrCount ? round(sumRR / rrCount) : count ? null : 0,
    total_r: rCount ? round(sumR, 4) : count ? null : 0,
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

export function replayTrades(profile, trades = []) {
  const starting = moneyCents(finite(profile.starting_balance, 'Starting balance', 100, 100000000));
  const defaultRisk = finite(profile.risk_percent ?? 1, 'Risk percent', 0.01, 10);
  if (!Array.isArray(trades) || trades.length > 5000) throw new Error('A journal supports at most 5,000 trades.');
  const ordered = trades.map(trade => ({ ...trade, _stamp: stamp(trade) }))
    .sort((a, b) => a._stamp.localeCompare(b._stamp)
      || String(a.created_at || '').localeCompare(String(b.created_at || ''))
      || String(a.id || '').localeCompare(String(b.id || '')));
  let cash = starting;
  const equity = [];
  const result = [];
  if (ordered.length) equity.push({date: ordered[0]._stamp.slice(0, 10) + 'T00:00:00', value: starting / 100});
  for (const input of ordered) {
    const { _stamp, ...trade } = input;
    const closes = partialRows(trade);
    const isActual = closes.length > 0 || (trade.actual_pnl_input !== null && trade.actual_pnl_input !== undefined);
    const isCashRisk = !isActual && trade.risk_amount_input !== null && trade.risk_amount_input !== undefined;
    let riskPercent = null, rr = null, outcome, risk = null, pnl;
    if (isActual) {
      if (!closes.length && knownNumber(trade.actual_pnl_input) === null) throw new Error('Actual P&L must be a finite signed dollar amount.');
      pnl = closes.length ? moneyCents(partialCloseTotal(closes)) : moneyCents(finite(trade.actual_pnl_input, 'Actual P&L', -MAX_CASH_RISK, MAX_CASH_RISK));
      outcome = pnl > 0 ? 'win' : pnl < 0 ? 'loss' : 'breakeven';
      if (trade.actual_planned_rr_input !== null && trade.actual_planned_rr_input !== undefined) {
        if (knownNumber(trade.actual_planned_rr_input) === null) throw new Error('Planned R:R must be a finite positive number.');
        rr = finite(trade.actual_planned_rr_input, 'Planned R:R', 0.01, 100);
      }
    } else {
      riskPercent = isCashRisk ? null : finite(trade.risk_percent ?? defaultRisk, 'Risk percent', 0.01, 10);
      rr = finite(trade.planned_rr, 'Planned R:R', 0.01, 100);
      outcome = String(trade.outcome || '').toLowerCase();
      if (!['win', 'loss', 'breakeven'].includes(outcome)) throw new Error('Outcome must be win, loss, or breakeven.');
      if (isCashRisk && (typeof trade.risk_amount_input === 'boolean' || typeof trade.risk_amount_input === 'object'))
        throw new Error('Risk amount must be a positive dollar amount.');
      risk = isCashRisk ? moneyCents(finite(trade.risk_amount_input, 'Risk amount', 0.01, MAX_CASH_RISK))
        : cash > 0 ? multiplyCents(cash, riskPercent, 100) : 0;
      if (isCashRisk && risk > cash) throw new Error(`Risk amount exceeds the available balance before the trade on ${_stamp.slice(0, 10)}. Choose a smaller amount or adjust earlier trades.`);
      pnl = outcome === 'win' ? multiplyCents(risk, rr) : outcome === 'loss' ? -risk : 0;
    }
    const before = cash;
    cash += pnl;
    if (!Number.isSafeInteger(cash) || ((isCashRisk || isActual) && Math.abs(cash) > MAX_CASH_CENTS)) throw new Error('Balance exceeds the supported money range.');
    const side = ({buy: 'long', sell: 'short'})[trade.side] || trade.side || 'long';
    const hits = targetHits(closes, closes.length ? null : takeProfit(trade.tp_hit));
    const {partial_closes_json: _storedCloses, ...publicInputs} = trade;
    const row = { ...publicInputs, source: trade.source || 'manual', outcome, side,
      date: _stamp.slice(0, 10), time: _stamp.slice(11, 16),
      risk_percent: riskPercent, risk_amount_input: isCashRisk ? risk / 100 : null,
      actual_pnl_input: isActual ? pnl / 100 : null,
      actual_planned_rr_input: isActual ? rr : null,
      partial_closes: closes, tp_hits: hits, tp_hit: hits.length ? hits.at(-1) : null, fib_target: fibTarget(trade.fib_target),
      planned_rr: rr, risk_amount: isActual ? null : risk / 100, pnl: pnl / 100,
      r_multiple: isActual ? null : risk ? round(pnl / risk, 4) : 0,
      balance_before: before / 100, balance_after: cash / 100,
      entry_time: _stamp, exit_time: _stamp,
      entry_price: null, exit_price: null, stop_loss: null, take_profit: null, quantity: null,
    };
    result.push(row); equity.push({date: _stamp, value: cash / 100});
  }
  return { trades: result, equity, summary: summarizeTrades(result, starting / 100), final_balance: cash / 100 };
}
