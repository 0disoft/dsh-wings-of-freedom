import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const AUDIT_DEFAULTS = Object.freeze({
  enabled: true,
  maxBytes: 5 * 1024 * 1024,
  maxFiles: 3,
  retentionDays: 7,
  redactGoal: 'hash',
});

export const AUDIT_FILES = Object.freeze({
  live: 'live-requests.jsonl',
  gate: 'gate-audit.jsonl',
});

/** Normalize an audit config object without reading root files. */
export function normalizeAuditConfig(input = {}, { enabledDefault = false } = {}) {
  const layer = isObject(input) ? input : {};
  const pickNumber = (key, min, max) => {
    const value = Number(layer[key]);
    return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.trunc(value))) : AUDIT_DEFAULTS[key];
  };
  const pickRedact = () => {
    const value = layer.redactGoal;
    if (value === false || value === 'none') return false;
    if (value === 'omit') return 'omit';
    if (value === 'hash' || value === true) return 'hash';
    return AUDIT_DEFAULTS.redactGoal;
  };
  return {
    enabled: typeof layer.enabled === 'boolean' ? layer.enabled : enabledDefault,
    maxBytes: pickNumber('maxBytes', 1024, 1024 * 1024 * 1024),
    maxFiles: pickNumber('maxFiles', 1, 20),
    retentionDays: pickNumber('retentionDays', 0, 3650),
    redactGoal: pickRedact(),
  };
}

