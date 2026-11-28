import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { D1Database } from '../scripts/sqlite-d1.mjs';
import { handleApi } from '../worker/api.js';
import { replayTrades } from '../worker/domain.js';

const ORIGIN = 'https://journal.example';
const migrationFiles = (await readdir(new URL('../drizzle/', import.meta.url))).filter(name => name.endsWith('.sql')).sort();
const migrations = await Promise.all(migrationFiles.map(name => readFile(new URL(`../drizzle/${name}`, import.meta.url), 'utf8')));
const PNG = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64'));

class TestBucket {
  objects = new Map();
  puts = 0;
  async put(key, data) {
    this.puts++;
    this.objects.set(key, new Uint8Array(data).slice());
    if (this.afterPut) await this.afterPut(key);
  }
  async get(key) { const bytes = this.objects.get(key); return bytes ? {body: bytes.slice()} : null; }
  async delete(keys) {
    if (this.failDelete) throw new Error('Simulated R2 cleanup failure');
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  }
}

// Fast test-only password actors. Production never accepts fixture identities:
// these rows issue real opaque-cookie sessions checked by resolveIdentity.
async function testSession(DB, ownerId) {
  let credential = await DB.prepare('SELECT id, auth_version FROM auth_credentials WHERE owner_id = ?').bind(ownerId).first();
  if (!credential) {
    const ownerHash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ownerId))).toString('hex');
    credential = {id: crypto.randomUUID(), auth_version: 0};
    await DB.prepare(`INSERT INTO auth_credentials (id,owner_id,username,password_salt,password_hash,recovery_hash,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?)`).bind(credential.id, ownerId, `test-${ownerHash.slice(0, 16)}`,
    Buffer.alloc(16).toString('base64url'), Buffer.alloc(32).toString('base64url'), '0'.repeat(64), Date.now(), Date.now()).run();
  }
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const hash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString('hex');
  await DB.prepare('INSERT INTO auth_sessions (token_hash,credential_id,auth_version,expires_at,created_at) VALUES (?,?,?,?,?)')
    .bind(hash, credential.id, credential.auth_version, Date.now() + 86400000, Date.now()).run();
  return `__Host-genesis_session=${token}`;
}

async function fixture(t) {
  const DB = new D1Database(':memory:');
  for (const migration of migrations) await DB.exec(migration);
  const BUCKET = new TestBucket();
  const actors = new Map();
  function cookie(user) {
    if (!actors.has(user)) actors.set(user, testSession(DB, user));
    return actors.get(user);
  }
  t.after(() => DB.close());
  async function request(path, {user, payload, method, headers = {}, rawBody, form, env = {}} = {}) {
    const requestHeaders = new Headers(headers);
    if (user) requestHeaders.set('cookie', await cookie(user));
    const verb = method ?? (payload !== undefined || rawBody !== undefined || form ? 'POST' : 'GET');
    if (verb === 'POST') {
      if (!requestHeaders.has('origin')) requestHeaders.set('origin', ORIGIN);
      if (!form && !requestHeaders.has('content-type')) requestHeaders.set('content-type', 'application/json');
    }
    const body = form ?? rawBody ?? (payload !== undefined ? JSON.stringify(payload) : undefined);
    const response = await handleApi(new Request(ORIGIN + path, {method: verb, headers: requestHeaders, body}), {DB, BUCKET, ...env});
    const content = response.headers.get('content-type')?.includes('application/json') ? await response.json() : await response.text();
    return {status: response.status, body: content, response};
  }
  async function profile(user, changes = {}) {
    const response = await request('/api/profile', {user, payload: {
      display_name: user, handle: user.toLowerCase().replaceAll('_', '-'), bio: '',
      starting_balance: 10000, risk_percent: 1, is_public: true, ...changes,
    }});
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return response.body.profile;
  }
  const trade = (changes = {}) => ({date: '2026-01-10', time: '12:00', symbol: 'EURUSD', side: 'long',
    planned_rr: 2, risk_percent: 1, outcome: 'win', notes: 'Private trading note', ...changes});
  const actual = (changes = {}) => ({date: '2026-01-10', time: '12:00', symbol: 'EURUSD', side: 'long',
    actual_pnl: 5.40, notes: 'Private actual-result note', ...changes});
  const partial = (changes = {}) => ({date: '2026-01-10', time: '12:00', symbol: 'EURUSD', side: 'long',
    partial_closes: [{tp_hit: 1, pnl: 5.40}, {tp_hit: 2, pnl: 3.20}], notes: 'Private partial-result note', ...changes});
  async function upload(user, tradeId, {data = PNG, type = 'image/png', name = 'chart.png', is_public, profile_id, headers, env} = {}) {
    const form = new FormData();
    form.set('trade_id', tradeId);
    form.set('file', new File([data], name, {type}));
    if (is_public !== undefined) form.set('is_public', is_public);
    if (profile_id !== undefined) form.set('profile_id', profile_id);
    return request('/api/images', {user, form, headers, env});
  }
  async function image(id, user, bucket = BUCKET) {
    return handleApi(new Request(`${ORIGIN}/api/images/${id}`, {headers: user ? {cookie: await cookie(user)} : {}}), {DB, BUCKET: bucket});
  }
  return {DB, BUCKET, request, profile, trade, actual, partial, upload, image, cookie};
}

test('profiles use password sessions, expose no user IDs/email, and require sign-in to write', async t => {
  const f = await fixture(t);
  const anon = await f.request('/api/session');
  assert.deepEqual(anon.body, {user: null, profile: null, accounts: []});
  assert.equal((await f.request('/api/profile', {payload: {owner_id: 'alice'}})).status, 401);
  const emailOnly = await f.request('/api/session', {headers: {'oai-authenticated-user-email': 'alice@example.test'}});
  assert.equal(emailOnly.body.user, null);
  assert.equal((await f.request('/api/session', {headers: {'oai-authenticated-user-id': 'alice'}})).body.user, null);
  await f.profile('alice', {display_name: 'Alice', bio: 'A demo journal'});
  const session = await f.request('/api/session', {user: 'alice', headers: {'oai-authenticated-user-email': 'secret@example.test'}});
  assert.equal(session.body.user.auth_method, 'password');
  assert.equal(session.body.user.has_password, true);
  assert.equal(session.body.user.signed_in, true);
  assert.equal(session.body.profile.handle, 'alice');
  assert.equal('owner_id' in session.body.profile, false);
  assert.equal(JSON.stringify(session.body).includes('secret@example.test'), false);
  assert.equal((await f.DB.prepare('SELECT COUNT(*) AS count FROM profiles WHERE owner_id = ?').bind('alice').first()).count, 1);
});

test('public reads omit notes and private profiles are visible only to their owner', async t => {
  const f = await fixture(t);
  await f.profile('alice');
  await f.profile('bob', {is_public: false});
  await f.request('/api/trades', {user: 'alice', payload: f.trade()});
  await f.request('/api/trades', {user: 'bob', payload: f.trade({notes: 'Bob secret'})});
  const list = await f.request('/api/profiles');
  assert.deepEqual(list.body.profiles.map(profile => profile.handle), ['alice']);
  const publicRead = await f.request('/api/profile?handle=alice&month=2026-01');
  assert.equal(publicRead.status, 200);
  assert.equal(publicRead.body.is_owner, false);
  assert.equal(publicRead.body.trades[0].notes, undefined);
  assert.equal(publicRead.body.trades[0].profile_id, undefined);
  assert.equal(publicRead.body.profile.owner_id, undefined);
  const ownerRead = await f.request('/api/profile?handle=alice&month=2026-01', {user: 'alice'});
  assert.equal(ownerRead.body.is_owner, true);
  assert.equal(ownerRead.body.trades[0].notes, 'Private trading note');
  assert.equal((await f.request('/api/profile?handle=bob&month=2026-01')).status, 404);
  assert.equal((await f.request('/api/profile?handle=bob&month=2026-01', {user: 'alice'})).status, 404);
  assert.equal((await f.request('/api/trades.csv?handle=bob&month=2026-01')).status, 404);
  assert.equal((await f.request('/api/profile?handle=bob&month=2026-01', {user: 'bob'})).status, 200);
});

test('a second actor cannot edit/delete foreign trades or reassign profile ownership', async t => {
  const f = await fixture(t);
  const alice = await f.profile('alice');
  const bob = await f.profile('bob');
  const added = await f.request('/api/trades', {user: 'alice', payload: f.trade()});
  const tradeId = added.body.trade.id;
  for (const operation of ['update', 'delete']) {
    const response = await f.request(`/api/trades/${operation}`, {user: 'bob', payload: {trade_id: tradeId, ...f.trade(), outcome: 'loss', profile_id: alice.id}});
    assert.equal(response.status, 404, JSON.stringify(response.body));
  }
  const forged = await f.request('/api/profile', {user: 'bob', payload: {owner_id: 'alice', id: alice.id, display_name: 'Bob changed'}});
  assert.equal(forged.status, 200);
  assert.equal(forged.body.profile.id, bob.id);
  const original = await f.request('/api/profile?handle=alice&month=2026-01');
  assert.equal(original.body.profile.display_name, 'alice');
  assert.equal(original.body.trades[0].pnl, 200);
});

test('compounded risk replays chronological trades and reconciles monthly totals and equity', async t => {
  const f = await fixture(t);
  await f.profile('alice');
  const win = await f.request('/api/trades', {user: 'alice', payload: f.trade({date: '2026-01-03'})});
  assert.equal(win.status, 201);
  assert.equal(win.body.trade.risk_amount, 100);
  assert.equal(win.body.trade.pnl, 200);
  const loss = await f.request('/api/trades', {user: 'alice', payload: f.trade({date: '2026-02-04', outcome: 'loss'})});
  assert.equal(loss.body.trade.risk_amount, 102);
  assert.equal(loss.body.profile.balance, 10098);
  await f.request('/api/trades', {user: 'alice', payload: f.trade({date: '2026-01-02'})});
  const january = await f.request('/api/profile?handle=alice&month=2026-01', {user: 'alice'});
  assert.deepEqual(january.body.trades.map(trade => trade.date), ['2026-01-02', '2026-01-03', '2026-02-04']);
  assert.deepEqual(january.body.trades.map(trade => trade.risk_amount), [100, 102, 104.04]);
  assert.equal(january.body.summary.net_profit, 404);
  assert.equal(january.body.summary.total_r, 4);
  assert.equal(january.body.profile.balance, 10299.96);
  assert.equal(january.body.lifetime_summary.net_profit, 299.96);
  assert.equal(january.body.daily.reduce((total, day) => total + day.pnl, 0), 404);
  assert.deepEqual(january.body.equity.map(point => point.value), [10000, 10200, 10404]);
  const february = await f.request('/api/profile?handle=alice&month=2026-02');
  assert.equal(february.body.summary.net_profit, -104.04);
  assert.equal(february.body.summary.losses, 1);
  assert.deepEqual(february.body.equity.map(point => point.value), [10404, 10299.96]);
  assert.deepEqual(february.body.months, ['2026-01', '2026-02']);
});

test('starting balance changes replay legacy percentages but profile risk settings are no longer editable', async t => {
  const f = await fixture(t);
  await f.profile('alice');
  await f.request('/api/trades', {user: 'alice', payload: f.trade()});
  const update = await f.request('/api/profile', {user: 'alice', payload: {starting_balance: 20000, risk_percent: 2}});
  assert.equal(update.status, 200);
  assert.equal(update.body.profile.balance, 20400);
  assert.equal(update.body.profile.risk_percent, 1);
  const missing = await f.request('/api/trades', {user: 'alice', payload: {date: '2026-02-01', side: 'short', planned_rr: 1, outcome: 'win'}});
  assert.equal(missing.status, 400);
  const next = await f.request('/api/trades', {user: 'alice', payload: {date: '2026-02-01', side: 'short', planned_rr: 1, risk_amount: 408, outcome: 'win'}});
  assert.equal(next.body.trade.risk_percent, null);
  assert.equal(next.body.trade.risk_amount_input, 408);
  assert.equal(next.body.trade.risk_amount, 408);
  assert.equal(next.body.trade.pnl, 408);
  const detail = await f.request('/api/profile?handle=alice&month=2026-02');
  assert.equal(detail.body.trades[0].risk_percent, 1);
  assert.equal(detail.body.trades[0].risk_amount, 200);
  assert.equal(detail.body.profile.balance, 20808);
});

