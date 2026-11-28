import { scryptAsync } from '@noble/hashes/scrypt.js';

export const PASSWORD_HASH_OPTIONS = Object.freeze({N: 16384, r: 8, p: 5, dkLen: 32, maxmem: 32 * 1024 * 1024, asyncTick: 8});
const SESSION_SECONDS = 7 * 24 * 60 * 60;
const RATE_WINDOW = 15 * 60 * 1000;
const MAX_BODY = 8192;
const DUMMY_SALT = new Uint8Array(16);
const DUMMY_HASH = new Uint8Array(32);
let activeKdfs = 0;

class AuthError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const hex = bytes => Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
const randomBytes = size => crypto.getRandomValues(new Uint8Array(size));
const b64 = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
function unb64(value) {
  const padded = value.replaceAll('-', '+').replaceAll('_', '/');
  return Uint8Array.from(atob(padded + '='.repeat((4 - padded.length % 4) % 4)), char => char.charCodeAt(0));
}
async function digest(value) { return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))); }
function equal(left, right) {
  let difference = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index++) difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  return difference === 0;
}
const hexBytes = value => /^[a-f0-9]{64}$/i.test(value ?? '') ? Uint8Array.from(value.match(/../g), part => parseInt(part, 16)) : DUMMY_HASH;

function response(value, status = 200, cookie) {
  const headers = new Headers({'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff'});
  if (cookie) headers.set('set-cookie', cookie);
  return new Response(JSON.stringify(value), {status, headers});
}

function username(value) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$/i.test(value.trim())) {
    throw new AuthError(400, 'Username must contain 3–30 letters, numbers, or hyphens and start and end with a letter or number');
  }
  return value.trim().toLowerCase();
}
function password(value) {
  if (typeof value !== 'string' || value.length < 15 || value.length > 128) throw new AuthError(400, 'Password must contain 15–128 characters');
  return value;
}
function platformIdentity(request) { const id = request.headers.get('oai-authenticated-user-id'); return id?.trim() || null; }
function cookieSettings(request) {
  const url = new URL(request.url);
  const secure = url.protocol === 'https:';
  const local = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname);
  if (!secure && !local) throw new AuthError(400, 'Use HTTPS to sign in');
  return {name: secure ? '__Host-genesis_session' : 'genesis_session', secure};
}
function sessionCookie(request, token, clear = false) {
  const {name, secure} = cookieSettings(request);
  return `${name}=${clear ? '' : token}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}; Max-Age=${clear ? 0 : SESSION_SECONDS}${clear ? '; Expires=Thu, 01 Jan 1970 00:00:00 GMT' : ''}`;
}
function rawSession(request) {
  let name;
  try { ({name} = cookieSettings(request)); } catch { return null; }
  const item = (request.headers.get('cookie') ?? '').split(';').map(value => value.trim()).find(value => value.startsWith(`${name}=`));
  const value = item?.slice(name.length + 1);
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}
async function first(db, sql, ...args) { return db.prepare(sql).bind(...args).first(); }
function statement(db, sql, ...args) { return db.prepare(sql).bind(...args); }
function publicUser(credential, method = 'password') {
  return {signed_in: true, auth_method: method, ...(credential ? {username: credential.username} : {}), has_password: Boolean(credential)};
}

export async function resolveIdentity(request, env) {
  const token = rawSession(request);
  if (token) {
    const tokenHash = await digest(token);
    const row = await first(env.DB, `SELECT c.id, c.owner_id, c.username, c.auth_version
      FROM auth_sessions s JOIN auth_credentials c ON c.id = s.credential_id
      WHERE s.token_hash = ? AND s.expires_at > ? AND s.auth_version = c.auth_version`, tokenHash, Date.now());
    if (row) return {id: row.owner_id, credential_id: row.id, auth_version: row.auth_version, session_hash: tokenHash, user: publicUser(row)};
  }
  const id = platformIdentity(request);
  if (!id) return null;
  const credential = await first(env.DB, 'SELECT id, username, auth_version FROM auth_credentials WHERE owner_id = ?', id);
  return {id, credential_id: credential?.id, auth_version: credential?.auth_version, user: publicUser(credential, 'chatgpt')};
}

