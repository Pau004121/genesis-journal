import { replayTrades, summarizeTrades, roundMoney, moneyCents, MAX_CASH_RISK, normalizePartialCloses, partialCloseTotal, projectTradesForEvents, closeEventDrawdown } from './domain.js';
import { handleAuth, resolveIdentity } from './auth.js';
import { isAllowedOrigin } from './origin.js';

const MAX_BODY = 1024 * 1024;
const MAX_TRADES = 5000;
const MAX_RETRIES = 24;
const MAX_IMAGE = 5 * 1024 * 1024;
const MAX_UPLOAD = MAX_IMAGE + 64 * 1024;
const NUMERIC = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {status, headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
  }});
}

function number(value, name, minimum, maximum) {
  if ((typeof value !== 'number' && typeof value !== 'string') ||
      (typeof value === 'string' && !NUMERIC.test(value.trim()))) {
    throw new ApiError(400, `${name} must be a number`);
  }
  const result = Number(value);
  if (!Number.isFinite(result) || result < minimum || result > maximum) {
    throw new ApiError(400, `${name} must be between ${minimum} and ${maximum}`);
  }
  return result;
}

function text(value, name, maximum, required = false) {
  if (typeof value !== 'string' || value.length > maximum || (required && !value.trim())) {
    throw new ApiError(400, `${name} must contain ${required ? '1' : '0'}–${maximum} characters`);
  }
  return value.trim();
}

function handle(value) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$/.test(value.toLowerCase())) {
    throw new ApiError(400, 'Handle must contain 3–30 letters, numbers, or hyphens, and start and end with a letter or number');
  }
  return value.toLowerCase();
}

function day(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      +value.slice(0, 4) < 1 || +value.slice(0, 4) > 2100) {
    throw new ApiError(400, 'Choose a valid date no later than 2100-12-31');
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new ApiError(400, 'Choose a valid calendar date');
  }
  return value;
}

function month(value) {
  value ??= new Date().toISOString().slice(0, 7);
  if (typeof value !== 'string' || !/^\d{4}-\d{2}$/.test(value)) {
    throw new ApiError(400, 'Month must use YYYY-MM format');
  }
  day(`${value}-01`);
  return value;
}

function validateProfile(payload, current) {
  const values = {...current, ...payload};
  const isPublic = values.is_public === undefined ? true : values.is_public;
  if (typeof isPublic !== 'boolean' && !(current && payload.is_public === undefined)) {
    throw new ApiError(400, 'Profile visibility must be true or false');
  }
  const slug = handle(values.handle);
  if (slug === 'demo') throw new ApiError(400, 'The handle demo is reserved for the sample journal. Choose another handle.');
  return {
    handle: slug, display_name: text(values.display_name, 'Display name', 60, true),
    bio: text(values.bio === undefined ? '' : values.bio, 'Bio', 500),
    starting_balance: roundMoney(number(values.starting_balance === undefined ? 25000 : values.starting_balance, 'Starting balance', 100, 100000000)),
    // Keep the legacy schema value stable. Manual dollar risks are per trade;
    // changing profile settings must not rewrite old percentage inputs.
    risk_percent: current?.risk_percent ?? 1,
    is_public: isPublic ? 1 : 0,
  };
}

