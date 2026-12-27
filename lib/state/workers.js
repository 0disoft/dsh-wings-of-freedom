/** Durable multi-process worker registry, pairing tokens, and heartbeats under state/workers/. */
import fs from 'node:fs';
import os from 'node:os';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  isObject,
  listStateFilesSync,
  readStateJsonSync,
  removeStatePathSync,
  sha256,
  statePath,
  ensureStateManifestSync,
  withStateLockSync,
  writeStateJsonSync,
} from './core.js';

export const WORKER_SCHEMA = 'wings-worker/v2';
export const WORKER_VERSION = 2;
export const WORKER_TOKEN_SCHEMA = 'wings-worker-token/v2';
export const WORKER_DIR = 'workers';
export const WORKER_KINDS = Object.freeze(['job', 'proxy', 'all']);
export const DEFAULT_WORKER_TTL_MS = 15 * 60 * 1000;
export const MAX_WORKER_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_WORKER_TOKEN_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_WORKER_TOKEN_MAX_AGE_MS = 12 * 60 * 60 * 1000;

export class WorkerError extends Error {
  constructor(message, code = 'WORKER_ERROR', status = 400) {
    super(message);
    this.name = 'WorkerError';
    this.code = code;
    this.status = status;
  }
}

const safeId = (value) => /^[A-Za-z0-9._-]{1,80}$/.test(value) && value !== '.' && value !== '..';

export function newWorkerId(kind = 'job') {
  const prefix = WORKER_KINDS.includes(kind) && kind !== 'all' ? kind : 'worker';
  return `worker-${prefix}-${randomBytes(6).toString('hex')}`;
}

function workerKey(id) {
  const value = String(id ?? '').trim();
  if (!value) throw new WorkerError('worker id is required', 'WORKER_ID_REQUIRED', 400);
  return `${WORKER_DIR}/${safeId(value) ? value : `x-${sha256(value).slice(0, 16)}`}.json`;
}

function lockName(id) {
  return `worker:${safeId(String(id)) ? id : sha256(String(id)).slice(0, 16)}`;
}

function positiveMs(value, fallback, max = MAX_WORKER_TTL_MS) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
  return Math.min(max, Math.max(25, Math.trunc(numeric)));
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function normalizeKind(kind) {
  const value = String(kind ?? 'job');
  if (!WORKER_KINDS.includes(value)) throw new WorkerError(`worker kind must be one of ${WORKER_KINDS.join(', ')}`, 'WORKER_KIND_INVALID', 400);
  return value;
}

function normalizeCapabilities(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((item) => String(item ?? '').trim()).filter(Boolean))].slice(0, 32);
}

function tokenHash(token) {
  return sha256(`wings-worker-token/v2:${String(token)}`);
}

function newToken() {
  return `wings_wk_${randomBytes(24).toString('base64url')}`;
}

function hashEquals(stored, candidate) {
  if (typeof stored !== 'string' || !/^[0-9a-f]{64}$/.test(stored)) return false;
  const other = tokenHash(candidate);
  return timingSafeEqual(Buffer.from(stored, 'hex'), Buffer.from(other, 'hex'));
}

function workerView(record, now = Date.now()) {
  if (!isObject(record)) return null;
  const { tokenSha256, ...safe } = record;
  const expiresAtMs = Date.parse(record.expiresAt ?? '');
  const tokenExpiresAtMs = Date.parse(record.tokenExpiresAt ?? '');
  return {
    ...safe,
    expired: record.status !== 'stopped' && (!Number.isFinite(expiresAtMs) || expiresAtMs <= now),
    tokenExpired: !Number.isFinite(tokenExpiresAtMs) || tokenExpiresAtMs <= now,
    online: record.status !== 'stopped' && Number.isFinite(expiresAtMs) && expiresAtMs > now,
  };
}

function readRecord(root, id) {
  const rel = workerKey(id);
  const record = readStateJsonSync(root, rel, null);
  if (!isObject(record) || record.schema !== WORKER_SCHEMA || typeof record.id !== 'string') return null;
  return record;
}