test('manual dollar risks persist and keep fixed P&L across profile balance changes and monthly exports', async t => {
  const f = await fixture(t);
  const profile = await f.profile('alice', {risk_percent: 8});
  assert.equal(profile.risk_percent, 1);
  const first = await f.request('/api/trades', {user: 'alice', payload: f.trade({risk_amount: 250})});
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.trade.risk_amount_input, 250);
  assert.equal(first.body.trade.risk_percent, null);
  assert.equal(first.body.trade.pnl, 500);
  const second = await f.request('/api/trades', {user: 'alice', payload: f.trade({date: '2026-02-01', risk_amount: 500, outcome: 'loss'})});
  assert.equal(second.body.profile.balance, 10000);
  const changed = await f.request('/api/profile', {user: 'alice', payload: {starting_balance: 20000, risk_percent: 10}});
  assert.equal(changed.status, 200);
  assert.equal(changed.body.profile.risk_percent, 1);
  assert.equal(changed.body.profile.balance, 20000);
  const detail = await f.request('/api/profile?handle=alice&month=2026-02', {user: 'alice'});
  assert.deepEqual(detail.body.trades.map(trade => [trade.risk_amount_input, trade.risk_amount, trade.pnl]), [[250, 250, 500], [500, 500, -500]]);
  assert.deepEqual(detail.body.equity.map(point => point.value), [20500, 20000]);
  assert.equal(detail.body.summary.net_profit, -500);
  const edited = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: first.body.trade.id, notes: 'Cash risk retained'}});
  assert.equal(edited.body.trade.risk_amount_input, 250);
  const csv = await f.request('/api/trades.csv?handle=alice&month=2026-01');
  assert.ok(csv.body.includes('risk_percent,risk_amount_input,risk_amount'));
  assert.ok(csv.body.includes(',,250,250,2,win,500,2,'));
  const stored = await f.DB.prepare('SELECT risk_amount_input FROM trades WHERE id = ?').bind(first.body.trade.id).first();
  assert.equal(stored.risk_amount_input, 250);
});

test('cash risk supports more than ten percent and all available cash, with clear validation afterward', async t => {
  const f = await fixture(t); await f.profile('alice');
  const high = await f.request('/api/trades', {user: 'alice', payload: f.trade({risk_amount: 10000, outcome: 'loss'})});
  assert.equal(high.status, 201, JSON.stringify(high.body));
  assert.equal(high.body.profile.balance, 0);
  const after = await f.request('/api/trades', {user: 'alice', payload: f.trade({date: '2026-02-01', risk_amount: 1})});
  assert.equal(after.status, 400);
  assert.match(after.body.error, /available balance/);
  const missing = f.trade(); delete missing.risk_percent;
  assert.match((await f.request('/api/trades', {user: 'alice', payload: missing})).body.error, /actual net P&L/);
  for (const risk_amount of [null, 0, -1, true, 'Infinity', 1e20]) {
    const invalid = await f.request('/api/trades', {user: 'alice', payload: f.trade({risk_amount})});
    assert.equal(invalid.status, 400, JSON.stringify(invalid.body));
  }
});

test('historical cash edits, deletions, and backdates reject unaffordable replays without saving', async t => {
  const f = await fixture(t); await f.profile('alice');
  const first = await f.request('/api/trades', {user: 'alice', payload: f.trade({date: '2026-01-01', risk_amount: 5000})});
  const second = await f.request('/api/trades', {user: 'alice', payload: f.trade({date: '2026-01-02', risk_amount: 15000, outcome: 'loss'})});
  assert.equal(second.status, 201, JSON.stringify(second.body));
  const savedRevision = second.body.profile.revision;
  const requests = [
    ['/api/trades/update', {trade_id: first.body.trade.id, outcome: 'loss'}],
    ['/api/trades/delete', {trade_id: first.body.trade.id}],
    ['/api/trades/update', {trade_id: second.body.trade.id, date: '2025-12-31'}],
    ['/api/profile', {starting_balance: 1000}],
  ];
  for (const [path, payload] of requests) {
    const result = await f.request(path, {user: 'alice', payload});
    assert.equal(result.status, 400, JSON.stringify(result.body));
    assert.match(result.body.error, /available balance/);
  }
  const detail = await f.request('/api/profile?handle=alice&month=2026-01', {user: 'alice'});
  assert.equal(detail.body.profile.balance, 5000);
  assert.equal(detail.body.profile.revision, savedRevision);
  assert.equal(detail.body.trades.length, 2);
  assert.equal(detail.body.trades[0].outcome, 'win');
  assert.equal(detail.body.trades[1].date, '2026-01-02');
});

test('explicitly entering cash on a legacy trade switches only that trade while edits preserve percentage history', async t => {
  const f = await fixture(t); await f.profile('alice');
  const legacy = await f.request('/api/trades', {user: 'alice', payload: f.trade({risk_percent: 2})});
  assert.equal(legacy.body.trade.risk_amount, 200);
  assert.equal(legacy.body.trade.risk_amount_input, null);
  const note = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: legacy.body.trade.id, notes: 'Legacy percentage retained'}});
  assert.equal(note.body.trade.risk_percent, 2);
  assert.equal(note.body.trade.risk_amount_input, null);
  const cash = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: legacy.body.trade.id, risk_amount: 350}});
  assert.equal(cash.status, 200);
  assert.equal(cash.body.trade.risk_amount_input, 350);
  assert.equal(cash.body.trade.risk_percent, null);
  assert.equal(cash.body.profile.balance, 10700);
});

