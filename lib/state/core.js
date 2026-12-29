/** Durable state-plane primitives layered on the Store v2 data root. */
import fs from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { pidAlive, sleepSync } from '../process-util.js';
import { storeV2Root, ensureStore } from '../store-v2.js';
import {
  createSqliteStateBackend,
  SQLITE_BACKEND_SCHEMA,
  SQLITE_STATE_BACKEND,
  sqliteAvailability,
  sqliteDatabasePath,
} from './sqlite.js';

export const STATE_SCHEMA = 'wings-state/v2';
export const STATE_VERSION = 2;
export const STATE_MANIFEST_PATH = 'manifest.json';
export const STATE_DIRS = Object.freeze(['events', 'instances', 'jobs', 'limits', 'locks', 'metrics']);
export const STATE_LOCK_TIMEOUT_MS = 8000;
export const STATE_LOCK_STALE_MS = 5 * 60 * 1000;

const activeLocks = new Map();
const backendModes = new Map();
const sqliteBackends = new Map();
const backendCacheKey = (root) => path.resolve(stateRoot(root));
const backendMarkerPath = (root) => path.join(stateRoot(root), 'backend.json');
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function fsyncDir(dir) {
  let fd = null;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch { /* directory fsync is not supported everywhere */ } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* best effort */ } }
  }
}

export function stateRoot(root) {
  return path.join(storeV2Root(root), 'state');
}