function validateTrade(payload, profile, current, currentPnl) {
  const values = {...current, ...payload};
  const clock = values.time === undefined ? '12:00' : values.time;
  if (typeof clock !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(clock)) {
    throw new ApiError(400, 'Time must use HH:MM, between 00:00 and 23:59');
  }
  const symbol = text(values.symbol === undefined ? 'EURUSD' : values.symbol, 'Symbol', 20, true).toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9._:/-]{0,19}$/.test(symbol)) {
    throw new ApiError(400, 'Use a ticker with letters, numbers, or . _ : / -');
  }
  if (!['long', 'short'].includes(values.side)) throw new ApiError(400, 'Side must be long or short');
  const session = values.session === undefined ? 'unspecified' : values.session;
  if (!['asia', 'london', 'new_york', 'overlap', 'other', 'unspecified'].includes(session)) {
    throw new ApiError(400, 'Session must be asia, london, new_york, overlap, other, or unspecified');
  }
  let riskAmount = current?.risk_amount_input ?? null;
  let riskPercent = current?.risk_percent ?? 1;
  let actualPnl = current?.actual_pnl_input ?? null;
  let closes;
  try { closes = normalizePartialCloses(current?.partial_closes_json); }
  catch (error) { throw new ApiError(400, error.message); }
  const clearingCloses = Object.hasOwn(payload, 'partial_closes') && Array.isArray(payload.partial_closes) && payload.partial_closes.length === 0;
  if (Object.hasOwn(payload, 'partial_closes')) {
    if (!Array.isArray(payload.partial_closes)) throw new ApiError(400, 'Partial closes must be an array; use [] to clear the breakdown');
    try { closes = normalizePartialCloses(payload.partial_closes); }
    catch (error) { throw new ApiError(400, error.message); }
  }
  if (Object.hasOwn(payload, 'actual_pnl')) {
    actualPnl = roundMoney(number(payload.actual_pnl, 'Actual P&L', -MAX_CASH_RISK, MAX_CASH_RISK));
  } else if (clearingCloses && current) {
    actualPnl = currentPnl ?? actualPnl;
  }
  if (closes.length) {
    let total;
    try { total = partialCloseTotal(closes); } catch (error) { throw new ApiError(400, error.message); }
    if (Object.hasOwn(payload, 'actual_pnl') && moneyCents(actualPnl) !== moneyCents(total)) {
      throw new ApiError(400, 'Actual P&L must match the sum of partial closes. Edit the partial rows or clear the breakdown before changing the total.');
    }
    actualPnl = total;
  }
  const isActual = actualPnl !== null;
  let actualRR = null, plannedRR, outcome;
  if (isActual) {
    const wasActual = current?.actual_pnl_input !== null && current?.actual_pnl_input !== undefined;
    actualRR = wasActual ? current.actual_planned_rr_input ?? null : current?.planned_rr ?? null;
    if (Object.hasOwn(payload, 'planned_rr')) {
      actualRR = payload.planned_rr === null ? null : number(payload.planned_rr, 'Planned R:R', 0.01, 100);
    }
    plannedRR = actualRR ?? current?.planned_rr ?? 1;
    outcome = actualPnl > 0 ? 'win' : actualPnl < 0 ? 'loss' : 'breakeven';
    riskAmount = null;
  } else if (Object.hasOwn(payload, 'risk_amount')) {
    riskAmount = roundMoney(number(payload.risk_amount, 'Risk amount', 0.01, MAX_CASH_RISK));
  } else if (Object.hasOwn(payload, 'risk_percent')) {
    // Compatibility for already captured percentage journals and API clients.
    riskPercent = number(payload.risk_percent, 'Risk percent', 0.01, 10);
    riskAmount = null;
  } else if (!current) {
    throw new ApiError(400, 'Enter the actual net P&L for this trade');
  }
  if (!isActual) {
    if (!['win', 'loss', 'breakeven'].includes(values.outcome)) throw new ApiError(400, 'Choose win, loss, or breakeven');
    plannedRR = number(values.planned_rr, 'Planned R:R', 0.01, 100);
    outcome = values.outcome;
  }
  let tpHit = current?.tp_hit ?? null;
  if (closes.length) {
    const positive = closes.map(close => close.tp_hit).filter(tag => tag > 0);
    tpHit = positive.length ? Math.max(...positive) : closes.some(close => close.tp_hit === 0) ? 0 : null;
  } else if (Object.hasOwn(payload, 'tp_hit')) {
    tpHit = payload.tp_hit === null ? null : number(payload.tp_hit, 'TP hit', 0, 1000);
    if (tpHit !== null && !Number.isInteger(tpHit)) throw new ApiError(400, 'TP hit must be a whole number from 0 to 1000');
  }
  let target = current?.fib_target ?? null;
  if (Object.hasOwn(payload, 'fib_target')) {
    target = payload.fib_target === null ? null : text(payload.fib_target, 'Fib target', 80);
    if (target && /[\u0000-\u001f\u007f]/.test(target)) throw new ApiError(400, 'Fib target must be a single line of up to 80 characters');
    target ||= null;
  }
  return {
    date: day(values.date), time: clock, session, symbol, side: values.side,
    planned_rr: plannedRR, actual_pnl_input: actualPnl, actual_planned_rr_input: actualRR,
    risk_percent: riskPercent, risk_amount_input: riskAmount,
    tp_hit: tpHit, fib_target: target,
    partial_closes_json: closes.length ? JSON.stringify(closes) : null,
    outcome, notes: text(values.notes === undefined ? '' : values.notes, 'Notes', 2000),
  };
}

