/** Optional Node 24+ `node:sqlite` durable state backend; file storage remains the default. */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

export const SQLITE_STATE_BACKEND = 'sqlite';
export const SQLITE_BACKEND_SCHEMA = 'wings-state-backend/v1';
export const SQLITE_SCHEMA_VERSION = 1;
export const SQLITE_MIN_NODE_MAJOR = 24;

const require = createRequire(import.meta.url);
let loadedModule = null;

function nodeMajor() {
  const raw = String(process.versions?.node ?? '').split('.')[0];
  const major = Number(raw);
  return Number.isInteger(major) ? major : 0;
}

/** Report whether the runtime can load node:sqlite for this build. */
export function sqliteAvailability() {
  const major = nodeMajor();
  if (major < SQLITE_MIN_NODE_MAJOR) {
    return { available: false, node: process.version, reason: `node:sqlite state backend requires Node ${SQLITE_MIN_NODE_MAJOR}+ (running ${process.version})` };
  }
  try {
    if (!loadedModule) loadedModule = require('node:sqlite');
    if (typeof loadedModule.DatabaseSync !== 'function') {
      return { available: false, node: process.version, reason: 'node:sqlite does not expose DatabaseSync' };
    }
    return { available: true, node: process.version, reason: null };
  } catch (error) {
    return { available: false, node: process.version, reason: `node:sqlite is unavailable: ${error?.message ?? error}` };
  }
}

export function sqliteDatabasePath(root) {
  return path.join(path.resolve(root), 'store', 'v2', 'state', 'sqlite', 'state.db');
}

function requireSqlite() {
  const availability = sqliteAvailability();
  if (!availability.available) {
    throw Object.assign(new Error(availability.reason), { code: 'SQLITE_UNAVAILABLE' });
  }
  return loadedModule;
}

function normalizePath(rel) {
  const raw = String(rel ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = raw.split('/');
  if (!raw || raw.includes('\0') || parts.some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`state path is invalid: ${rel}`);
  }
  return parts.join('/');
}

function splitLines(text) {
  const source = String(text ?? '');
  if (!source) return [];
  const parts = source.split('\n');
  if (parts.length && parts[parts.length - 1] === '') parts.pop();
  return parts;
}

/** Open or create the SQLite backing store for one data root. */
export function createSqliteStateBackend(root) {
  const sqlite = requireSqlite();
  const file = sqliteDatabasePath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new sqlite.DatabaseSync(file);
  try { fs.chmodSync(file, 0o600); } catch { /* mode is best effort */ }
  try {
    return initializeBackend(db, file);
  } catch (error) {
    // No backend reached the caller, so it cannot release this connection.
    try { db.close(); } catch { /* preserve the initialization error */ }
    throw error;
  }
}