test('cash migration leaves existing captured percentages and journal totals unchanged', async t => {
  const DB = new D1Database(':memory:'); t.after(() => DB.close());
  const cashIndex = migrationFiles.indexOf('0004_cash_risk.sql');
  assert.ok(cashIndex >= 0);
  for (let index = 0; index < migrations.length; index++) if (index !== cashIndex) await DB.exec(migrations[index]);
  const actorCookie = await testSession(DB, 'alice');
  const stamp = '2026-01-01T00:00:00Z';
  await DB.prepare(`INSERT INTO profiles (id,owner_id,handle,display_name,starting_balance,risk_percent,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?)`).bind('legacy-profile', 'alice', 'alice', 'Alice', 10000, 2, stamp, stamp).run();
  await DB.prepare(`INSERT INTO trades (id,profile_id,date,time,symbol,side,planned_rr,risk_percent,outcome,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).bind('legacy-trade', 'legacy-profile', '2026-01-10', '12:00', 'EURUSD', 'long', 2, 3, 'win', stamp, stamp).run();
  const request = (path, payload) => handleApi(new Request(ORIGIN + path, {
    method: payload === undefined ? 'GET' : 'POST', headers: {cookie: actorCookie, origin: ORIGIN, 'content-type': 'application/json'},
    body: payload === undefined ? undefined : JSON.stringify(payload),
  }), {DB});
  const before = await (await request('/api/profile?handle=alice&month=2026-01')).json();
  await DB.exec(migrations[cashIndex]);
  const after = await (await request('/api/profile?handle=alice&month=2026-01')).json();
  assert.deepEqual(after.summary, before.summary);
  assert.deepEqual(after.equity, before.equity);
  assert.equal(after.trades[0].id, 'legacy-trade');
  assert.equal(after.trades[0].risk_percent, 3);
  assert.equal(after.trades[0].risk_amount_input, null);
  assert.equal(after.trades[0].risk_amount, 300);
  assert.equal(after.profile.balance, 10600);
  const saved = await (await request('/api/profile', {bio: 'Updated profile', risk_percent: 9})).json();
  assert.equal(saved.profile.risk_percent, 2);
  assert.equal(saved.profile.balance, 10600);
  const raw = await DB.prepare('SELECT risk_percent,risk_amount_input FROM trades WHERE id = ?').bind('legacy-trade').first();
  assert.equal(raw.risk_percent, 3); assert.equal(raw.risk_amount_input, null);
});

test('actual TradingView result +5.40 adds to 100 without fabricating risk, R, or optional RR', async t => {
  const f = await fixture(t); await f.profile('alice', {starting_balance: 100});
  const added = await f.request('/api/trades', {user: 'alice', payload: f.actual({tp_hit: 2, fib_target: '1.618',
    risk_amount: 'ignored', risk_percent: 'ignored', outcome: 'ignored'})});
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const row = added.body.trade;
  assert.equal(added.body.profile.balance, 105.40); assert.equal(row.pnl, 5.40); assert.equal(row.outcome, 'win');
  for (const key of ['risk_amount', 'risk_percent', 'risk_amount_input', 'r_multiple', 'planned_rr', 'actual_planned_rr_input']) assert.equal(row[key], null, key);
  assert.equal(row.actual_pnl_input, 5.40); assert.equal(row.tp_hit, 2); assert.equal(row.fib_target, '1.618');
  const detail = await f.request('/api/profile?handle=alice&month=2026-01');
  assert.equal(detail.body.summary.net_profit, 5.40); assert.equal(detail.body.summary.total_r, null);
  assert.equal(detail.body.summary.avg_r, null); assert.equal(detail.body.summary.avg_rr, null);
  assert.equal(detail.body.summary.r_trades_count, 0); assert.equal(detail.body.summary.rr_trades_count, 0);
  assert.deepEqual(detail.body.summary.tp_hit_counts, {'2': 1}); assert.equal(detail.body.summary.tp_recorded_count, 1);
  assert.equal(detail.body.daily[0].r_multiple, null); assert.equal(detail.body.daily[0].r_trades_count, 0);
  assert.equal(detail.body.trades[0].notes, undefined); assert.equal(detail.body.profile.owner_id, undefined);
  const csv = await f.request('/api/trades.csv?handle=alice&month=2026-01');
  const [header, line] = csv.body.trim().split('\r\n').map(text => text.split(','));
  const values = Object.fromEntries(header.map((key, index) => [key, line[index]]));
  assert.equal(values.r_multiple, ''); assert.equal(values.risk_amount, ''); assert.equal(values.planned_rr, '');
  assert.equal(values.actual_pnl_input, '5.4'); assert.equal(values.tp_hit, '2'); assert.equal(values.fib_target, '1.618');
  const changedBalance = await f.request('/api/profile', {user: 'alice', payload: {starting_balance: 200}});
  assert.equal(changedBalance.body.profile.balance, 205.40);
});

test('actual updates, backdates, metadata clearing, and deletion reconcile calendar months', async t => {
  const f = await fixture(t); await f.profile('alice', {starting_balance: 100});
  const first = await f.request('/api/trades', {user: 'alice', payload: f.actual({date: '2026-01-20', tp_hit: 2, fib_target: '1.618'})});
  await f.request('/api/trades', {user: 'alice', payload: f.actual({date: '2026-02-01', actual_pnl: -2})});
  const backdated = await f.request('/api/trades', {user: 'alice', payload: f.actual({date: '2026-01-01', actual_pnl: 10})});
  assert.equal(backdated.body.profile.balance, 113.40);
  const edited = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: first.body.trade.id,
    actual_pnl: 7.25, planned_rr: 2.5, tp_hit: 3}});
  assert.equal(edited.status, 200); assert.equal(edited.body.profile.balance, 115.25);
  const note = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: first.body.trade.id, notes: 'Corrected fill'}});
  assert.equal(note.body.trade.actual_pnl_input, 7.25); assert.equal(note.body.trade.planned_rr, 2.5);
  assert.equal(note.body.trade.tp_hit, 3); assert.equal(note.body.trade.fib_target, '1.618');
  const cleared = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: first.body.trade.id,
    planned_rr: null, tp_hit: null, fib_target: null}});
  assert.equal(cleared.body.trade.planned_rr, null); assert.equal(cleared.body.trade.tp_hit, null); assert.equal(cleared.body.trade.fib_target, null);
  const february = await f.request('/api/profile?handle=alice&month=2026-02');
  assert.deepEqual(february.body.equity.map(point => point.value), [117.25, 115.25]);
  assert.equal(february.body.summary.net_profit, -2); assert.equal(february.body.summary.total_r, null);
  assert.deepEqual(february.body.trades.map(trade => trade.date), ['2026-01-01', '2026-01-20', '2026-02-01']);
  const deleted = await f.request('/api/trades/delete', {user: 'alice', payload: {trade_id: backdated.body.trade.id}});
  assert.equal(deleted.body.profile.balance, 105.25);
  const january = await f.request('/api/profile?handle=alice&month=2026-01');
  assert.equal(january.body.summary.net_profit, 7.25); assert.equal(january.body.daily[0].pnl, 7.25);
});

test('actual losses may make equity negative and settled zero records breakeven without risk requirements', async t => {
  const f = await fixture(t); await f.profile('alice', {starting_balance: 100});
  const loss = await f.request('/api/trades', {user: 'alice', payload: f.actual({actual_pnl: -150})});
  assert.equal(loss.status, 201); assert.equal(loss.body.profile.balance, -50); assert.equal(loss.body.trade.outcome, 'loss');
  const empty = await f.request('/api/profile?handle=alice&month=2026-02');
  assert.deepEqual(empty.body.equity.map(point => point.value), [-50]);
  assert.equal(empty.body.summary.return_pct, null); assert.equal(empty.body.summary.max_drawdown_pct, null);
  const zero = await f.request('/api/trades', {user: 'alice', payload: f.actual({date: '2026-02-01', actual_pnl: 0.004})});
  assert.equal(zero.status, 201); assert.equal(zero.body.trade.pnl, 0); assert.equal(zero.body.trade.outcome, 'breakeven');
  assert.equal(zero.body.profile.balance, -50);
  const changed = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: loss.body.trade.id, actual_pnl: 0}});
  assert.equal(changed.body.trade.outcome, 'breakeven'); assert.equal(changed.body.profile.balance, 100);
});

test('mixed histories report known R coverage and exact highest TP tags without cumulative assumptions', async t => {
  const f = await fixture(t); await f.profile('alice', {starting_balance: 100});
  await f.request('/api/trades', {user: 'alice', payload: f.trade({date: '2026-01-01', risk_amount: 10})});
  await f.request('/api/trades', {user: 'alice', payload: f.actual({date: '2026-01-02', tp_hit: 2, planned_rr: 3})});
  await f.request('/api/trades', {user: 'alice', payload: f.trade({date: '2026-01-03', outcome: 'loss'})});
  let detail = await f.request('/api/profile?handle=alice&month=2026-01');
  assert.equal(detail.body.summary.r_trades_count, 2); assert.equal(detail.body.summary.total_r, 1); assert.equal(detail.body.summary.avg_r, 0.5);
  assert.equal(detail.body.summary.rr_trades_count, 3); assert.equal(detail.body.summary.avg_rr, 2.333);
  const tags = [null, 0, 1, 2, 20];
  for (let index = 0; index < tags.length; index++) await f.request('/api/trades', {user: 'alice', payload: f.actual({
    date: `2026-02-0${index + 1}`, actual_pnl: 1, tp_hit: tags[index]})});
  detail = await f.request('/api/profile?handle=alice&month=2026-02');
  assert.deepEqual(detail.body.summary.tp_hit_counts, {'0': 1, '1': 1, '2': 1, '20': 1});
  assert.equal(detail.body.summary.tp_recorded_count, 4); assert.equal(detail.body.summary.r_trades_count, 0);
  assert.equal(detail.body.summary.total_r, null); assert.equal(detail.body.summary.tp_hit_counts['3'], undefined);
});

test('actual metadata validates numeric bounds and CSV text safely while preserving owner isolation', async t => {
  const f = await fixture(t); await f.profile('alice', {starting_balance: 100}); await f.profile('bob');
  const invalid = [{actual_pnl: null}, {actual_pnl: true}, {actual_pnl: '5.4; DROP TABLE trades'}, {actual_pnl: 'Infinity'},
    {actual_pnl: 1e20}, {tp_hit: -1}, {tp_hit: 1.5}, {tp_hit: 1001}, {tp_hit: true}, {tp_hit: '2<script>'},
    {fib_target: 'x'.repeat(81)}, {fib_target: {}}, {fib_target: '1.618\n2.618'}, {planned_rr: 0}, {planned_rr: 101}];
  for (const changes of invalid) {
    const result = await f.request('/api/trades', {user: 'alice', payload: f.actual(changes)});
    assert.equal(result.status, 400, JSON.stringify({changes, result}));
  }
  assert.equal((await f.request('/api/profile?handle=alice&month=2026-01')).body.trades.length, 0);
  const target = '=HYPERLINK("https://example.test","open")';
  const added = await f.request('/api/trades', {user: 'alice', payload: f.actual({fib_target: target, tp_hit: 1000})});
  assert.equal(added.status, 201); assert.equal(added.body.trade.fib_target, target);
  assert.equal((await f.request('/api/trades/update', {user: 'bob', payload: {trade_id: added.body.trade.id, actual_pnl: 999}})).status, 404);
  assert.equal((await f.request('/api/trades/delete', {user: 'bob', payload: {trade_id: added.body.trade.id}})).status, 404);
  const csv = await f.request('/api/trades.csv?handle=alice&month=2026-01');
  assert.ok(csv.body.includes('actual_pnl_input,actual_planned_rr_input,tp_hit,fib_target'));
  assert.ok(csv.body.includes("\"'=HYPERLINK(\"\"https://example.test\"\""));
});

test('explicit actual P&L converts only the chosen legacy trade and keeps optional planned RR', async t => {
  const f = await fixture(t); await f.profile('alice');
  const legacy = await f.request('/api/trades', {user: 'alice', payload: f.trade({risk_amount: 300})});
  const converted = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: legacy.body.trade.id, actual_pnl: 5.4}});
  assert.equal(converted.status, 200); assert.equal(converted.body.trade.planned_rr, 2);
  assert.equal(converted.body.trade.actual_planned_rr_input, 2); assert.equal(converted.body.trade.actual_pnl_input, 5.4);
  assert.equal(converted.body.trade.risk_amount_input, null); assert.equal(converted.body.trade.r_multiple, null);
  assert.equal(converted.body.profile.balance, 10005.4);
  const raw = await f.DB.prepare('SELECT risk_amount_input,actual_pnl_input,planned_rr FROM trades WHERE id = ?').bind(legacy.body.trade.id).first();
  assert.equal(raw.risk_amount_input, null); assert.equal(raw.actual_pnl_input, 5.4); assert.equal(raw.planned_rr, 2);
});

test('actual-PnL migration preserves existing percentage and cash ledgers without retroconversion', async t => {
  const DB = new D1Database(':memory:'); t.after(() => DB.close());
  const actualIndex = migrationFiles.indexOf('0005_actual_pnl.sql'); assert.ok(actualIndex >= 0);
  for (let index = 0; index < migrations.length; index++) if (index !== actualIndex) await DB.exec(migrations[index]);
  const actorCookie = await testSession(DB, 'alice'); const stamp = '2026-01-01T00:00:00Z';
  await DB.prepare(`INSERT INTO profiles (id,owner_id,handle,display_name,starting_balance,risk_percent,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?)`).bind('legacy-profile', 'alice', 'alice', 'Alice', 10000, 1, stamp, stamp).run();
  const insert = `INSERT INTO trades (id,profile_id,date,time,symbol,side,planned_rr,risk_percent,risk_amount_input,outcome,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`;
  await DB.prepare(insert).bind('percent', 'legacy-profile', '2026-01-10', '12:00', 'EURUSD', 'long', 2, 2, null, 'win', stamp, stamp).run();
  await DB.prepare(insert).bind('cash', 'legacy-profile', '2026-01-11', '12:00', 'EURUSD', 'short', 2, 1, 300, 'loss', stamp, stamp).run();
  const detail = async () => (await handleApi(new Request(`${ORIGIN}/api/profile?handle=alice&month=2026-01`, {headers: {cookie: actorCookie}}), {DB})).json();
  const before = await detail(); await DB.exec(migrations[actualIndex]); const after = await detail();
  assert.deepEqual(after.summary, before.summary); assert.deepEqual(after.equity, before.equity);
  assert.deepEqual(after.trades.map(trade => [trade.id, trade.risk_amount, trade.pnl]), [['percent', 200, 400], ['cash', 300, -300]]);
  assert.ok(after.trades.every(trade => trade.actual_pnl_input === null && trade.tp_hit === null && trade.fib_target === null));
  assert.equal(after.profile.balance, 10100); assert.equal(after.summary.tp_recorded_count, 0);
});

test('multiple partial TP closes save one authoritative trade with distinct target and allocation statistics', async t => {
  const f = await fixture(t); await f.profile('alice', {starting_balance: 100}); await f.profile('bob');
  const added = await f.request('/api/trades', {user: 'alice', payload: f.partial({tp_hit: 99})});
  assert.equal(added.status, 201, JSON.stringify(added.body));
  assert.equal(added.body.profile.balance, 108.6); assert.equal(added.body.trade.pnl, 8.6);
  assert.deepEqual(added.body.trade.tp_hits, [1, 2]); assert.equal(added.body.trade.tp_hit, 2);
  assert.equal(added.body.trade.r_multiple, null); assert.equal('partial_closes_json' in added.body.trade, false);
  const conflict = await f.request('/api/trades', {user: 'alice', payload: f.partial({actual_pnl: 9})});
  assert.equal(conflict.status, 400); assert.match(conflict.body.error, /must match the sum/);
  const detail = await f.request('/api/profile?handle=alice&month=2026-01');
  assert.equal(detail.body.trades.length, 1); assert.equal(detail.body.summary.wins, 1);
  assert.equal(detail.body.daily[0].trades, 1); assert.equal(detail.body.daily[0].pnl, 8.6);
  assert.deepEqual(detail.body.summary.tp_hit_counts, {'1': 1, '2': 1}); assert.equal(detail.body.summary.tp_recorded_count, 1);
  assert.deepEqual(detail.body.summary.tp_partial_pnl, {'1': 5.4, '2': 3.2});
  assert.deepEqual(detail.body.summary.tp_partial_count, {'1': 1, '2': 1});
  assert.equal(detail.body.trades[0].notes, undefined);
  assert.equal((await f.request('/api/trades/update', {user: 'bob', payload: {trade_id: added.body.trade.id, partial_closes: [{tp_hit: 1, pnl: 999}]}})).status, 404);
  const csv = await f.request('/api/trades.csv?handle=alice&month=2026-01');
  assert.ok(csv.body.includes('partial_closes,tp_hits'));
  assert.ok(csv.body.includes('"[{""tp_hit"":1,""pnl"":5.4},{""tp_hit"":2,""pnl"":3.2}]"'));
  assert.ok(csv.body.includes('"[1,2]"'));
});

test('partial inputs round each close, validate limits, and derive losses or breakeven from the net', async t => {
  const f = await fixture(t); await f.profile('alice', {starting_balance: 100});
  const closes = [{tp_hit: 1, pnl: 0.105}, {tp_hit: 2, pnl: 0.105}];
  const rounded = await f.request('/api/trades', {user: 'alice', payload: f.partial({partial_closes: closes, actual_pnl: 0.22})});
  assert.equal(rounded.status, 201); assert.equal(rounded.body.trade.pnl, 0.22);
  assert.deepEqual(rounded.body.trade.partial_closes.map(row => row.pnl), [0.11, 0.11]);
  const conflict = await f.request('/api/trades', {user: 'alice', payload: f.partial({partial_closes: closes, actual_pnl: 0.21})});
  assert.equal(conflict.status, 400);
  const badRows = [null, {}, '[]', Array(51).fill({tp_hit: 1, pnl: 0}), [null], [{tp_hit: 1, pnl: null}],
    [{tp_hit: 1, pnl: true}], [{tp_hit: 1, pnl: '0x10'}], [{tp_hit: -1, pnl: 1}], [{tp_hit: 1.5, pnl: 1}],
    [{tp_hit: 1001, pnl: 1}], [{tp_hit: 1, pnl: 'Infinity'}]];
  for (const partial_closes of badRows) {
    const result = await f.request('/api/trades', {user: 'alice', payload: f.partial({partial_closes})});
    assert.equal(result.status, 400, JSON.stringify(result.body));
  }
  const fifty = await f.request('/api/trades', {user: 'alice', payload: f.partial({partial_closes: Array(50).fill({tp_hit: null, pnl: 0})})});
  assert.equal(fifty.status, 201); assert.equal(fifty.body.trade.outcome, 'breakeven');
  const stopLoss = await f.request('/api/trades', {user: 'alice', payload: f.partial({date: '2026-01-11',
    partial_closes: [{tp_hit: 1, pnl: 2}, {tp_hit: 0, pnl: -5}], outcome: 'win'})});
  assert.equal(stopLoss.status, 201); assert.equal(stopLoss.body.trade.pnl, -3); assert.equal(stopLoss.body.trade.outcome, 'loss');
  assert.deepEqual(stopLoss.body.trade.tp_hits, [1]);
  assert.equal(stopLoss.body.profile.balance, 97.22);
});

test('partial edits preserve rows, reject stale totals, replace allocations, and clear into a single total', async t => {
  const f = await fixture(t); await f.profile('alice', {starting_balance: 100});
  const first = await f.request('/api/trades', {user: 'alice', payload: f.partial({date: '2026-01-20'})});
  await f.request('/api/trades', {user: 'alice', payload: f.actual({date: '2026-02-01', actual_pnl: -2})});
  const backdated = await f.request('/api/trades', {user: 'alice', payload: f.partial({date: '2026-01-01',
    partial_closes: [{tp_hit: 3, pnl: 1}, {tp_hit: null, pnl: -0.5}]})});
  assert.equal(backdated.body.profile.balance, 107.1);
  const note = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: first.body.trade.id, notes: 'Partial fills retained'}});
  assert.deepEqual(note.body.trade.partial_closes, first.body.trade.partial_closes); assert.equal(note.body.trade.pnl, 8.6);
  const staleTotal = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: first.body.trade.id, actual_pnl: 9}});
  assert.equal(staleTotal.status, 400);
  const staleRevision = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: first.body.trade.id,
    revision: first.body.profile.revision, partial_closes: [{tp_hit: 1, pnl: 2}]}});
  assert.equal(staleRevision.status, 409);
  const replaced = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: first.body.trade.id,
    partial_closes: [{tp_hit: 1, pnl: 2}, {tp_hit: 1, pnl: 1}, {tp_hit: 0, pnl: -1}]}});
  assert.equal(replaced.status, 200); assert.equal(replaced.body.trade.pnl, 2); assert.equal(replaced.body.profile.balance, 100.5);
  assert.deepEqual(replaced.body.trade.tp_hits, [1]);
  const cleared = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: first.body.trade.id, partial_closes: []}});
  assert.equal(cleared.status, 200); assert.equal(cleared.body.trade.actual_pnl_input, 2);
  assert.deepEqual(cleared.body.trade.partial_closes, []);
  const changed = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: first.body.trade.id,
    partial_closes: [], actual_pnl: -3, tp_hit: null}});
  assert.equal(changed.body.trade.pnl, -3); assert.equal(changed.body.profile.balance, 95.5);
  const deleted = await f.request('/api/trades/delete', {user: 'alice', payload: {trade_id: backdated.body.trade.id}});
  assert.equal(deleted.body.profile.balance, 95);
  const february = await f.request('/api/profile?handle=alice&month=2026-02');
  assert.deepEqual(february.body.equity.map(point => point.value), [97, 95]);
  assert.deepEqual(february.body.summary.tp_partial_pnl, {});
});

test('clearing an absent breakdown preserves legacy percentage and cash modes', async t => {
  const f = await fixture(t); await f.profile('alice'); await f.profile('bob');
  const percent = await f.request('/api/trades', {user: 'alice', payload: f.trade()});
  const clearedPercent = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: percent.body.trade.id,
    partial_closes: [], notes: 'No partials existed'}});
  assert.equal(clearedPercent.body.trade.actual_pnl_input, null); assert.equal(clearedPercent.body.trade.risk_percent, 1);
  const changedBalance = await f.request('/api/profile', {user: 'alice', payload: {starting_balance: 20000}});
  assert.equal(changedBalance.body.profile.balance, 20400);
  const cash = await f.request('/api/trades', {user: 'bob', payload: f.trade({risk_amount: 300})});
  const clearedCash = await f.request('/api/trades/update', {user: 'bob', payload: {trade_id: cash.body.trade.id, partial_closes: []}});
  assert.equal(clearedCash.body.trade.actual_pnl_input, null); assert.equal(clearedCash.body.trade.risk_amount_input, 300);
  assert.equal(clearedCash.body.trade.r_multiple, 2);
});

test('partial closes persist after reopening the SQLite journal without unrounded or duplicate totals', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'genesis-partials-')); const databasePath = join(directory, 'journal.db');
  let DB = new D1Database(databasePath);
  t.after(async () => { DB.close(); await rm(directory, {recursive: true, force: true}); });
  for (const migration of migrations) await DB.exec(migration);
  const actorCookie = await testSession(DB, 'alice');
  const request = async (path, payload) => {
    const response = await handleApi(new Request(ORIGIN + path, {method: payload === undefined ? 'GET' : 'POST',
      headers: {cookie: actorCookie, origin: ORIGIN, 'content-type': 'application/json'}, body: payload === undefined ? undefined : JSON.stringify(payload)}), {DB});
    return {status: response.status, body: await response.json()};
  };
  await request('/api/profile', {handle: 'alice', display_name: 'Alice', starting_balance: 100});
  const added = await request('/api/trades', {date: '2026-01-01', side: 'long',
    partial_closes: [{tp_hit: 1, pnl: 0.105}, {tp_hit: 2, pnl: 0.105}]});
  assert.equal(added.status, 201, JSON.stringify(added.body));
  DB.close(); DB = new D1Database(databasePath);
  const restored = await request('/api/profile?handle=alice&month=2026-01');
  assert.equal(restored.body.profile.balance, 100.22);
  assert.deepEqual(restored.body.trades[0].partial_closes, [{tp_hit: 1, pnl: 0.11}, {tp_hit: 2, pnl: 0.11}]);
  assert.deepEqual(restored.body.trades[0].tp_hits, [1, 2]);
  const raw = await DB.prepare('SELECT partial_closes_json,actual_pnl_input FROM trades WHERE id = ?').bind(added.body.trade.id).first();
  assert.equal(raw.actual_pnl_input, 0.22); assert.deepEqual(JSON.parse(raw.partial_closes_json).map(row => row.pnl), [0.11, 0.11]);
});

test('partial-close migration leaves all prior accounting modes and tag-only allocations unchanged', async t => {
  const DB = new D1Database(':memory:'); t.after(() => DB.close());
  const partialIndex = migrationFiles.indexOf('0006_partial_closes.sql'); assert.ok(partialIndex >= 0);
  for (let index = 0; index < migrations.length; index++) if (index !== partialIndex) await DB.exec(migrations[index]);
  const actorCookie = await testSession(DB, 'alice'); const stamp = '2026-01-01T00:00:00Z';
  await DB.prepare(`INSERT INTO profiles (id,owner_id,handle,display_name,starting_balance,risk_percent,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?)`).bind('legacy-profile', 'alice', 'alice', 'Alice', 10000, 1, stamp, stamp).run();
  const sql = `INSERT INTO trades (id,profile_id,date,time,symbol,side,planned_rr,risk_percent,risk_amount_input,actual_pnl_input,tp_hit,outcome,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;
  await DB.prepare(sql).bind('percent', 'legacy-profile', '2026-01-10', '12:00', 'EURUSD', 'long', 2, 1, null, null, 1, 'win', stamp, stamp).run();
  await DB.prepare(sql).bind('cash', 'legacy-profile', '2026-01-11', '12:00', 'EURUSD', 'long', 2, 1, 100, null, 2, 'loss', stamp, stamp).run();
  await DB.prepare(sql).bind('actual', 'legacy-profile', '2026-01-12', '12:00', 'EURUSD', 'long', 1, 1, null, 5.4, 4, 'win', stamp, stamp).run();
  const detail = async () => (await handleApi(new Request(`${ORIGIN}/api/profile?handle=alice&month=2026-01`, {headers: {cookie: actorCookie}}), {DB})).json();
  const before = await detail(); await DB.exec(migrations[partialIndex]); const after = await detail();
  assert.deepEqual(after.summary, before.summary); assert.deepEqual(after.equity, before.equity);
  assert.equal(after.profile.balance, 10105.4); assert.ok(after.trades.every(row => row.partial_closes.length === 0));
  assert.deepEqual(after.summary.tp_partial_pnl, {}); assert.deepEqual(after.summary.tp_partial_count, {});
  assert.equal(after.summary.tp_recorded_count, 3);
});

test('dated partial edits, year-boundary CSV, clearing, ownership and reset keep one parent without duplicate cash', async t => {
  const f = await fixture(t); await f.profile('alice', {starting_balance: 100}); await f.profile('bob', {starting_balance: 100});
  await f.request('/api/trades', {user: 'bob', payload: f.actual({actual_pnl: 1})});
  const rows = [{tp_hit: 2, pnl: 3, date: '2026-01-01', time: '00:01'}, {tp_hit: 1, pnl: 2, date: '2025-12-31', time: '23:59'}];
  const made = await f.request('/api/trades', {user: 'alice', payload: f.partial({date: '2026-03-20', time: '12:30', partial_closes: rows})});
  assert.equal(made.status, 201, JSON.stringify(made.body)); const id = made.body.trade.id;
  assert.equal(made.body.month, '2026-01');
  const december = await f.request('/api/profile?handle=alice&month=2025-12', {user: 'alice'});
  assert.equal(december.body.trades[0].date, '2026-03-20'); assert.equal(december.body.trades[0].pnl, 5);
  assert.equal(december.body.period_trades[0].pnl, 2); assert.equal(december.body.period_trades[0].lifetime_pnl, 5);
  assert.deepEqual(december.body.months, ['2025-12', '2026-01']);
  const csv = await f.request('/api/trades.csv?handle=alice&month=2025-12');
  const parseRow = line => {
    const values = []; let value = '', quoted = false;
    for (let index = 0; index < line.length; index++) {
      const char = line[index];
      if (char === '"') { if (quoted && line[index + 1] === '"') { value += '"'; index++; } else quoted = !quoted; }
      else if (char === ',' && !quoted) { values.push(value); value = ''; } else value += char;
    }
    values.push(value); return values;
  };
  const [headers, values] = csv.body.trim().split('\r\n').map(parseRow);
  const exported = Object.fromEntries(headers.map((key, index) => [key, values[index]]));
  assert.equal(exported.pnl, '2'); assert.equal(exported.period_pnl, '2'); assert.equal(exported.lifetime_pnl, '5');
  assert.equal(exported.parent_date, '2026-03-20'); assert.deepEqual(JSON.parse(exported.partial_closes), [rows[1]]);
  assert.equal((await f.request('/api/trades/update', {user: 'bob', payload: {trade_id: id, partial_closes: []}})).status, 404);
  assert.equal((await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: id, revision: 0, partial_closes: []}})).status, 409);
  const movedRows = [rows[0], {...rows[1], date: '2026-01-02', time: '08:00'}];
  const moved = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: id, partial_closes: movedRows}});
  assert.equal(moved.status, 200); assert.equal(moved.body.profile.balance, 105);
  const emptyDecember = await f.request('/api/profile?handle=alice&month=2025-12');
  assert.equal(emptyDecember.body.period_trades.length, 0); assert.equal(emptyDecember.body.summary.net_profit, 0);
  const anchor = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: id, date: '2026-02-15', notes: 'Retained dated rows'}});
  assert.deepEqual(anchor.body.trade.partial_closes, movedRows);
  const january = await f.request('/api/profile?handle=alice&month=2026-01');
  assert.equal(january.body.summary.net_profit, 5); assert.equal(january.body.summary.total_trades, 1);
  const cleared = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: id, partial_closes: []}});
  assert.equal(cleared.body.trade.pnl, 5); assert.equal(cleared.body.trade.exit_time, '2026-02-15T12:30:00');
  const february = await f.request('/api/profile?handle=alice&month=2026-02');
  assert.deepEqual(february.body.equity.map(point => point.value), [100, 105]); assert.equal(february.body.close_events.length, 1);
  assert.equal((await f.request('/api/journal/reset', {user: 'alice', payload: {confirmation: 'RESET', revision: made.body.profile.revision}})).status, 409);
  const reset = await f.request('/api/journal/reset', {user: 'alice', payload: {confirmation: 'RESET', revision: cleared.body.profile.revision}});
  assert.equal(reset.status, 200); assert.equal(reset.body.profile.balance, 100);
  const after = await f.request('/api/profile?handle=alice&month=2026-02');
  assert.deepEqual(after.body.close_events, []); assert.deepEqual(after.body.period_trades, []); assert.deepEqual(after.body.trades, []);
  assert.deepEqual(after.body.equity.map(point => point.value), [100]);
  assert.equal((await f.request('/api/profile?handle=bob&month=2026-01')).body.profile.balance, 101);
});