function sameOrigin(request, env) {
  if (!isAllowedOrigin(request, env)) {
    throw new ApiError(403, 'Submit changes from this site');
  }
}

async function readBytes(request, limit, message) {
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > limit) throw new ApiError(413, message);
  if (!request.body) throw new ApiError(400, 'Request body is required');
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel(); throw new ApiError(413, message); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

async function readBody(request, env) {
  sameOrigin(request, env);
  if ((request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new ApiError(415, 'Send request data as application/json');
  }
  const bytes = await readBytes(request, MAX_BODY, 'Request must be smaller than 1 MB');
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)); }
  catch { throw new ApiError(400, 'Request body is not valid JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiError(400, 'JSON must be an object');
  return value;
}

async function first(db, sql, ...args) { return db.prepare(sql).bind(...args).first(); }
async function all(db, sql, ...args) { return (await db.prepare(sql).bind(...args).all()).results; }
function statement(db, sql, ...args) { return db.prepare(sql).bind(...args); }
async function owned(db, userId) { return first(db, 'SELECT * FROM profiles WHERE owner_id = ?', userId); }
async function rawTrades(db, profileId) {
  return all(db, 'SELECT * FROM trades WHERE profile_id = ? ORDER BY date, time, id', profileId);
}

function profileView(profile, replay) {
  return {
    id: profile.id, handle: profile.handle, display_name: profile.display_name, bio: profile.bio,
    starting_balance: profile.starting_balance, initial_balance: profile.starting_balance,
    risk_percent: profile.risk_percent, is_public: Boolean(profile.is_public),
    revision: profile.revision, created_at: profile.created_at, updated_at: profile.updated_at,
    balance: replay.final_balance, equity: replay.final_balance,
    closed_pnl: replay.summary.net_profit, trade_count: replay.trades.length,
  };
}

function tradeView(trade, isOwner) {
  const {profile_id, owner_id, ...result} = trade;
  if (!isOwner) delete result.notes;
  return result;
}

function imageView(image) {
  return {id: image.id, url: `/api/images/${image.id}`, name: image.name,
    content_type: image.content_type, byte_size: image.byte_size, is_public: Boolean(image.is_public)};
}

async function deleteObjects(bucket, keys) {
  if (!bucket || !keys.length) return;
  for (let start = 0; start < keys.length; start += 1000) {
    try { await bucket.delete(keys.slice(start, start + 1000)); }
    catch (error) { console.error('Private image cleanup failed', error.message); }
  }
}

async function readImage(db, bucket, userId, id) {
  const image = await first(db, `SELECT i.*, p.owner_id, p.is_public AS profile_public
    FROM trade_images i JOIN profiles p ON p.id = i.profile_id WHERE i.id = ?`, id);
  const isOwner = Boolean(image && userId && image.owner_id === userId);
  if (!image || (!isOwner && !(image.profile_public && image.is_public))) throw new ApiError(404, 'Image not found');
  if (!bucket) throw new ApiError(503, 'Image storage is not configured');
  const object = await bucket.get(image.object_key);
  if (!object) throw new ApiError(404, 'Image not found');
  return new Response(object.body, {headers: {
    'content-type': image.content_type, 'content-length': String(image.byte_size),
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'same-origin',
    'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(image.name)}`,
  }});
}

function imageType(bytes) {
  if (bytes.length >= 8 && [137,80,78,71,13,10,26,10].every((value, index) => bytes[index] === value)) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.length >= 12 && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF'
      && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP') return 'image/webp';
  return null;
}

async function uploadImage(request, db, bucket, userId, env) {
  sameOrigin(request, env);
  if (!bucket) throw new ApiError(503, 'Image storage is not configured');
  const contentType = request.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().startsWith('multipart/form-data;')) throw new ApiError(415, 'Upload an image using multipart/form-data');
  const bytes = await readBytes(request, MAX_UPLOAD, 'Image upload must be no larger than 5 MB');
  let form;
  try { form = await new Request(request.url, {method: 'POST', headers: {'content-type': contentType}, body: bytes}).formData(); }
  catch { throw new ApiError(400, 'The image upload is not valid multipart data'); }
  const tradeId = form.get('trade_id');
  const file = form.get('file');
  const visible = form.get('is_public') ?? 'false';
  if (typeof tradeId !== 'string' || !tradeId || tradeId.length > 100) throw new ApiError(400, 'Choose a trade for this image');
  if (!file || typeof file.arrayBuffer !== 'function' || form.getAll('file').length !== 1) throw new ApiError(400, 'Choose one JPEG, PNG, or WebP image');
  if (!['true', 'false'].includes(visible)) throw new ApiError(400, 'Image visibility must be true or false');
  if (!file.size || file.size > MAX_IMAGE) throw new ApiError(413, 'Each image must be larger than zero and no larger than 5 MB');
  const profile = await owned(db, userId);
  const trade = profile ? await first(db, 'SELECT id FROM trades WHERE id = ? AND profile_id = ?', tradeId, profile.id) : null;
  if (!trade) throw new ApiError(404, 'Trade not found in your journal');
  const count = await first(db, 'SELECT COUNT(*) AS count FROM trade_images WHERE trade_id = ?', tradeId);
  if (count.count >= 4) throw new ApiError(400, 'Each trade can have up to 4 images');
  const data = new Uint8Array(await file.arrayBuffer());
  const actualType = imageType(data);
  if (!actualType || file.type.toLowerCase() !== actualType) throw new ApiError(400, 'Only JPEG, PNG, and WebP images with matching file contents are supported');
  const id = crypto.randomUUID();
  const stamp = new Date().toISOString();
  const basename = String(file.name || 'trade-image').split(/[\\/]/).at(-1).replace(/[\u0000-\u001f\u007f]/g, '');
  const name = Array.from(basename).slice(0, 120).join('').trim() || 'trade-image';
  const objectKey = `trade-images/${profile.id}/${id}`;
  await bucket.put(objectKey, data, {httpMetadata: {contentType: actualType}});
  let results;
  try {
    results = await db.batch([
      statement(db, `INSERT INTO trade_images
        (id, profile_id, trade_id, name, content_type, byte_size, is_public, object_key, created_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM trades t JOIN profiles p ON p.id = t.profile_id
          WHERE t.id = ? AND t.profile_id = ? AND p.owner_id = ?)
        AND (SELECT COUNT(*) FROM trade_images WHERE trade_id = ?) < 4`,
      id, profile.id, tradeId, name, actualType, data.length, visible === 'true' ? 1 : 0, objectKey, stamp,
      tradeId, profile.id, userId, tradeId),
      statement(db, 'UPDATE profiles SET revision = revision + 1, updated_at = ? WHERE id = ? AND owner_id = ? AND changes() = 1', stamp, profile.id, userId),
    ]);
  } catch (error) {
    await deleteObjects(bucket, [objectKey]);
    throw error;
  }
  if (results[0].meta.changes !== 1) {
    await deleteObjects(bucket, [objectKey]);
    const exists = await first(db, 'SELECT id FROM trades WHERE id = ? AND profile_id = ?', tradeId, profile.id);
    throw new ApiError(exists ? 400 : 404, exists ? 'Each trade can have up to 4 images' : 'Trade not found in your journal');
  }
  const image = {id, name, content_type: actualType, byte_size: data.length, is_public: visible === 'true'};
  return json({image: imageView(image), revision: (await owned(db, userId)).revision}, 201);
}