function initializeBackend(db, file) {
  db.exec([
    'PRAGMA busy_timeout = 10000',
    'PRAGMA journal_mode = WAL',
    'PRAGMA synchronous = NORMAL',
    'CREATE TABLE IF NOT EXISTS state_entries (path TEXT PRIMARY KEY, content BLOB NOT NULL, updated_at TEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS state_log_meta (path TEXT PRIMARY KEY, next_seq INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS state_log_lines (path TEXT NOT NULL, seq INTEGER NOT NULL, line TEXT NOT NULL, PRIMARY KEY (path, seq))',
  ].join('; '));
  const selectEntry = db.prepare('SELECT content FROM state_entries WHERE path = ?');
  const tailBytes = 64 * 1024;
  const selectTail = db.prepare('SELECT length(content) AS size, substr(content, ?) AS tail FROM state_entries WHERE path = ?');
  const reverseLines = db.prepare('SELECT line FROM state_log_lines WHERE path = ? ORDER BY seq DESC');
  const selectLines = db.prepare('SELECT line FROM state_log_lines WHERE path = ? ORDER BY seq');
  const selectNext = db.prepare('SELECT next_seq FROM state_log_meta WHERE path = ?');
  const insertEntry = db.prepare('INSERT INTO state_entries(path, content, updated_at) VALUES(?, ?, ?) ON CONFLICT(path) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at');
  const deleteEntry = db.prepare('DELETE FROM state_entries WHERE path = ?');
  const deleteLines = db.prepare('DELETE FROM state_log_lines WHERE path = ?');
  const deleteMeta = db.prepare('DELETE FROM state_log_meta WHERE path = ?');
  const insertLine = db.prepare('INSERT INTO state_log_lines(path, seq, line) VALUES(?, ?, ?)');
  const upsertNext = db.prepare('INSERT INTO state_log_meta(path, next_seq) VALUES(?, ?) ON CONFLICT(path) DO UPDATE SET next_seq = excluded.next_seq');
  const allEntries = db.prepare('SELECT path FROM state_entries');
  const allLines = db.prepare('SELECT DISTINCT path FROM state_log_lines');
  const nowIso = () => new Date().toISOString();

  const transaction = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw error;
    }
  };

  const read = (rel) => {
    const key = normalizePath(rel);
    const entry = selectEntry.get(key);
    if (entry) return Buffer.from(entry.content);
    const rows = selectLines.all(key);
    if (!rows.length) return null;
    return Buffer.from(`${rows.map((row) => row.line).join('\n')}\n`, 'utf8');
  };

  const lastLine = (rel) => {
    const key = normalizePath(rel);
    const entry = selectTail.get(-tailBytes, key);
    if (entry) {
      let text = Buffer.from(entry.tail ?? '').toString('utf8').trimEnd();
      let newline = text.lastIndexOf('\n');
      // The slice may start inside a UTF-8 character, a long row or trailing blanks.
      if (newline < 0 && entry.size > tailBytes) {
        text = Buffer.from(selectEntry.get(key)?.content ?? '').toString('utf8').trimEnd();
        newline = text.lastIndexOf('\n');
      }
      return text.slice(newline + 1).trim() || null;
    }
    return tailLines(key, 1)[0] ?? null;
  };

  function* reverseLogLines(rel) {
    for (const row of reverseLines.iterate(normalizePath(rel))) yield row.line;
  }

  // Appends convert imported entries to indexed rows. Until then an empty
  // result tells the event bus to use its full replay path.
  const tailLines = (rel, limit) => {
    const lines = [];
    for (const raw of reverseLogLines(rel)) {
      const line = raw.trim();
      if (line && lines.push(line) === limit) break;
    }
    return lines.reverse();
  };

  const write = (rel, data) => {
    const key = normalizePath(rel);
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data ?? '');
    transaction(() => {
      deleteLines.run(key);
      deleteMeta.run(key);
      insertEntry.run(key, buffer, nowIso());
    });
  };

  const append = (rel, text) => {
    const key = normalizePath(rel);
    const payload = String(text ?? '');
    transaction(() => {
      let nextSeq = 1;
      const meta = selectNext.get(key);
      if (meta) nextSeq = Number(meta.next_seq) || 1;
      const existing = selectEntry.get(key);
      if (existing) {
        const lines = splitLines(Buffer.from(existing.content).toString('utf8'));
        for (const line of lines) {
          insertLine.run(key, nextSeq, line);
          nextSeq += 1;
        }
        deleteEntry.run(key);
      }
      for (const line of splitLines(payload)) {
        insertLine.run(key, nextSeq, line);
        nextSeq += 1;
      }
      upsertNext.run(key, nextSeq);
    });
  };

  const remove = (rel) => {
    const key = normalizePath(rel);
    transaction(() => {
      deleteEntry.run(key);
      deleteLines.run(key);
      deleteMeta.run(key);
      const prefix = `${key}/`;
      for (const row of [...allEntries.all(), ...allLines.all()]) {
        if (!row.path.startsWith(prefix)) continue;
        deleteEntry.run(row.path);
        deleteLines.run(row.path);
        deleteMeta.run(row.path);
      }
    });
  };

  const has = (rel) => {
    const key = normalizePath(rel);
    if (selectEntry.get(key)) return true;
    return selectLines.all(key).length > 0;
  };

  const list = (rel = '') => {
    const prefix = rel ? `${normalizePath(rel)}/` : '';
    const paths = new Set();
    for (const row of [...allEntries.all(), ...allLines.all()]) {
      if (prefix && !row.path.startsWith(prefix)) continue;
      paths.add(prefix ? row.path.slice(prefix.length) : row.path);
    }
    return [...paths].sort();
  };

  const stats = () => {
    const entries = db.prepare('SELECT count(*) AS n FROM state_entries').get()?.n ?? 0;
    const logLines = db.prepare('SELECT count(*) AS n FROM state_log_lines').get()?.n ?? 0;
    return { entries: Number(entries), logLines: Number(logLines) };
  };

  return {
    backend: SQLITE_STATE_BACKEND,
    schema: SQLITE_BACKEND_SCHEMA,
    version: SQLITE_SCHEMA_VERSION,
    file,
    read,
    lastLine,
    tailLines,
    reverseLogLines,
    write,
    append,
    remove,
    has,
    list,
    stats,
    close() { try { db.close(); } catch { /* already closed */ } },
  };
}