export function stateRelPath(rel) {
  const raw = String(rel ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = raw.split('/');
  if (!raw || raw.includes('\0') || parts.some((part) => !part || part === '.' || part === '..')) throw new Error(`state path is invalid: ${rel}`);
  return parts.join('/');
}

/** Root-level config JSON files that may embed absolute paths. */
export function isRootConfigJson(rel) {
  if (rel.includes('/')) return false;
  if (!rel.endsWith('.json')) return false;
  if (rel === 'runs-index.json' || rel === 'profiles-index.json') return false;
  if (rel.endsWith('-lock.json')) return false;
  if (/^wings-pre-.*\.json$/.test(rel)) return false;
  return true;
}

/** Swap the staged state dir into place, returning rollback/finalize hooks. */
export async function replaceStateDir(root, staging) {
  const dir = stateRoot(root);
  const previous = path.join(path.dirname(dir), `.state-previous-${process.pid}-${randomBytes(4).toString('hex')}`);
  let hadPrevious = false;
  try {
    await fsPromises.rename(dir, previous);
    hadPrevious = true;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  let installed = false;
  try {
    if (staging) {
      await fsPromises.rename(staging, dir);
      installed = true;
    }
  } catch (error) {
    if (hadPrevious) await fsPromises.rename(previous, dir).catch(() => {});
    throw error;
  }
  return {
    async rollback() {
      if (installed) await fsPromises.rm(dir, { recursive: true, force: true }).catch(() => {});
      if (hadPrevious) await fsPromises.rename(previous, dir).catch(() => {});
    },
    async finalize() {
      if (hadPrevious) await fsPromises.rm(previous, { recursive: true, force: true }).catch(() => {});
    },
  };
}

export function statePath(root, rel) {
  return path.join(stateRoot(root), ...stateRelPath(rel).split('/'));
}

function readBackendMarker(root) {
  let text;
  try {
    text = fs.readFileSync(backendMarkerPath(root), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw error;
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch {
    throw Object.assign(new Error(`state backend marker is invalid JSON: ${backendMarkerPath(root)}`), { code: 'STATE_BACKEND_INVALID' });
  }
  if (!isObject(parsed) || ![SQLITE_STATE_BACKEND, 'file'].includes(parsed.backend)) {
    throw Object.assign(new Error('state backend marker must name file or sqlite'), { code: 'STATE_BACKEND_INVALID' });
  }
  return parsed;
}

function stateBackendName(root) {
  const key = backendCacheKey(root);
  const cached = backendModes.get(key);
  if (cached) return cached;
  const marker = readBackendMarker(root);
  const name = marker?.backend === SQLITE_STATE_BACKEND ? SQLITE_STATE_BACKEND : 'file';
  backendModes.set(key, name);
  return name;
}

function sqliteBackendFor(root, create = false) {
  const key = backendCacheKey(root);
  let backend = sqliteBackends.get(key);
  if (!backend) {
    // A persisted SQLite selection must never silently start a new database.
    if (!create) {
      const db = fs.statSync(sqliteDatabasePath(root), { throwIfNoEntry: false });
      if (!db?.isFile() || db.size === 0) {
        throw Object.assign(new Error('Selected SQLite state database is missing or empty'), { code: 'STATE_DATABASE_INVALID' });
      }
    }
    backend = createSqliteStateBackend(root);
    sqliteBackends.set(key, backend);
  }
  return backend;
}

function writeBackendMarker(root, backend) {
  const file = backendMarkerPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify({ schema: SQLITE_BACKEND_SCHEMA, backend, updatedAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw error;
  }
}

/** Select the durable state backend for a root; defaults to the Node 20-compatible file backend. */
export function setStateBackend(root, backend = 'file') {
  const name = String(backend ?? 'file').trim().toLowerCase();
  if (![SQLITE_STATE_BACKEND, 'file'].includes(name)) {
    throw Object.assign(new Error('state backend must be file or sqlite'), { code: 'STATE_BACKEND_INVALID' });
  }
  const key = backendCacheKey(root);
  if (name === SQLITE_STATE_BACKEND) {
    const availability = sqliteAvailability();
    if (!availability.available) throw Object.assign(new Error(availability.reason), { code: 'SQLITE_UNAVAILABLE' });
    sqliteBackendFor(root, stateBackendName(root) !== SQLITE_STATE_BACKEND);
    writeBackendMarker(root, name);
  } else {
    const existing = sqliteBackends.get(key);
    if (existing) {
      existing.close();
      sqliteBackends.delete(key);
    }
    fs.rmSync(backendMarkerPath(root), { force: true });
  }
  backendModes.set(key, name);
  return stateBackendInfo(root);
}

/** Close cached SQLite handles and rediscover the marker on next access. */
export function resetStateBackend(root) {
  const key = backendCacheKey(root);
  const backend = sqliteBackends.get(key);
  if (backend) {
    backend.close();
    sqliteBackends.delete(key);
  }
  backendModes.delete(key);
}

export function stateBackendInfo(root) {
  const backend = stateBackendName(root);
  if (backend !== SQLITE_STATE_BACKEND) {
    return {
      schema: SQLITE_BACKEND_SCHEMA,
      backend,
      available: true,
      node: process.version,
      database: null,
      reason: null,
    };
  }
  const availability = sqliteAvailability();
  return {
    schema: SQLITE_BACKEND_SCHEMA,
    backend,
    available: availability.available,
    node: process.version,
    database: sqliteDatabasePath(root),
    reason: availability.reason,
  };
}

/** True when a logical state entry exists in the active backend. */
export function stateEntryExistsSync(root, rel) {
  const relPath = stateRelPath(rel);
  if (stateBackendName(root) === SQLITE_STATE_BACKEND) return sqliteBackendFor(root).has(relPath);
  return fs.existsSync(statePath(root, relPath));
}

export function ensureStateDir(root, rel = '') {
  const dir = rel ? path.dirname(statePath(root, rel)) : stateRoot(root);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function lockName(name) {
  const safe = String(name ?? 'state').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
  return safe || 'state';
}

function lockKey(root, name) {
  return `${path.resolve(stateRoot(root))}\0${lockName(name)}`;
}

function releaseLockFile(lockFile, token) {
  // Retry a transient I/O failure only after checking ownership again.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const meta = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      if (meta?.token !== token) return;
      fs.rmSync(lockFile, { force: true });
      return;
    } catch (error) {
      if (error?.code === 'ENOENT') return;
    }
  }
}

/**
 * Synchronous cross-process mutex under <root>/store/v2/state/locks.
 * Locks are reentrant within the same process and lock name. Stale locks are
 * taken over when their owner pid is dead, or when the owner pid is unknown
 * and the lock is older than staleMs.
 */
export function withStateLockSync(root, name, fn, { timeoutMs = STATE_LOCK_TIMEOUT_MS, staleMs = STATE_LOCK_STALE_MS } = {}) {
  const key = lockKey(root, name);
  const held = activeLocks.get(key);
  if (held) {
    activeLocks.set(key, held + 1);
    try { return fn(); } finally {
      const depth = activeLocks.get(key) ?? 1;
      if (depth <= 1) activeLocks.delete(key); else activeLocks.set(key, depth - 1);
    }
  }
  const locksDir = path.join(stateRoot(root), 'locks');
  fs.mkdirSync(locksDir, { recursive: true, mode: 0o700 });
  const lockFile = path.join(locksDir, `${lockName(name)}.lock`);
  const token = randomBytes(8).toString('hex');
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  for (;;) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      try {
        const metadata = Buffer.from(JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }));
        for (let offset = 0; offset < metadata.length;) {
          const count = fs.writeSync(fd, metadata, offset, metadata.length - offset);
          if (!count) throw new Error('State lock write made no progress');
          offset += count;
        }
        try { fs.fsyncSync(fd); } catch { /* best effort */ }
      } catch (error) {
        // A partial record may have no token. Check the open file before unlinking.
        try {
          const created = fs.fstatSync(fd, { bigint: true });
          const current = fs.lstatSync(lockFile, { bigint: true });
          if (created.ino && created.ino === current.ino && created.dev === current.dev) {
            fs.unlinkSync(lockFile);
          }
        } catch { /* preserve the write error when cleanup is unavailable */ }
        throw error;
      } finally { fs.closeSync(fd); }
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        const raw = fs.readFileSync(lockFile, 'utf8');
        let pid = null;
        try {
          const meta = JSON.parse(raw);
          pid = Number.isInteger(meta?.pid) ? meta.pid : null;
        } catch { /* empty or partial lock */ }
        const stat = fs.statSync(lockFile);
        stale = pid !== null ? !pidAlive(pid) : Date.now() - stat.mtimeMs > staleMs;
      } catch (statError) {
        if (statError?.code !== 'ENOENT') throw statError;
      }
      if (stale) {
        const trash = `${lockFile}.stale.${process.pid}.${randomBytes(3).toString('hex')}`;
        try {
          fs.renameSync(lockFile, trash);
          fs.rmSync(trash, { force: true });
          continue;
        } catch { /* A failed takeover shares the same deadline as a live lock. */ }
      }
      if (Date.now() > deadline) throw Object.assign(new Error(`state lock is busy: ${name}`), { code: 'STATE_LOCKED' });
      sleepSync(5);
    }
  }
  activeLocks.set(key, 1);
  try { return fn(); } finally {
    activeLocks.delete(key);
    releaseLockFile(lockFile, token);
  }
}