async function deleteImage(db, bucket, userId, payload) {
  if (typeof payload.image_id !== 'string' || !payload.image_id || payload.image_id.length > 100) throw new ApiError(400, 'Choose an image to remove');
  const image = await first(db, `SELECT i.* FROM trade_images i JOIN profiles p ON p.id = i.profile_id
    WHERE i.id = ? AND p.owner_id = ?`, payload.image_id, userId);
  if (!image) throw new ApiError(404, 'Image not found');
  if (!bucket) throw new ApiError(503, 'Image storage is not configured');
  const stamp = new Date().toISOString();
  const results = await db.batch([
    statement(db, 'DELETE FROM trade_images WHERE id = ? AND profile_id = ?', image.id, image.profile_id),
    statement(db, 'UPDATE profiles SET revision = revision + 1, updated_at = ? WHERE id = ? AND owner_id = ? AND changes() = 1', stamp, image.profile_id, userId),
  ]);
  if (results[0].meta.changes !== 1) throw new ApiError(404, 'Image not found');
  await deleteObjects(bucket, [image.object_key]);
  return json({deleted: true, image_id: image.id, revision: (await owned(db, userId)).revision});
}

function assertSettlement(replay) {
  const invalid = replay.trades.find(trade => trade.actual_pnl_input === null && (trade.risk_amount <= 0 || (trade.outcome === 'win' && trade.pnl <= 0)));
  if (invalid) throw new ApiError(400, 'Increase starting balance, risk, or reward so every trade risks at least $0.01 and a win earns at least $0.01');
}

