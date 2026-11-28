import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { D1Database } from '../scripts/sqlite-d1.mjs';
import { handleApi } from '../worker/api.js';
import { PASSWORD_HASH_OPTIONS } from '../worker/auth.js';

const ORIGIN = 'https://journal.example';
const PASSWORD = 'correct horse battery staple';
const NEW_PASSWORD = 'replacement secure passphrase';
const migrationNames = (await readdir(new URL('../drizzle/', import.meta.url))).filter(name => name.endsWith('.sql')).sort();
const migrations = await Promise.all(migrationNames.map(name => readFile(new URL(`../drizzle/${name}`, import.meta.url), 'utf8')));
let clientIndex = 0;

async function fixture(t) {
  const DB = new D1Database(':memory:');
  for (const sql of migrations) await DB.exec(sql);
  t.after(() => DB.close());
  const objects = new Map();
  const BUCKET = {
    async put(key, bytes) { objects.set(key, new Uint8Array(bytes)); },
    async get(key) { return objects.has(key) ? {body: objects.get(key)} : null; },
    async delete(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key); },
  };
  function client({platform, origin = ORIGIN} = {}) {
    const ip = `192.0.2.${++clientIndex}`;
    return {
      cookie: '',
      async request(path, payload, options = {}) {
        const headers = new Headers(options.headers);
        headers.set('cf-connecting-ip', ip);
        if (this.cookie) headers.set('cookie', this.cookie);
        if (platform) headers.set('oai-authenticated-user-id', platform);
        if (payload !== undefined || options.form) {
          if (!headers.has('origin')) headers.set('origin', origin);
          if (!options.form && !headers.has('content-type')) headers.set('content-type', 'application/json');
        }
        const response = await handleApi(new Request(origin + path, {method: payload === undefined && !options.form ? 'GET' : 'POST',
          headers, body: options.form ?? (payload === undefined ? undefined : JSON.stringify(payload))}), {DB, BUCKET});
        const setCookie = response.headers.get('set-cookie');
        if (setCookie) this.cookie = /Max-Age=0(?:;|$)/.test(setCookie) ? '' : setCookie.split(';')[0];
        const body = response.headers.get('content-type')?.includes('json') ? await response.json() : null;
        return {status: response.status, body, response, setCookie};
      },
    };
  }
  const profile = {display_name: 'Alice', handle: 'alice', starting_balance: 10000, risk_percent: 1, is_public: false};
  const trade = {date: '2026-11-28', time: '12:30', session: 'london', symbol: 'EURUSD', side: 'long', risk_amount: 100, planned_rr: 2, outcome: 'win'};
  return {DB, BUCKET, client, profile, trade};
}

test('registration stores salted scrypt hashes, opaque hashed sessions, and only hashed recovery code', async t => {
  const f = await fixture(t); const alice = f.client();
  const result = await alice.request('/api/auth/register', {username: 'Alice-01', password: PASSWORD});
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.deepEqual(result.body.user, {signed_in: true, auth_method: 'password', username: 'alice-01', has_password: true});
  assert.match(result.body.recovery_code, /^(?:[A-F0-9]{8}-){7}[A-F0-9]{8}$/);
  assert.match(result.setCookie, /^__Host-genesis_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Secure; Max-Age=604800$/);
  assert.equal('token' in result.body, false);
  const credential = await f.DB.prepare('SELECT * FROM auth_credentials').first();
  const session = await f.DB.prepare('SELECT * FROM auth_sessions').first();
  assert.match(credential.owner_id, /^auth:/);
  assert.equal(Buffer.from(credential.password_salt, 'base64url').length, 16);
  assert.equal(Buffer.from(credential.password_hash, 'base64url').length, 32);
  assert.match(credential.recovery_hash, /^[a-f0-9]{64}$/);
  assert.match(session.token_hash, /^[a-f0-9]{64}$/);
  const serialized = JSON.stringify({credential, session});
  assert.equal(serialized.includes(PASSWORD), false);
  assert.equal(serialized.includes(result.body.recovery_code), false);
  assert.equal(serialized.includes(alice.cookie.split('=')[1]), false);
  assert.equal(PASSWORD_HASH_OPTIONS.N, 16384); assert.equal(PASSWORD_HASH_OPTIONS.r, 8); assert.equal(PASSWORD_HASH_OPTIONS.p, 5);
  assert.equal(PASSWORD_HASH_OPTIONS.dkLen, 32); assert.ok(PASSWORD_HASH_OPTIONS.maxmem <= 32 * 1024 * 1024);
  const state = await alice.request('/api/session');
  assert.equal(state.body.user.username, 'alice-01');
  assert.equal(state.body.profile, null);
});