/** Register a worker and issue a short-lived pairing token (returned once). */
export function registerWorker(root, options = {}) {
  if (!root) throw new WorkerError('worker registry requires a data root', 'ROOT_REQUIRED', 400);
  const kind = normalizeKind(options.kind);
  const requestedId = options.id === undefined || options.id === null || options.id === '' ? null : String(options.id).trim();
  const id = requestedId ?? newWorkerId(kind);
  if (requestedId && !safeId(requestedId)) throw new WorkerError(`worker id is invalid: ${requestedId}`, 'WORKER_ID_INVALID', 400);
  const ttlMs = positiveMs(options.ttlMs, DEFAULT_WORKER_TTL_MS);
  const tokenTtlMs = positiveMs(options.tokenTtlMs, Math.min(ttlMs, DEFAULT_WORKER_TOKEN_TTL_MS));
  const tokenMaxAgeMs = positiveMs(options.tokenMaxAgeMs, DEFAULT_WORKER_TOKEN_MAX_AGE_MS, MAX_WORKER_TTL_MS);
  const now = Date.now();
  const nowIso = iso(now);
  const token = newToken();
  const record = {
    schema: WORKER_SCHEMA,
    version: WORKER_VERSION,
    tokenSchema: WORKER_TOKEN_SCHEMA,
    id,
    kind,
    instance: String(options.instance ?? 'default'),
    host: String(options.host ?? os.hostname()),
    pid: Number.isInteger(options.pid) && options.pid > 0 ? options.pid : process.pid,
    endpoint: typesafeEndpoint(options.endpoint),
    capabilities: normalizeCapabilities(options.capabilities),
    status: 'online',
    createdAt: nowIso,
    registeredAt: nowIso,
    updatedAt: nowIso,
    heartbeatAt: nowIso,
    expiresAt: iso(now + ttlMs),
    startedAt: nowIso,
    stoppedAt: null,
    ttlMs,
    tokenSha256: tokenHash(token),
    tokenIssuedAt: nowIso,
    tokenExpiresAt: iso(now + Math.min(tokenTtlMs, tokenMaxAgeMs)),
    tokenTtlMs,
    tokenMaxAgeMs,
    pairedBy: options.pairedBy === undefined || options.pairedBy === null ? null : String(options.pairedBy),
    ...(isObject(options.meta) ? { meta: { ...options.meta } } : {}),
  };
  try { ensureStateManifestSync(root); } catch { /* state dirs are created on write below */ }
  withStateLockSync(root, lockName(id), () => {
    if (readRecord(root, id)) throw new WorkerError(`worker already exists: ${id}`, 'WORKER_EXISTS', 409);
    writeStateJsonSync(root, workerKey(id), record);
  });
  return { worker: workerView(record, now), token, tokenExpiresAt: record.tokenExpiresAt };
}

function typesafeEndpoint(endpoint) {
  if (endpoint === undefined || endpoint === null || endpoint === '') return null;
  const value = String(endpoint).trim();
  if (!value) return null;
  if (value.length > 300) throw new WorkerError('worker endpoint is too long', 'WORKER_ENDPOINT_INVALID', 400);
  return value;
}

/** Read one worker without its token hash, with computed expiry fields. */
export function readWorker(root, id, { now = Date.now() } = {}) {
  const record = readRecord(root, id);
  return record ? workerView(record, now) : null;
}

/** List workers (sanitized), optionally including stopped/expired records. */
export function listWorkers(root, { includeStopped = true, includeExpired = true, now = Date.now() } = {}) {
  const files = listStateFilesSync(root, WORKER_DIR).filter((rel) => rel.endsWith('.json'));
  const out = [];
  for (const rel of files) {
    const record = readStateJsonSync(root, `${WORKER_DIR}/${rel}`, null);
    if (!isObject(record) || record.schema !== WORKER_SCHEMA || typeof record.id !== 'string') continue;
    const view = workerView(record, now);
    if (!includeStopped && view.status === 'stopped') continue;
    if (!includeExpired && view.expired) continue;
    out.push(view);
  }
  return out.sort((left, right) => left.id.localeCompare(right.id));
}