function revision(payload) {
  if (payload.revision === undefined) return null;
  const result = number(payload.revision, 'Revision', 0, Number.MAX_SAFE_INTEGER);
  if (!Number.isInteger(result)) throw new ApiError(400, 'Revision must be a whole number');
  return result;
}

function ensureRevision(profile, expected) {
  if (expected !== null && profile.revision !== expected) throw new ApiError(409, 'This journal changed. Refresh before saving again.');
}

function calculate(profile, trades) {
  try { return replayTrades(profile, trades); }
  catch (error) { throw new ApiError(400, error.message); }
}

async function detail(db, profile, selectedMonth, isOwner) {
  const replay = replayTrades(profile, await rawTrades(db, profile.id));
  const trades = replay.trades;
  const images = await all(db, `SELECT * FROM trade_images WHERE profile_id = ? ${isOwner ? '' : 'AND is_public = 1'} ORDER BY created_at, id`, profile.id);
  const byTrade = new Map();
  for (const image of images) {
    if (!byTrade.has(image.trade_id)) byTrade.set(image.trade_id, []);
    byTrade.get(image.trade_id).push(imageView(image));
  }
  const events = replay.close_events;
  const selectedEvents = events.filter(event => event.exit_time.startsWith(selectedMonth));
  const selected = projectTradesForEvents(trades, selectedEvents);
  const previous = events.filter(event => event.exit_time.slice(0, 7) < selectedMonth);
  const opening = previous.at(-1)?.balance_after ?? profile.starting_balance;
  const dailyEvents = new Map();
  for (const event of selectedEvents) {
    if (!dailyEvents.has(event.date)) dailyEvents.set(event.date, []);
    dailyEvents.get(event.date).push(event);
  }
  const daily = [...dailyEvents].map(([date, closes]) => {
    const parents = projectTradesForEvents(trades, closes);
    const knownR = parents.filter(trade => typeof trade.r_multiple === 'number' && Number.isFinite(trade.r_multiple));
    const wins = parents.filter(trade => trade.pnl > 0).length, losses = parents.filter(trade => trade.pnl < 0).length;
    return {date, pnl: parents.reduce((sum, trade) => sum + moneyCents(trade.pnl), 0) / 100,
      trades: parents.length, wins, losses, breakeven: parents.length - wins - losses,
      close_count: closes.reduce((sum, event) => sum + event.close_count, 0),
      r_multiple: knownR.length ? Math.round(knownR.reduce((sum, trade) => sum + trade.r_multiple, 0) * 10000) / 10000 : null,
      r_trades_count: knownR.length};
  });
  const equity = [{date: `${selectedMonth}-01T00:00:00`, value: opening}];
  for (const event of selectedEvents) equity.push({date: event.exit_time, value: event.balance_after});
  const visibleTrade = trade => ({...tradeView(trade, isOwner), images: byTrade.get(trade.id) ?? []});
  return {
    profile: profileView(profile, replay), summary: {...summarizeTrades(selected, opening), ...closeEventDrawdown(selectedEvents, opening)},
    lifetime_summary: replay.summary, trades: trades.map(visibleTrade), period_trades: selected.map(visibleTrade),
    // Events deliberately contain only compact accounting fields, never notes or image keys.
    close_events: events, daily,
    equity, months: [...new Set([...events.map(event => event.exit_time.slice(0, 7)), selectedMonth])].sort(),
    selected_month: selectedMonth, is_owner: isOwner,
  };
}