test('editing parent fallback components moves only undated partial components and rejects invalid clocks atomically', async t => {
  const f = await fixture(t); await f.profile('alice', {starting_balance: 100});
  const rows = [{tp_hit: 1, pnl: 1, date: '2026-01-10'}, {tp_hit: 2, pnl: 2, time: '09:00'}];
  const made = await f.request('/api/trades', {user: 'alice', payload: f.partial({date: '2026-01-15', time: '12:30', partial_closes: rows})});
  const edited = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: made.body.trade.id, date: '2026-01-20', time: '13:45'}});
  assert.equal(edited.status, 200); assert.deepEqual(edited.body.trade.partial_closes, rows);
  const detail = await f.request('/api/profile?handle=alice&month=2026-01');
  assert.deepEqual(detail.body.close_events.map(event => event.exit_time), ['2026-01-10T13:45:00', '2026-01-20T09:00:00']);
  for (const extra of [{date: null}, {time: null}, {date: '2026-02-30'}, {time: '24:00'}, {time: ''}]) {
    const invalid = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: made.body.trade.id,
      partial_closes: [{tp_hit: 1, pnl: 1, ...extra}]}});
    assert.equal(invalid.status, 400, JSON.stringify(invalid.body));
  }
  const unchanged = await f.request('/api/profile?handle=alice&month=2026-01');
  assert.equal(unchanged.body.profile.revision, edited.body.profile.revision); assert.equal(unchanged.body.profile.balance, 103);
});

