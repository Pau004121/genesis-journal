import test from 'node:test';
import assert from 'node:assert/strict';
import { getDemoDetail } from '../worker/demo.js';
import { D1Database, FileR2Bucket } from '../scripts/sqlite-d1.mjs';
import { rmdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

test('public demo is deterministic and contains only illustrative trade inputs', () => {
  const first = getDemoDetail();
  assert.deepEqual(first, getDemoDetail());
  assert.equal(first.profile.id, 'demo');
  assert.equal(first.is_owner, false);
  assert.ok(first.trades.length > 150);
  assert.ok(first.trades.every(trade => trade.source === 'demo' && !trade.user_id));
  assert.deepEqual(first.months, Array.from({ length: 11 }, (_, month) => `2026-${String(month + 1).padStart(2, '0')}`));
});

test('selected month totals reconcile to trades, daily P&L and monthly opening equity', () => {
  const detail = getDemoDetail('2026-05');
  const trades = detail.trades.filter(trade => trade.date.startsWith('2026-05'));
  const sum = values => Math.round(values.reduce((total, value) => total + value, 0) * 100) / 100;
  assert.equal(detail.summary.total_trades, trades.length);
  assert.equal(detail.summary.net_profit, sum(trades.map(trade => trade.pnl)));
  assert.equal(detail.summary.net_profit, sum(detail.daily.map(day => day.pnl)));
  assert.equal(detail.summary.wins, trades.filter(trade => trade.pnl > 0).length);
  assert.equal(detail.summary.losses, trades.filter(trade => trade.pnl < 0).length);
  assert.equal(detail.equity.at(-1).value, sum([detail.equity[0].value, detail.summary.net_profit]));
  assert.equal(detail.equity[0].value, sum([25000, ...detail.trades.filter(trade => trade.date < '2026-05-01').map(trade => trade.pnl)]));
});

test('empty demo month has unchanged equity and a JSON-safe empty summary', () => {
  const before = getDemoDetail('2025-12');
  assert.equal(before.summary.total_trades, 0);
  assert.equal(before.equity[0].value, 25000);
  const after = getDemoDetail('2027-01');
  assert.equal(after.equity[0].value, after.profile.balance);
  assert.equal(after.summary.net_profit, 0);
  assert.doesNotThrow(() => JSON.stringify(after));
  assert.throws(() => getDemoDetail('2026-13'), /valid month/);
});

test('local D1 adapter binds queries and rolls back failed atomic batches', async () => {
  const database = new D1Database();
  try {
    await database.exec('CREATE TABLE test_rows (id INTEGER PRIMARY KEY, name TEXT UNIQUE)');
    const result = await database.prepare('INSERT INTO test_rows (name) VALUES (?)').bind('alpha').run();
    assert.equal(result.meta.changes, 1);
    assert.equal(await database.prepare('SELECT name FROM test_rows WHERE id = ?').bind(result.meta.last_row_id).first('name'), 'alpha');
    assert.equal((await database.prepare('SELECT * FROM test_rows').all()).results.length, 1);
    await assert.rejects(database.batch([
      database.prepare('INSERT INTO test_rows (name) VALUES (?)').bind('beta'),
      database.prepare('INSERT INTO test_rows (name) VALUES (?)').bind('alpha'),
    ]));
    assert.equal(await database.prepare('SELECT COUNT(*) AS count FROM test_rows').first('count'), 1);
  } finally { database.close(); }
});

test('local R2 image adapter persists bytes and metadata and keeps keys inside its directory', async () => {
  const directory = fileURLToPath(new URL(`../.local/r2-test-${crypto.randomUUID()}/`, import.meta.url));
  const key = '../outside/fake-image.png';
  const bucket = new FileR2Bucket(directory);
  try {
    await bucket.put(key, new Uint8Array([137, 80, 78, 71]), { httpMetadata: { contentType: 'image/png', cacheControl: 'private' } });
    const reopened = new FileR2Bucket(directory);
    const object = await reopened.get(key);
    assert.equal(object.size, 4);
    assert.deepEqual([...new Uint8Array(await object.arrayBuffer())], [137, 80, 78, 71]);
    const headers = new Headers(); object.writeHttpMetadata(headers);
    assert.equal(headers.get('content-type'), 'image/png');
    assert.equal(headers.get('cache-control'), 'private');
    assert.equal(path.dirname(bucket._paths(key).body), path.resolve(directory));
    assert.deepEqual([...new Uint8Array(await new Response(object.body).arrayBuffer())], [137, 80, 78, 71]);
    await reopened.delete([key]);
    assert.equal(await bucket.get(key), null);
  } finally { await bucket.delete(key); await rmdir(directory); }
});