async function body(request) {
  const origin = new URL(request.url).origin;
  if (request.headers.get('origin') !== origin || !['same-origin', 'none', null].includes(request.headers.get('sec-fetch-site'))) {
    throw new AuthError(403, 'Submit account changes from this site');
  }
  cookieSettings(request);
  if ((request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new AuthError(415, 'Send request data as application/json');
  }
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY) throw new AuthError(413, 'Account request is too large');
  if (!request.body) throw new AuthError(400, 'Request body is required');
  const reader = request.body.getReader(); const parts = []; let size = 0;
  for (;;) {
    const {done, value} = await reader.read(); if (done) break;
    size += value.length;
    if (size > MAX_BODY) { await reader.cancel(); throw new AuthError(413, 'Account request is too large'); }
    parts.push(value);
  }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.length; }
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)); }
  catch { throw new AuthError(400, 'Request body is not valid JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AuthError(400, 'JSON must be an object');
  return value;
}

async function rateLimit(request, db, action, label) {
  const now = Date.now(); const window = Math.floor(now / RATE_WINDOW) * RATE_WINDOW;
  const ip = request.headers.get('cf-connecting-ip')?.slice(0, 64);
  const accountLimit = action === 'login' ? 8 : action === 'logout' ? 60 : 5;
  const ipLimit = ip ? (action === 'register' ? 6 : action === 'logout' ? 90 : 24) : 120;
  const entries = [[`ip:${ip || 'unavailable'}`, ipLimit], [`account:${String(label).slice(0, 128).toLowerCase()}`, accountLimit]];
  const results = [];
  for (const [key, limit] of entries) {
    const keyHash = await digest(`${action}:${key}`);
    const row = await first(db, `INSERT INTO auth_rate_limits (key_hash, window_start, attempts, updated_at) VALUES (?, ?, 1, ?)
      ON CONFLICT(key_hash) DO UPDATE SET attempts = CASE WHEN window_start = ? THEN attempts + 1 ELSE 1 END,
        window_start = ?, updated_at = ? RETURNING attempts`, keyHash, window, now, window, window, now);
    results.push(row.attempts > limit);
  }
  await db.batch([
    statement(db, 'DELETE FROM auth_rate_limits WHERE key_hash IN (SELECT key_hash FROM auth_rate_limits WHERE updated_at < ? LIMIT 100)', now - 2 * 24 * 60 * 60 * 1000),
    statement(db, 'DELETE FROM auth_sessions WHERE token_hash IN (SELECT token_hash FROM auth_sessions WHERE expires_at <= ? LIMIT 100)', now),
  ]);
  if (results.some(Boolean)) throw new AuthError(429, 'Too many account attempts. Wait 15 minutes and try again.');
}

async function derive(value, salt) {
  if (activeKdfs >= 2) throw new AuthError(503, 'Sign-in is busy. Please try again.');
  activeKdfs++;
  try { return await scryptAsync(new TextEncoder().encode(value), salt, PASSWORD_HASH_OPTIONS); }
  finally { activeKdfs--; }
}
async function newPassword(value) {
  const salt = randomBytes(16); const hash = await derive(value, salt);
  try { return {salt: b64(salt), hash: b64(hash)}; } finally { salt.fill(0); hash.fill(0); }
}
async function verifyPassword(value, credential) {
  let salt = DUMMY_SALT; let expected = DUMMY_HASH;
  if (credential) {
    try {
      const parsedSalt = unb64(credential.password_salt); const parsedHash = unb64(credential.password_hash);
      if (parsedSalt.length === 16 && parsedHash.length === 32) { salt = parsedSalt; expected = parsedHash; }
    } catch { /* Corrupt credential takes the same bounded dummy derivation. */ }
  }
  const result = await derive(value, salt);
  const valid = equal(result, expected) && Boolean(credential);
  result.fill(0);
  if (salt !== DUMMY_SALT) salt.fill(0);
  if (expected !== DUMMY_HASH) expected.fill(0);
  return valid;
}
function recovery() { return hex(randomBytes(32)).toUpperCase().match(/.{8}/g).join('-'); }
function normalizedRecovery(value) {
  if (typeof value !== 'string' || value.length > 200) return null;
  const normalized = value.replace(/[\s-]/g, '').toUpperCase();
  return /^[A-F0-9]{64}$/.test(normalized) ? normalized : null;
}
async function recoveryHash(value) { return digest(normalizedRecovery(value) ?? 'invalid-recovery-code'); }

async function makeSession(db, credential) {
  const token = b64(randomBytes(32)); const tokenHash = await digest(token); const now = Date.now();
  const result = await statement(db, `INSERT INTO auth_sessions (token_hash, credential_id, auth_version, expires_at, created_at)
    SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM auth_credentials WHERE id = ? AND auth_version = ? AND password_hash = ?)`,
  tokenHash, credential.id, credential.auth_version, now + SESSION_SECONDS * 1000, now,
  credential.id, credential.auth_version, credential.password_hash).run();
  if (result.meta.changes !== 1) throw new AuthError(401, 'Unable to sign in. Check your username and password.');
  return token;
}

async function register(request, env, payload) {
  const name = username(payload.username); const value = password(payload.password);
  const current = await resolveIdentity(request, env);
  const ownerId = current?.id ?? `auth:${crypto.randomUUID()}`;
  if (await first(env.DB, 'SELECT id FROM auth_credentials WHERE owner_id = ?', ownerId)) {
    throw new AuthError(409, 'A password is already configured for this account. Sign in or reset it.');
  }
  if (await first(env.DB, 'SELECT id FROM auth_credentials WHERE username = ?', name)) {
    throw new AuthError(409, 'Unable to create this account. Choose another username or sign in.');
  }
  const stored = await newPassword(value); const code = recovery(); const codeHash = await recoveryHash(code); const now = Date.now();
  const credential = {id: crypto.randomUUID(), owner_id: ownerId, username: name, password_salt: stored.salt,
    password_hash: stored.hash, recovery_hash: codeHash, auth_version: 0};
  try {
    await statement(env.DB, `INSERT INTO auth_credentials
      (id, owner_id, username, password_salt, password_hash, recovery_hash, auth_version, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`, credential.id, ownerId, name, stored.salt, stored.hash, codeHash, now, now).run();
  } catch (error) {
    if (/UNIQUE|constraint/i.test(error.message)) throw new AuthError(409, 'Unable to create this account. Choose another username or sign in.');
    throw error;
  }
  const token = await makeSession(env.DB, credential);
  return response({user: publicUser(credential), recovery_code: code}, 201, sessionCookie(request, token));
}

async function login(request, env, payload) {
  let name;
  try { name = username(payload.username); } catch { name = ''; }
  const value = typeof payload.password === 'string' && payload.password.length <= 128 ? payload.password : '';
  const credential = name ? await first(env.DB, 'SELECT * FROM auth_credentials WHERE username = ?', name) : null;
  if (!(await verifyPassword(value, credential))) throw new AuthError(401, 'Unable to sign in. Check your username and password.');
  const token = await makeSession(env.DB, credential);
  return response({user: publicUser(credential)}, 200, sessionCookie(request, token));
}

async function reset(request, env, payload) {
  let name;
  try { name = username(payload.username); } catch { name = ''; }
  const value = password(payload.password);
  const credential = name ? await first(env.DB, 'SELECT * FROM auth_credentials WHERE username = ?', name) : null;
  const suppliedHash = await recoveryHash(payload.recovery_code);
  if (!equal(hexBytes(suppliedHash), hexBytes(credential?.recovery_hash)) || !credential || !normalizedRecovery(payload.recovery_code)) {
    throw new AuthError(401, 'Unable to reset this account. Check your username and recovery code.');
  }
  const stored = await newPassword(value); const code = recovery(); const codeHash = await recoveryHash(code); const now = Date.now();
  const results = await env.DB.batch([
    statement(env.DB, `UPDATE auth_credentials SET password_salt = ?, password_hash = ?, recovery_hash = ?,
      auth_version = auth_version + 1, updated_at = ? WHERE id = ? AND auth_version = ? AND recovery_hash = ?`,
    stored.salt, stored.hash, codeHash, now, credential.id, credential.auth_version, suppliedHash),
    statement(env.DB, 'DELETE FROM auth_sessions WHERE credential_id = ? AND changes() = 1', credential.id),
  ]);
  if (results[0].meta.changes !== 1) throw new AuthError(401, 'Unable to reset this account. Check your username and recovery code.');
  return response({recovery_code: code, chatgpt_signout: Boolean(platformIdentity(request))}, 200, sessionCookie(request, '', true));
}

async function accountCredential(request, env) {
  const current = await resolveIdentity(request, env);
  if (!current) throw new AuthError(401, 'Sign in to manage your password');
  const credential = await first(env.DB, 'SELECT * FROM auth_credentials WHERE owner_id = ?', current.id);
  if (!credential) throw new AuthError(400, 'Add a username and password to this account first');
  return credential;
}

async function changePassword(request, env, payload) {
  const credential = await accountCredential(request, env);
  const value = password(payload.password);
  const supplied = typeof payload.current_password === 'string' && payload.current_password.length <= 128 ? payload.current_password : '';
  if (!(await verifyPassword(supplied, credential))) throw new AuthError(401, 'Current password is incorrect');
  const stored = await newPassword(value); const now = Date.now(); const token = b64(randomBytes(32)); const tokenHash = await digest(token);
  const results = await env.DB.batch([
    statement(env.DB, `UPDATE auth_credentials SET password_salt = ?, password_hash = ?, auth_version = auth_version + 1,
      updated_at = ? WHERE id = ? AND auth_version = ? AND password_hash = ?`,
    stored.salt, stored.hash, now, credential.id, credential.auth_version, credential.password_hash),
    statement(env.DB, 'DELETE FROM auth_sessions WHERE credential_id = ? AND changes() = 1', credential.id),
    statement(env.DB, `INSERT INTO auth_sessions (token_hash, credential_id, auth_version, expires_at, created_at)
      SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM auth_credentials WHERE id = ? AND auth_version = ? AND password_hash = ?)`,
    tokenHash, credential.id, credential.auth_version + 1, now + SESSION_SECONDS * 1000, now, credential.id, credential.auth_version + 1, stored.hash),
  ]);
  if (results[0].meta.changes !== 1) throw new AuthError(409, 'Account credentials changed. Sign in and try again.');
  return response({ok: true}, 200, sessionCookie(request, token));
}

async function rotateRecovery(request, env, payload) {
  const credential = await accountCredential(request, env);
  const value = typeof payload.password === 'string' && payload.password.length <= 128 ? payload.password : '';
  if (!(await verifyPassword(value, credential))) throw new AuthError(401, 'Current password is incorrect');
  const code = recovery(); const codeHash = await recoveryHash(code);
  const result = await statement(env.DB, `UPDATE auth_credentials SET recovery_hash = ?, updated_at = ?
    WHERE id = ? AND auth_version = ? AND password_hash = ? AND recovery_hash = ?`,
  codeHash, Date.now(), credential.id, credential.auth_version, credential.password_hash, credential.recovery_hash).run();
  if (result.meta.changes !== 1) throw new AuthError(409, 'Account credentials changed. Try again.');
  return response({recovery_code: code});
}

export async function handleAuth(request, env) {
  const path = new URL(request.url).pathname;
  if (!path.startsWith('/api/auth/')) return null;
  try {
    if (!env.DB) throw new AuthError(503, 'The saved account database is not configured');
    if (request.method !== 'POST') throw new AuthError(405, 'Method not allowed');
    const action = path.slice('/api/auth/'.length);
    if (!['register', 'login', 'logout', 'reset', 'change-password', 'recovery-code'].includes(action)) throw new AuthError(404, 'Account endpoint not found');
    const payload = await body(request);
    const label = ['change-password', 'recovery-code', 'logout'].includes(action)
      ? (await resolveIdentity(request, env))?.id ?? 'anonymous' : String(payload.username ?? '').trim();
    await rateLimit(request, env.DB, action, label);
    if (action === 'register') return await register(request, env, payload);
    if (action === 'login') return await login(request, env, payload);
    if (action === 'reset') return await reset(request, env, payload);
    if (action === 'change-password') return await changePassword(request, env, payload);
    if (action === 'recovery-code') return await rotateRecovery(request, env, payload);
    const token = rawSession(request);
    if (token) await statement(env.DB, 'DELETE FROM auth_sessions WHERE token_hash = ?', await digest(token)).run();
    return response({ok: true, chatgpt_signout: Boolean(platformIdentity(request))}, 200, sessionCookie(request, '', true));
  } catch (error) {
    if (error instanceof AuthError) {
      const result = response({error: error.message}, error.status);
      if (error.status === 429) result.headers.set('retry-after', '900');
      return result;
    }
    console.error('Account operation failed', error.message);
    return response({error: 'The account could not be updated. Please try again.'}, 500);
  }
}