test('moving dated partials past a legacy percentage close recalculates its risk from realized cash only', async t => {
  const f = await fixture(t); await f.profile('alice', {starting_balance: 1000});
  const rows = [{tp_hit: 1, pnl: 100, date: '2026-01-10', time: '09:00'}, {tp_hit: 2, pnl: 200, date: '2026-01-13', time: '09:00'}];
  const parent = await f.request('/api/trades', {user: 'alice', payload: f.partial({date: '2026-02-15', partial_closes: rows})});
  const legacy = await f.request('/api/trades', {user: 'alice', payload: f.trade({date: '2026-01-11', risk_percent: 1})});
  assert.equal(legacy.body.trade.risk_amount, 11); assert.equal(legacy.body.trade.pnl, 22); assert.equal(legacy.body.profile.balance, 1322);
  const moved = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: parent.body.trade.id,
    partial_closes: [{...rows[0], date: '2026-01-12'}, rows[1]]}});
  assert.equal(moved.status, 200); assert.equal(moved.body.profile.balance, 1320);
  const detail = await f.request('/api/profile?handle=alice&month=2026-01');
  assert.equal(detail.body.trades.find(trade => trade.id === legacy.body.trade.id).risk_amount, 10);
  assert.equal(detail.body.summary.net_profit, 320); assert.equal(detail.body.summary.total_trades, 2);
  const deleted = await f.request('/api/trades/delete', {user: 'alice', payload: {trade_id: parent.body.trade.id}});
  assert.equal(deleted.body.profile.balance, 1020);
});

test('saving and editing dated partials navigates to the last realized close month rather than the parent anchor', async t => {
  const f = await fixture(t); await f.profile('alice', {starting_balance: 100});
  const rows = [{tp_hit: 1, pnl: 5, date: '2026-11-30', time: '23:00'}, {tp_hit: 2, pnl: 3, date: '2026-12-02', time: '09:00'}];
  const made = await f.request('/api/trades', {user: 'alice', payload: f.partial({date: '2026-11-28', partial_closes: rows})});
  assert.equal(made.status, 201); assert.equal(made.body.month, '2026-12');
  const edited = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: made.body.trade.id,
    partial_closes: [rows[0], {...rows[1], date: '2027-01-02'}]}});
  assert.equal(edited.status, 200); assert.equal(edited.body.month, '2027-01');
  assert.equal(edited.body.trade.date, '2026-11-28'); assert.equal(edited.body.profile.balance, 108);
});

test('funded unfinished positions keep realized cash, suppress return claims and preserve review privacy in analytics', async t => {
  const f = await fixture(t); const profile = await f.profile('alice', {starting_balance: 100});
  const deposit = await f.request('/api/cash-flows', {user: 'alice', payload: {date: '2026-01-02', time: '09:00', type: 'deposit',
    amount: 50, notes: 'PRIVATE FLOW NOTE', revision: profile.revision}});
  assert.equal(deposit.status, 201, JSON.stringify(deposit.body));
  const partial = await f.request('/api/trades', {user: 'alice', payload: f.actual({status: 'partial', remaining_percent: 50,
    session: 'london', setup_tags: ['Breakout'], review: {entry_reason: 'PRIVATE REVIEW ENTRY', plan_followed: 'partly'}})});
  assert.equal(partial.status, 201); assert.equal(partial.body.profile.balance, 155.4);
  const withdrawal = await f.request('/api/cash-flows', {user: 'alice', payload: {date: '2026-01-20', time: '09:00', type: 'withdrawal',
    amount: 10, notes: 'PRIVATE WITHDRAWAL NOTE', revision: partial.body.profile.revision}});
  assert.equal(withdrawal.status, 201);
  const owner = await f.request('/api/profile?handle=alice&month=2026-01', {user: 'alice'});
  assert.equal(owner.body.profile.balance, 145.4); assert.equal(owner.body.summary.net_profit, 5.4);
  assert.equal(owner.body.summary.closed_net_profit, 0); assert.equal(owner.body.summary.total_trades, 0);
  assert.equal(owner.body.summary.return_pct, null); assert.equal(owner.body.summary.wins, 0);
  for (const dimension of ['sessions', 'instruments', 'setups']) for (const group of owner.body.analytics[dimension]) assert.equal(group.return_pct, null);
  assert.deepEqual(owner.body.equity.map(point => point.value), [100, 150, 155.4, 145.4]);
  assert.deepEqual(owner.body.performance_equity.map(point => point.value), [100, 105.4]);
  const publicView = await f.request('/api/profile?handle=alice&month=2026-01');
  assert.deepEqual(publicView.body.cash_flows, []); assert.ok(publicView.body.cash_events.every(event => event.kind === 'trade'));
  assert.deepEqual(publicView.body.equity, publicView.body.performance_equity);
  assert.equal(JSON.stringify(publicView.body).includes('PRIVATE'), false); assert.equal(JSON.stringify(publicView.body).includes(deposit.body.cash_flow.id), false);
  const reopened = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: partial.body.trade.id, status: 'open', remaining_percent: 100}});
  assert.equal(reopened.body.trade.actual_pnl_input, 5.4); assert.equal(reopened.body.trade.outcome, null); assert.equal(reopened.body.profile.balance, 145.4);
  const closed = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: partial.body.trade.id, status: 'closed', remaining_percent: 0, actual_pnl: 8.6}});
  assert.equal(closed.body.profile.balance, 148.6); assert.equal(closed.body.trade.review.entry_reason, 'PRIVATE REVIEW ENTRY');
  const final = await f.request('/api/profile?handle=alice&month=2026-01');
  assert.equal(final.body.summary.total_trades, 1); assert.equal(final.body.summary.wins, 1); assert.equal(final.body.summary.closed_net_profit, 8.6);
});

test('editing/deleting a prior trade recomputes every subsequent cash risk', async t => {
  const f = await fixture(t);
  await f.profile('alice');
  const first = await f.request('/api/trades', {user: 'alice', payload: f.trade({date: '2026-01-01'})});
  await f.request('/api/trades', {user: 'alice', payload: f.trade({date: '2026-01-02'})});
  const changed = await f.request('/api/trades/update', {user: 'alice', payload: {trade_id: first.body.trade.id, outcome: 'loss', notes: 'Corrected'}});
  assert.equal(changed.status, 200);
  assert.equal(changed.body.trade.pnl, -100);
  assert.equal(changed.body.profile.balance, 10098);
  const deleted = await f.request('/api/trades/delete', {user: 'alice', payload: {trade_id: first.body.trade.id}});
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.profile.balance, 10200);
  const detail = await f.request('/api/profile?handle=alice&month=2026-01', {user: 'alice'});
  assert.equal(detail.body.trades.length, 1);
  assert.equal(detail.body.trades[0].risk_amount, 100);
  assert.equal(detail.body.profile.revision, 4);
});

test('concurrent additions are atomic and explicit stale revisions reject overwrite', async t => {
  const f = await fixture(t);
  await f.profile('alice');
  const responses = await Promise.all(Array.from({length: 16}, (_, index) => f.request('/api/trades', {
    user: 'alice', payload: f.trade({date: `2026-03-${String(index + 1).padStart(2, '0')}`, outcome: 'loss'}),
  })));
  assert.ok(responses.every(response => response.status === 201), JSON.stringify(responses));
  const detail = await f.request('/api/profile?handle=alice&month=2026-03');
  assert.equal(detail.body.trades.length, 16);
  assert.equal(new Set(detail.body.trades.map(trade => trade.id)).size, 16);
  assert.equal(detail.body.profile.revision, 16);
  assert.equal(detail.body.summary.losses, 16);
  const stale = await f.request('/api/trades', {user: 'alice', payload: {...f.trade(), revision: 0}});
  assert.equal(stale.status, 409);
  const current = await f.request('/api/profile', {user: 'alice', payload: {bio: 'Saved with revision', revision: 16}});
  assert.equal(current.status, 200);
  assert.equal(current.body.profile.revision, 17);
  assert.equal((await f.request('/api/profile', {user: 'alice', payload: {bio: 'Stale', revision: 16}})).status, 409);
});

test('CSRF, body size, content type, malformed JSON, and input bounds are enforced', async t => {
  const f = await fixture(t);
  await f.profile('alice');
  assert.equal((await f.request('/api/trades', {user: 'alice', payload: f.trade(), headers: {origin: 'https://attacker.example'}})).status, 403);
  const noOrigin = await handleApi(new Request(ORIGIN + '/api/trades', {method: 'POST',
    headers: {cookie: await f.cookie('alice'), 'content-type': 'application/json'}, body: JSON.stringify(f.trade())}), {DB: f.DB});
  assert.equal(noOrigin.status, 403);
  assert.equal((await f.request('/api/trades', {user: 'alice', payload: f.trade(), headers: {'sec-fetch-site': 'cross-site'}})).status, 403);
  assert.equal((await f.request('/api/trades', {user: 'alice', payload: f.trade(), headers: {'content-type': 'text/plain'}})).status, 415);
  assert.equal((await f.request('/api/trades', {user: 'alice', rawBody: '{bad json'})).status, 400);
  assert.equal((await f.request('/api/trades', {user: 'alice', rawBody: 'x'.repeat(1024 * 1024 + 1)})).status, 413);
  for (const changes of [{date: '2026-02-30'}, {date: '2101-01-01'}, {time: '24:00'}, {planned_rr: 0},
    {planned_rr: 101}, {risk_percent: 0}, {risk_percent: 11}, {risk_percent: true}, {risk_percent: null}, {risk_percent: 'Infinity'},
    {notes: 'x'.repeat(2001)}, {side: 'buy'}, {outcome: 'unknown'}, {symbol: 'x'.repeat(21)}]) {
    const result = await f.request('/api/trades', {user: 'alice', payload: f.trade(changes)});
    assert.equal(result.status, 400, JSON.stringify({changes, result}));
  }
  assert.equal((await f.request('/api/profile?handle=alice&month=2026-13')).status, 400);
  assert.equal((await f.request('/api/profile', {user: 'alice', payload: {starting_balance: 99}})).status, 400);
  assert.equal((await f.request('/api/profile', {user: 'alice', payload: {starting_balance: null}})).status, 400);
  assert.equal((await f.request('/api/profile', {user: 'alice', payload: {is_public: 1}})).status, 400);
  assert.equal((await f.request('/api/profile?handle=alice&month=2026-01')).body.trades.length, 0);
});

test('only the exact configured HTTPS frontend origin can proxy JSON and multipart mutations', async t => {
  const f = await fixture(t); await f.profile('alice');
  const publicOrigin = 'https://genesis-demo.vercel.app';
  const options = {user: 'alice', headers: {origin: publicOrigin}, env: {PUBLIC_ORIGIN: publicOrigin}};
  const added = await f.request('/api/trades', {...options, payload: f.trade()});
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const uploaded = await f.upload('alice', added.body.trade.id, {headers: options.headers, env: options.env});
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
  assert.equal((await f.request('/api/profile', {headers: options.headers, env: options.env, payload: {display_name: 'Unauthorized'}})).status, 401);
  for (const PUBLIC_ORIGIN of ['*', 'https://*.vercel.app', 'http://genesis-demo.vercel.app',
    `${publicOrigin}/`, `${publicOrigin}/path`, `${publicOrigin}?x=1`, 'https://user:password@genesis-demo.vercel.app']) {
    const result = await f.request('/api/trades', {...options, env: {PUBLIC_ORIGIN}, payload: f.trade()});
    assert.equal(result.status, 403, JSON.stringify({PUBLIC_ORIGIN, result}));
  }
  assert.equal((await f.request('/api/trades', {...options, headers: {origin: 'https://other.vercel.app'}, payload: f.trade()})).status, 403);
  assert.equal((await f.request('/api/trades', {...options, headers: {origin: publicOrigin, 'sec-fetch-site': 'cross-site'}, payload: f.trade()})).status, 403);
});

