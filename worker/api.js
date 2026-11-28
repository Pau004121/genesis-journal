import { replayTrades, summarizeTrades, roundMoney, moneyCents, MAX_CASH_RISK, normalizePartialCloses, partialCloseTotal, projectTradesForEvents, closeEventDrawdown, normalizeTradeStatus, normalizeSetupTags, normalizeReview, summarizeCashFlows, normalizeOpenedAt } from './domain.js';
import { handleCashFlows } from './cash-flows.js';
import { inspectTradeCsv, parseTradeCsv } from './csv-import.js';
import { handleAuth, resolveIdentity } from './auth.js';
import { isAllowedOrigin } from './origin.js';
import { buildAnalytics } from './analytics.js';
import { ownedAccount, ownedAccounts } from './account-scope.js';
import { normalizeImageMetadata } from './image-metadata.js';
import { buildBehavioralAnalytics } from './behavioral-analytics.js';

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
  const accountType = values.account_type ?? 'demo';
  if (!['demo', 'backtest', 'broker'].includes(accountType)) throw new ApiError(400, 'Account type must be demo, backtest, or broker');
  return {
    account_type: accountType,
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
  let state, tags, review;
  try {
    const status = Object.hasOwn(payload, 'status') ? payload.status : current?.status ?? 'closed';
    const remaining = Object.hasOwn(payload, 'remaining_percent') ? payload.remaining_percent
      : Object.hasOwn(payload, 'status') && payload.status !== current?.status ? undefined : current?.remaining_percent;
    state = normalizeTradeStatus(status, remaining);
    if (Object.hasOwn(payload, 'setup_tags') && payload.setup_tags !== null && !Array.isArray(payload.setup_tags)) throw new Error('Setup tags must be an array.');
    tags = normalizeSetupTags(Object.hasOwn(payload, 'setup_tags') ? payload.setup_tags : current?.setup_tags_json);
    const previousReview = normalizeReview(current?.review_json);
    if (Object.hasOwn(payload, 'review')) {
      if (payload.review !== null && (!payload.review || typeof payload.review !== 'object' || Array.isArray(payload.review))) throw new Error('Review must be an object.');
      review = payload.review === null ? null : normalizeReview({...previousReview, ...payload.review});
    } else review = previousReview;
  } catch (error) { throw new ApiError(400, error.message); }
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
  let hasRealized = current ? current.has_realized_pnl !== 0 && current.has_realized_pnl !== false : false;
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
    if (payload.actual_pnl === null && state.status === 'open' && !hasRealized && !closes.length) actualPnl = null;
    else { actualPnl = roundMoney(number(payload.actual_pnl, 'Actual P&L', -MAX_CASH_RISK, MAX_CASH_RISK)); hasRealized = true; }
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
    hasRealized = true;
  }
  if (Object.hasOwn(payload, 'risk_amount') || Object.hasOwn(payload, 'risk_percent')) hasRealized = true;
  if (!hasRealized && state.status !== 'open') throw new ApiError(400, 'Enter actual net P&L (realized profit or loss) before marking a trade partial or closed');
  const isActual = actualPnl !== null;
  let actualRR = null, plannedRR, outcome;
  if (isActual || !hasRealized) {
    const wasActual = (current?.actual_pnl_input !== null && current?.actual_pnl_input !== undefined) || current?.has_realized_pnl === 0;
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
  } else if (!current && hasRealized) {
    throw new ApiError(400, 'Enter the actual net P&L for this trade');
  }
  if (!isActual && hasRealized) {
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
  let openedAt;
  try { openedAt = normalizeOpenedAt(Object.hasOwn(payload, 'opened_at') ? payload.opened_at : current?.opened_at); }
  catch (error) { throw new ApiError(400, error.message); }
  if (Object.hasOwn(payload, 'bookmarked') && typeof payload.bookmarked !== 'boolean') throw new ApiError(400, 'Bookmarked must be true or false');
  return {
    opened_at: openedAt, bookmarked: Object.hasOwn(payload, 'bookmarked') ? Number(payload.bookmarked) : Number(Boolean(current?.bookmarked)),
    date: day(values.date), time: clock, session, symbol, side: values.side,
    ...state, has_realized_pnl: hasRealized ? 1 : 0, setup_tags_json: JSON.stringify(tags), review_json: review ? JSON.stringify(review) : null,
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
function insertTrade(db, trade, profileId, token = null) {
  const columns = ['id', 'profile_id', 'date', 'time', 'session', 'symbol', 'side', 'planned_rr', 'risk_percent', 'risk_amount_input',
    'actual_pnl_input', 'actual_planned_rr_input', 'tp_hit', 'fib_target', 'partial_closes_json', 'status', 'remaining_percent',
    'has_realized_pnl', 'setup_tags_json', 'review_json', 'import_key', 'opened_at', 'bookmarked', 'outcome', 'notes', 'created_at', 'updated_at'];
  const values = columns.map(column => column === 'profile_id' ? profileId : trade[column] ?? null);
  const guard = token ? 'EXISTS (SELECT 1 FROM profiles WHERE id = ? AND mutation_token = ?) AND NOT EXISTS (SELECT 1 FROM trades WHERE profile_id = ? AND import_key = ?)'
    : 'changes() = 1';
  return statement(db, `INSERT INTO trades (${columns.join(',')}) SELECT ${columns.map(() => '?').join(',')} WHERE ${guard}`,
    ...values, ...(token ? [profileId, token, profileId, trade.import_key] : []));
}
const owned = ownedAccount;
async function rawTrades(db, profileId) {
  return all(db, 'SELECT * FROM trades WHERE profile_id = ? ORDER BY date, time, id', profileId);
}
async function rawCashFlows(db, profileId) {
  return all(db, 'SELECT * FROM cash_flows WHERE profile_id = ? ORDER BY date, time, created_at, id', profileId);
}

function profileView(profile, replay) {
  return {
    id: profile.id, handle: profile.handle, display_name: profile.display_name, bio: profile.bio, account_type: profile.account_type ?? 'demo',
    starting_balance: profile.starting_balance, initial_balance: profile.starting_balance,
    risk_percent: profile.risk_percent, is_public: Boolean(profile.is_public),
    revision: profile.revision, created_at: profile.created_at, updated_at: profile.updated_at,
    balance: replay.final_balance, equity: replay.final_balance,
    closed_pnl: replay.summary.closed_net_profit ?? replay.summary.net_profit,
    realized_pnl: replay.summary.net_profit, trade_count: replay.trades.length,
    closed_trade_count: replay.summary.total_trades,
    open_trade_count: replay.trades.filter(trade => trade.status !== 'closed').length,
    performance_balance: replay.summary.performance_balance ?? profile.starting_balance + replay.summary.net_profit,
    deposits: replay.cash_flow_summary?.deposits ?? 0, withdrawals: replay.cash_flow_summary?.withdrawals ?? 0,
    net_funding: replay.cash_flow_summary?.net_funding ?? 0, cash_flow_count: replay.cash_flow_summary?.count ?? 0,
  };
}

function tradeView(trade, isOwner) {
  const {profile_id, owner_id, import_key, mutation_token, review_json, setup_tags_json, risk_outcome, ...result} = trade;
  if (!isOwner) { delete result.notes; delete result.review; delete result.bookmarked; }
  return result;
}

function imageView(image) {
  const metadata = normalizeImageMetadata({}, image);
  return {id: image.id, url: `/api/images/${image.id}`, name: image.name,
    content_type: image.content_type, byte_size: image.byte_size, is_public: Boolean(image.is_public),
    stage: metadata.stage, caption: metadata.caption, annotations: metadata.annotations};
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
  const profile = await owned(db, userId, form.has('profile_id') ? {profile_id: form.get('profile_id')} : {});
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
  return json({image: imageView(image), revision: (await owned(db, userId, {profile_id: profile.id})).revision}, 201);
}

async function deleteImage(db, bucket, userId, payload) {
  if (typeof payload.image_id !== 'string' || !payload.image_id || payload.image_id.length > 100) throw new ApiError(400, 'Choose an image to remove');
  const image = await first(db, `SELECT i.* FROM trade_images i JOIN profiles p ON p.id = i.profile_id
    WHERE i.id = ? AND p.owner_id = ?`, payload.image_id, userId);
  if (!image) throw new ApiError(404, 'Image not found');
  const profile = await owned(db, userId, Object.hasOwn(payload, 'profile_id') ? payload : {profile_id: image.profile_id});
  if (profile.id !== image.profile_id) throw new ApiError(404, 'Image not found');
  const expected = revision(payload); ensureRevision(profile, expected);
  if (!bucket) throw new ApiError(503, 'Image storage is not configured');
  const stamp = new Date().toISOString();
  const results = await db.batch([
    statement(db, 'UPDATE profiles SET revision = revision + 1, updated_at = ? WHERE id = ? AND owner_id = ? AND revision = ?', stamp, image.profile_id, userId, profile.revision),
    statement(db, 'DELETE FROM trade_images WHERE id = ? AND profile_id = ? AND changes() = 1', image.id, image.profile_id),
  ]);
  if (results[0].meta.changes !== 1) throw new ApiError(409, 'This journal changed. Refresh before removing the image.');
  if (results[1].meta.changes !== 1) throw new ApiError(404, 'Image not found');
  await deleteObjects(bucket, [image.object_key]);
  return json({deleted: true, image_id: image.id, revision: profile.revision + 1});
}

async function updateImage(db, userId, payload) {
  const expected = revision(payload);
  if (expected === null) throw new ApiError(400, 'The current journal revision is required to edit an image');
  if (typeof payload.image_id !== 'string' || !payload.image_id || payload.image_id.length > 100) throw new ApiError(400, 'Choose an image to edit');
  const image = await first(db, `SELECT i.* FROM trade_images i JOIN profiles p ON p.id = i.profile_id
    WHERE i.id = ? AND p.owner_id = ?`, payload.image_id, userId);
  if (!image) throw new ApiError(404, 'Image not found');
  const profile = await owned(db, userId, Object.hasOwn(payload, 'profile_id') ? payload : {profile_id: image.profile_id});
  if (profile.id !== image.profile_id) throw new ApiError(404, 'Image not found');
  ensureRevision(profile, expected);
  let metadata;
  try { metadata = normalizeImageMetadata(payload, image); } catch (error) { throw new ApiError(400, error.message); }
  let isPublic = image.is_public;
  if (Object.hasOwn(payload, 'is_public')) {
    if (typeof payload.is_public !== 'boolean') throw new ApiError(400, 'Image visibility must be true or false');
    isPublic = Number(payload.is_public);
  }
  const stamp = new Date().toISOString();
  const results = await db.batch([
    statement(db, 'UPDATE profiles SET revision = revision + 1, updated_at = ? WHERE id = ? AND owner_id = ? AND revision = ?', stamp, profile.id, userId, expected),
    statement(db, `UPDATE trade_images SET stage = ?, caption = ?, annotations_json = ?, is_public = ?
      WHERE id = ? AND profile_id = ? AND changes() = 1`, metadata.stage, metadata.caption, metadata.annotations_json, isPublic, image.id, profile.id),
  ]);
  if (results[0].meta.changes !== 1 || results[1].meta.changes !== 1) throw new ApiError(409, 'This journal changed. Refresh before editing the image.');
  return json({image: imageView({...image,...metadata,is_public:isPublic}), revision: expected + 1});
}

async function bookmarkTrade(db, userId, payload) {
  const profile = await owned(db, userId, payload);
  if (!profile) throw new ApiError(400, 'Create your profile before bookmarking a trade');
  const expected = revision(payload);
  if (expected === null) throw new ApiError(400, 'The current journal revision is required to bookmark a trade');
  ensureRevision(profile, expected);
  if (typeof payload.bookmarked !== 'boolean') throw new ApiError(400, 'Bookmarked must be true or false');
  const trade = typeof payload.trade_id === 'string' ? await first(db, 'SELECT * FROM trades WHERE id = ? AND profile_id = ?', payload.trade_id, profile.id) : null;
  if (!trade) throw new ApiError(404, 'Trade not found in your journal');
  const stamp = new Date().toISOString();
  const results = await db.batch([
    statement(db, 'UPDATE profiles SET revision = revision + 1, updated_at = ? WHERE id = ? AND owner_id = ? AND revision = ?', stamp, profile.id, userId, expected),
    statement(db, 'UPDATE trades SET bookmarked = ?, updated_at = ? WHERE id = ? AND profile_id = ? AND changes() = 1', Number(payload.bookmarked), stamp, trade.id, profile.id),
  ]);
  if (results[0].meta.changes !== 1 || results[1].meta.changes !== 1) throw new ApiError(409, 'This journal changed. Refresh before bookmarking.');
  const replay = replayTrades(profile, await rawTrades(db, profile.id), await rawCashFlows(db, profile.id));
  return json({trade:tradeView(replay.trades.find(row => row.id === trade.id),true),revision:expected+1,profile_id:profile.id});
}

function assertSettlement(replay) {
  const invalid = replay.trades.find(trade => trade.has_realized_pnl !== false && trade.actual_pnl_input === null && (trade.risk_amount <= 0 || (trade.risk_outcome === 'win' && trade.pnl <= 0)));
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

function calculate(profile, trades, cashFlows = []) {
  try { return replayTrades(profile, trades, cashFlows); }
  catch (error) { throw new ApiError(400, error.message); }
}

async function detail(db, profile, selectedMonth, isOwner) {
  const cashFlows = await rawCashFlows(db, profile.id);
  const replay = replayTrades(profile, await rawTrades(db, profile.id), cashFlows);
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
  const opening = previous.at(-1)?.performance_after ?? profile.starting_balance;
  const allCashEvents = replay.cash_events;
  const selectedCashEvents = allCashEvents.filter(event => event.exit_time.startsWith(selectedMonth));
  const previousCash = allCashEvents.filter(event => event.exit_time.slice(0,7) < selectedMonth);
  const cashOpening = previousCash.at(-1)?.balance_after ?? profile.starting_balance;
  const periodFunding = summarizeCashFlows(cashFlows.filter(flow => flow.date.startsWith(selectedMonth)));
  const dailyEvents = new Map();
  for (const event of selectedEvents) {
    if (!dailyEvents.has(event.date)) dailyEvents.set(event.date, []);
    dailyEvents.get(event.date).push(event);
  }
  const daily = [...dailyEvents].map(([date, closes]) => {
    const parents = projectTradesForEvents(trades, closes);
    const closed = parents.filter(trade => trade.status === 'closed');
    const knownR = closed.filter(trade => typeof trade.r_multiple === 'number' && Number.isFinite(trade.r_multiple));
    const wins = closed.filter(trade => trade.pnl > 0).length, losses = closed.filter(trade => trade.pnl < 0).length;
    return {date, pnl: parents.reduce((sum, trade) => sum + moneyCents(trade.pnl), 0) / 100,
      trades: parents.length, closed_trades: closed.length, wins, losses, breakeven: closed.length - wins - losses,
      close_count: closes.reduce((sum, event) => sum + event.close_count, 0),
      r_multiple: knownR.length ? Math.round(knownR.reduce((sum, trade) => sum + trade.r_multiple, 0) * 10000) / 10000 : null,
      r_trades_count: knownR.length};
  });
  const performanceEquity = [{date: `${selectedMonth}-01T00:00:00`, value: opening}];
  for (const event of selectedEvents) performanceEquity.push({date: event.exit_time, value: event.performance_after});
  const equity = isOwner ? [{date: `${selectedMonth}-01T00:00:00`, value: cashOpening},
    ...selectedCashEvents.map(event => ({date:event.exit_time,value:event.balance_after}))] : performanceEquity;
  const visibleTrade = trade => {
    const result = {...tradeView(trade,isOwner),images:byTrade.get(trade.id) ?? []};
    if (!isOwner) delete result.review;
    return result;
  };
  const openTrades = trades.filter(trade => trade.status !== 'closed');
  const flowEvents = new Map(allCashEvents.filter(event => event.kind === 'cash_flow').map(event => [event.cash_flow_id,event]));
  const visibleFlows = isOwner ? cashFlows.map(flow => {
    const {profile_id,...record} = flow, event = flowEvents.get(flow.id);
    return {...record,signed_amount:flow.type === 'withdrawal' ? -flow.amount : flow.amount,
      balance_before:event?.balance_before ?? null,balance_after:event?.balance_after ?? null};
  }) : [];
  const summary = {...summarizeTrades(selected,opening),...closeEventDrawdown(selectedEvents,opening),
    ...periodFunding,cash_flow_count:periodFunding.count,
    final_balance:selectedCashEvents.at(-1)?.balance_after ?? cashOpening,
    performance_balance:selectedEvents.at(-1)?.performance_after ?? opening};
  if (replay.cash_flow_summary.count) summary.return_pct = null;
  const analytics = buildAnalytics(selected, opening, selectedEvents);
  analytics.behavioral = buildBehavioralAnalytics(selected, selectedEvents);
  if (replay.cash_flow_summary.count) for (const dimension of ['sessions', 'instruments', 'setups'])
    for (const group of analytics[dimension]) group.return_pct = null;
  return {
    profile: profileView(profile, replay), summary,
    lifetime_summary: replay.summary, trades: trades.map(visibleTrade), period_trades: selected.map(visibleTrade),
    open_trades:openTrades.map(visibleTrade),cash_flows:visibleFlows,
    cash_flow_summary:replay.cash_flow_summary,period_cash_flow_summary:periodFunding,
    analytics,
    // Events deliberately contain only compact accounting fields, never notes or image keys.
    close_events:events,cash_events:isOwner ? allCashEvents : events,daily,
    equity,performance_equity:performanceEquity,
    months:[...new Set([...events.map(event => event.exit_time.slice(0,7)),
      ...(isOwner ? cashFlows.map(flow => flow.date.slice(0,7)) : []),
      ...openTrades.map(trade => trade.entry_time.slice(0,7)),selectedMonth])].sort(),
    selected_month: selectedMonth, is_owner: isOwner,
  };
}

async function saveProfile(db, userId, payload, createAccount = false) {
  if (createAccount && Object.hasOwn(payload, 'profile_id')) throw new ApiError(400, 'Create a new account without an existing profile_id');
  const expected = revision(payload);
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const current = createAccount ? null : await owned(db, userId, payload);
    if (current) ensureRevision(current, expected);
    const values = validateProfile(createAccount && payload.is_public === undefined ? {...payload,is_public:false} : payload, current);
    const taken = await first(db, 'SELECT id FROM profiles WHERE handle = ?', values.handle);
    if (taken && taken.id !== current?.id) throw new ApiError(409, 'This handle is already in use');
    const stamp = new Date().toISOString();
    if (!current) {
      const id = crypto.randomUUID();
      try {
        const result = await statement(db, `INSERT INTO profiles
          (id, owner_id, handle, display_name, bio, starting_balance, risk_percent, is_public, account_type, revision, created_at, updated_at)
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?
          WHERE (SELECT COUNT(*) FROM profiles WHERE owner_id = ?) < ?`,
        id, userId, values.handle, values.display_name, values.bio, values.starting_balance, values.risk_percent,
        values.is_public, values.account_type, stamp, stamp, userId, createAccount ? 10 : 1).run();
        if (!result.meta.changes) {
          if (!createAccount) continue;
          throw new ApiError(400, 'You can create up to 10 accounts');
        }
      } catch (error) {
        if (/UNIQUE|constraint/i.test(error.message)) {
          if (!createAccount && await owned(db, userId)) continue;
          throw new ApiError(409, 'This handle is already in use');
        }
        throw error;
      }
      const created = await owned(db, userId, {profile_id:id});
      const replay = replayTrades(created, []);
      return json({profile: profileView(created, replay), revision: created.revision}, 201);
    }
    const replay = calculate({...current, ...values}, await rawTrades(db, current.id), await rawCashFlows(db, current.id));
    assertSettlement(replay);
    const result = await statement(db, `UPDATE profiles SET handle = ?, display_name = ?, bio = ?, starting_balance = ?,
      risk_percent = ?, is_public = ?, account_type = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND owner_id = ? AND revision = ?`,
    values.handle, values.display_name, values.bio, values.starting_balance, values.risk_percent,
    values.is_public, values.account_type, stamp, current.id, userId, current.revision).run();
    if (result.meta.changes === 1) {
      const saved = await owned(db, userId, {profile_id:current.id});
      const savedReplay = replayTrades(saved, await rawTrades(db, saved.id), await rawCashFlows(db, saved.id));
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
    const profile = await owned(db, userId, payload);
    if (!profile) throw new ApiError(400, 'Create your profile before recording a trade');
    ensureRevision(profile, expected);
    const rows = await rawTrades(db, profile.id);
    const flows = await rawCashFlows(db, profile.id);
    const existing = operation === 'add' ? null : rows.find(trade => trade.id === payload.trade_id);
    if (operation !== 'add' && !existing) throw new ApiError(404, 'Trade not found in your journal');
    if (operation === 'add' && rows.length >= MAX_TRADES) throw new ApiError(400, 'A journal can contain up to 5,000 trades');
    const stamp = new Date().toISOString();
    const clearing = existing && Array.isArray(payload.partial_closes) && payload.partial_closes.length === 0
      && !Object.hasOwn(payload, 'actual_pnl') && normalizePartialCloses(existing.partial_closes_json).length > 0;
    const currentPnl = clearing ? calculate(profile, rows, flows).trades.find(item => item.id === existing.id)?.pnl : undefined;
    const trade = operation === 'delete' ? existing : {
      ...existing, ...validateTrade(payload, profile, existing, currentPnl), id: existing?.id ?? newId,
      profile_id: profile.id, created_at: existing?.created_at ?? stamp, updated_at: stamp,
    };
    const nextRows = operation === 'delete' ? rows.filter(item => item.id !== trade.id)
      : operation === 'update' ? rows.map(item => item.id === trade.id ? trade : item) : [...rows, trade];
    const replay = calculate(profile, nextRows, flows);
    assertSettlement(replay);
    const lock = statement(db, `UPDATE profiles SET revision = revision + 1, updated_at = ?
      WHERE id = ? AND owner_id = ? AND revision = ?`, stamp, profile.id, userId, profile.revision);
    let change;
    if (operation === 'add') {
      change = insertTrade(db, trade, profile.id);
    } else if (operation === 'update') {
      change = statement(db, `UPDATE trades SET date = ?, time = ?, session = ?, symbol = ?, side = ?, planned_rr = ?,
        risk_percent = ?, risk_amount_input = ?, actual_pnl_input = ?, actual_planned_rr_input = ?,
        tp_hit = ?, fib_target = ?, partial_closes_json = ?, status = ?, remaining_percent = ?, has_realized_pnl = ?,
        setup_tags_json = ?, review_json = ?, opened_at = ?, bookmarked = ?, outcome = ?, notes = ?, updated_at = ?
        WHERE id = ? AND profile_id = ? AND changes() = 1`,
      trade.date, trade.time, trade.session, trade.symbol, trade.side, trade.planned_rr, trade.risk_percent, trade.risk_amount_input,
      trade.actual_pnl_input, trade.actual_planned_rr_input, trade.tp_hit, trade.fib_target, trade.partial_closes_json,
      trade.status, trade.remaining_percent, trade.has_realized_pnl, trade.setup_tags_json, trade.review_json, trade.opened_at, trade.bookmarked,
      trade.outcome, trade.notes, stamp, trade.id, profile.id);
    } else {
      change = statement(db, 'DELETE FROM trades WHERE id = ? AND profile_id = ? AND changes() = 1', trade.id, profile.id);
    }
    const imageKeys = operation === 'delete' ? (await all(db, 'SELECT object_key FROM trade_images WHERE trade_id = ? AND profile_id = ?', trade.id, profile.id)).map(image => image.object_key) : [];
    const results = await db.batch([lock, change]);
    if (results[0].meta.changes === 1 && results[1].meta.changes === 1) {
      if (operation === 'delete') await deleteObjects(bucket, imageKeys);
      const saved = await owned(db, userId, {profile_id:profile.id});
      const savedReplay = replayTrades(saved, await rawTrades(db, profile.id), await rawCashFlows(db, profile.id));
      const derived = operation === 'delete' ? replayTrades(profile, rows, flows).trades.find(item => item.id === trade.id)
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

async function hashText(value) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function prepareImport(db, userId, payload) {
  const profile = await owned(db, userId, payload);
  if (!profile) throw new ApiError(400, 'Create your profile before importing trades');
  if (typeof payload.csv !== 'string') throw new ApiError(400, 'Choose a CSV file to import');
  if (new TextEncoder().encode(payload.csv).length > 512 * 1024) throw new ApiError(413, 'CSV must be no larger than 512 KB');
  let inspection;
  try { inspection = inspectTradeCsv(payload.csv); } catch (error) { throw new ApiError(400, error.message); }
  const base = {...inspection, warnings: [], errors: [], trades: [], duplicates: 0, duplicate_count: 0,
    skipped_rows: 0, importable_count: 0, net_total: 0, can_import: false, revision: profile.revision};
  const existing = await rawTrades(db, profile.id), flows = await rawCashFlows(db, profile.id);
  let parsed;
  try {
    parsed = parseTradeCsv(payload.csv, {mapping: payload.mapping, date_format: payload.date_format ?? 'auto',
      default_symbol: payload.default_symbol, default_side: payload.default_side});
  } catch (error) { return {profile, pending: [], preview: {...base, errors: [error.message]}}; }
  const keys = new Set(existing.map(row => row.import_key).filter(Boolean)), pending = [], stamp = new Date().toISOString();
  let duplicates = 0;
  try {
    for (const row of parsed.trades) {
      const {import_key_seed, import_lines: _lines, ...input} = row;
      const key = `csv:v1:${await hashText(import_key_seed)}`;
      if (keys.has(key)) { duplicates++; continue; }
      keys.add(key);
      pending.push({...validateTrade(input, profile, null), id: `I-${await hashText(`${profile.id}:${key}`)}`,
        profile_id: profile.id, import_key: key, created_at: stamp, updated_at: stamp});
    }
    if (existing.length + pending.length > MAX_TRADES) throw new Error('A journal can contain up to 5,000 trades');
    const ledger = calculate(profile, [...existing, ...pending], flows); assertSettlement(ledger);
    const pendingIds = new Set(pending.map(row => row.id));
    const previews = ledger.trades.filter(row => pendingIds.has(row.id)).map(row => tradeView(row, true));
    const cents = previews.reduce((sum, row) => sum + BigInt(moneyCents(row.pnl ?? 0)), 0n);
    if (cents > BigInt(2 ** 52 - 1) || cents < -BigInt(2 ** 52 - 1)) throw new Error('Import net P&L exceeds the supported money range');
    return {profile, pending, preview: {...base, ...inspection, trades: previews, warnings: parsed.warnings,
      skipped_rows: parsed.skipped_rows, row_count: parsed.row_count, duplicates, duplicate_count: duplicates,
      importable_count: pending.length, net_total: Number(cents) / 100, can_import: pending.length > 0}};
  } catch (error) {
    return {profile, pending: [], preview: {...base, warnings: parsed.warnings, skipped_rows: parsed.skipped_rows,
      row_count: parsed.row_count, duplicates, duplicate_count: duplicates, errors: [error.message]}};
  }
}

async function importTrades(db, userId, payload, previewOnly) {
  if (!previewOnly && payload.confirmation !== 'IMPORT') throw new ApiError(400, 'Confirm the reviewed CSV import before saving');
  const expected = previewOnly ? null : revision(payload);
  if (!previewOnly && expected === null) throw new ApiError(400, 'The preview journal revision is required to import trades');
  const prepared = await prepareImport(db, userId, payload), {profile, pending, preview} = prepared;
  if (previewOnly) return json(preview);
  ensureRevision(profile, expected);
  if (preview.errors.length) throw new ApiError(400, preview.errors[0]);
  if (!pending.length) return json({imported: 0, duplicates: preview.duplicates, revision: profile.revision, month: new Date().toISOString().slice(0, 7)});
  const token = crypto.randomUUID();
  const results = await db.batch([
    statement(db, `UPDATE profiles SET revision = revision + 1, updated_at = ?, mutation_token = ?
      WHERE id = ? AND owner_id = ? AND revision = ?`, new Date().toISOString(), token, profile.id, userId, expected),
    ...pending.map(row => insertTrade(db, row, profile.id, token)),
  ]);
  if (results[0].meta.changes !== 1) throw new ApiError(409, 'This journal changed. Preview the CSV again before importing.');
  const imported = results.slice(1).reduce((sum, result) => sum + result.meta.changes, 0);
  return json({imported, duplicates: preview.duplicates + pending.length - imported, revision: expected + 1,
    month: preview.trades.map(row => row.last_close_time ?? row.exit_time).sort().at(-1)?.slice(0, 7) ?? new Date().toISOString().slice(0, 7)}, 201);
}

async function resetJournal(db, bucket, userId, payload) {
  if (payload.confirmation !== 'RESET') throw new ApiError(400, 'Type RESET to confirm clearing your saved journal');
  const expected = revision(payload);
  if (expected === null) throw new ApiError(400, 'The current journal revision is required to reset saved trades');
  const profile = await owned(db, userId, payload);
  if (!profile) throw new ApiError(400, 'Create your profile before resetting a journal');
  ensureRevision(profile, expected);
  const count = await first(db, 'SELECT COUNT(*) AS count FROM trades WHERE profile_id = ?', profile.id);
  const cashCount = await first(db, 'SELECT COUNT(*) AS count FROM cash_flows WHERE profile_id = ?', profile.id);
  const keys = (await all(db, 'SELECT object_key FROM trade_images WHERE profile_id = ?', profile.id)).map(image => image.object_key);
  const token = crypto.randomUUID();
  const results = await db.batch([
    statement(db, `UPDATE profiles SET revision = revision + 1, updated_at = ?, mutation_token = ?
      WHERE id = ? AND owner_id = ? AND revision = ?`, new Date().toISOString(), token, profile.id, userId, expected),
    statement(db, 'DELETE FROM trades WHERE profile_id = ? AND EXISTS (SELECT 1 FROM profiles WHERE id = ? AND mutation_token = ?)', profile.id, profile.id, token),
    statement(db, 'DELETE FROM cash_flows WHERE profile_id = ? AND EXISTS (SELECT 1 FROM profiles WHERE id = ? AND mutation_token = ?)', profile.id, profile.id, token),
  ]);
  if (results[0].meta.changes !== 1) throw new ApiError(409, 'This journal changed. Refresh before clearing saved trades.');
  await deleteObjects(bucket, keys);
  const saved = await owned(db, userId, {profile_id:profile.id});
  const replay = replayTrades(saved, await rawTrades(db, saved.id), await rawCashFlows(db, saved.id));
  return json({profile: profileView(saved, replay), revision: saved.revision, deleted_trades: count.count, deleted_images: keys.length, deleted_cash_flows: cashCount.count});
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
      if (url.pathname === '/api/cash-flows.csv') return await handleCashFlows(request, env, currentIdentity);
      const imagePath = /^\/api\/images\/([A-Za-z0-9-]{1,100})$/.exec(url.pathname);
      if (imagePath) return await readImage(db, env.BUCKET, userId, imagePath[1]);
      if (url.pathname === '/api/session') {
        const rows = userId ? await ownedAccounts(db, userId) : [];
        const accounts = [];
        for (const profile of rows) accounts.push(profileView(profile,replayTrades(profile,await rawTrades(db,profile.id),await rawCashFlows(db,profile.id))));
        return json({user:currentIdentity?.user ?? null,profile:accounts[0] ?? null,accounts});
      }
      if (url.pathname === '/api/accounts') {
        if (!userId) throw new ApiError(401, 'Sign in to view your accounts');
        const accounts = [];
        for (const profile of await ownedAccounts(db,userId)) accounts.push(profileView(profile,replayTrades(profile,await rawTrades(db,profile.id),await rawCashFlows(db,profile.id))));
        return json({accounts});
      }
      if (url.pathname === '/api/profiles') {
        const rows = await all(db, 'SELECT * FROM profiles WHERE is_public = 1 ORDER BY updated_at DESC, id LIMIT 100');
        const profiles = [];
        for (const profile of rows) {
          const replay = replayTrades(profile, await rawTrades(db, profile.id), await rawCashFlows(db,profile.id));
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
          'first_close_time', 'last_close_time', 'close_count', 'status', 'remaining_percent', 'has_realized_pnl', 'setup_tags', 'opened_at', 'duration_minutes',
          ...(isOwner ? ['notes', 'review'] : [])];
        const trades = result.period_trades;
        const lines = [fields.join(','), ...trades.map(trade => fields.map(field => csvValue(
          ['partial_closes', 'tp_hits', 'setup_tags', 'review'].includes(field) && trade[field] != null ? JSON.stringify(trade[field]) : trade[field])).join(','))];
        return new Response('\uFEFF' + lines.join('\r\n'), {headers: {
          'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store',
          'content-disposition': `attachment; filename="genesis-${profile.handle}-${selectedMonth}.csv"`,
          'x-content-type-options': 'nosniff',
        }});
      }
      throw new ApiError(404, 'API endpoint not found');
    }
    if (request.method !== 'POST') throw new ApiError(405, 'Method not allowed');
    if (!['/api/profile', '/api/accounts', '/api/trades', '/api/trades/update', '/api/trades/delete', '/api/trades/bookmark', '/api/images', '/api/images/delete', '/api/images/update', '/api/journal/reset',
      '/api/cash-flows', '/api/cash-flows/update', '/api/cash-flows/delete', '/api/trades/import/preview', '/api/trades/import'].includes(url.pathname)) {
      throw new ApiError(404, 'API endpoint not found');
    }
    if (!userId) throw new ApiError(401, 'Sign in to save your journal');
    if (url.pathname === '/api/images') return await uploadImage(request, db, env.BUCKET, userId, env);
    const payload = await readBody(request, env);
    if (url.pathname.startsWith('/api/cash-flows')) return await handleCashFlows(request, env, currentIdentity, payload);
    if (url.pathname === '/api/trades/import/preview' || url.pathname === '/api/trades/import') return await importTrades(db, userId, payload, url.pathname.endsWith('/preview'));
    if (url.pathname === '/api/journal/reset') return await resetJournal(db, env.BUCKET, userId, payload);
    if (url.pathname === '/api/images/delete') return await deleteImage(db, env.BUCKET, userId, payload);
    if (url.pathname === '/api/images/update') return await updateImage(db, userId, payload);
    if (url.pathname === '/api/trades/bookmark') return await bookmarkTrade(db, userId, payload);
    if (url.pathname === '/api/accounts') return await saveProfile(db,userId,payload,true);
    if (url.pathname === '/api/profile') return await saveProfile(db, userId, payload);
    return await changeTrade(db, userId, payload, ({'/api/trades': 'add', '/api/trades/update': 'update', '/api/trades/delete': 'delete'})[url.pathname], env.BUCKET);
  } catch (error) {
    if (error instanceof ApiError || error.status === 404) return json({error: error.message}, error.status);
    if (/UNIQUE constraint failed: profiles.handle/i.test(error.message)) return json({error: 'This handle is already in use'}, 409);
    console.error('Journal API error', error.message);
    return json({error: 'The journal could not be loaded or saved. Please try again.'}, 500);
  }
}