export function writeStateBufferSync(root, rel, data, { mode = 0o600 } = {}) {
  const relPath = stateRelPath(rel);
  if (stateBackendName(root) === SQLITE_STATE_BACKEND) {
    sqliteBackendFor(root).write(relPath, data);
    return statePath(root, relPath);
  }
  const file = statePath(root, relPath);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    fs.writeFileSync(fd, data);
    try { fs.fsyncSync(fd); } catch { /* best effort */ }
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
    fsyncDir(dir);
  } catch (error) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* best effort */ } }
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw error;
  }
  return file;
}

/** Initialize the durable state manifest and standard directories (idempotent). */
export function ensureStateManifestSync(root) {
  for (const dir of STATE_DIRS) fs.mkdirSync(path.join(stateRoot(root), dir), { recursive: true, mode: 0o700 });
  return withStateLockSync(root, 'state-manifest', () => {
    const existing = readStateJsonSync(root, STATE_MANIFEST_PATH, null);
    const sameDirs = existing && Array.isArray(existing.dirs) && existing.dirs.length === STATE_DIRS.length && STATE_DIRS.every((dir, index) => existing.dirs[index] === dir);
    if (existing && existing.schema === STATE_SCHEMA && existing.version === STATE_VERSION && existing.root === stateRoot(root) && sameDirs) return existing;
    const now = new Date().toISOString();
    const manifest = { schema: STATE_SCHEMA, version: STATE_VERSION, root: stateRoot(root), dirs: [...STATE_DIRS], createdAt: typeof existing?.createdAt === 'string' ? existing.createdAt : now, updatedAt: now };
    writeStateJsonSync(root, STATE_MANIFEST_PATH, manifest);
    return manifest;
  });
}