test('handle uniqueness is case insensitive and each user owns one profile', async t => {
  const f = await fixture(t);
  await f.profile('alice');
  const conflict = await f.request('/api/profile', {user: 'bob', payload: {handle: 'ALICE', display_name: 'Bob'}});
  assert.equal(conflict.status, 409);
  const renamed = await f.request('/api/profile', {user: 'alice', payload: {handle: 'alice-updated'}});
  assert.equal(renamed.status, 200);
  const rows = await f.DB.prepare('SELECT id FROM profiles WHERE owner_id = ?').bind('alice').all();
  assert.equal(rows.results.length, 1);
  assert.equal((await f.request('/api/profile?handle=alice&month=2026-01')).status, 404);
  assert.equal((await f.request('/api/profile?handle=alice-updated&month=2026-01')).status, 200);
  const reserved = await f.request('/api/profile', {user: 'bob', payload: {handle: 'DeMo', display_name: 'Bob'}});
  assert.equal(reserved.status, 400);
  assert.match(reserved.body.error, /reserved for the sample journal/);
  assert.equal((await f.request('/api/session', {user: 'bob'})).body.profile, null);
});

test('ledger overflow rejects the mutation as 400 and leaves the saved journal intact', async t => {
  const f = await fixture(t);
  await f.profile('alice', {starting_balance: 100000000, risk_percent: 10});
  let reachedLimit = false;
  let savedTrades = 0;
  let savedBalance = 100000000;
  for (let index = 0; index < 12; index++) {
    const response = await f.request('/api/trades', {user: 'alice', payload: f.trade({
      date: `2026-01-${String(index + 1).padStart(2, '0')}`, risk_percent: 10, planned_rr: 100,
    })});
    if (response.status === 400) {
      assert.match(response.body.error, /supported money range/);
      reachedLimit = true;
      break;
    }
    assert.equal(response.status, 201, JSON.stringify(response.body));
    savedTrades++;
    savedBalance = response.body.profile.balance;
  }
  assert.ok(reachedLimit);
  const detail = await f.request('/api/profile?handle=alice&month=2026-01');
  assert.equal(detail.status, 200);
  assert.equal(detail.body.trades.length, savedTrades);
  assert.equal(detail.body.profile.balance, savedBalance);
});

test('CSV has accurate derived money, blank unknown execution values, and private notes only for owner', async t => {
  const f = await fixture(t);
  await f.profile('alice');
  await f.request('/api/trades', {user: 'alice', payload: f.trade({notes: '=PRIVATE()'})});
  const publicCsv = await f.request('/api/trades.csv?handle=alice&month=2026-01');
  assert.equal(publicCsv.status, 200);
  assert.equal(publicCsv.body.includes('notes'), false);
  assert.equal(publicCsv.body.includes('PRIVATE'), false);
  assert.ok(publicCsv.body.includes('risk_percent,risk_amount_input,risk_amount,planned_rr,outcome,pnl,r_multiple,balance_before,balance_after'));
  assert.ok(publicCsv.body.includes(',1,,100,2,win,200,2,10000,10200,,,,,'));
  const ownCsv = await f.request('/api/trades.csv?handle=alice&month=2026-01', {user: 'alice'});
  assert.ok(ownCsv.body.includes('notes'));
  assert.ok(ownCsv.body.includes("'=PRIVATE()"));
});

test('tiny win is rejected without saving and decimal money is rounded half-up', async t => {
  const f = await fixture(t);
  await f.profile('alice', {starting_balance: 100});
  const tiny = await f.request('/api/trades', {user: 'alice', payload: f.trade({risk_percent: 0.01, planned_rr: 0.01})});
  assert.equal(tiny.status, 400);
  const rounded = await f.request('/api/trades', {user: 'alice', payload: f.trade({risk_percent: 0.29, planned_rr: 0.5})});
  assert.equal(rounded.status, 201);
  assert.equal(rounded.body.trade.risk_amount, 0.29);
  assert.equal(rounded.body.trade.pnl, 0.15);
});

test('chosen session, date, and time persist after reopening storage and partial edits preserve accounting', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'genesis-session-'));
  const databasePath = join(directory, 'journal.db');
  let DB = new D1Database(databasePath);
  t.after(async () => { DB.close(); await rm(directory, {recursive: true, force: true}); });
  for (const migration of migrations) await DB.exec(migration);
  const actorCookie = await testSession(DB, 'alice');
  const request = async (path, payload) => {
    const response = await handleApi(new Request(ORIGIN + path, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: {cookie: actorCookie, origin: ORIGIN, 'content-type': 'application/json'},
      body: payload === undefined ? undefined : JSON.stringify(payload),
    }), {DB});
    return {status: response.status, body: await response.json()};
  };
  assert.equal((await request('/api/profile', {display_name: 'Alice', handle: 'alice', starting_balance: 10000, risk_percent: 2})).status, 201);
  const added = await request('/api/trades', {date: '2026-06-17', time: '09:45', session: 'london',
    symbol: 'GBPUSD', side: 'long', planned_rr: 1.5, risk_amount: 200, outcome: 'win'});
  assert.equal(added.status, 201, JSON.stringify(added.body));
  assert.equal(added.body.trade.session, 'london');
  assert.equal(added.body.trade.exit_time, '2026-06-17T09:45:00');
  assert.equal(added.body.trade.risk_amount, 200);
  assert.equal(added.body.trade.pnl, 300);
  DB.close();
  DB = new D1Database(databasePath);
  const restored = await request('/api/profile?handle=alice&month=2026-06');
  assert.equal(restored.status, 200);
  assert.equal(restored.body.trades[0].session, 'london');
  assert.equal(restored.body.trades[0].exit_time, '2026-06-17T09:45:00');
  assert.equal(restored.body.profile.balance, 10300);
  const edited = await request('/api/trades/update', {trade_id: added.body.trade.id, notes: 'Added detail'});
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.trade.session, 'london');
  assert.equal(edited.body.trade.risk_amount, added.body.trade.risk_amount);
  assert.equal(edited.body.trade.pnl, added.body.trade.pnl);
  assert.equal(edited.body.profile.balance, restored.body.profile.balance);
  const invalid = await request('/api/trades/update', {trade_id: added.body.trade.id, session: 'tokyo'});
  assert.equal(invalid.status, 400);
  const after = await request('/api/profile?handle=alice&month=2026-06');
  assert.equal(after.body.trades[0].session, 'london');
  assert.equal(after.body.summary.net_profit, 300);
});

