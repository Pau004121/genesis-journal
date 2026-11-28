/** Local-only preview. Production Workers do not import this module. */
import http from 'node:http';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { D1Database, FileR2Bucket } from './sqlite-d1.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const port = Number(process.env.PORT || process.argv.find(value => /^--port=/.test(value))?.split('=')[1] || 8878);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Choose a valid local port');
await mkdir(path.join(ROOT, '.local'), { recursive: true });
const database = new D1Database(path.join(ROOT, '.local', 'dev.db'));
const bucket = new FileR2Bucket(path.join(ROOT, '.local', 'dev-images'));

// Migrations are applied only to the disposable local preview database.
await database.exec('CREATE TABLE IF NOT EXISTS _local_migrations (name TEXT PRIMARY KEY)');
const migrationDirectories = [path.join(ROOT, 'migrations'), path.join(ROOT, 'drizzle')];
for (const directory of migrationDirectories) {
  let files;
  try { files = (await readdir(directory)).filter(file => file.endsWith('.sql')).sort(); }
  catch (error) { if (error.code === 'ENOENT') continue; throw error; }
  for (const filename of files) {
    const name = `${path.basename(directory)}/${filename}`;
    if (await database.prepare('SELECT name FROM _local_migrations WHERE name = ?').bind(name).first()) continue;
    const sql = await readFile(path.join(directory, filename), 'utf8');
    database.sqlite.exec('BEGIN IMMEDIATE');
    try {
      database.sqlite.exec(sql);
      database.sqlite.prepare('INSERT INTO _local_migrations (name) VALUES (?)').run(name);
      database.sqlite.exec('COMMIT');
    } catch (error) { database.sqlite.exec('ROLLBACK'); throw error; }
  }
}

const { default: worker } = await import(pathToFileURL(path.join(ROOT, 'dist', 'server', 'index.js')).href);
const actors = Object.freeze({
  alice: { id: 'local-alice', name: 'Alice Demo', email: 'alice@example.test' },
  bob: { id: 'local-bob', name: 'Bob Demo', email: 'bob@example.test' },
});

const server = http.createServer(async (incoming, outgoing) => {
  try {
    const url = new URL(incoming.url, `http://127.0.0.1:${port}`);
    if (url.pathname === '/__dev/login') {
      const actor = url.searchParams.get('actor');
      if (!Object.hasOwn(actors, actor)) { outgoing.writeHead(400, { 'content-type': 'text/plain' }); outgoing.end('Choose the local test actor alice or bob'); return; }
      outgoing.writeHead(303, { location: '/', 'set-cookie': `genesis_dev_actor=${actor}; Path=/; HttpOnly; SameSite=Strict`, 'cache-control': 'no-store' });
      outgoing.end(); return;
    }
    if (url.pathname === '/__dev/logout') {
      outgoing.writeHead(303, { location: '/', 'set-cookie': 'genesis_dev_actor=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0', 'cache-control': 'no-store' });
      outgoing.end(); return;
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
      // Never trust forwarded identity headers from a browser. The allowlisted
      // local development cookie is the sole source of preview identities.
      if (/^(?:oai-|x-oai-|x-openai-)/i.test(name) || value === undefined || name.toLowerCase() === 'host') continue;
      headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    }
    const actorKey = incoming.headers.cookie?.split(';').map(item => item.trim()).find(item => item.startsWith('genesis_dev_actor='))?.slice('genesis_dev_actor='.length);
    const actor = Object.hasOwn(actors, actorKey) ? actors[actorKey] : null;
    if (actor) {
      headers.set('oai-authenticated-user-id', actor.id);
    }
    const chunks = []; let bytes = 0;
    for await (const chunk of incoming) {
      bytes += chunk.length;
      if (bytes > 12 * 1024 * 1024) { outgoing.writeHead(413); outgoing.end('Request body too large'); return; }
      chunks.push(chunk);
    }
    const init = { method: incoming.method, headers };
    if (!['GET', 'HEAD'].includes(incoming.method)) init.body = Buffer.concat(chunks);
    const request = new Request(url, init);
    const response = await worker.fetch(request, { DB: database, BUCKET: bucket }, { waitUntil(promise) { promise.catch(error => console.error('Background task:', error)); } });
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error(error);
    if (!outgoing.headersSent) outgoing.writeHead(500, { 'content-type': 'application/json' });
    outgoing.end(JSON.stringify({ error: 'Local preview request failed' }));
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`Genesis local preview: http://127.0.0.1:${port}`);
  console.log('Anonymous by default. Test accounts: /__dev/login?actor=alice or actor=bob; /__dev/logout.');
});
function stop() { server.close(() => { database.close(); process.exit(0); }); }
process.once('SIGINT', stop); process.once('SIGTERM', stop);