export function writeStateJsonSync(root, rel, value) {
  return writeStateBufferSync(root, rel, `${JSON.stringify(value, null, 2)}\n`);
}

export function readStateBufferSync(root, rel) {
  const relPath = stateRelPath(rel);
  if (stateBackendName(root) === SQLITE_STATE_BACKEND) return sqliteBackendFor(root).read(relPath);
  try { return fs.readFileSync(statePath(root, relPath)); } catch (error) { if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null; throw error; }
}

export function readStateTextSync(root, rel) {
  const data = readStateBufferSync(root, rel);
  return data === null ? null : data.toString('utf8');
}

/** Read only the last non-empty line of a durable state file without loading the whole log. */
export function readStateLastLineSync(root, rel) {
  const relPath = stateRelPath(rel);
  if (stateBackendName(root) === SQLITE_STATE_BACKEND) return sqliteBackendFor(root).lastLine(relPath);
  return readFileTailLines(root, relPath, 1)[0] ?? null;
}

/** Iterate indexed SQLite rows newest first. Imported blobs have no indexed rows. */
export function* reverseIndexedStateLines(root, rel) {
  if (stateBackendName(root) === SQLITE_STATE_BACKEND) {
    yield* sqliteBackendFor(root).reverseLogLines(stateRelPath(rel));
  }
}

/** Read recent non-empty log rows in publication order. */
export function readStateTailLinesSync(root, rel, limit) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Expected a positive line count');
  const relPath = stateRelPath(rel);
  if (stateBackendName(root) === SQLITE_STATE_BACKEND) return sqliteBackendFor(root).tailLines(relPath, limit);
  return readFileTailLines(root, relPath, limit);
}

function readFileTailLines(root, relPath, limit) {
  const file = statePath(root, relPath);
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const lines = [];
    const chunkSize = 64 * 1024;
    let end = size;
    // Keep byte fragments until a whole line is available, even across UTF-8 boundaries.
    const fragments = [];
    while (end > 0) {
      const start = Math.max(0, end - chunkSize);
      const buffer = Buffer.alloc(end - start);
      for (let offset = 0; offset < buffer.length;) {
        const count = fs.readSync(fd, buffer, offset, buffer.length - offset, start + offset);
        if (!count) throw new Error('Unexpected end of state log');
        offset += count;
      }
      let right = buffer.length;
      while (right > 0) {
        const newline = buffer.lastIndexOf(0x0a, right - 1);
        fragments.push(buffer.subarray(newline + 1, right));
        if (newline < 0 && start > 0) break;
        const line = Buffer.concat(fragments.reverse()).toString('utf8').trim();
        if (line && lines.push(line) === limit) return lines.reverse();
        fragments.length = 0;
        right = newline;
      }
      end = start;
    }
    if (fragments.length) {
      const first = Buffer.concat(fragments.reverse()).toString('utf8').trim();
      if (first) lines.push(first);
    }
    return lines.reverse();
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
    throw error;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* best effort */ } }
  }
}

