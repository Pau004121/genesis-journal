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

const server = http.createServer(async (incoming, outgoing) => {
  try {
    const url = new URL(incoming.url, `http://127.0.0.1:${port}`);
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
      // Preview uses the same password-session cookies as production.
      // Platform identity headers never authenticate journal users.
      if (/^(?:oai-|x-oai-|x-openai-)/i.test(name) || value === undefined || name.toLowerCase() === 'host') continue;
      headers.set(name, Array.isArray(value) ? value.join(', ') : value);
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
    const response = await worker.fetch(request, { DB: database, BUCKET: bucket, PUBLIC_ORIGIN: process.env.PUBLIC_ORIGIN }, { waitUntil(promise) { promise.catch(error => console.error('Background task:', error)); } });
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
  console.log('Create a username/password account to test saved journals. Local records stay under .local/.');
});
function stop() { server.close(() => { database.close(); process.exit(0); }); }
process.once('SIGINT', stop); process.once('SIGTERM', stop);
