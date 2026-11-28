/** Local development adapter for the D1 interface. Never bundled for production. */
import { DatabaseSync } from 'node:sqlite';
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

const numeric = value => typeof value === 'bigint' ? Number(value) : value;
const params = values => values.map(value => value === undefined ? null : typeof value === 'boolean' ? Number(value) : value instanceof ArrayBuffer ? new Uint8Array(value) : value);

class D1PreparedStatement {
  constructor(database, sql, values = []) {
    this.database = database;
    this.sql = sql;
    this.values = values;
  }

  bind(...values) {
    return new D1PreparedStatement(this.database, this.sql, params(values));
  }

  _execute() {
    const started = performance.now();
    const statement = this.database.sqlite.prepare(this.sql);
    if (statement.columns().length) {
      return { results: statement.all(...this.values).map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, numeric(value)]))), success: true,
        meta: { changes: 0, last_row_id: 0, duration: performance.now() - started } };
    }
    const result = statement.run(...this.values);
    return { results: [], success: true,
      meta: { changes: numeric(result.changes), last_row_id: numeric(result.lastInsertRowid), duration: performance.now() - started } };
  }

  async first(column) {
    const row = this._execute().results[0];
    if (!row) return null;
    return column === undefined ? row : row[column] ?? null;
  }

  async all() { return this._execute(); }
  async run() { return this._execute(); }
  async raw({ columnNames = false } = {}) {
    const statement = this.database.sqlite.prepare(this.sql);
    const rows = statement.all(...this.values);
    const result = rows.map(row => Object.values(row).map(numeric));
    return columnNames ? [statement.columns().map(column => column.name), ...result] : result;
  }
}

export class D1Database {
  constructor(path = ':memory:') {
    this.sqlite = typeof path === 'string' ? new DatabaseSync(path) : path;
    this.sqlite.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  }

  prepare(sql) { return new D1PreparedStatement(this, sql); }

  async batch(statements) {
    this.sqlite.exec('BEGIN IMMEDIATE');
    try {
      const results = statements.map(statement => {
        if (!(statement instanceof D1PreparedStatement) || statement.database !== this) throw new TypeError('Batch statements must belong to this database');
        return statement._execute();
      });
      this.sqlite.exec('COMMIT');
      return results;
    } catch (error) {
      this.sqlite.exec('ROLLBACK');
      throw error;
    }
  }

  async exec(sql) {
    const started = performance.now();
    this.sqlite.exec(sql);
    return { count: sql.split(';').filter(statement => statement.trim()).length, duration: performance.now() - started };
  }

  close() { this.sqlite.close(); }
}

export default D1Database;

/** Filesystem-backed R2 subset for local image QA; never imported by a Worker. */
export class FileR2Bucket {
  constructor(directory) { this.directory = path.resolve(directory); }

  _paths(key) {
    if (typeof key !== 'string' || !key || key.length > 1024) throw new TypeError('Choose a valid object key');
    // Keys never become path components. Even "../" is just an object key.
    const hash = createHash('sha256').update(key).digest('hex');
    return { body: path.join(this.directory, `${hash}.bin`), metadata: path.join(this.directory, `${hash}.json`) };
  }

  async put(key, value, options = {}) {
    const files = this._paths(key);
    const buffer = value instanceof ArrayBuffer ? Buffer.from(value)
      : ArrayBuffer.isView(value) ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
        : typeof value === 'string' ? Buffer.from(value)
          : Buffer.from(await new Response(value).arrayBuffer());
    const metadata = { key, size: buffer.length, uploaded: new Date().toISOString(),
      etag: createHash('sha256').update(buffer).digest('hex'), httpMetadata: options.httpMetadata || {} };
    await mkdir(this.directory, { recursive: true });
    await writeFile(files.body, buffer);
    await writeFile(files.metadata, JSON.stringify(metadata));
    return { ...metadata, uploaded: new Date(metadata.uploaded), httpEtag: `"${metadata.etag}"` };
  }

  async get(key) {
    const files = this._paths(key);
    let buffer, metadata;
    try { [buffer, metadata] = await Promise.all([readFile(files.body), readFile(files.metadata, 'utf8').then(JSON.parse)]); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    const arrayBuffer = async () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    const httpNames = { contentType: 'content-type', contentLanguage: 'content-language',
      contentDisposition: 'content-disposition', contentEncoding: 'content-encoding', cacheControl: 'cache-control' };
    return { ...metadata, uploaded: new Date(metadata.uploaded), httpEtag: `"${metadata.etag}"`,
      body: new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(buffer)); controller.close(); } }),
      arrayBuffer, text: async () => buffer.toString('utf8'),
      writeHttpMetadata(headers) {
        for (const [name, value] of Object.entries(metadata.httpMetadata)) if (httpNames[name]) headers.set(httpNames[name], String(value));
      },
    };
  }

  async delete(keys) {
    for (const key of Array.isArray(keys) ? keys : [keys]) {
      for (const file of Object.values(this._paths(key))) {
        try { await unlink(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    }
  }
}