test('password spaces are preserved; username normalization, neutral login errors, expiry, and logout work', async t => {
  const f = await fixture(t); const alice = f.client(); const spaced = '  spaced secret password  ';
  await alice.request('/api/auth/register', {username: 'Alice', password: spaced});
  const other = f.client();
  const wrong = await other.request('/api/auth/login', {username: 'ALICE', password: spaced.trim()});
  const absent = await other.request('/api/auth/login', {username: 'missing-user', password: spaced});
  assert.equal(wrong.status, 401); assert.equal(absent.status, 401); assert.deepEqual(wrong.body, absent.body);
  const login = await other.request('/api/auth/login', {username: 'ALICE', password: spaced});
  assert.equal(login.status, 200);
  const loggedOutCookie = other.cookie;
  const logout = await other.request('/api/auth/logout', {});
  assert.equal(logout.status, 200); assert.deepEqual(logout.body, {ok: true});
  assert.match(logout.setCookie, /Max-Age=0/);
  other.cookie = loggedOutCookie;
  assert.equal((await other.request('/api/session')).body.user, null);
  await f.DB.prepare('UPDATE auth_sessions SET expires_at = ?').bind(Date.now() - 1).run();
  assert.equal((await alice.request('/api/session')).body.user, null);
});

test('recovery reset rotates a one-use code, revokes every session, and never auto logs in', async t => {
  const f = await fixture(t); const alice = f.client(); const second = f.client(); const resetter = f.client();
  const registration = await alice.request('/api/auth/register', {username: 'alice', password: PASSWORD});
  await second.request('/api/auth/login', {username: 'alice', password: PASSWORD});
  assert.equal((await f.DB.prepare('SELECT COUNT(*) AS count FROM auth_sessions').first()).count, 2);
  const reset = await resetter.request('/api/auth/reset', {username: 'alice', recovery_code: registration.body.recovery_code.toLowerCase().replaceAll('-', ' '), password: NEW_PASSWORD});
  assert.equal(reset.status, 200, JSON.stringify(reset.body));
  assert.notEqual(reset.body.recovery_code, registration.body.recovery_code);
  assert.equal(resetter.cookie, '');
  assert.match(reset.setCookie, /Max-Age=0/);
  assert.equal((await f.DB.prepare('SELECT COUNT(*) AS count FROM auth_sessions').first()).count, 0);
  assert.equal((await alice.request('/api/session')).body.user, null);
  assert.equal((await second.request('/api/session')).body.user, null);
  assert.equal((await resetter.request('/api/auth/login', {username: 'alice', password: PASSWORD})).status, 401);
  assert.equal((await resetter.request('/api/auth/login', {username: 'alice', password: NEW_PASSWORD})).status, 200);
  const consumed = await f.client().request('/api/auth/reset', {username: 'alice', recovery_code: registration.body.recovery_code, password: PASSWORD});
  const missing = await f.client().request('/api/auth/reset', {username: 'missing-user', recovery_code: registration.body.recovery_code, password: PASSWORD});
  assert.equal(consumed.status, 401); assert.deepEqual(consumed.body, missing.body);
});

test('concurrent recovery use succeeds only once', async t => {
  const f = await fixture(t); const alice = f.client();
  const registration = await alice.request('/api/auth/register', {username: 'alice', password: PASSWORD});
  const attempts = await Promise.all([f.client(), f.client()].map(client => client.request('/api/auth/reset', {
    username: 'alice', recovery_code: registration.body.recovery_code, password: NEW_PASSWORD,
  })));
  assert.deepEqual(attempts.map(result => result.status).sort(), [200, 401]);
  assert.equal((await f.DB.prepare('SELECT auth_version FROM auth_credentials').first()).auth_version, 1);
  assert.equal((await f.DB.prepare('SELECT COUNT(*) AS count FROM auth_sessions').first()).count, 0);
});