/** Directory for one audit scope; unscoped callers keep the data root. */
export function auditScopeDir(root, scope) {
  if (!root || !scope) return root;
  const safe = String(scope).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
  if (!safe || safe === '.' || safe === '..') return root;
  return path.join(root, 'scopes', safe);
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Resolve audit switches from explicit config, <root>/audit.json, and defaults. */
export function resolveAuditConfig({ root, auditLogs, audit } = {}) {
  let fileConfig = {};
  if (root && auditLogs !== false) {
    try {
      const raw = JSON.parse(readFileSync(path.join(root, 'audit.json'), 'utf8'));
      if (isObject(raw)) fileConfig = raw;
    } catch { /* absent or malformed audit.json falls back to defaults */ }
  }
  const explicit = audit === false ? { enabled: false } : isObject(audit) ? audit : {};
  const layers = [explicit, fileConfig];
  const pickNumber = (key, min, max) => {
    for (const layer of layers) {
      if (layer[key] === undefined) continue;
      const value = Number(layer[key]);
      if (Number.isFinite(value)) return Math.max(min, Math.min(max, Math.trunc(value)));
    }
    return AUDIT_DEFAULTS[key];
  };
  const pickRedact = () => {
    for (const layer of layers) {
      const value = layer.redactGoal;
      if (value === false || value === 'none') return false;
      if (value === 'omit') return 'omit';
      if (value === 'hash' || value === true) return 'hash';
    }
    return AUDIT_DEFAULTS.redactGoal;
  };
  // attachLiveTransport historically enabled logs whenever root was present and
  // auditLogs was not explicitly false; bundle config keeps the default off by
  // passing auditLogs: false unless audit is configured.
  const explicitEnabled = audit === true
    ? true
    : audit === false
      ? false
      : isObject(audit) && typeof audit.enabled === 'boolean'
        ? audit.enabled
        : undefined;
  const fileEnabled = typeof fileConfig.enabled === 'boolean' ? fileConfig.enabled : undefined;
  const enabledDefault = explicitEnabled ?? fileEnabled ?? (auditLogs !== false);
  return {
    enabled: auditLogs !== false && Boolean(root) && enabledDefault,
    maxBytes: pickNumber('maxBytes', 1024, 1024 * 1024 * 1024),
    maxFiles: pickNumber('maxFiles', 1, 20),
    retentionDays: pickNumber('retentionDays', 0, 3650),
    redactGoal: pickRedact(),
  };
}

function redactEntry(entry, redactGoal) {
  if (!entry || typeof entry !== 'object' || typeof entry.goal !== 'string') return entry;
  if (!redactGoal) return entry;
  if (redactGoal === 'omit') {
    const { goal, ...rest } = entry;
    return rest;
  }
  return { ...entry, goal: `sha256:${createHash('sha256').update(entry.goal).digest('hex').slice(0, 16)}` };
}

async function rotateIfNeeded(file, incomingBytes, config) {
  if (!config.maxBytes) return;
  let stat;
  try { stat = await fs.stat(file); } catch (error) { if (error?.code === 'ENOENT') return; throw error; }
  if (stat.size + incomingBytes <= config.maxBytes) return;
  for (let i = config.maxFiles; i >= 1; i -= 1) {
    const source = i === 1 ? file : `${file}.${i - 1}`;
    const target = `${file}.${i}`;
    await fs.rm(target, { force: true }).catch(() => {});
    try { await fs.rename(source, target); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }
}

async function pruneOldLogs(file, config) {
  if (!config.retentionDays) return;
  const cutoff = Date.now() - config.retentionDays * 24 * 60 * 60 * 1000;
  const candidates = [file, ...Array.from({ length: config.maxFiles }, (_, i) => `${file}.${i + 1}`)];
  for (const candidate of candidates) {
    try {
      const stat = await fs.stat(candidate);
      if (stat.mtimeMs < cutoff) await fs.rm(candidate, { force: true });
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
}

async function appendRotated(file, line, config) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await rotateIfNeeded(file, Buffer.byteLength(line, 'utf8'), config);
  await pruneOldLogs(file, config);
  await fs.appendFile(file, line, { encoding: 'utf8', mode: 0o600 });
}

/** Serialized JSONL writer with rotation, retention, and goal redaction. */
export function createAuditLog({ root, config, logger, onWrite } = {}) {
  let queue = Promise.resolve();
  let failures = 0;
  let lastError = null;
  const reportFailure = (error) => {
    failures += 1;
    lastError = { at: new Date().toISOString(), message: String(error?.message ?? error) };
    const line = `[aecot] audit log write failed: ${lastError.message}`;
    try {
      if (typeof logger?.warn === 'function') logger.warn(line);
      else console.warn(line);
    } catch { /* logging must not break requests */ }
  };
  const write = (name, entry, options = {}) => {
    if (!config?.enabled || !root) return queue;
    const record = { at: new Date().toISOString(), ...redactEntry(entry, config.redactGoal) };
    const line = `${JSON.stringify(record)}\n`;
    const baseRoot = options.scope ? auditScopeDir(root, options.scope) : root;
    queue = queue.then(async () => {
      await appendRotated(path.join(baseRoot, name), line, config);
      if (typeof onWrite === 'function') {
        try { onWrite({ log: name, record, scope: options.scope ?? null }); } catch { /* observers must not break writes */ }
      }
    }).catch(reportFailure);
    return queue;
  };
  return {
    write, flush: () => queue, config,
    get errors() { return failures; },
    get lastError() { return lastError; },
  };
}

async function readTailLines(file, maxBytes) {
  let handle;
  try {
    handle = await fs.open(file, 'r');
    const stat = await handle.stat();
    const start = Math.max(0, stat.size - maxBytes);
    const length = stat.size - start;
    const buffer = Buffer.alloc(Number(length));
    await handle.read(buffer, 0, length, start);
    const lines = buffer.toString('utf8').split('\n').filter((line) => line.trim());
    return {
      items: lines.map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean),
      truncated: start > 0,
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return { items: [], truncated: false };
    return { items: [], truncated: false, error: String(error?.message ?? error) };
  } finally {
    try { await handle?.close(); } catch { /* noop */ }
  }
}

function matchesAudit(item, { query, model, level, status, since, until }) {
  if (query && !JSON.stringify(item).toLowerCase().includes(query)) return false;
  if (model && !String(item.model ?? '').toLowerCase().includes(model)) return false;
  if (level && String(item.level ?? '').toLowerCase() !== level) return false;
  if (status === 'denied' && item.allow !== false) return false;
  if (status === 'allowed' && item.allow !== true) return false;
  if (status === 'refused' && !(item.refused === true || item.recovered === false || item.mode === 'refusal-retry')) return false;
  if (status === 'error' && !item.error) return false;
  if (since !== undefined || until !== undefined) {
    const at = Date.parse(item.at ?? '');
    if (!Number.isFinite(at)) return false;
    if (since !== undefined && at < since) return false;
    if (until !== undefined && at > until) return false;
  }
  return true;
}

/** Read recent audit rows newest-first across the current file and rotations. */
export async function readAuditLog(root, { log = 'live', limit = 100, offset = 0, cursor = undefined, query = '', model = '', level = '', status = '', since = '', until = '', audit, scope = '' } = {}) {
  const key = log === 'gate' || log === 'gate-audit' || log === 'gate-audit.jsonl'
    ? 'gate'
    : 'live';
  const name = AUDIT_FILES[key];
  const lim = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(500, Math.trunc(Number(limit)))) : 100;
  const rawCursor = cursor;
  const hasCursor = rawCursor !== undefined && rawCursor !== null && String(rawCursor).trim() !== '';
  const cursorValue = hasCursor ? Number(rawCursor) : NaN;
  const off = hasCursor
    ? (Number.isFinite(cursorValue) ? Math.max(0, Math.trunc(cursorValue)) : 0)
    : (Number.isFinite(Number(offset)) ? Math.max(0, Math.trunc(Number(offset))) : 0);
  const config = resolveAuditConfig({ root, audit });
  const files = [name, ...Array.from({ length: config.maxFiles }, (_, index) => `${name}.${index + 1}`)];
  const baseRoot = auditScopeDir(root, scope);
  const filters = {
    query: String(query || '').trim().toLowerCase(),
    model: String(model || '').trim().toLowerCase(),
    level: String(level || '').trim().toLowerCase(),
    status: String(status || '').trim().toLowerCase(),
    since: since ? Date.parse(String(since)) : undefined,
    until: until ? Date.parse(String(until)) : undefined,
  };
  if (filters.since !== undefined && !Number.isFinite(filters.since)) filters.since = undefined;
  if (filters.until !== undefined && !Number.isFinite(filters.until)) filters.until = undefined;
  const collected = [];
  let truncated = false;
  const errors = [];
  const need = off + lim + 1;
  for (const file of files) {
    if (collected.length >= need) break;
    const tail = await readTailLines(path.join(baseRoot, file), 512 * 1024);
    truncated = truncated || tail.truncated;
    if (tail.error) errors.push({ file, error: tail.error });
    for (let i = tail.items.length - 1; i >= 0 && collected.length < need; i -= 1) {
      if (matchesAudit(tail.items[i], filters)) collected.push(tail.items[i]);
    }
  }
  const items = collected.slice(off, off + lim);
  const nextCursor = off + items.length;
  return {
    log: name, items, limit: lim, offset: off, cursor: off, nextCursor, hasMore: collected.length > nextCursor, truncated,
    ...(errors.length ? { errors, error: errors.map((entry) => `${entry.file}: ${entry.error}`).join('; ') } : {}),
  };
}

/** List audit scope directories under a data root. */
export async function listAuditScopes(root) {
  try {
    const entries = await fs.readdir(path.join(root, 'scopes'), { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch {
    return [];
  }
}