/** Read JSON with an explicit status so callers can distinguish corrupt data from absence. */
export function readStateJsonResultSync(root, rel) {
  const text = readStateTextSync(root, rel);
  if (text === null) return { status: 'missing', value: null, error: null };
  try {
    return { status: 'ok', value: JSON.parse(text), error: null };
  } catch (error) {
    return { status: 'corrupt', value: null, error };
  }
}

export function readStateJsonSync(root, rel, fallback = null) {
  const result = readStateJsonResultSync(root, rel);
  return result.status === 'ok' ? result.value : fallback;
}

export function updateStateJsonSync(root, rel, updater, { lock = rel } = {}) {
  return withStateLockSync(root, lock, () => {
    const current = readStateJsonSync(root, rel, null);
    const next = updater(current);
    if (next === undefined) return current;
    writeStateJsonSync(root, rel, next);
    return next;
  });
}

export function appendStateLineSync(root, rel, line, { lock = rel } = {}) {
  const text = typeof line === 'string' ? line : JSON.stringify(line);
  const relPath = stateRelPath(rel);
  return withStateLockSync(root, lock, () => {
    if (stateBackendName(root) === SQLITE_STATE_BACKEND) {
      sqliteBackendFor(root).append(relPath, text);
      return statePath(root, relPath);
    }
    const file = statePath(root, relPath);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const payload = text.endsWith('\n') ? text : `${text}\n`;
    let fd = null;
    try {
      const { O_RDWR, O_CREAT, O_APPEND, O_NOFOLLOW } = fs.constants;
      const flags = O_RDWR | O_CREAT | O_APPEND | (O_NOFOLLOW ?? 0);
      if (!O_NOFOLLOW && fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error('Cannot secure a linked or replaced state log');
      }
      fd = fs.openSync(file, flags, 0o600);
      const stat = fs.fstatSync(fd);
      const current = fs.lstatSync(file);
      // A private mode does not establish that this is the intended log.
      if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino || stat.nlink !== 1) {
        throw new Error('Cannot secure a linked or replaced state log');
      }
      const { size } = stat;
      if (process.platform !== 'win32' && (stat.mode & 0o077)) {
        fs.fchmodSync(fd, stat.mode & 0o600);
      }
      let prefix = '';
      if (size > 0) {
        const last = Buffer.alloc(1);
        fs.readSync(fd, last, 0, 1, size - 1);
        if (last[0] !== 0x0a) prefix = '\n';
      }
      const bytes = Buffer.from(prefix + payload);
      let offset = 0;
      try {
        while (offset < bytes.length) {
          const count = fs.writeSync(fd, bytes, offset, bytes.length - offset);
          if (!count) throw new Error('State log write made no progress');
          offset += count;
        }
      } catch (error) {
        // Roll back only our partial append while the state lock is held.
        if (offset && fs.fstatSync(fd).size === size + offset) fs.ftruncateSync(fd, size);
        throw error;
      }
      try { fs.fsyncSync(fd); } catch { /* best effort */ }
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* best effort */ } }
    }
    return file;
  });
}

export function removeStatePathSync(root, rel, { lock = null } = {}) {
  const relPath = stateRelPath(rel);
  const remove = () => {
    if (stateBackendName(root) === SQLITE_STATE_BACKEND) {
      sqliteBackendFor(root).remove(relPath);
      return;
    }
    fs.rmSync(statePath(root, relPath), { recursive: true, force: true });
  };
  return lock ? withStateLockSync(root, lock, remove) : remove();
}

export function listStateFilesSync(root, rel = '') {
  if (stateBackendName(root) === SQLITE_STATE_BACKEND) return sqliteBackendFor(root).list(rel);
  const base = rel ? statePath(root, rel) : stateRoot(root);
  const out = [];
  const walk = (dir, prefix) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      // A missing starting directory is empty. A discovered child disappearing is not.
      if (dir === base && error?.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.name === 'locks' || entry.name === 'sqlite' || entry.name === 'backend.json' || entry.name.endsWith('.tmp')) continue;
      const next = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), next);
      else if (entry.isFile()) out.push(next);
    }
  };
  walk(base, '');
  return out.sort();
}