test('a login verified before reset cannot create a session after credential revocation', {timeout: 10000}, async t => {
  const f = await fixture(t); const alice = f.client(); const loggingIn = f.client();
  const registration = await alice.request('/api/auth/register', {username: 'alice', password: PASSWORD});
  let reachedInsert; let releaseInsert;
  const arrived = new Promise(resolve => { reachedInsert = resolve; });
  const paused = new Promise(resolve => { releaseInsert = resolve; });
  const prepare = f.DB.prepare.bind(f.DB);
  f.DB.prepare = sql => {
    const statement = prepare(sql);
    if (!sql.includes('INSERT INTO auth_sessions')) return statement;
    const bind = statement.bind.bind(statement);
    statement.bind = (...values) => {
      const bound = bind(...values); const run = bound.run.bind(bound);
      bound.run = async () => { reachedInsert(); await paused; return run(); };
      return bound;
    };
    return statement;
  };
  const inFlight = loggingIn.request('/api/auth/login', {username: 'alice', password: PASSWORD});
  await arrived;
  const reset = await f.client().request('/api/auth/reset', {username: 'alice', recovery_code: registration.body.recovery_code, password: NEW_PASSWORD});
  assert.equal(reset.status, 200, JSON.stringify(reset.body));
  releaseInsert();
  assert.equal((await inFlight).status, 401);
  assert.equal(loggingIn.cookie, '');
  assert.equal((await prepare('SELECT COUNT(*) AS count FROM auth_sessions').first()).count, 0);
});

test('password change verifies current secret, rotates this session, and revokes other sessions', async t => {
  const f = await fixture(t); const alice = f.client(); const second = f.client();
  await alice.request('/api/auth/register', {username: 'alice', password: PASSWORD});
  await second.request('/api/auth/login', {username: 'alice', password: PASSWORD});
  const previousCookie = alice.cookie;
  const denied = await alice.request('/api/auth/change-password', {current_password: 'wrong secret password', password: NEW_PASSWORD});
  assert.equal(denied.status, 401);
  const changed = await alice.request('/api/auth/change-password', {current_password: PASSWORD, password: NEW_PASSWORD});
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.notEqual(alice.cookie, previousCookie);
  assert.equal((await alice.request('/api/session')).body.user.username, 'alice');
  assert.equal((await second.request('/api/session')).body.user, null);
  assert.equal((await f.DB.prepare('SELECT COUNT(*) AS count FROM auth_sessions').first()).count, 1);
  assert.equal((await f.client().request('/api/auth/login', {username: 'alice', password: PASSWORD})).status, 401);
  assert.equal((await f.client().request('/api/auth/login', {username: 'alice', password: NEW_PASSWORD})).status, 200);
});

test('recovery rotation requires current password and invalidates the prior code', async t => {
  const f = await fixture(t); const alice = f.client();
  const registration = await alice.request('/api/auth/register', {username: 'alice', password: PASSWORD});
  assert.equal((await alice.request('/api/auth/recovery-code', {password: 'wrong secret password'})).status, 401);
  const rotated = await alice.request('/api/auth/recovery-code', {password: PASSWORD});
  assert.equal(rotated.status, 200); assert.notEqual(rotated.body.recovery_code, registration.body.recovery_code);
  assert.equal((await f.client().request('/api/auth/reset', {username: 'alice', recovery_code: registration.body.recovery_code, password: NEW_PASSWORD})).status, 401);
  assert.equal((await f.client().request('/api/auth/reset', {username: 'alice', recovery_code: rotated.body.recovery_code, password: NEW_PASSWORD})).status, 200);
});