/** Refresh liveness and expiry; stopped or missing workers are not revived. */
export function heartbeatWorker(root, id, patch = {}, { extendToken = false, ttlMs = null, now = Date.now() } = {}) {
  const key = String(id ?? '').trim();
  if (!key) return null;
  let result = null;
  withStateLockSync(root, lockName(key), () => {
    const current = readRecord(root, key);
    if (!current || current.status === 'stopped') return;
    const ttl = positiveMs(ttlMs ?? patch.ttlMs ?? current.ttlMs, DEFAULT_WORKER_TTL_MS);
    const nowIso = iso(now);
    const next = {
      ...current,
      ...pickWorkerPatch(patch),
      schema: WORKER_SCHEMA,
      version: WORKER_VERSION,
      id: current.id,
      kind: current.kind,
      instance: current.instance,
      createdAt: current.createdAt,
      registeredAt: current.registeredAt,
      status: 'online',
      updatedAt: nowIso,
      heartbeatAt: nowIso,
      expiresAt: iso(now + ttl),
      ttlMs: ttl,
      stoppedAt: null,
    };
    if (extendToken) {
      const tokenTtl = positiveMs(current.tokenTtlMs, DEFAULT_WORKER_TOKEN_TTL_MS);
      const issuedAt = Date.parse(current.tokenIssuedAt ?? '');
      const maxAge = positiveMs(current.tokenMaxAgeMs, DEFAULT_WORKER_TOKEN_MAX_AGE_MS, MAX_WORKER_TTL_MS);
      const maxExpiry = (Number.isFinite(issuedAt) ? issuedAt : now) + maxAge;
      next.tokenExpiresAt = iso(Math.min(now + tokenTtl, maxExpiry));
    }
    writeStateJsonSync(root, workerKey(key), next);
    result = workerView(next, now);
  });
  return result;
}

function pickWorkerPatch(patch) {
  const out = {};
  if (!isObject(patch)) return out;
  if (typeof patch.host === 'string' && patch.host.trim()) out.host = patch.host.trim().slice(0, 255);
  if (Number.isInteger(patch.pid) && patch.pid > 0) out.pid = patch.pid;
  if (patch.endpoint !== undefined) out.endpoint = typesafeEndpoint(patch.endpoint);
  if (Array.isArray(patch.capabilities)) out.capabilities = normalizeCapabilities(patch.capabilities);
  if (isObject(patch.stats)) out.stats = { ...patch.stats };
  if (typeof patch.version === 'string') out.versionLabel = patch.version.slice(0, 80);
  return out;
}

function hashRecordToken(record, token) {
  return hashEquals(record?.tokenSha256, token);
}

/** Verify a pairing token. Requires an online worker and unexpired token; optionally allow a stale heartbeat for heartbeats. */
export function verifyWorkerToken(root, token, { id = null, now = Date.now(), allowExpired = false } = {}) {
  const candidate = String(token ?? '');
  if (!candidate) return { ok: false, code: 'WORKER_TOKEN_REQUIRED' };
  const records = [];
  if (id !== null && id !== undefined && String(id).trim()) {
    const record = readRecord(root, String(id).trim());
    if (record) records.push(record);
  } else {
    const files = listStateFilesSync(root, WORKER_DIR).filter((rel) => rel.endsWith('.json'));
    for (const rel of files) {
      const record = readStateJsonSync(root, `${WORKER_DIR}/${rel}`, null);
      if (isObject(record) && record.schema === WORKER_SCHEMA) records.push(record);
    }
  }
  for (const record of records) {
    if (!hashRecordToken(record, candidate)) continue;
    if (record.status === 'stopped') return { ok: false, code: 'WORKER_STOPPED', workerId: record.id };
    const tokenExpiresAt = Date.parse(record.tokenExpiresAt ?? '');
    if (!Number.isFinite(tokenExpiresAt) || tokenExpiresAt <= now) return { ok: false, code: 'WORKER_TOKEN_EXPIRED', workerId: record.id };
    const expiresAt = Date.parse(record.expiresAt ?? '');
    if (!allowExpired && (!Number.isFinite(expiresAt) || expiresAt <= now)) return { ok: false, code: 'WORKER_OFFLINE', workerId: record.id };
    return { ok: true, workerId: record.id, worker: workerView(record, now) };
  }
  return { ok: false, code: 'WORKER_TOKEN_INVALID' };
}