async function saveProfile(db, userId, payload) {
  const expected = revision(payload);
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const current = await owned(db, userId);
    if (current) ensureRevision(current, expected);
    const values = validateProfile(payload, current);
    const taken = await first(db, 'SELECT id FROM profiles WHERE handle = ?', values.handle);
    if (taken && taken.id !== current?.id) throw new ApiError(409, 'This handle is already in use');
    const stamp = new Date().toISOString();
    if (!current) {
      const id = crypto.randomUUID();
      try {
        await statement(db, `INSERT INTO profiles
          (id, owner_id, handle, display_name, bio, starting_balance, risk_percent, is_public, revision, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        id, userId, values.handle, values.display_name, values.bio, values.starting_balance, values.risk_percent,
        values.is_public, stamp, stamp).run();
      } catch (error) {
        if (/UNIQUE|constraint/i.test(error.message)) {
          if (await owned(db, userId)) continue;
          throw new ApiError(409, 'This handle is already in use');
        }
        throw error;
      }
      const created = await owned(db, userId);
      const replay = replayTrades(created, []);
      return json({profile: profileView(created, replay), revision: created.revision}, 201);
    }
    const replay = calculate({...current, ...values}, await rawTrades(db, current.id));
    assertSettlement(replay);
    const result = await statement(db, `UPDATE profiles SET handle = ?, display_name = ?, bio = ?, starting_balance = ?,
      risk_percent = ?, is_public = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND owner_id = ? AND revision = ?`,
    values.handle, values.display_name, values.bio, values.starting_balance, values.risk_percent,
    values.is_public, stamp, current.id, userId, current.revision).run();
    if (result.meta.changes === 1) {
      const saved = await owned(db, userId);
      const savedReplay = replayTrades(saved, await rawTrades(db, saved.id));
      return json({profile: profileView(saved, savedReplay), revision: saved.revision});
    }
    if (expected !== null) throw new ApiError(409, 'This journal changed. Refresh before saving again.');
  }
  throw new ApiError(409, 'The journal is busy. Please try saving again.');
}

async function changeTrade(db, userId, payload, operation, bucket) {
  const expected = revision(payload);
  const newId = `M-${crypto.randomUUID()}`;
  if (operation !== 'add' && (typeof payload.trade_id !== 'string' || payload.trade_id.length > 100)) {
    throw new ApiError(400, 'Choose a trade to change');
  }
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const profile = await owned(db, userId);
    if (!profile) throw new ApiError(400, 'Create your profile before recording a trade');
    ensureRevision(profile, expected);
    const rows = await rawTrades(db, profile.id);
    const existing = operation === 'add' ? null : rows.find(trade => trade.id === payload.trade_id);
    if (operation !== 'add' && !existing) throw new ApiError(404, 'Trade not found in your journal');
    if (operation === 'add' && rows.length >= MAX_TRADES) throw new ApiError(400, 'A journal can contain up to 5,000 trades');
    const stamp = new Date().toISOString();
    const clearing = existing && Array.isArray(payload.partial_closes) && payload.partial_closes.length === 0
      && !Object.hasOwn(payload, 'actual_pnl') && normalizePartialCloses(existing.partial_closes_json).length > 0;
    const currentPnl = clearing ? calculate(profile, rows).trades.find(item => item.id === existing.id)?.pnl : undefined;
    const trade = operation === 'delete' ? existing : {
      ...existing, ...validateTrade(payload, profile, existing, currentPnl), id: existing?.id ?? newId,
      profile_id: profile.id, created_at: existing?.created_at ?? stamp, updated_at: stamp,
    };
    const nextRows = operation === 'delete' ? rows.filter(item => item.id !== trade.id)
      : operation === 'update' ? rows.map(item => item.id === trade.id ? trade : item) : [...rows, trade];
    const replay = calculate(profile, nextRows);
    assertSettlement(replay);
    const lock = statement(db, `UPDATE profiles SET revision = revision + 1, updated_at = ?
      WHERE id = ? AND owner_id = ? AND revision = ?`, stamp, profile.id, userId, profile.revision);
    let change;
    if (operation === 'add') {
      change = statement(db, `INSERT INTO trades
        (id, profile_id, date, time, session, symbol, side, planned_rr, risk_percent, risk_amount_input,
          actual_pnl_input, actual_planned_rr_input, tp_hit, fib_target, partial_closes_json, outcome, notes, created_at, updated_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1`,
      trade.id, profile.id, trade.date, trade.time, trade.session, trade.symbol, trade.side, trade.planned_rr,
      trade.risk_percent, trade.risk_amount_input, trade.actual_pnl_input, trade.actual_planned_rr_input,
      trade.tp_hit, trade.fib_target, trade.partial_closes_json, trade.outcome, trade.notes, trade.created_at, trade.updated_at);
    } else if (operation === 'update') {
      change = statement(db, `UPDATE trades SET date = ?, time = ?, session = ?, symbol = ?, side = ?, planned_rr = ?,
        risk_percent = ?, risk_amount_input = ?, actual_pnl_input = ?, actual_planned_rr_input = ?,
        tp_hit = ?, fib_target = ?, partial_closes_json = ?, outcome = ?, notes = ?, updated_at = ?
        WHERE id = ? AND profile_id = ? AND changes() = 1`,
      trade.date, trade.time, trade.session, trade.symbol, trade.side, trade.planned_rr, trade.risk_percent, trade.risk_amount_input,
      trade.actual_pnl_input, trade.actual_planned_rr_input, trade.tp_hit, trade.fib_target, trade.partial_closes_json,
      trade.outcome, trade.notes, stamp, trade.id, profile.id);
    } else {
      change = statement(db, 'DELETE FROM trades WHERE id = ? AND profile_id = ? AND changes() = 1', trade.id, profile.id);
    }
    const imageKeys = operation === 'delete' ? (await all(db, 'SELECT object_key FROM trade_images WHERE trade_id = ? AND profile_id = ?', trade.id, profile.id)).map(image => image.object_key) : [];
    const results = await db.batch([lock, change]);
    if (results[0].meta.changes === 1 && results[1].meta.changes === 1) {
      if (operation === 'delete') await deleteObjects(bucket, imageKeys);
      const saved = await owned(db, userId);
      const savedReplay = replayTrades(saved, await rawTrades(db, profile.id));
      const derived = operation === 'delete' ? replayTrades(profile, rows).trades.find(item => item.id === trade.id)
        : savedReplay.trades.find(item => item.id === trade.id) ?? replay.trades.find(item => item.id === trade.id);
      return json({profile: profileView(saved, savedReplay), trade: tradeView(derived, true),
        month: (derived.last_close_time ?? derived.exit_time ?? trade.date).slice(0, 7), revision: saved.revision}, operation === 'add' ? 201 : 200);
    }
    if (expected !== null) throw new ApiError(409, 'This journal changed. Refresh before saving again.');
  }
  throw new ApiError(409, 'The journal is busy. Please try saving again.');
}

function csvValue(value) {
  let text = value == null ? '' : String(value);
  // Public notes/ticker data must remain text when opened in a spreadsheet.
  if (/^[=+@\t\r]/.test(text) || (/^-/.test(text) && !NUMERIC.test(text))) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

async function resetJournal(db, bucket, userId, payload) {
  if (payload.confirmation !== 'RESET') throw new ApiError(400, 'Type RESET to confirm clearing your saved journal');
  const expected = revision(payload);
  if (expected === null) throw new ApiError(400, 'The current journal revision is required to reset saved trades');
  const profile = await owned(db, userId);
  if (!profile) throw new ApiError(400, 'Create your profile before resetting a journal');
  ensureRevision(profile, expected);
  const count = await first(db, 'SELECT COUNT(*) AS count FROM trades WHERE profile_id = ?', profile.id);
  const keys = (await all(db, 'SELECT object_key FROM trade_images WHERE profile_id = ?', profile.id)).map(image => image.object_key);
  const results = await db.batch([
    statement(db, `UPDATE profiles SET revision = revision + 1, updated_at = ?
      WHERE id = ? AND owner_id = ? AND revision = ?`, new Date().toISOString(), profile.id, userId, expected),
    statement(db, 'DELETE FROM trades WHERE profile_id = ? AND changes() = 1', profile.id),
  ]);
  if (results[0].meta.changes !== 1) throw new ApiError(409, 'This journal changed. Refresh before clearing saved trades.');
  await deleteObjects(bucket, keys);
  const saved = await owned(db, userId);
  const replay = replayTrades(saved, await rawTrades(db, saved.id));
  return json({profile: profileView(saved, replay), revision: saved.revision, deleted_trades: count.count, deleted_images: keys.length});
}

async function readProfile(db, userId, url) {
  const slug = handle(url.searchParams.get('handle'));
  const profile = await first(db, 'SELECT * FROM profiles WHERE handle = ?', slug);
  const isOwner = Boolean(profile && userId && profile.owner_id === userId);
  if (!profile || (!profile.is_public && !isOwner)) throw new ApiError(404, 'Profile not found');
  return {profile, isOwner};
}

export async function handleApi(request, env) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/')) return null;
  try {
    const authResponse = await handleAuth(request, env);
    if (authResponse) return authResponse;
    if (!env.DB) throw new ApiError(503, 'The saved journal database is not configured');
    const db = env.DB;
    const currentIdentity = await resolveIdentity(request, env);
    const userId = currentIdentity?.id ?? null;
    if (request.method === 'GET') {
      const imagePath = /^\/api\/images\/([A-Za-z0-9-]{1,100})$/.exec(url.pathname);
      if (imagePath) return await readImage(db, env.BUCKET, userId, imagePath[1]);
      if (url.pathname === '/api/session') {
        const profile = userId ? await owned(db, userId) : null;
        return json({user: currentIdentity?.user ?? null,
          profile: profile ? profileView(profile, replayTrades(profile, await rawTrades(db, profile.id))) : null});
      }
      if (url.pathname === '/api/profiles') {
        const rows = await all(db, 'SELECT * FROM profiles WHERE is_public = 1 ORDER BY updated_at DESC, id LIMIT 100');
        const profiles = [];
        for (const profile of rows) {
          const replay = replayTrades(profile, await rawTrades(db, profile.id));
          profiles.push({...profileView(profile, replay), summary: replay.summary,
            win_rate: replay.summary.win_rate, net_profit: replay.summary.net_profit});
        }
        return json({profiles});
      }
      if (url.pathname === '/api/profile' || url.pathname === '/api/trades.csv') {
        const {profile, isOwner} = await readProfile(db, userId, url);
        const selectedMonth = month(url.searchParams.get('month'));
        const result = await detail(db, profile, selectedMonth, isOwner);
        if (url.pathname === '/api/profile') return json(result);
        const fields = ['id', 'symbol', 'side', 'entry_time', 'exit_time', 'session', 'risk_percent', 'risk_amount_input', 'risk_amount',
          'planned_rr', 'outcome', 'pnl', 'r_multiple', 'balance_before', 'balance_after', 'entry_price',
          'exit_price', 'stop_loss', 'take_profit', 'quantity', 'actual_pnl_input', 'actual_planned_rr_input',
          'tp_hit', 'fib_target', 'partial_closes', 'tp_hits', 'period_pnl', 'lifetime_pnl', 'parent_date', 'parent_time',
          'first_close_time', 'last_close_time', 'close_count', ...(isOwner ? ['notes'] : [])];
        const trades = result.period_trades;
        const lines = [fields.join(','), ...trades.map(trade => fields.map(field => csvValue(
          ['partial_closes', 'tp_hits'].includes(field) ? JSON.stringify(trade[field]) : trade[field])).join(','))];
        return new Response('\uFEFF' + lines.join('\r\n'), {headers: {
          'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store',
          'content-disposition': `attachment; filename="genesis-${profile.handle}-${selectedMonth}.csv"`,
          'x-content-type-options': 'nosniff',
        }});
      }
      throw new ApiError(404, 'API endpoint not found');
    }
    if (request.method !== 'POST') throw new ApiError(405, 'Method not allowed');
    if (!['/api/profile', '/api/trades', '/api/trades/update', '/api/trades/delete', '/api/images', '/api/images/delete', '/api/journal/reset'].includes(url.pathname)) {
      throw new ApiError(404, 'API endpoint not found');
    }
    if (!userId) throw new ApiError(401, 'Sign in to save your journal');
    if (url.pathname === '/api/images') return await uploadImage(request, db, env.BUCKET, userId, env);
    const payload = await readBody(request, env);
    if (url.pathname === '/api/journal/reset') return await resetJournal(db, env.BUCKET, userId, payload);
    if (url.pathname === '/api/images/delete') return await deleteImage(db, env.BUCKET, userId, payload);
    if (url.pathname === '/api/profile') return await saveProfile(db, userId, payload);
    return await changeTrade(db, userId, payload, ({'/api/trades': 'add', '/api/trades/update': 'update', '/api/trades/delete': 'delete'})[url.pathname], env.BUCKET);
  } catch (error) {
    if (error instanceof ApiError) return json({error: error.message}, error.status);
    if (/UNIQUE constraint failed: profiles.handle/i.test(error.message)) return json({error: 'This handle is already in use'}, 409);
    console.error('Journal API error', error.message);
    return json({error: 'The journal could not be loaded or saved. Please try again.'}, 500);
  }
}