test('existing credentials linked to legacy owner IDs preserve journals through password login only', async t => {
  const f = await fixture(t); const original = f.client();
  await original.request('/api/auth/register', {username: 'alice', password: PASSWORD});
  // Model a credential already linked before platform login was removed.
  await f.DB.prepare('UPDATE auth_credentials SET owner_id = ? WHERE username = ?').bind('sites-user-alice', 'alice').run();
  const profile = await original.request('/api/profile', f.profile);
  await original.request('/api/trades', f.trade);
  assert.equal((await original.request('/api/session')).body.profile.balance, 10200);
  const browser = f.client({platform: 'sites-user-alice'});
  assert.equal((await browser.request('/api/session')).body.user, null);
  assert.equal((await browser.request('/api/profile', f.profile)).status, 401);
  await browser.request('/api/auth/login', {username: 'alice', password: PASSWORD});
  const restored = await browser.request('/api/session');
  assert.equal(restored.body.user.auth_method, 'password');
  assert.equal(restored.body.profile.id, profile.body.profile.id);
  assert.equal(restored.body.profile.balance, 10200);
  const logout = await browser.request('/api/auth/logout', {});
  assert.deepEqual(logout.body, {ok: true});
  assert.equal((await browser.request('/api/session')).body.user, null);
  assert.equal((await browser.request('/api/trades', f.trade)).status, 401);
  const attacker = f.client({platform: 'sites-user-alice'});
  const registration = await attacker.request('/api/auth/register', {username: 'other-user', password: NEW_PASSWORD});
  assert.equal(registration.status, 201);
  const newOwner = await f.DB.prepare('SELECT owner_id FROM auth_credentials WHERE username = ?').bind('other-user').first();
  assert.match(newOwner.owner_id, /^auth:/);
  assert.notEqual(newOwner.owner_id, 'sites-user-alice');
  assert.equal((await attacker.request('/api/session')).body.profile, null);
  assert.equal((await attacker.request('/api/profile?handle=alice&month=2026-11')).status, 404);
});

test('platform headers alone never authorize profiles, trades, or image mutations', async t => {
  const f = await fixture(t); const spoofed = f.client({platform: 'sites-user-alice'});
  assert.deepEqual((await spoofed.request('/api/session')).body, {user: null, profile: null});
  assert.equal((await spoofed.request('/api/profile', f.profile)).status, 401);
  assert.equal((await spoofed.request('/api/trades', f.trade)).status, 401);
  assert.equal((await spoofed.request('/api/trades/update', {trade_id: 'foreign', notes: 'changed'})).status, 401);
  assert.equal((await spoofed.request('/api/trades/delete', {trade_id: 'foreign'})).status, 401);
  assert.equal((await spoofed.request('/api/images/delete', {image_id: 'foreign'})).status, 401);
  const form = new FormData(); form.set('trade_id', 'foreign');
  form.set('file', new File([new Uint8Array([137,80,78,71,13,10,26,10])], 'image.png', {type: 'image/png'}));
  assert.equal((await spoofed.request('/api/images', undefined, {form})).status, 401);
});

test('password actors remain isolated through profile, trade, and private image APIs', async t => {
  const f = await fixture(t); const alice = f.client(); const bob = f.client();
  await alice.request('/api/auth/register', {username: 'alice', password: PASSWORD});
  await bob.request('/api/auth/register', {username: 'bob-user', password: NEW_PASSWORD});
  const aliceProfile = await alice.request('/api/profile', f.profile);
  const bobProfile = await bob.request('/api/profile', {...f.profile, handle: 'bob-user', display_name: 'Bob'});
  const trade = await alice.request('/api/trades', f.trade);
  assert.equal(trade.status, 201);
  assert.equal((await bob.request('/api/trades/update', {trade_id: trade.body.trade.id, outcome: 'loss'})).status, 404);
  assert.equal((await bob.request('/api/trades/delete', {trade_id: trade.body.trade.id})).status, 404);
  assert.equal((await bob.request('/api/profile?handle=alice&month=2026-11')).status, 404);
  const forged = await bob.request('/api/profile', {id: aliceProfile.body.profile.id, owner_id: 'sites-user-alice', bio: 'Bob only'});
  assert.equal(forged.body.profile.id, bobProfile.body.profile.id);
  const form = new FormData();
  form.set('trade_id', trade.body.trade.id); form.set('file', new File([new Uint8Array([137,80,78,71,13,10,26,10])], 'private.png', {type: 'image/png'}));
  const uploaded = await alice.request('/api/images', undefined, {form});
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
  assert.equal((await bob.request(uploaded.body.image.url)).status, 404);
  assert.equal((await alice.request(uploaded.body.image.url)).status, 200);
  assert.equal((await alice.request('/api/session')).body.profile.balance, 10200);
});