export function stateInfo(root) {
  return { schema: STATE_SCHEMA, version: STATE_VERSION, root: stateRoot(root), durable: true };
}

export function readStateManifest(root) {
  return readStateJsonSync(root, STATE_MANIFEST_PATH, null);
}

export async function initState(root) {
  await ensureStore(root);
  for (const dir of STATE_DIRS) {
    fs.mkdirSync(path.join(stateRoot(root), dir), { recursive: true, mode: 0o700 });
  }
  withStateLockSync(root, 'state-manifest', () => {
    const current = readStateJsonSync(root, STATE_MANIFEST_PATH, null);
    const existing = isObject(current) ? current : null;
    const sameDirs = existing && Array.isArray(existing.dirs)
      && existing.dirs.length === STATE_DIRS.length
      && STATE_DIRS.every((dir, index) => existing.dirs[index] === dir);
    if (existing && existing.schema === STATE_SCHEMA && existing.version === STATE_VERSION
      && existing.root === stateRoot(root) && sameDirs && typeof existing.createdAt === 'string') {
      return existing;
    }
    const now = new Date().toISOString();
    const manifest = {
      schema: STATE_SCHEMA,
      version: STATE_VERSION,
      root: stateRoot(root),
      dirs: [...STATE_DIRS],
      createdAt: typeof existing?.createdAt === 'string' ? existing.createdAt : now,
      updatedAt: now,
    };
    writeStateJsonSync(root, STATE_MANIFEST_PATH, manifest);
    return manifest;
  });
  return stateInfo(root);
}

/** Verify the durable state manifest and JSON/JSONL readability without mutating state. */
export function verifyState(root) {
  const directory = stateRoot(root);
  const problems = [];
  if (!fs.existsSync(directory)) {
    return { ok: true, present: false, root: directory, schema: STATE_SCHEMA, version: STATE_VERSION, files: 0, manifest: null, problems };
  }
  const manifestResult = readStateJsonResultSync(root, STATE_MANIFEST_PATH);
  let manifest = null;
  if (manifestResult.status === 'missing') problems.push('state manifest is missing');
  else if (manifestResult.status === 'corrupt') problems.push('state manifest is invalid JSON');
  else if (!isObject(manifestResult.value) || manifestResult.value.schema !== STATE_SCHEMA || manifestResult.value.version !== STATE_VERSION) {
    problems.push(`state manifest schema must be ${STATE_SCHEMA} (version ${STATE_VERSION})`);
  } else manifest = manifestResult.value;
  const files = listStateFilesSync(root);
  for (const rel of files) {
    if (rel === STATE_MANIFEST_PATH) continue;
    if (rel.endsWith('.json')) {
      const result = readStateJsonResultSync(root, rel);
      if (result.status === 'corrupt') problems.push(`${rel}: invalid JSON`);
      else if (result.status === 'missing') problems.push(`${rel}: missing while listing`);
    } else if (rel.endsWith('.jsonl')) {
      const text = readStateTextSync(root, rel) ?? '';
      const lines = text.split('\n').filter((line) => line.trim() !== '');
      for (let index = 0; index < lines.length; index += 1) {
        try { JSON.parse(lines[index]); } catch { problems.push(`${rel}: invalid JSON on line ${index + 1}`); break; }
      }
    }
  }
  const dirs = STATE_DIRS.filter((name) => !fs.existsSync(path.join(directory, name)));
  if (manifest && dirs.length) problems.push(`state directories are missing: ${dirs.join(', ')}`);
  return { ok: problems.length === 0, present: true, root: directory, schema: STATE_SCHEMA, version: STATE_VERSION, files: files.length, manifest, problems };
}

export { sha256, isObject, pidAlive };
