import {moneyCents, MAX_CASH_RISK} from '../worker/domain.js';

/** A signed, net dollar result. Blank values never silently become breakeven. */
export function parseSignedPnl(value) {
  if (typeof value === 'string') {
    value = value.trim().replace(/^\u2212/, '-');
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value))
      throw new Error('Enter profit or loss as a signed dollar amount, such as +100 or -89.');
  } else if (typeof value !== 'number') {
    throw new Error('Enter profit or loss as a signed dollar amount, such as +100 or -89.');
  }
  const amount = Number(value);
  if (!Number.isFinite(amount) || Math.abs(amount) > MAX_CASH_RISK)
    throw new Error('Profit or loss is outside the supported dollar range.');
  return moneyCents(amount) / 100;
}

function calendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.slice(0,4) < '0001' || value.slice(0,4) > '2100')
    throw new Error('Choose a valid calendar date no later than 2100-12-31.');
  const parsed = new Date(value + 'T00:00:00Z');
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0,10) !== value)
    throw new Error('Choose a valid calendar date.');
  return value;
}

export function getSimpleTradeDate(current) {
  return (current?.last_close_time || current?.exit_time || current?.date || current?.entry_time || '').slice(0,10);
}

/** Result statistics only: cash balances, funding and event drawdown stay in the API summary. */
export function simpleResultSummary(trades = []) {
  let wins = 0, losses = 0, breakeven = 0, best = null, worst = null;
  let profit = 0n, loss = 0n, net = 0n;
  for (const trade of trades) {
    if (trade.has_realized_pnl === false || trade.has_realized_pnl === 0 || trade.pnl == null) continue;
    if (!['number','string'].includes(typeof trade.pnl) || !Number.isFinite(Number(trade.pnl))) continue;
    if (typeof trade.pnl === 'string' && !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(trade.pnl.trim())) continue;
    const pnl = moneyCents(trade.pnl);
    net += BigInt(pnl); best = best === null ? pnl : Math.max(best,pnl); worst = worst === null ? pnl : Math.min(worst,pnl);
    if (pnl > 0) { wins++; profit += BigInt(pnl); } else if (pnl < 0) { losses++; loss -= BigInt(pnl); } else breakeven++;
  }
  const dollars = cents => {
    const value = Number(cents);
    if (!Number.isSafeInteger(value)) throw new Error('Result totals exceed the supported dollar range.');
    return value / 100;
  };
  const average = (cents,count) => {
    if (!count) return 0;
    const negative = cents < 0n, absolute = negative ? -cents : cents, denominator = BigInt(count);
    const rounded = (absolute * 2n + denominator) / (denominator * 2n);
    return dollars(negative ? -rounded : rounded);
  };
  const total = wins + losses + breakeven;
  return {total_trades:total,wins,losses,breakeven,win_rate:total ? Math.round(wins / total * 10000) / 100 : 0,
    net_profit:dollars(net),profit_factor:loss ? Number((Number(profit) / Number(loss)).toFixed(3)) : null,
    avg_win:average(profit,wins),avg_loss:average(-loss,losses),best_trade:(best ?? 0) / 100,worst_trade:(worst ?? 0) / 100,
    expectancy:average(net,total)};
}

/**
 * Pass the full saved parent, rather than a monthly projection. Unchanged edits
 * omit financial inputs so attaching a picture cannot rewrite historical modes,
 * dated partial closes, or an unfinished position's status.
 */
export function buildSimpleTradePayload({date, pnl}, current = null) {
  date = calendarDate(date);
  const actualPnl = parseSignedPnl(pnl);
  if (!current) return {date, time:'12:00', symbol:'XAUUSD', side:'long', status:'closed',
    remaining_percent:0, actual_pnl:actualPnl, planned_rr:null};

  const oldDate = getSimpleTradeDate(current);
  const previous = current.has_realized_pnl === false || current.has_realized_pnl === 0 ? null : current.pnl ?? current.actual_pnl_input;
  if (date === oldDate && previous != null && actualPnl === parseSignedPnl(previous)) return {};

  // A changed result is one finished settlement. Advanced metadata stays intact
  // through omission; existing symbol, side, time, notes and labels are retained.
  const payload = {date, actual_pnl:actualPnl, partial_closes:[], status:'closed', remaining_percent:0};
  const clock = current.time ?? current.entry_time?.slice(11,16) ?? '12:00';
  if (current.opened_at && `${date}T${clock}` < current.opened_at.slice(0,16)) payload.opened_at = null;
  return payload;
}