test('auth validates bounds and origin, keeps localhost cookies local, and rejects insecure remote HTTP', async t => {
  const f = await fixture(t); const alice = f.client();
  assert.equal((await alice.request('/api/auth/register', {username: 'bad_user', password: PASSWORD})).status, 400);
  assert.equal((await alice.request('/api/auth/register', {username: 'alice', password: 'too short'})).status, 400);
  assert.equal((await alice.request('/api/auth/register', {username: 'alice', password: 'x'.repeat(129)})).status, 400);
  assert.equal((await alice.request('/api/auth/register', {username: 'alice', password: PASSWORD}, {headers: {origin: 'https://attacker.example'}})).status, 403);
  assert.equal((await alice.request('/api/auth/register', {username: 'alice', password: 'x'.repeat(9000)})).status, 413);
  const local = f.client({origin: 'http://127.0.0.1:8878'});
  const localRegistration = await local.request('/api/auth/register', {username: 'local-user', password: PASSWORD});
  assert.equal(localRegistration.status, 201);
  assert.match(localRegistration.setCookie, /^genesis_session=/); assert.equal(localRegistration.setCookie.includes('; Secure'), false);
  assert.equal((await f.client({origin: 'http://example.com'}).request('/api/auth/login', {username: 'local-user', password: PASSWORD})).status, 400);
});

test('persistent atomic rate limits block nonexistent users before expensive verification', async t => {
  const f = await fixture(t); const alice = f.client();
  const now = Date.now(); const window = Math.floor(now / (15 * 60 * 1000)) * 15 * 60 * 1000;
  const keyBytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('login:account:missing-user')));
  const key = Buffer.from(keyBytes).toString('hex');
  await f.DB.prepare('INSERT INTO auth_rate_limits (key_hash,window_start,attempts,updated_at) VALUES(?,?,?,?)').bind(key, window, 8, now).run();
  const attempts = await Promise.all(Array.from({length: 4}, () => alice.request('/api/auth/login', {username: 'missing-user', password: PASSWORD})));
  assert.ok(attempts.every(attempt => attempt.status === 429));
  assert.equal((await f.DB.prepare('SELECT attempts FROM auth_rate_limits WHERE key_hash = ?').bind(key).first()).attempts, 12);
  assert.equal(attempts[0].response.headers.get('retry-after'), '900');
});

test('configured frontend origin supports password auth without granting identity or weakening account limits', async t => {
  const f = await fixture(t); const publicOrigin = 'https://genesis-demo.vercel.app';
  const env = {DB: f.DB, PUBLIC_ORIGIN: publicOrigin};
  const request = (path, payload, origin = publicOrigin, config = env) => handleApi(new Request(ORIGIN + path, {
    method: 'POST', headers: {origin, 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.10'}, body: JSON.stringify(payload),
  }), config);
  const now = Date.now(); const window = Math.floor(now / 900000) * 900000;
  const key = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('register:ip:198.51.100.10'))).toString('hex');
  await f.DB.prepare('INSERT INTO auth_rate_limits (key_hash,window_start,attempts,updated_at) VALUES(?,?,?,?)').bind(key, window, 6, now).run();
  const registration = await request('/api/auth/register', {username: 'proxy-user', password: PASSWORD});
  assert.equal(registration.status, 201, JSON.stringify(await registration.clone().json()));
  assert.match(registration.headers.get('set-cookie'), /^__Host-genesis_session=/);
  assert.equal((await request('/api/auth/register', {username: 'direct-user', password: PASSWORD}, ORIGIN)).status, 429);
  assert.equal((await request('/api/auth/login', {username: 'proxy-user', password: PASSWORD}, 'https://other.vercel.app')).status, 403);
  assert.equal((await request('/api/auth/login', {username: 'proxy-user', password: PASSWORD}, publicOrigin, {DB: f.DB, PUBLIC_ORIGIN: `${publicOrigin}/path`})).status, 403);
});