test('session migration preserves existing trades and defaults legacy and omitted sessions to unspecified', async t => {
  const DB = new D1Database(':memory:');
  t.after(() => DB.close());
  for (const migration of migrations.slice(0, 2)) await DB.exec(migration);
  // Current identity resolution requires its independent auth schema while
  // this test intentionally delays the trade-session column migration.
  const authIndex = migrationFiles.findIndex(name => name === '0003_password_auth.sql');
  if (authIndex >= 0) await DB.exec(migrations[authIndex]);
  const featuresIndex = migrationFiles.findIndex(name => name === '0007_journal_features.sql');
  if (featuresIndex >= 0) await DB.exec(migrations[featuresIndex]);
  const actorCookie = await testSession(DB, 'alice');
  const stamp = '2026-01-01T00:00:00Z';
  await DB.prepare(`INSERT INTO profiles (id,owner_id,handle,display_name,starting_balance,risk_percent,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?)`).bind('legacy-profile', 'alice', 'alice', 'Alice', 10000, 1, stamp, stamp).run();
  await DB.prepare(`INSERT INTO trades (id,profile_id,date,time,symbol,side,planned_rr,risk_percent,outcome,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).bind('legacy-trade', 'legacy-profile', '2026-01-10', '12:00', 'EURUSD', 'long', 2, 1, 'win', stamp, stamp).run();
  const getDetail = () => handleApi(new Request(`${ORIGIN}/api/profile?handle=alice&month=2026-01`, {headers: {cookie: actorCookie}}), {DB});
  const before = await (await getDetail()).json();
  for (let index = 2; index < migrations.length; index++) if (index !== authIndex && index !== featuresIndex) await DB.exec(migrations[index]);
  const after = await (await getDetail()).json();
  assert.equal(after.trades[0].session, 'unspecified');
  assert.deepEqual(after.summary, before.summary);
  assert.equal(after.profile.balance, before.profile.balance);
  assert.equal(after.trades[0].risk_amount, before.trades[0].risk_amount);
  assert.equal(after.trades[0].pnl, before.trades[0].pnl);
  const csv = await handleApi(new Request(`${ORIGIN}/api/trades.csv?handle=alice&month=2026-01`), {DB});
  assert.match(await csv.text(), /entry_time,exit_time,session,risk_percent/);
  const omitted = await handleApi(new Request(`${ORIGIN}/api/trades`, {method: 'POST',
    headers: {cookie: actorCookie, origin: ORIGIN, 'content-type': 'application/json'},
    body: JSON.stringify({date: '2026-02-01', symbol: 'EURUSD', side: 'short', planned_rr: 2, risk_percent: 1, outcome: 'loss'}),
  }), {DB});
  assert.equal(omitted.status, 201);
  assert.equal((await omitted.json()).trade.session, 'unspecified');
});

test('trade images default to private; public access requires both image and profile visibility', async t => {
  const f = await fixture(t);
  await f.profile('alice');
  await f.profile('bob');
  const added = await f.request('/api/trades', {user: 'alice', payload: f.trade()});
  const privateUpload = await f.upload('alice', added.body.trade.id);
  assert.equal(privateUpload.status, 201, JSON.stringify(privateUpload.body));
  assert.equal(privateUpload.body.image.is_public, false);
  assert.equal(privateUpload.body.image.url, `/api/images/${privateUpload.body.image.id}`);
  assert.equal('object_key' in privateUpload.body.image, false);
  const publicUpload = await f.upload('alice', added.body.trade.id, {is_public: 'true'});
  assert.equal(publicUpload.status, 201);
  assert.equal((await f.image(privateUpload.body.image.id)).status, 404);
  assert.equal((await f.image(privateUpload.body.image.id, 'bob')).status, 404);
  const ownImage = await f.image(privateUpload.body.image.id, 'alice');
  assert.equal(ownImage.status, 200);
  assert.equal(ownImage.headers.get('content-type'), 'image/png');
  assert.equal(ownImage.headers.get('cache-control'), 'no-store');
  assert.deepEqual(new Uint8Array(await ownImage.arrayBuffer()), PNG);
  assert.equal((await f.image(publicUpload.body.image.id)).status, 200);
  const anonymous = await f.request('/api/profile?handle=alice&month=2026-01');
  assert.deepEqual(anonymous.body.trades[0].images.map(image => image.id), [publicUpload.body.image.id]);
  const own = await f.request('/api/profile?handle=alice&month=2026-01', {user: 'alice'});
  assert.equal(own.body.trades[0].images.length, 2);
  assert.equal(JSON.stringify(own.body).includes('trade-images/'), false);
  await f.request('/api/profile', {user: 'alice', payload: {is_public: false}});
  assert.equal((await f.image(publicUpload.body.image.id)).status, 404);
  assert.equal((await f.image(publicUpload.body.image.id, 'alice')).status, 200);
});

test('image uploads/deletes require owner identity and same-origin requests before storing bytes', async t => {
  const f = await fixture(t);
  await f.profile('alice');
  await f.profile('bob');
  const added = await f.request('/api/trades', {user: 'alice', payload: f.trade()});
  assert.equal((await f.upload(undefined, added.body.trade.id)).status, 401);
  assert.equal((await f.upload('bob', added.body.trade.id)).status, 404);
  assert.equal((await f.upload('alice', added.body.trade.id, {headers: {origin: 'https://attacker.example'}})).status, 403);
  assert.equal(f.BUCKET.puts, 0);
  const uploaded = await f.upload('alice', added.body.trade.id, {is_public: 'true'});
  const imageId = uploaded.body.image.id;
  assert.equal((await f.request('/api/images/delete', {user: 'bob', payload: {image_id: imageId}})).status, 404);
  assert.equal((await f.request('/api/images/delete', {payload: {image_id: imageId}})).status, 401);
  assert.equal((await f.image(imageId)).status, 200);
  const removed = await f.request('/api/images/delete', {user: 'alice', payload: {image_id: imageId}});
  assert.equal(removed.status, 200);
  assert.equal(removed.body.deleted, true);
  assert.equal((await f.image(imageId, 'alice')).status, 404);
  assert.equal(f.BUCKET.objects.size, 0);
});

test('image magic, MIME, size, format, and visibility validation reject invalid uploads', async t => {
  const f = await fixture(t);
  await f.profile('alice');
  const added = await f.request('/api/trades', {user: 'alice', payload: f.trade()});
  const tradeId = added.body.trade.id;
  for (const bad of [
    {data: new TextEncoder().encode('<svg></svg>'), type: 'image/svg+xml'},
    {data: new TextEncoder().encode('GIF89a'), type: 'image/gif'},
    {data: new TextEncoder().encode('not an image'), type: 'image/png'},
    {data: PNG, type: 'image/jpeg'}, {is_public: 'yes'},
  ]) {
    assert.equal((await f.upload('alice', tradeId, bad)).status, 400);
  }
  assert.equal((await f.upload('alice', tradeId, {data: new Uint8Array(0)})).status, 413);
  assert.equal((await f.upload('alice', tradeId, {data: new Uint8Array(5 * 1024 * 1024 + 1)})).status, 413);
  assert.equal(f.BUCKET.puts, 0);
  const jpeg = await f.upload('alice', tradeId, {data: new Uint8Array([255, 216, 255, 224, 0, 0, 255, 217]), type: 'image/jpeg', name: 'chart.jpg'});
  assert.equal(jpeg.status, 201);
  const webp = await f.upload('alice', tradeId, {data: new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0, 87, 69, 66, 80]), type: 'image/webp', name: 'chart.webp'});
  assert.equal(webp.status, 201);
  const oversizedBody = await f.request('/api/images', {user: 'alice', rawBody: 'x'.repeat(5 * 1024 * 1024 + 65537), headers: {'content-type': 'multipart/form-data; boundary=test'}});
  assert.equal(oversizedBody.status, 413);
});

test('concurrent uploads enforce four-image limit and delete losing private objects', async t => {
  const f = await fixture(t);
  await f.profile('alice');
  const added = await f.request('/api/trades', {user: 'alice', payload: f.trade()});
  const uploads = await Promise.all(Array.from({length: 8}, (_, index) => f.upload('alice', added.body.trade.id, {name: `chart-${index}.png`})));
  assert.equal(uploads.filter(result => result.status === 201).length, 4, JSON.stringify(uploads));
  assert.equal(uploads.filter(result => result.status === 400).length, 4);
  assert.equal(f.BUCKET.objects.size, 4);
  const own = await f.request('/api/profile?handle=alice&month=2026-01', {user: 'alice'});
  assert.equal(own.body.trades[0].images.length, 4);
  assert.equal(own.body.profile.revision, 5);
});

test('deleting an owned trade removes image metadata and private bucket objects', async t => {
  const f = await fixture(t);
  await f.profile('alice');
  const added = await f.request('/api/trades', {user: 'alice', payload: f.trade()});
  const uploaded = await f.upload('alice', added.body.trade.id, {is_public: 'true'});
  const removed = await f.request('/api/trades/delete', {user: 'alice', payload: {trade_id: added.body.trade.id}});
  assert.equal(removed.status, 200);
  assert.equal(f.BUCKET.objects.size, 0);
  assert.equal((await f.DB.prepare('SELECT COUNT(*) AS count FROM trade_images').first()).count, 0);
  assert.equal((await f.image(uploaded.body.image.id)).status, 404);
});

test('an upload racing a trade deletion cleans its orphan and creates no metadata', async t => {
  const f = await fixture(t);
  await f.profile('alice');
  const added = await f.request('/api/trades', {user: 'alice', payload: f.trade()});
  f.BUCKET.afterPut = async () => {
    const removed = await f.request('/api/trades/delete', {user: 'alice', payload: {trade_id: added.body.trade.id}});
    assert.equal(removed.status, 200);
  };
  const uploaded = await f.upload('alice', added.body.trade.id);
  assert.equal(uploaded.status, 404);
  assert.equal(f.BUCKET.objects.size, 0);
  assert.equal((await f.DB.prepare('SELECT COUNT(*) AS count FROM trade_images').first()).count, 0);
});

test('missing storage is reported clearly and failed bucket cleanup cannot expose deleted metadata', async t => {
  const f = await fixture(t);
  await f.profile('alice');
  const added = await f.request('/api/trades', {user: 'alice', payload: f.trade()});
  const uploaded = await f.upload('alice', added.body.trade.id, {is_public: 'true'});
  // Explicit absent binding, because the fixture helper supplies its default.
  const absent = await handleApi(new Request(`${ORIGIN}/api/images/${uploaded.body.image.id}`, {headers: {cookie: await f.cookie('alice')}}), {DB: f.DB});
  assert.equal(absent.status, 503);
  assert.match((await absent.json()).error, /storage is not configured/);
  const form = new FormData(); form.set('trade_id', added.body.trade.id); form.set('file', new File([PNG], 'chart.png', {type: 'image/png'}));
  const noBucketUpload = await handleApi(new Request(`${ORIGIN}/api/images`, {method: 'POST', headers: {origin: ORIGIN, cookie: await f.cookie('alice')}, body: form}), {DB: f.DB});
  assert.equal(noBucketUpload.status, 503);
  f.BUCKET.failDelete = true;
  t.mock.method(console, 'error', () => {});
  const deleted = await f.request('/api/images/delete', {user: 'alice', payload: {image_id: uploaded.body.image.id}});
  assert.equal(deleted.status, 200);
  assert.equal(f.BUCKET.objects.size, 1);
  assert.equal((await f.image(uploaded.body.image.id)).status, 404);
});

test('multiple owned accounts have independent balances, privacy, types and a deterministic legacy default', async t => {
  const f = await fixture(t);
  const first = await f.profile('alice');
  await f.DB.prepare('UPDATE profiles SET created_at = ? WHERE id = ?').bind('2020-01-01T00:00:00Z',first.id).run();
  const second = await f.request('/api/accounts',{user:'alice',payload:{display_name:'Broker journal',handle:'alice-broker',starting_balance:100,account_type:'broker'}});
  assert.equal(second.status,201,JSON.stringify(second.body));
  const account = second.body.profile;
  assert.equal(account.is_public,false); assert.equal(account.account_type,'broker');
  const added = await f.request('/api/trades',{user:'alice',payload:f.actual({profile_id:account.id,actual_pnl:5.4})});
  assert.equal(added.status,201); assert.equal(added.body.profile.id,account.id); assert.equal(added.body.profile.balance,105.4);
  const legacy = await f.request('/api/trades',{user:'alice',payload:f.actual({actual_pnl:-10})});
  assert.equal(legacy.body.profile.id,first.id); assert.equal(legacy.body.profile.balance,9990);
  const edited = await f.request('/api/profile',{user:'alice',payload:{profile_id:account.id,display_name:'Private broker',starting_balance:200,revision:1}});
  assert.equal(edited.status,200); assert.equal(edited.body.profile.balance,205.4); assert.equal(edited.body.profile.account_type,'broker');
  const session = await f.request('/api/session',{user:'alice'}), accounts = await f.request('/api/accounts',{user:'alice'});
  assert.equal(session.body.profile.id,first.id); assert.equal(session.body.accounts.length,2);
  assert.deepEqual(accounts.body.accounts,session.body.accounts);
  assert.deepEqual(accounts.body.accounts.map(row=>row.balance),[9990,205.4]);
  assert.doesNotMatch(JSON.stringify(accounts.body),/owner_id|password_hash|mutation_token/);
  assert.equal((await f.request('/api/accounts')).status,401);
  assert.deepEqual((await f.request('/api/profiles')).body.profiles.map(row=>row.id),[first.id]);
  assert.equal((await f.request('/api/profile?handle=alice-broker')).status,404);
});

test('explicit missing, empty, null or foreign account IDs never fall back across mutation routes', async t => {
  const f=await fixture(t);const own=await f.profile('alice'),foreign=await f.profile('bob');
  const created=await f.request('/api/trades',{user:'alice',payload:f.actual()});
  const image=await f.upload('alice',created.body.trade.id);
  const before=await f.request('/api/profile?handle=alice&month=2026-01',{user:'alice'});
  for(const bad of [foreign.id,'missing','',null]) {
    const common={profile_id:bad,revision:before.body.profile.revision};
    const requests=[
      ['/api/profile',{...common,display_name:'Wrong account'}],
      ['/api/trades',{...f.actual(),...common}],
      ['/api/trades/update',{...common,trade_id:created.body.trade.id,notes:'Must not save'}],
      ['/api/trades/delete',{...common,trade_id:created.body.trade.id}],
      ['/api/trades/bookmark',{...common,trade_id:created.body.trade.id,bookmarked:true}],
      ['/api/images/delete',{...common,image_id:image.body.image.id}],
      ['/api/images/update',{...common,image_id:image.body.image.id,caption:'Must not save'}],
      ['/api/journal/reset',{...common,confirmation:'RESET'}],
      ['/api/trades/import/preview',{...common,csv:'Date,PnL,Symbol,Side\n2026-01-11,1,EURUSD,long'}],
      ['/api/trades/import',{...common,confirmation:'IMPORT',csv:'Date,PnL,Symbol,Side\n2026-01-11,1,EURUSD,long'}],
      ['/api/cash-flows',{...common,type:'deposit',date:'2026-01-10',amount:10}],
      ['/api/cash-flows/update',{...common,cash_flow_id:'not-owned',amount:10}],
      ['/api/cash-flows/delete',{...common,cash_flow_id:'not-owned'}],
    ];
    for(const[path,payload]of requests) assert.equal((await f.request(path,{user:'alice',payload})).status,404,`${path}: ${bad}`);
    const form=new FormData();form.set('profile_id',bad===null?'':bad);form.set('trade_id',created.body.trade.id);form.set('file',new File([PNG],'chart.png',{type:'image/png'}));
    assert.equal((await f.request('/api/images',{user:'alice',form})).status,404);
  }
  assert.deepEqual((await f.request('/api/profile?handle=alice&month=2026-01',{user:'alice'})).body,before.body);
  assert.equal(own.id,before.body.profile.id);assert.equal(f.BUCKET.puts,1);
});

test('same-owner account selection isolates cash flows, CSV import, images and reset with independent revisions', async t=>{
  const f=await fixture(t),a=await f.profile('alice');
  const b=(await f.request('/api/accounts',{user:'alice',payload:{display_name:'Backtest',handle:'alice-backtest',account_type:'backtest',starting_balance:1000,is_public:true}})).body.profile;
  const original=await f.request('/api/trades',{user:'alice',payload:f.actual({profile_id:a.id,actual_pnl:20})});
  const aImage=await f.upload('alice',original.body.trade.id,{profile_id:a.id});
  let funded=await f.request('/api/cash-flows',{user:'alice',payload:{profile_id:b.id,revision:0,type:'deposit',amount:100,date:'2026-01-01',notes:'B_ONLY'}});
  assert.equal(funded.status,201);assert.equal(funded.body.revision,1);
  const csv='Date,Time,PnL,Symbol,Side\n2026-01-11,14:00,5.4,EURUSD,long';
  const preview=await f.request('/api/trades/import/preview',{user:'alice',payload:{profile_id:b.id,csv}});
  assert.equal(preview.body.importable_count,1);
  const imported=await f.request('/api/trades/import',{user:'alice',payload:{profile_id:b.id,csv,confirmation:'IMPORT',revision:1}});
  assert.equal(imported.status,201,JSON.stringify(imported.body));
  let detail=(await f.request('/api/profile?handle=alice-backtest&month=2026-01',{user:'alice'})).body;
  assert.equal(detail.profile.balance,1105.4);assert.equal(detail.cash_flows[0].notes,'B_ONLY');
  const bImage=await f.upload('alice',detail.trades[0].id,{profile_id:b.id});assert.equal(bImage.status,201);
  const wrong=await f.upload('alice',original.body.trade.id,{profile_id:b.id});assert.equal(wrong.status,404);
  const exported=await f.request(`/api/cash-flows.csv?profile_id=${b.id}&month=2026-01`,{user:'alice'});
  assert.match(exported.body,/B_ONLY/);
  assert.doesNotMatch((await f.request(`/api/cash-flows.csv?profile_id=${a.id}`,{user:'alice'})).body,/B_ONLY/);
  assert.equal((await f.request('/api/cash-flows.csv?profile_id=wrong',{user:'alice'})).status,404);
  assert.equal((await f.request('/api/journal/reset',{user:'alice',payload:{profile_id:b.id,confirmation:'RESET',revision:2}})).status,409);
  const reset=await f.request('/api/journal/reset',{user:'alice',payload:{profile_id:b.id,confirmation:'RESET',revision:3}});
  assert.equal(reset.status,200);assert.equal(reset.body.profile.balance,1000);assert.equal(reset.body.deleted_cash_flows,1);assert.equal(reset.body.deleted_images,1);
  const kept=(await f.request('/api/profile?handle=alice&month=2026-01',{user:'alice'})).body;
  assert.equal(kept.profile.balance,10020);assert.equal(kept.profile.revision,2);assert.equal(kept.trades.length,1);
  assert.equal((await f.image(aImage.body.image.id,'alice')).status,200);assert.equal((await f.image(bImage.body.image.id,'alice')).status,404);
});

test('account creation enforces global handles and an atomic ten-account owner limit',async t=>{
  const f=await fixture(t);await f.profile('alice');await f.profile('bob');
  for(let i=1;i<9;i++)assert.equal((await f.request('/api/accounts',{user:'alice',payload:{display_name:`Account ${i}`,handle:`alice-${i}`,starting_balance:100}})).status,201);
  const results=await Promise.all([9,10].map(i=>f.request('/api/accounts',{user:'alice',payload:{display_name:`Account ${i}`,handle:`alice-${i}`,starting_balance:100}})));
  assert.deepEqual(results.map(r=>r.status).sort(),[201,400]);
  assert.equal((await f.request('/api/accounts',{user:'alice'})).body.accounts.length,10);
  assert.equal((await f.request('/api/accounts',{user:'bob',payload:{display_name:'Duplicate',handle:'ALICE',starting_balance:100}})).status,409);
  assert.equal((await f.request('/api/accounts',{user:'bob',payload:{display_name:'Wrong type',handle:'bob-invalid',account_type:'live',starting_balance:100}})).status,400);
  assert.equal((await f.request('/api/accounts',{user:'bob',payload:{display_name:'No reassign',handle:'bob-extra',profile_id:'alice'}})).status,400);
});

test('private bookmark toggles use the selected journal revision and never change or export accounting',async t=>{
  const f=await fixture(t);const a=await f.profile('alice');await f.profile('bob');
  const added=await f.request('/api/trades',{user:'alice',payload:f.partial()});
  const before=(await f.request('/api/profile?handle=alice&month=2026-01',{user:'alice'})).body;
  const payload={profile_id:a.id,trade_id:added.body.trade.id,bookmarked:true,revision:1};
  assert.equal((await f.request('/api/trades/bookmark',{user:'bob',payload})).status,404);
  assert.equal((await f.request('/api/trades/bookmark',{user:'alice',payload:{...payload,bookmarked:'true'}})).status,400);
  assert.equal((await f.request('/api/trades/bookmark',{user:'alice',payload:{...payload,revision:0}})).status,409);
  const result=await f.request('/api/trades/bookmark',{user:'alice',payload});
  assert.equal(result.status,200);assert.equal(result.body.trade.bookmarked,true);assert.equal(result.body.profile_id,a.id);
  const after=(await f.request('/api/profile?handle=alice&month=2026-01',{user:'alice'})).body;
  assert.deepEqual(after.summary,before.summary);assert.deepEqual(after.close_events,before.close_events);
  assert.equal(after.trades[0].bookmarked,true);assert.equal(after.period_trades[0].bookmarked,true);
  const publicRead=(await f.request('/api/profile?handle=alice&month=2026-01')).body;
  assert.doesNotMatch(JSON.stringify(publicRead),/bookmarked/);
  for(const user of [undefined,'alice'])assert.doesNotMatch((await f.request('/api/trades.csv?handle=alice&month=2026-01',{user})).body,/bookmarked/);
  const cleared=await f.request('/api/trades/bookmark',{user:'alice',payload:{...payload,bookmarked:false,revision:2}});
  assert.equal(cleared.body.trade.bookmarked,false);
});

test('recorded entry times preserve financial anchors, full duration and period analytics while rejecting invalid backdates',async t=>{
  const f=await fixture(t);await f.profile('alice');
  const input=f.partial({date:'2026-01-20',time:'12:00',opened_at:'2025-12-31T23:30',partial_closes:[
    {date:'2026-01-01',time:'00:30',tp_hit:1,pnl:5.4},{date:'2026-02-01',time:'00:30',tp_hit:2,pnl:-1.4}]});
  const added=await f.request('/api/trades',{user:'alice',payload:input});
  assert.equal(added.status,201,JSON.stringify(added.body));
  assert.equal(added.body.trade.entry_time,'2026-01-20T12:00:00');
  assert.equal(added.body.trade.duration_minutes,44700);
  const jan=(await f.request('/api/profile?handle=alice&month=2026-01',{user:'alice'})).body;
  assert.equal(jan.period_trades[0].duration_minutes,44700);assert.equal(jan.analytics.behavioral.entry_coverage.known_count,1);
  assert.equal(jan.analytics.behavioral.day_hours.length,168);
  const before=JSON.stringify(jan.close_events);
  for(const opened_at of ['2026-01-01T00:31','2026-02-30T00:00','2026-01-01T24:00','2026-01-01T00:00:00','',false]) {
    const result=await f.request('/api/trades/update',{user:'alice',payload:{trade_id:added.body.trade.id,opened_at}});
    assert.equal(result.status,400,JSON.stringify({opened_at,result:result.body}));
  }
  const cleared=await f.request('/api/trades/update',{user:'alice',payload:{trade_id:added.body.trade.id,opened_at:null}});
  assert.equal(cleared.status,200);assert.equal(cleared.body.trade.duration_minutes,null);assert.equal(cleared.body.trade.opened_at,null);
  assert.equal(JSON.stringify((await f.request('/api/profile?handle=alice&month=2026-01',{user:'alice'})).body.close_events),before);
});

test('image stages, captions and normalized annotations follow image visibility and account CAS',async t=>{
  const f=await fixture(t);const a=await f.profile('alice');await f.profile('bob');
  const b=(await f.request('/api/accounts',{user:'alice',payload:{display_name:'Other',handle:'alice-images',starting_balance:100}})).body.profile;
  const added=await f.request('/api/trades',{user:'alice',payload:f.actual({profile_id:b.id})});
  const upload=await f.upload('alice',added.body.trade.id,{profile_id:b.id});
  assert.equal(upload.status,201);assert.equal(upload.body.image.stage,'other');assert.deepEqual(upload.body.image.annotations,[]);
  const payload={profile_id:b.id,image_id:upload.body.image.id,stage:'before',caption:'Entry setup',annotations:[{x:0,y:1,text:'Support'}],revision:2};
  assert.equal((await f.request('/api/images/update',{user:'bob',payload})).status,404);
  assert.equal((await f.request('/api/images/update',{user:'alice',payload:{...payload,profile_id:a.id}})).status,404);
  assert.equal((await f.request('/api/images/update',{user:'alice',payload:{...payload,revision:1}})).status,409);
  for(const extra of [{stage:'invalid'},{caption:'x'.repeat(241)},{annotations:[{x:1.01,y:0,text:'Bad'}]},
    {annotations:[{x:0,y:0,text:'x'.repeat(121)}]},{annotations:Array.from({length:21},()=>({x:0,y:0,text:'x'}))}])
    assert.equal((await f.request('/api/images/update',{user:'alice',payload:{...payload,...extra}})).status,400);
  const saved=await f.request('/api/images/update',{user:'alice',payload});
  assert.equal(saved.status,200);assert.equal(saved.body.revision,3);assert.equal(saved.body.image.caption,'Entry setup');assert.deepEqual(saved.body.image.annotations,payload.annotations);
  assert.equal((await f.image(upload.body.image.id)).status,404);
  let view=(await f.request('/api/profile?handle=alice-images&month=2026-01',{user:'alice'})).body;
  assert.deepEqual(view.trades[0].images[0],saved.body.image);assert.equal(view.profile.balance,105.4);
  const madePublic=await f.request('/api/images/update',{user:'alice',payload:{...payload,stage:'tp',is_public:true,revision:3}});
  assert.equal(madePublic.status,200);assert.equal((await f.image(upload.body.image.id)).status,404);
  await f.request('/api/profile',{user:'alice',payload:{profile_id:b.id,is_public:true,revision:4}});
  view=(await f.request('/api/profile?handle=alice-images&month=2026-01')).body;
  assert.equal(view.trades[0].images[0].stage,'tp');assert.equal(view.trades[0].images[0].annotations[0].text,'Support');
  assert.doesNotMatch(JSON.stringify(view),/object_key|annotations_json|profile_id|owner_id/);
  assert.equal((await f.image(upload.body.image.id)).status,200);
  // With no explicit account, image identity resolves its own owned account rather than the default.
  assert.equal((await f.request('/api/images/delete',{user:'alice',payload:{image_id:upload.body.image.id}})).status,200);
  assert.equal((await f.request('/api/accounts',{user:'alice'})).body.accounts.find(row=>row.id===a.id).revision,0);
});

test('append-only account migration preserves existing financial records and all metadata survives SQLite restart',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'genesis-accounts-')),path=join(directory,'journal.db');
  let DB=new D1Database(path);const BUCKET=new TestBucket();
  t.after(async()=>{DB.close();await rm(directory,{recursive:true,force:true});});
  const index=migrationFiles.findIndex(name=>name.startsWith('0008_'));assert.ok(index>0);
  for(const migration of migrations.slice(0,index))await DB.exec(migration);
  const timestamp='2026-01-01T00:00:00Z';
  await DB.prepare(`INSERT INTO profiles(id,owner_id,handle,display_name,starting_balance,created_at,updated_at)
    VALUES('legacy-account','alice','legacy-account','Legacy account',1000,?,?)`).bind(timestamp,timestamp).run();
  for(const [id,date,risk,actual,closes,outcome]of [
    ['old-percent','2026-01-02',null,null,null,'win'],
    ['old-cash','2026-01-03',25,null,null,'loss'],
    ['old-partials','2026-01-04',null,3,JSON.stringify([{tp_hit:1,pnl:5},{tp_hit:0,pnl:-2}]),'win'],
  ])await DB.prepare(`INSERT INTO trades(id,profile_id,date,time,symbol,side,planned_rr,risk_percent,outcome,
    risk_amount_input,actual_pnl_input,partial_closes_json,created_at,updated_at)
    VALUES(?,'legacy-account',?,'12:00','EURUSD','long',2,1,?,?,?,?,?,?)`)
    .bind(id,date,outcome,risk,actual,closes,timestamp,timestamp).run();
  await DB.prepare(`INSERT INTO cash_flows(id,profile_id,date,time,type,amount,created_at,updated_at)
    VALUES('old-funding','legacy-account','2026-01-01','12:00','deposit',100,?,?)`).bind(timestamp,timestamp).run();
  await DB.prepare(`INSERT INTO trade_images(id,profile_id,trade_id,name,content_type,byte_size,object_key,created_at)
    VALUES('old-image','legacy-account','old-percent','chart.png','image/png',?,'private-key',?)`).bind(PNG.length,timestamp).run();
  BUCKET.objects.set('private-key',PNG);
  const oldProfile=await DB.prepare('SELECT * FROM profiles').first(),oldRows=(await DB.prepare('SELECT * FROM trades ORDER BY id').all()).results;
  const oldFlows=(await DB.prepare('SELECT * FROM cash_flows').all()).results,oldLedger=replayTrades(oldProfile,oldRows,oldFlows);
  for(const migration of migrations.slice(index))await DB.exec(migration);
  const migratedProfile=await DB.prepare('SELECT * FROM profiles').first(),migratedRows=(await DB.prepare('SELECT * FROM trades ORDER BY id').all()).results;
  assert.equal(migratedProfile.account_type,'demo');
  assert.deepEqual(migratedRows.map(row=>Object.fromEntries(Object.keys(oldRows[0]).map(key=>[key,row[key]]))),oldRows);
  assert.ok(migratedRows.every(row=>row.opened_at===null&&row.bookmarked===0));
  assert.deepEqual(replayTrades(migratedProfile,migratedRows,oldFlows).summary,oldLedger.summary);
  const cookie=await testSession(DB,'alice');
  async function request(path,payload){
    const response=await handleApi(new Request(ORIGIN+path,{method:payload===undefined?'GET':'POST',headers:{cookie,origin:ORIGIN,'content-type':'application/json'},
      body:payload===undefined?undefined:JSON.stringify(payload)}),{DB,BUCKET});
    const body=await response.json();assert.ok(response.ok,JSON.stringify(body));return body;
  }
  await request('/api/accounts',{display_name:'Second account',handle:'second-journal',account_type:'backtest',starting_balance:100});
  await request('/api/trades/update',{profile_id:'legacy-account',trade_id:'old-percent',opened_at:'2026-01-02T11:00',bookmarked:true,revision:0});
  await request('/api/images/update',{profile_id:'legacy-account',image_id:'old-image',stage:'after',caption:'Persisted caption',annotations:[{x:.25,y:.75,text:'TP'}],revision:1});
  DB.close();DB=new D1Database(path);
  const restored=await request('/api/profile?handle=legacy-account&month=2026-01');
  assert.equal(restored.profile.balance,oldLedger.final_balance);assert.equal(restored.profile.revision,2);
  const entry=restored.trades.find(row=>row.id==='old-percent');assert.equal(entry.bookmarked,true);assert.equal(entry.duration_minutes,60);
  assert.equal(entry.images[0].caption,'Persisted caption');assert.deepEqual(entry.images[0].annotations,[{x:.25,y:.75,text:'TP'}]);
  assert.equal((await request('/api/session')).accounts.length,2);
});
