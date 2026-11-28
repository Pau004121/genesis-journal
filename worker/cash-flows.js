import {replayTrades, moneyCents, MAX_CASH_RISK} from './domain.js';
import {isAllowedOrigin} from './origin.js';
import {ownedAccount} from './account-scope.js';

const ROUTES = new Set(['/api/cash-flows', '/api/cash-flows/update', '/api/cash-flows/delete', '/api/cash-flows.csv']);
const NUMERIC = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const MAX_FLOWS = 5000;
class FlowError extends Error { constructor(status, message) { super(message); this.status = status; } }
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {status, headers: {'content-type':'application/json; charset=utf-8',
    'cache-control':'no-store', 'x-content-type-options':'nosniff'}});
}
const first = (db, sql, ...values) => db.prepare(sql).bind(...values).first();
const all = async (db, sql, ...values) => (await db.prepare(sql).bind(...values).all()).results;
function number(value, label, minimum, maximum) {
  if (!['number','string'].includes(typeof value) || (typeof value === 'string' && !NUMERIC.test(value.trim())))
    throw new FlowError(400, `${label} must be a number`);
  const result = Number(value);
  if (!Number.isFinite(result) || result < minimum || result > maximum)
    throw new FlowError(400, `${label} is outside the supported range`);
  return result;
}
function calendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.slice(0,4) < '0001' || value.slice(0,4) > '2100')
    throw new FlowError(400, 'Choose a valid cash-flow date no later than 2100-12-31');
  const date = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0,10) !== value)
    throw new FlowError(400, 'Choose a valid cash-flow calendar date');
  return value;
}
function validate(payload, previous) {
  const values = {...previous, ...payload};
  if (!['deposit','withdrawal'].includes(values.type)) throw new FlowError(400, 'Choose deposit or withdrawal');
  const amount = moneyCents(number(values.amount, 'Amount', 0.005, MAX_CASH_RISK)) / 100;
  if (amount < 0.01) throw new FlowError(400, 'Amount must settle to at least $0.01');
  const clock = values.time === undefined ? '12:00' : values.time;
  if (typeof clock !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(clock))
    throw new FlowError(400, 'Time must use HH:MM between 00:00 and 23:59');
  const notes = values.notes ?? '';
  if (typeof notes !== 'string' || notes.length > 2000) throw new FlowError(400, 'Cash-flow notes support up to 2,000 characters');
  return {type:values.type, amount, date:calendarDate(values.date), time:clock, notes:notes.trim()};
}
function visibleFlow(row, event) {
  const {profile_id, ...result} = row;
  return {...result, signed_amount:row.type === 'withdrawal' ? -row.amount : row.amount,
    ...(event ? {balance_before:event.balance_before, balance_after:event.balance_after} : {})};
}
function csvValue(value) {
  let text = value == null ? '' : String(value);
  if (/^[=+@\t\r]/.test(text) || (/^-/.test(text) && !NUMERIC.test(text))) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"','""')}"` : text;
}
async function readPayload(request) {
  if ((request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() !== 'application/json')
    throw new FlowError(415, 'Send cash-flow data as application/json');
  if (Number(request.headers.get('content-length') || 0) > 1024 * 1024) throw new FlowError(413, 'Request must be smaller than 1 MB');
  const reader = request.body?.getReader();
  if (!reader) throw new FlowError(400, 'Cash-flow data is required');
  const chunks = []; let length = 0;
  for (;;) {
    const {value,done} = await reader.read(); if (done) break;
    length += value.byteLength;
    if (length > 1024 * 1024) { await reader.cancel(); throw new FlowError(413, 'Request must be smaller than 1 MB'); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk,offset); offset += chunk.length; }
  try { return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)); }
  catch { throw new FlowError(400, 'Cash-flow data must be valid JSON'); }
}

/** The main API resolves the opaque password session before calling this owner-only handler. */
export async function handleCashFlows(request, env, identity, suppliedPayload) {
  const url = new URL(request.url);
  if (!ROUTES.has(url.pathname)) return null;
  try {
    const userId = identity?.id;
    if (typeof userId !== 'string' || !userId) throw new FlowError(401, 'Sign in to manage your deposits and withdrawals');
    if (!env.DB) throw new FlowError(503, 'The saved journal database is not configured');
    const db = env.DB;
    let payload;
    if (request.method === 'POST') {
      if (!isAllowedOrigin(request,env)) throw new FlowError(403, 'Submit changes from this site');
      payload = suppliedPayload === undefined ? await readPayload(request) : suppliedPayload;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new FlowError(400, 'Cash-flow data must be an object');
    }
    const scope = request.method === 'GET' ? (url.searchParams.has('profile_id') ? {profile_id:url.searchParams.get('profile_id')} : {}) : payload;
    const profile = await ownedAccount(db,userId,scope);
    if (!profile) throw new FlowError(400, 'Create your profile before recording a cash flow');
    if (request.method === 'GET') {
      if (url.pathname !== '/api/cash-flows.csv') throw new FlowError(405, 'Use POST to record cash flows');
      const month = url.searchParams.get('month');
      if (month && month !== 'all') {
        if (!/^\d{4}-\d{2}$/.test(month)) throw new FlowError(400, 'Month must use YYYY-MM');
        calendarDate(`${month}-01`);
      }
      const rows = await all(db, 'SELECT * FROM cash_flows WHERE profile_id = ? ORDER BY date,time,created_at,id', profile.id);
      const trades = await all(db, 'SELECT * FROM trades WHERE profile_id = ?', profile.id);
      const ledger = replayTrades(profile,trades,rows);
      const eventMap = new Map(ledger.cash_events.filter(event => event.kind === 'cash_flow').map(event => [event.cash_flow_id,event]));
      const fields = ['id','type','date','time','amount','signed_amount','balance_before','balance_after','notes'];
      const selected = rows.filter(row => !month || month === 'all' || row.date.startsWith(month));
      const lines = [fields.join(','),...selected.map(row => {
        const view = visibleFlow(row,eventMap.get(row.id)); return fields.map(field => csvValue(view[field])).join(',');
      })];
      return new Response('\uFEFF'+lines.join('\r\n'), {headers:{'content-type':'text/csv; charset=utf-8',
        'cache-control':'no-store','x-content-type-options':'nosniff',
        'content-disposition':`attachment; filename="genesis-${profile.handle}-cash-flows-${month || 'all'}.csv"`}});
    }
    if (request.method !== 'POST' || url.pathname === '/api/cash-flows.csv') throw new FlowError(405, 'Method not allowed');
    if (!isAllowedOrigin(request,env)) throw new FlowError(403, 'Submit changes from this site');
    const expected = number(payload.revision, 'The current journal revision', 0, Number.MAX_SAFE_INTEGER);
    if (!Number.isInteger(expected)) throw new FlowError(400, 'Revision must be a whole number');
    if (profile.revision !== expected) throw new FlowError(409, 'This journal changed. Refresh before saving the cash flow');
    const operation = url.pathname.endsWith('/delete') ? 'delete' : url.pathname.endsWith('/update') ? 'update' : 'add';
    const rows = await all(db, 'SELECT * FROM cash_flows WHERE profile_id = ?', profile.id);
    const existing = operation === 'add' ? null : rows.find(row => row.id === payload.cash_flow_id);
    if (operation !== 'add' && !existing) throw new FlowError(404, 'Cash flow not found in your journal');
    if (operation === 'add' && rows.length >= MAX_FLOWS) throw new FlowError(400, 'A journal supports up to 5,000 cash flows');
    const stamp = new Date().toISOString();
    const row = operation === 'delete' ? existing : {...existing,...validate(payload,existing),
      id:existing?.id ?? `CF-${crypto.randomUUID()}`,profile_id:profile.id,
      created_at:existing?.created_at ?? stamp,updated_at:stamp};
    const next = operation === 'delete' ? rows.filter(item => item.id !== row.id) : operation === 'update'
      ? rows.map(item => item.id === row.id ? row : item) : [...rows,row];
    const trades = await all(db, 'SELECT * FROM trades WHERE profile_id = ?', profile.id);
    let replay;
    try {
      replay = replayTrades(profile,trades,next);
      if (replay.trades.some(trade => trade.risk_amount != null && (trade.risk_amount <= 0 || ((trade.risk_outcome ?? trade.outcome) === 'win' && trade.pnl <= 0))))
        throw new Error('This cash flow would leave an existing risk-based trade without a valid settled risk amount');
    } catch (error) { throw new FlowError(400,error.message); }
    const lock = db.prepare('UPDATE profiles SET revision = revision + 1, updated_at = ? WHERE id = ? AND owner_id = ? AND revision = ?')
      .bind(stamp,profile.id,userId,expected);
    const change = operation === 'add' ? db.prepare(`INSERT INTO cash_flows
      (id,profile_id,date,time,type,amount,notes,created_at,updated_at) SELECT ?,?,?,?,?,?,?,?,? WHERE changes() = 1`)
      .bind(row.id,profile.id,row.date,row.time,row.type,row.amount,row.notes,row.created_at,row.updated_at)
      : operation === 'update' ? db.prepare(`UPDATE cash_flows SET date=?,time=?,type=?,amount=?,notes=?,updated_at=?
        WHERE id=? AND profile_id=? AND changes() = 1`).bind(row.date,row.time,row.type,row.amount,row.notes,stamp,row.id,profile.id)
        : db.prepare('DELETE FROM cash_flows WHERE id = ? AND profile_id = ? AND changes() = 1').bind(row.id,profile.id);
    const result = await db.batch([lock,change]);
    if (result[0].meta.changes !== 1 || result[1].meta.changes !== 1)
      throw new FlowError(409, 'This journal changed. Refresh before saving the cash flow');
    const event = replay.cash_events.find(item => item.kind === 'cash_flow' && item.cash_flow_id === row.id);
    return json({cash_flow:visibleFlow(row,event),revision:expected+1,month:row.date.slice(0,7)},operation === 'add' ? 201 : 200);
  } catch (error) {
    if (error instanceof FlowError || error.status === 404) return json({error:error.message},error.status);
    console.error('Cash-flow API failure',error.message);
    return json({error:'The cash flow could not be loaded or saved. Please try again.'},500);
  }
}