/** Issue a fresh pairing token for an existing worker; old tokens stop working immediately. */
export function rotateWorkerToken(root, id, { tokenTtlMs = null, tokenMaxAgeMs = null, now = Date.now() } = {}) {
  const key = String(id ?? '').trim();
  if (!key) throw new WorkerError('worker id is required', 'WORKER_ID_REQUIRED', 400);
  const token = newToken();
  let result = null;
  withStateLockSync(root, lockName(key), () => {
    const current = readRecord(root, key);
    if (!current) throw new WorkerError(`worker not found: ${key}`, 'WORKER_NOT_FOUND', 404);
    if (current.status === 'stopped') throw new WorkerError(`worker is stopped: ${key}`, 'WORKER_STOPPED', 409);
    const ttl = positiveMs(tokenTtlMs ?? current.tokenTtlMs, DEFAULT_WORKER_TOKEN_TTL_MS);
    const maxAge = positiveMs(tokenMaxAgeMs ?? current.tokenMaxAgeMs, DEFAULT_WORKER_TOKEN_MAX_AGE_MS, MAX_WORKER_TTL_MS);
    const next = {
      ...current,
      updatedAt: iso(now),
      tokenSha256: tokenHash(token),
      tokenIssuedAt: iso(now),
      tokenExpiresAt: iso(now + Math.min(ttl, maxAge)),
      tokenTtlMs: ttl,
      tokenMaxAgeMs: maxAge,
    };
    writeStateJsonSync(root, workerKey(key), next);
    result = { worker: workerView(next, now), token, tokenExpiresAt: next.tokenExpiresAt };
  });
  return result;
}

/** Mark a worker stopped; its jobs are requeued after lease expiry. */
export function stopWorker(root, id, { reason = 'stopped', now = Date.now() } = {}) {
  const key = String(id ?? '').trim();
  if (!key) throw new WorkerError('worker id is required', 'WORKER_ID_REQUIRED', 400);
  let result = null;
  withStateLockSync(root, lockName(key), () => {
    const current = readRecord(root, key);
    if (!current) throw new WorkerError(`worker not found: ${key}`, 'WORKER_NOT_FOUND', 404);
    const nowIso = iso(now);
    const next = { ...current, status: 'stopped', updatedAt: nowIso, stoppedAt: current.stoppedAt ?? nowIso, stopReason: String(reason ?? 'stopped').slice(0, 120) };
    writeStateJsonSync(root, workerKey(key), next);
    result = workerView(next, now);
  });
  return result;
}

export function removeWorker(root, id) {
  const key = String(id ?? '').trim();
  if (!key) return false;
  return withStateLockSync(root, lockName(key), () => {
    const rel = workerKey(key);
    let existed = false;
    try {
      fs.lstatSync(statePath(root, rel));
      existed = true;
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
    }
    if (!existed) return false;
    removeStatePathSync(root, rel);
    return true;
  });
}

export function pruneWorkers(root, { olderThanDays = 7, includeStopped = true, now = Date.now() } = {}) {
  const cutoff = now - Math.max(0, Number(olderThanDays) || 0) * 24 * 60 * 60 * 1000;
  const removed = [];
  for (const worker of listWorkers(root, { now })) {
    if (includeStopped && worker.status !== 'stopped') continue;
    const stamp = Date.parse(worker.stoppedAt ?? worker.heartbeatAt ?? worker.updatedAt ?? '');
    if (Number.isFinite(stamp) && stamp <= cutoff) {
      if (removeWorker(root, worker.id)) removed.push(worker.id);
    }
  }
  return { removed, count: removed.length };
}
