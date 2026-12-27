/**
 * Content-addressed snapshots and point-in-time restore for Store v2.
 *
 * A snapshot records one Store v2 generation plus the durable state directory
 * (when present) as a path -> { sha256, bytes } map. File contents live in a
 * shared object store under <root>/store/v2/snapshots/objects/<aa>/<sha256>,
 * so unchanged entries are stored once across snapshots and only new content
 * is written. Restores verify every object hash, rebuild the generation in one
 * store transaction (swapping the durable state directory in the same
 * transaction), and can target another instance's data root.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { writeAtomicFile } from './atomic-file.js';
import { retentionOptions, selectRetention } from './retention.js';
import {
  migrateStoreV2,
  readStoreManifest,
  storeGenerationDir,
  storeV2Root,
  transactStore,
  verifyStore,
} from './store-v2.js';
import {
  isObject,
  listStateFilesSync,
  pidAlive,
  readStateBufferSync,
  resetStateBackend,
  sha256,
  stateRelPath,
  stateRoot,
  STATE_DIRS,
  verifyState,
} from './state/core.js';
import { readInstancePresence } from './state/instances.js';
import { createBackup, writeBackup } from './backup.js';

export const SNAPSHOT_SCHEMA = 'wings-snapshot/v2';
export const SNAPSHOT_STORE_SCHEMA = 'wings-snapshots/v2';
export const SNAPSHOT_STORE_VERSION = 2;
export const SNAPSHOT_DIFF_SCHEMA = 'wings-snapshot-diff/v2';
export const SNAPSHOT_DIR = 'store/v2/snapshots';
export const DEFAULT_SNAPSHOT_KEEP = 100;

const SNAPSHOT_LOCK_TIMEOUT_MS = 15000;
const SNAPSHOT_LOCK_STALE_MS = 5 * 60 * 1000;
const DOMAIN_NAMES = new Set(['runs', 'profiles', 'jobs', 'extensions', 'packs', 'audit']);
const LEGACY_AUDIT_NAMES = new Set(['live-requests.jsonl', 'gate-audit.jsonl', 'scopes']);
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Error carrying a stable code and HTTP status for CLI and API callers. */
export class SnapshotError extends Error {
  constructor(message, code = 'SNAPSHOT_ERROR', status = 400) {
    super(message);
    this.name = 'SnapshotError';
    this.code = code;
    this.status = status;
  }
}

export function snapshotsRoot(root) {
  return path.join(storeV2Root(root), 'snapshots');
}

export function snapshotStoreManifestPath(root) {
  return path.join(snapshotsRoot(root), 'manifest.json');
}

export function snapshotFilesDir(root) {
  return path.join(snapshotsRoot(root), 'snapshots');
}

export function snapshotFilePath(root, id) {
  return path.join(snapshotFilesDir(root), `${id}.json`);
}

export function snapshotObjectsRoot(root) {
  return path.join(snapshotsRoot(root), 'objects');
}

export function snapshotObjectPath(root, sha) {
  const value = String(sha ?? '');
  if (!SHA256_PATTERN.test(value)) throw new SnapshotError(`invalid snapshot object hash: ${sha}`, 'SNAPSHOT_INVALID', 400);
  return path.join(snapshotObjectsRoot(root), value.slice(0, 2), value.slice(2));
}

function isSafeSnapshotId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9._-]{1,120}$/.test(id) && id !== '.' && id !== '..';
}

function isSafeRelative(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\\') || rel.includes('\0') || path.posix.isAbsolute(rel)) return false;
  return rel.split('/').every((part) => part && part !== '.' && part !== '..');
}

function newSnapshotId(now) {
  const stamp = now.toISOString().replace(/[-:.]/g, '');
  return `snap-${stamp}-${randomBytes(3).toString('hex')}`;
}

function normalizeLabel(label) {
  if (label === undefined || label === null) return null;
  if (typeof label !== 'string') throw new SnapshotError('snapshot label must be a string', 'SNAPSHOT_INVALID', 400);
  const trimmed = label.trim().slice(0, 200);
  return trimmed || null;
}

function normalizeReason(reason) {
  if (reason === undefined || reason === null) return 'manual';
  if (typeof reason !== 'string') throw new SnapshotError('snapshot reason must be a string', 'SNAPSHOT_INVALID', 400);
  return reason.trim().slice(0, 120) || 'manual';
}

async function walkFiles(base, rel = '', out = []) {
  let entries;
  try { entries = await fs.readdir(path.join(base, rel), { withFileTypes: true }); } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return out;
    throw error;
  }
  for (const entry of entries) {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) await walkFiles(base, next, out);
    else if (entry.isFile()) out.push(next);
  }
  return out;
}

export async function acquireSnapshotLock(root, { timeoutMs = SNAPSHOT_LOCK_TIMEOUT_MS } = {}) {
  const dir = snapshotsRoot(root);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'lock');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const handle = await fs.open(file, 'wx', 0o600);
      const token = randomBytes(8).toString('hex');
      try { await handle.writeFile(`${JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() })}\n`, 'utf8'); } finally { await handle.close(); }
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        try {
          const raw = await fs.readFile(file, 'utf8');
          let meta = null;
          try { meta = JSON.parse(raw); } catch { /* malformed lock */ }
          if (meta?.token && meta.token !== token) return;
          if (!meta && !raw.includes(token)) return;
        } catch { /* lock was already removed or replaced */ }
        await fs.rm(file, { force: true }).catch(() => {});
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        const [raw, stat] = await Promise.all([fs.readFile(file, 'utf8').catch(() => ''), fs.stat(file)]);
        let pid = null;
        try { pid = JSON.parse(raw)?.pid ?? null; } catch { /* empty or partial lock */ }
        stale = (Number.isInteger(pid) && !pidAlive(pid)) || (!Number.isInteger(pid) && Date.now() - stat.mtimeMs > SNAPSHOT_LOCK_STALE_MS);
      } catch (statError) {
        if (statError?.code === 'ENOENT') continue;
        throw statError;
      }
      if (stale) {
        const trash = `${file}.stale.${process.pid}.${randomBytes(3).toString('hex')}`;
        try { await fs.rename(file, trash); await fs.rm(trash, { force: true }); } catch { /* another writer won */ }
        continue;
      }
      if (Date.now() > deadline) throw new SnapshotError(`snapshots are locked by another writer at ${dir}`, 'SNAPSHOT_LOCKED', 409);
      await sleep(20);
    }
  }
}

async function countSnapshotFiles(root) {
  try {
    const names = await fs.readdir(snapshotFilesDir(root));
    return names.filter((name) => name.endsWith('.json')).length;
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return 0;
    throw error;
  }
}

async function readSnapshotStoreManifest(root) {
  let raw;
  try { raw = await fs.readFile(snapshotStoreManifestPath(root), 'utf8'); } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw error;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!isObject(parsed) || parsed.schema !== SNAPSHOT_STORE_SCHEMA || parsed.schemaVersion !== SNAPSHOT_STORE_VERSION) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function ensureSnapshotStoreManifest(root) {
  const existing = await readSnapshotStoreManifest(root);
  if (existing) return existing;
  let present = false;
  try { await fs.stat(snapshotStoreManifestPath(root)); present = true; } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  }
  if (present) throw new SnapshotError('snapshot store manifest is invalid', 'SNAPSHOT_STORE_INVALID', 500);
  const now = new Date().toISOString();
  const manifest = {
    schema: SNAPSHOT_STORE_SCHEMA,
    schemaVersion: SNAPSHOT_STORE_VERSION,
    createdAt: now,
    updatedAt: now,
    snapshotCount: await countSnapshotFiles(root),
  };
  await writeAtomicFile(snapshotStoreManifestPath(root), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
  return manifest;
}

async function writeSnapshotStoreManifest(root, manifest) {
  const now = new Date().toISOString();
  const next = {
    schema: SNAPSHOT_STORE_SCHEMA,
    schemaVersion: SNAPSHOT_STORE_VERSION,
    createdAt: typeof manifest?.createdAt === 'string' ? manifest.createdAt : now,
    updatedAt: now,
    snapshotCount: Number.isInteger(manifest?.snapshotCount) ? manifest.snapshotCount : 0,
  };
  await writeAtomicFile(snapshotStoreManifestPath(root), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
  return next;
}

async function listObjectFiles(root) {
  const base = snapshotObjectsRoot(root);
  const rels = await walkFiles(base);
  const out = [];
  for (const rel of rels) {
    const parts = rel.split('/');
    if (parts.length !== 2) continue;
    const sha = `${parts[0]}${parts[1]}`;
    if (!SHA256_PATTERN.test(sha)) continue;
    try {
      const stat = await fs.stat(path.join(base, ...parts));
      out.push({ sha, bytes: stat.size, file: path.join(base, ...parts) });
    } catch { /* vanished */ }
  }
  return out.sort((left, right) => left.sha.localeCompare(right.sha));
}

function validateSnapshotMeta(meta, expectedId = null) {
  const problems = [];
  if (!isObject(meta)) return ['snapshot metadata is not an object'];
  if (meta.schema !== SNAPSHOT_SCHEMA) problems.push(`schema must be ${SNAPSHOT_SCHEMA}`);
  if (typeof meta.id !== 'string' || !isSafeSnapshotId(meta.id)) problems.push('id is invalid');
  else if (expectedId && meta.id !== expectedId) problems.push(`id ${meta.id} does not match file name ${expectedId}`);
  if (typeof meta.createdAt !== 'string' || !Number.isFinite(Date.parse(meta.createdAt))) problems.push('createdAt is invalid');
  if (typeof meta.generationId !== 'string' || !meta.generationId) problems.push('generationId is missing');
  if (meta.parent !== null && meta.parent !== undefined && (typeof meta.parent !== 'string' || !isSafeSnapshotId(meta.parent))) problems.push('parent is invalid');
  if (meta.includeState !== undefined && typeof meta.includeState !== 'boolean') problems.push('includeState must be a boolean');
  for (const scope of ['entries', 'state']) {
    if (!isObject(meta[scope])) { problems.push(`${scope} is not an object`); continue; }
    for (const [rel, entry] of Object.entries(meta[scope])) {
      if (!isSafeRelative(rel)) problems.push(`${scope}/${rel}: invalid path`);
      if (!isObject(entry) || typeof entry.sha256 !== 'string' || !SHA256_PATTERN.test(entry.sha256) || !Number.isInteger(entry.bytes) || entry.bytes < 0) {
        problems.push(`${scope}/${rel}: invalid entry`);
      }
    }
  }
  return problems;
}

async function scanSnapshots(root) {
  const dir = snapshotFilesDir(root);
  let names = [];
  try { names = (await fs.readdir(dir)).filter((name) => name.endsWith('.json')); } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { items: [], problems: [] };
    throw error;
  }
  const items = [];
  const problems = [];
  for (const name of names.sort()) {
    const id = name.slice(0, -5);
    if (!isSafeSnapshotId(id)) { problems.push(`snapshot file has an invalid id: ${name}`); continue; }
    try {
      const raw = await fs.readFile(path.join(dir, name), 'utf8');
      const meta = JSON.parse(raw);
      const metaProblems = validateSnapshotMeta(meta, id);
      if (metaProblems.length) { problems.push(`${id}: ${metaProblems.join('; ')}`); continue; }
      items.push(meta);
    } catch (error) {
      problems.push(`${id}: ${error?.message ?? error}`);
    }
  }
  items.sort((left, right) => {
    const delta = Date.parse(left.createdAt) - Date.parse(right.createdAt);
    return delta || left.id.localeCompare(right.id);
  });
  return { items, problems };
}

function summarizeSnapshot(meta) {
  const entries = isObject(meta.entries) ? meta.entries : {};
  const state = isObject(meta.state) ? meta.state : {};
  const totals = isObject(meta.totals) ? meta.totals : {};
  const entryBytes = Object.values(entries).reduce((sum, entry) => sum + (entry?.bytes ?? 0), 0);
  const stateBytes = Object.values(state).reduce((sum, entry) => sum + (entry?.bytes ?? 0), 0);
  return {
    schema: meta.schema,
    id: meta.id,
    createdAt: meta.createdAt,
    instance: meta.instance ?? null,
    root: meta.root ?? null,
    label: meta.label ?? null,
    reason: meta.reason ?? null,
    generation: meta.generation ?? null,
    generationId: meta.generationId ?? null,
    parent: meta.parent ?? null,
    includeState: meta.includeState !== false,
    entryCount: Object.keys(entries).length,
    stateCount: Object.keys(state).length,
    logicalBytes: entryBytes + stateBytes,
    newObjects: Number.isInteger(totals.newObjects) ? totals.newObjects : null,
    reusedObjects: Number.isInteger(totals.reusedObjects) ? totals.reusedObjects : null,
    newBytes: Number.isInteger(totals.newBytes) ? totals.newBytes : null,
    reusedBytes: Number.isInteger(totals.reusedBytes) ? totals.reusedBytes : null,
  };
}

export async function snapshotStoreInfo(root) {
  const dataRoot = path.resolve(root);
  const dir = snapshotsRoot(dataRoot);
  let present = false;
  try { present = (await fs.stat(dir)).isDirectory(); } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  }
  if (!present) {
    return { root: dir, present: false, schema: SNAPSHOT_STORE_SCHEMA, version: SNAPSHOT_STORE_VERSION, manifest: null, snapshots: 0, objects: 0, bytes: 0 };
  }
  const manifest = await readSnapshotStoreManifest(dataRoot);
  const { items, problems } = await scanSnapshots(dataRoot);
  const objects = await listObjectFiles(dataRoot);
  return {
    root: dir,
    present: true,
    schema: SNAPSHOT_STORE_SCHEMA,
    version: SNAPSHOT_STORE_VERSION,
    manifest,
    snapshots: items.length,
    objects: objects.length,
    bytes: objects.reduce((sum, object) => sum + object.bytes, 0),
    ...(problems.length ? { problems } : {}),
  };
}

export async function getSnapshot(root, ref = 'latest') {
  if (!root) throw new SnapshotError('snapshot root is required', 'SNAPSHOT_INVALID', 400);
  const dataRoot = path.resolve(root);
  if (ref === undefined || ref === null || ref === 'latest') {
    const { items, problems } = await scanSnapshots(dataRoot);
    if (!items.length) {
      const suffix = problems.length ? ` (${problems[0]})` : '';
      throw new SnapshotError(`no snapshots exist in ${dataRoot}${suffix}`, 'SNAPSHOT_NOT_FOUND', 404);
    }
    return items[items.length - 1];
  }
  if (!isSafeSnapshotId(ref)) throw new SnapshotError(`invalid snapshot id: ${ref}`, 'SNAPSHOT_INVALID', 400);
  try {
    const raw = await fs.readFile(snapshotFilePath(dataRoot, ref), 'utf8');
    const meta = JSON.parse(raw);
    const problems = validateSnapshotMeta(meta, ref);
    if (problems.length) throw new SnapshotError(`snapshot ${ref} is invalid: ${problems.join('; ')}`, 'SNAPSHOT_INVALID', 500);
    return meta;
  } catch (error) {
    if (error instanceof SnapshotError) throw error;
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') throw new SnapshotError(`snapshot not found: ${ref}`, 'SNAPSHOT_NOT_FOUND', 404);
    if (error instanceof SyntaxError) throw new SnapshotError(`snapshot ${ref} is invalid JSON`, 'SNAPSHOT_INVALID', 500);
    throw error;
  }
}

export async function resolveSnapshotRef(root, { id = null, at = null } = {}) {
  if (id && at !== null && at !== undefined) throw new SnapshotError('specify either a snapshot id or an at timestamp, not both', 'SNAPSHOT_REF_INVALID', 400);
  if (id) return getSnapshot(root, id);
  if (at !== null && at !== undefined) {
    const ms = typeof at === 'number' ? at : Date.parse(String(at));
    if (!Number.isFinite(ms)) throw new SnapshotError(`invalid snapshot timestamp: ${at}`, 'SNAPSHOT_REF_INVALID', 400);
    const { items } = await scanSnapshots(path.resolve(root));
    const matches = items.filter((meta) => Date.parse(meta.createdAt) <= ms);
    const match = matches[matches.length - 1];
    if (!match) throw new SnapshotError(`no snapshot exists at or before ${new Date(ms).toISOString()}`, 'SNAPSHOT_NOT_FOUND', 404);
    return match;
  }
  throw new SnapshotError('a snapshot id or at timestamp is required', 'SNAPSHOT_REF_INVALID', 400);
}

export async function listSnapshots(root, { limit = null } = {}) {
  const dataRoot = path.resolve(root);
  const { items, problems } = await scanSnapshots(dataRoot);
  const summaries = items.map(summarizeSnapshot).reverse();
  const numericLimit = limit === null || limit === undefined || limit === '' ? null : Number(limit);
  const sliced = numericLimit !== null && Number.isFinite(numericLimit) && numericLimit >= 0 ? summaries.slice(0, Math.trunc(numericLimit)) : summaries;
  const store = await snapshotStoreInfo(dataRoot);
  return {
    root: dataRoot,
    schema: SNAPSHOT_SCHEMA,
    store,
    count: summaries.length,
    shown: sliced.length,
    snapshots: sliced,
    ...(problems.length ? { problems } : {}),
  };
}

async function readSnapshotObject(root, sha, expectedBytes = null) {
  if (!SHA256_PATTERN.test(String(sha ?? ''))) throw new SnapshotError(`invalid snapshot object hash: ${sha}`, 'SNAPSHOT_INVALID', 500);
  let data;
  try { data = await fs.readFile(snapshotObjectPath(root, sha)); } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') throw new SnapshotError(`snapshot object is missing: ${sha}`, 'SNAPSHOT_OBJECT_MISSING', 500);
    throw error;
  }
  if (expectedBytes !== null && data.length !== expectedBytes) {
    throw new SnapshotError(`snapshot object ${sha} has ${data.length} bytes, expected ${expectedBytes}`, 'SNAPSHOT_OBJECT_CORRUPT', 500);
  }
  if (sha256(data) !== sha) throw new SnapshotError(`snapshot object ${sha} failed sha256 verification`, 'SNAPSHOT_OBJECT_CORRUPT', 500);
  return data;
}

async function storeSnapshotObject(root, sha, data) {
  const file = snapshotObjectPath(root, sha);
  try {
    const stat = await fs.stat(file);
    if (stat.isFile() && stat.size === data.length) {
      const existing = await fs.readFile(file);
      if (sha256(existing) === sha) return { reused: true };
    }
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  }
  await writeAtomicFile(file, data, { mode: 0o600, dirMode: 0o700 });
  return { reused: false };
}

/** Create a content-addressed snapshot of the active generation and durable state. */
export async function createSnapshot({
  root,
  instance = 'default',
  label = null,
  reason = 'manual',
  includeState = true,
} = {}) {
  if (!root) throw new SnapshotError('snapshot root is required', 'SNAPSHOT_INVALID', 400);
  const dataRoot = path.resolve(root);
  const normalizedLabel = normalizeLabel(label);
  const normalizedReason = normalizeReason(reason);
  const manifest = await readStoreManifest(dataRoot);
  if (!manifest) {
    throw new SnapshotError(`Store v2 is not initialized at ${dataRoot}; run dsh-wings migrate --root ${dataRoot} --to v3 --store --state before creating a snapshot`, 'STORE_MIGRATION_REQUIRED', 409);
  }
  await fs.mkdir(snapshotsRoot(dataRoot), { recursive: true, mode: 0o700 });
  const release = await acquireSnapshotLock(dataRoot);
  try {
    if (typeof manifest.generationId !== 'string' || !manifest.generationId) {
      throw new SnapshotError('Store v2 manifest is missing generationId', 'SNAPSHOT_SOURCE_INVALID', 500);
    }
    const existingStoreManifest = await ensureSnapshotStoreManifest(dataRoot);
    const previous = (await scanSnapshots(dataRoot)).items;
    const previousId = previous.length ? previous[previous.length - 1].id : null;
    const generationDir = storeGenerationDir(dataRoot, manifest.generationId);
    const expected = isObject(manifest.entries) ? manifest.entries : {};
    const actual = await walkFiles(generationDir);
    const expectedKeys = new Set(Object.keys(expected));
    const actualSet = new Set(actual);
    const problems = [];
    for (const key of expectedKeys) if (!actualSet.has(key)) problems.push(`${key}: missing from generation`);
    for (const key of actual) if (!expectedKeys.has(key)) problems.push(`${key}: missing from manifest`);
    if (problems.length) {
      throw new SnapshotError(`source generation failed validation: ${problems.slice(0, 5).join('; ')}`, 'SNAPSHOT_SOURCE_INVALID', 409);
    }
    const entries = {};
    const state = {};
    let newObjects = 0;
    let reusedObjects = 0;
    let newBytes = 0;
    let reusedBytes = 0;
    const addObject = async (sha, data) => {
      const result = await storeSnapshotObject(dataRoot, sha, data);
      if (result.reused) {
        reusedObjects += 1;
        reusedBytes += data.length;
      } else {
        newObjects += 1;
        newBytes += data.length;
      }
    };
    for (const key of Object.keys(expected).sort()) {
      const meta = expected[key];
      if (!isObject(meta) || typeof meta.sha256 !== 'string' || !SHA256_PATTERN.test(meta.sha256) || !Number.isInteger(meta.bytes) || meta.bytes < 0) {
        problems.push(`${key}: invalid manifest entry`);
        continue;
      }
      let data;
      try { data = await fs.readFile(path.join(generationDir, ...key.split('/'))); } catch (error) {
        problems.push(`${key}: ${error?.code ?? error?.message ?? error}`);
        continue;
      }
      const hash = sha256(data);
      if (hash !== meta.sha256 || data.length !== meta.bytes) {
        problems.push(`${key}: sha256/byte count mismatch`);
        continue;
      }
      entries[key] = { sha256: hash, bytes: data.length };
      await addObject(hash, data);
    }
    if (problems.length) {
      throw new SnapshotError(`source generation failed validation: ${problems.slice(0, 5).join('; ')}`, 'SNAPSHOT_SOURCE_INVALID', 409);
    }
    if (includeState) {
      for (const rel of listStateFilesSync(dataRoot).slice().sort()) {
        let data;
        try { data = readStateBufferSync(dataRoot, rel); } catch (error) {
          if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue;
          throw error;
        }
        if (data === null) continue;
        const hash = sha256(data);
        state[rel] = { sha256: hash, bytes: data.length };
        await addObject(hash, data);
      }
    }
    const now = new Date();
    const id = newSnapshotId(now);
    const meta = {
      schema: SNAPSHOT_SCHEMA,
      id,
      createdAt: now.toISOString(),
      instance: typeof instance === 'string' && instance.trim() ? instance.trim() : 'default',
      root: dataRoot,
      label: normalizedLabel,
      reason: normalizedReason,
      generation: Number.isInteger(manifest.generation) ? manifest.generation : null,
      generationId: manifest.generationId,
      parent: previousId,
      includeState: Boolean(includeState),
      entries,
      state,
      totals: {
        entryCount: Object.keys(entries).length,
        stateCount: Object.keys(state).length,
        newObjects,
        reusedObjects,
        newBytes,
        reusedBytes,
      },
    };
    await writeAtomicFile(snapshotFilePath(dataRoot, id), `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
    await writeSnapshotStoreManifest(dataRoot, { ...existingStoreManifest, snapshotCount: await countSnapshotFiles(dataRoot) });
    return summarizeSnapshot(meta);
  } finally {
    await release();
  }
}

function snapshotSetFor(meta, { includeState = meta.includeState !== false } = {}) {
  const set = new Map();
  for (const [rel, entry] of Object.entries(meta.entries ?? {})) {
    set.set(`generation:${rel}`, { scope: 'generation', path: rel, sha256: entry.sha256, bytes: entry.bytes });
  }
  if (includeState) {
    for (const [rel, entry] of Object.entries(meta.state ?? {})) {
      set.set(`state:${rel}`, { scope: 'state', path: rel, sha256: entry.sha256, bytes: entry.bytes });
    }
  }
  return set;
}

function diffEntrySets(fromSet, toSet) {
  const added = [];
  const removed = [];
  const changed = [];
  let unchanged = 0;
  for (const [key, from] of fromSet) {
    const to = toSet.get(key);
    if (!to) removed.push({ scope: from.scope, path: from.path, sha256: from.sha256, bytes: from.bytes });
    else if (to.sha256 !== from.sha256) {
      changed.push({
        scope: from.scope,
        path: from.path,
        from: { sha256: from.sha256, bytes: from.bytes },
        to: { sha256: to.sha256, bytes: to.bytes },
        bytesDelta: to.bytes - from.bytes,
      });
    } else unchanged += 1;
  }
  for (const [key, to] of toSet) {
    if (!fromSet.has(key)) added.push({ scope: to.scope, path: to.path, sha256: to.sha256, bytes: to.bytes });
  }
  const order = (left, right) => left.scope.localeCompare(right.scope) || left.path.localeCompare(right.path);
  added.sort(order);
  removed.sort(order);
  changed.sort(order);
  return {
    added,
    removed,
    changed,
    unchanged,
    summary: {
      added: added.length,
      removed: removed.length,
      changed: changed.length,
      unchanged,
      bytesAdded: added.reduce((sum, entry) => sum + entry.bytes, 0),
      bytesRemoved: removed.reduce((sum, entry) => sum + entry.bytes, 0),
      bytesChanged: changed.reduce((sum, entry) => sum + Math.abs(entry.bytesDelta), 0),
    },
  };
}

/** Compare two snapshots by content hash across generation and durable state entries. */
export async function diffSnapshots(root, fromRef = null, toRef = 'latest') {
  const dataRoot = path.resolve(root);
  const to = await getSnapshot(dataRoot, toRef ?? 'latest');
  let from;
  if (fromRef === null || fromRef === undefined) {
    if (!to.parent) throw new SnapshotError(`snapshot ${to.id} has no parent snapshot; pass a from snapshot`, 'SNAPSHOT_DIFF_BASE_MISSING', 400);
    try { from = await getSnapshot(dataRoot, to.parent); } catch (error) {
      if (error instanceof SnapshotError && error.code === 'SNAPSHOT_NOT_FOUND') {
        throw new SnapshotError(`parent snapshot ${to.parent} is not available; pass an explicit from snapshot`, 'SNAPSHOT_DIFF_BASE_MISSING', 400);
      }
      throw error;
    }
  } else from = await getSnapshot(dataRoot, fromRef);
  const diff = diffEntrySets(snapshotSetFor(from), snapshotSetFor(to));
  return {
    schema: SNAPSHOT_DIFF_SCHEMA,
    root: dataRoot,
    from: summarizeSnapshot(from),
    to: summarizeSnapshot(to),
    ...diff,
  };
}

/** Verify snapshot metadata, referenced objects, and the store manifest without mutating state. */
export async function verifySnapshotStore(root, { deep = true } = {}) {
  const dataRoot = path.resolve(root);
  const dir = snapshotsRoot(dataRoot);
  const base = { root: dir, schema: SNAPSHOT_STORE_SCHEMA, version: SNAPSHOT_STORE_VERSION };
  let present = false;
  try { present = (await fs.stat(dir)).isDirectory(); } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  }
  if (!present) return { ...base, ok: true, present: false, manifest: null, snapshots: 0, objects: 0, bytes: 0, problems: [] };
  const problems = [];
  let manifest = null;
  let manifestText = null;
  try { manifestText = await fs.readFile(snapshotStoreManifestPath(dataRoot), 'utf8'); } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  }
  if (manifestText === null) problems.push('snapshot store manifest is missing');
  else {
    try {
      const parsed = JSON.parse(manifestText);
      if (!isObject(parsed) || parsed.schema !== SNAPSHOT_STORE_SCHEMA || parsed.schemaVersion !== SNAPSHOT_STORE_VERSION) {
        problems.push(`snapshot store manifest schema must be ${SNAPSHOT_STORE_SCHEMA} (version ${SNAPSHOT_STORE_VERSION})`);
      } else manifest = parsed;
    } catch { problems.push('snapshot store manifest is not valid JSON'); }
  }
  const { items, problems: scanProblems } = await scanSnapshots(dataRoot);
  problems.push(...scanProblems);
  const objects = await listObjectFiles(dataRoot);
  const objectMap = new Map(objects.map((object) => [object.sha, object]));
  const referenced = new Map();
  for (const meta of items) {
    for (const entry of [...Object.values(meta.entries), ...Object.values(meta.state)]) {
      const ids = referenced.get(entry.sha256) ?? [];
      ids.push(meta.id);
      referenced.set(entry.sha256, ids);
    }
  }
  for (const [sha, ids] of referenced) {
    const object = objectMap.get(sha);
    if (!object) {
      problems.push(`snapshot object is missing: ${sha} (referenced by ${ids.slice(0, 2).join(', ')})`);
      continue;
    }
    if (deep) {
      try {
        const data = await fs.readFile(object.file);
        if (sha256(data) !== sha) problems.push(`snapshot object failed sha256 verification: ${sha}`);
      } catch (error) {
        problems.push(`snapshot object is unreadable: ${sha} (${error?.code ?? error?.message ?? error})`);
      }
    }
  }
  const snapshotFiles = await countSnapshotFiles(dataRoot);
  if (manifest && Number.isInteger(manifest.snapshotCount) && manifest.snapshotCount !== snapshotFiles) {
    problems.push(`snapshot store manifest snapshotCount ${manifest.snapshotCount} does not match ${snapshotFiles} snapshot file(s)`);
  }
  let orphanObjects = 0;
  let orphanBytes = 0;
  for (const object of objects) {
    if (!referenced.has(object.sha)) {
      orphanObjects += 1;
      orphanBytes += object.bytes;
    }
  }
  return {
    ...base,
    ok: problems.length === 0,
    present: true,
    manifest,
    snapshots: items.length,
    snapshotFiles,
    objects: objects.length,
    bytes: objects.reduce((sum, object) => sum + object.bytes, 0),
    referencedObjects: referenced.size,
    orphanObjects,
    orphanBytes,
    problems,
  };
}

/** Prune snapshots and unreferenced objects with the shared keep/age/byte retention policy. */
export async function pruneSnapshots(root, options = {}) {
  if (!root) throw new SnapshotError('snapshot root is required', 'SNAPSHOT_INVALID', 400);
  const dataRoot = path.resolve(root);
  const dryRun = options.dryRun === true;
  const maxAgeDaysInput = options.maxAgeDays !== undefined ? options.maxAgeDays : options.days;
  const { keep, maxAgeDays, maxBytes } = retentionOptions({
    keep: options.keep !== undefined ? options.keep : DEFAULT_SNAPSHOT_KEEP,
    maxAgeDays: maxAgeDaysInput !== undefined ? maxAgeDaysInput : 0,
    maxBytes: options.maxBytes !== undefined ? options.maxBytes : 0,
  });
  const base = {
    root: snapshotsRoot(dataRoot),
    scanned: 0,
    removed: [],
    freedBytes: 0,
    objectsRemoved: 0,
    dryRun,
    keep,
    maxAgeDays,
    maxBytes,
  };
  let present = false;
  try { present = (await fs.stat(snapshotsRoot(dataRoot))).isDirectory(); } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  }
  if (!present) return base;
  const release = await acquireSnapshotLock(dataRoot);
  try {
    const { items, problems } = await scanSnapshots(dataRoot);
    if (problems.length) {
      throw new SnapshotError(`snapshot store has invalid snapshot metadata: ${problems.slice(0, 3).join('; ')}; run dsh-wings snapshots verify and repair or remove the invalid files before pruning`, 'SNAPSHOT_STORE_INVALID', 500);
    }
    if (!items.length) {
      const objects = await listObjectFiles(dataRoot);
      if (dryRun) return { ...base, objectsRemoved: objects.length, freedBytes: objects.reduce((sum, object) => sum + object.bytes, 0) };
      let freedBytes = 0;
      for (const object of objects) {
        try { await fs.rm(object.file, { force: true }); freedBytes += object.bytes; } catch { /* vanished */ }
      }
      const existingManifest = await readSnapshotStoreManifest(dataRoot);
      await writeSnapshotStoreManifest(dataRoot, { ...(existingManifest ?? {}), snapshotCount: await countSnapshotFiles(dataRoot) });
      return { ...base, objectsRemoved: objects.length, freedBytes };
    }
    const objects = await listObjectFiles(dataRoot);
    const objectMap = new Map(objects.map((object) => [object.sha, object]));
    const objectRefs = (meta) => {
      const set = new Set();
      for (const entry of [...Object.values(meta.entries), ...Object.values(meta.state)]) set.add(entry.sha256);
      return set;
    };
    const ownedBytes = new Map();
    const seen = new Set();
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const meta = items[index];
      let bytes = 0;
      for (const sha of objectRefs(meta)) {
        if (seen.has(sha)) continue;
        seen.add(sha);
        bytes += objectMap.get(sha)?.bytes ?? 0;
      }
      ownedBytes.set(meta.id, bytes);
    }
    const stamped = items.map((meta) => ({ name: meta.id, mtimeMs: Date.parse(meta.createdAt), bytes: ownedBytes.get(meta.id) ?? 0 }));
    const { ordered, drop } = selectRetention(stamped, { keep, maxAgeDays, maxBytes });
    const removedMetas = ordered.filter((entry) => drop.has(entry.name)).map((entry) => items.find((meta) => meta.id === entry.name)).filter(Boolean);
    const keptMetas = items.filter((meta) => !drop.has(meta.id));
    const keptRefs = new Set();
    for (const meta of keptMetas) for (const sha of objectRefs(meta)) keptRefs.add(sha);
    const objectsToRemove = objects.filter((object) => !keptRefs.has(object.sha));
    const removedIds = removedMetas.map((meta) => meta.id);
    let predictedMetadataBytes = 0;
    for (const meta of removedMetas) {
      try { predictedMetadataBytes += (await fs.stat(snapshotFilePath(dataRoot, meta.id))).size; } catch { /* vanished */ }
    }
    const predictedFreed = objectsToRemove.reduce((sum, object) => sum + object.bytes, 0) + predictedMetadataBytes;
    if (dryRun) {
      return { ...base, scanned: items.length, removed: removedIds, freedBytes: predictedFreed, objectsRemoved: objectsToRemove.length };
    }
    const removed = [];
    let removedMetadataBytes = 0;
    for (const meta of removedMetas) {
      const file = snapshotFilePath(dataRoot, meta.id);
      try {
        const stat = await fs.stat(file);
        await fs.rm(file, { force: true });
        removed.push(meta.id);
        removedMetadataBytes += stat.size;
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    }
    let freedBytes = 0;
    let objectsRemoved = 0;
    for (const object of objectsToRemove) {
      try { await fs.rm(object.file, { force: true }); freedBytes += object.bytes; objectsRemoved += 1; } catch { /* vanished */ }
    }
    const existingManifest = await readSnapshotStoreManifest(dataRoot);
    await writeSnapshotStoreManifest(dataRoot, {
      ...(existingManifest ?? {}),
      snapshotCount: await countSnapshotFiles(dataRoot),
    });
    return { ...base, scanned: items.length, removed, freedBytes: freedBytes + removedMetadataBytes, objectsRemoved };
  } finally {
    await release();
  }
}

async function existingDataForRestore(root) {
  const resolved = path.resolve(root);
  const manifest = await readStoreManifest(resolved).catch(() => null);
  const entriesCount = manifest && isObject(manifest.entries) ? Object.keys(manifest.entries).length : 0;
  const overlay = [];
  try {
    for (const entry of await fs.readdir(resolved, { withFileTypes: true })) {
      if (entry.name === 'store' || DOMAIN_NAMES.has(entry.name) || LEGACY_AUDIT_NAMES.has(entry.name)) continue;
      if (/^wings-pre-.*\.json$/.test(entry.name)) continue;
      overlay.push(entry.name);
    }
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  }
  let stateFiles = [];
  try { stateFiles = listStateFilesSync(resolved); } catch { stateFiles = []; }
  return { manifest, entriesCount, overlay, stateFiles, existing: entriesCount > 0 || overlay.length > 0 || stateFiles.length > 0 };
}

async function currentStateEntries(root) {
  const out = [];
  for (const rel of listStateFilesSync(root).slice().sort()) {
    let data;
    try { data = readStateBufferSync(root, rel); } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue;
      throw error;
    }
    if (data === null) continue;
    out.push({ rel, sha256: sha256(data), bytes: data.length });
  }
  return out;
}

function currentSetFor(manifest, stateEntries, includeState) {
  const set = new Map();
  const entries = isObject(manifest?.entries) ? manifest.entries : {};
  for (const [rel, entry] of Object.entries(entries)) {
    if (!isObject(entry) || typeof entry.sha256 !== 'string') continue;
    set.set(`generation:${rel}`, {
      scope: 'generation',
      path: rel,
      sha256: entry.sha256,
      bytes: Number.isInteger(entry.bytes) ? entry.bytes : 0,
    });
  }
  if (includeState) {
    for (const entry of stateEntries) {
      set.set(`state:${entry.rel}`, { scope: 'state', path: entry.rel, sha256: entry.sha256, bytes: entry.bytes });
    }
  }
  return set;
}

function normalizeSnapshotRef(value) {
  if (typeof value !== 'string') return null;
  let rel = value.trim().replace(/\\/g, '/');
  while (rel.startsWith('./')) rel = rel.slice(2);
  return isSafeRelative(rel) ? rel : null;
}

function rootRelativeSnapshotRef(root, value) {
  const rel = normalizeSnapshotRef(value);
  if (rel) return rel;
  if (!root || typeof value !== 'string' || !path.isAbsolute(value)) return null;
  const relative = path.relative(path.resolve(root), path.resolve(value));
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  return normalizeSnapshotRef(relative.split(path.sep).join('/'));
}

function isRootConfigJsonRel(rel) {
  if (rel.includes('/')) return false;
  if (!rel.endsWith('.json')) return false;
  if (rel === 'runs-index.json' || rel === 'profiles-index.json') return false;
  if (rel.endsWith('-lock.json')) return false;
  if (/^wings-pre-.*\.json$/.test(rel)) return false;
  return true;
}

/** Rebase absolute config paths that lived under the source root to relative paths. */
function rewriteGenerationConfig(sourceRoot, rel, data) {
  try {
    const parsed = JSON.parse(data.toString('utf8'));
    if (!isObject(parsed)) return data;
    let changed = false;
    const rewrite = (holder, key) => {
      if (!isObject(holder)) return;
      const current = holder[key];
      const next = rootRelativeSnapshotRef(sourceRoot, current);
      if (next && next !== current) { holder[key] = next; changed = true; }
    };
    if (rel === 'gate.json') {
      rewrite(parsed.authorization, 'file');
    } else {
      rewrite(parsed.authorization, 'file');
      rewrite(parsed.gate?.authorization, 'file');
      rewrite(parsed, 'policyPackFile');
      if (typeof parsed.policyPack === 'string') {
        const next = rootRelativeSnapshotRef(sourceRoot, parsed.policyPack);
        if (next && next !== parsed.policyPack) { parsed.policyPack = next; changed = true; }
      } else if (isObject(parsed.policyPack)) {
        rewrite(parsed.policyPack, 'file');
      }
      if (isObject(parsed.gate?.policyPack)) rewrite(parsed.gate.policyPack, 'file');
      if (isObject(parsed.scope)) rewrite(parsed.scope.authorization, 'file');
    }
    return changed ? Buffer.from(`${JSON.stringify(parsed, null, 2)}\n`, 'utf8') : data;
  } catch {
    return data;
  }
}

function rewriteStateEntry(rel, data, targetRoot, now) {
  try {
    if (rel === 'manifest.json') {
      const parsed = JSON.parse(data.toString('utf8'));
      if (!isObject(parsed)) return data;
      return Buffer.from(`${JSON.stringify({ ...parsed, root: stateRoot(targetRoot) }, null, 2)}\n`, 'utf8');
    }
    if (rel.startsWith('instances/') && rel.endsWith('.json')) {
      const parsed = JSON.parse(data.toString('utf8'));
      if (!isObject(parsed)) return data;
      return Buffer.from(`${JSON.stringify({
        ...parsed,
        root: path.resolve(targetRoot),
        active: false,
        stoppedAt: parsed.stoppedAt ?? now,
        updatedAt: now,
      }, null, 2)}\n`, 'utf8');
    }
  } catch { /* non-JSON state files are copied verbatim */ }
  return data;
}

async function stageSnapshotState(sourceRoot, targetRoot, meta, { rewrite = false } = {}) {
  const stateDir = stateRoot(targetRoot);
  const parent = path.dirname(stateDir);
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  const staging = path.join(parent, `.state-staging-${process.pid}-${randomBytes(4).toString('hex')}`);
  await fs.mkdir(staging, { recursive: true, mode: 0o700 });
  const now = new Date().toISOString();
  try {
    for (const rel of Object.keys(meta.state).sort()) {
      const entry = meta.state[rel];
      let data = await readSnapshotObject(sourceRoot, entry.sha256, entry.bytes);
      if (rewrite) data = rewriteStateEntry(rel, data, targetRoot, now);
      const target = path.join(staging, ...stateRelPath(rel).split('/'));
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await writeAtomicFile(target, data, { mode: 0o600, dirMode: 0o700 });
    }
    for (const dir of STATE_DIRS) await fs.mkdir(path.join(staging, dir), { recursive: true, mode: 0o700 });
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  return staging;
}

async function replaceStateDir(root, staging) {
  const dir = stateRoot(root);
  const previous = path.join(path.dirname(dir), `.state-previous-${process.pid}-${randomBytes(4).toString('hex')}`);
  let hadPrevious = false;
  try {
    await fs.rename(dir, previous);
    hadPrevious = true;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  let installed = false;
  try {
    if (staging) {
      await fs.rename(staging, dir);
      installed = true;
    }
  } catch (error) {
    if (hadPrevious) await fs.rename(previous, dir).catch(() => {});
    throw error;
  }
  return {
    async rollback() {
      if (installed) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      if (hadPrevious) await fs.rename(previous, dir).catch(() => {});
    },
    async finalize() {
      if (hadPrevious) await fs.rm(previous, { recursive: true, force: true }).catch(() => {});
    },
  };
}

/** Resolve the target data root for a snapshot restore, optionally for another instance. */
export async function resolveSnapshotTarget(root, { toInstance = null, targetRoot = null } = {}) {
  const sourceRoot = path.resolve(root);
  if (targetRoot) return { sourceRoot, targetRoot: path.resolve(targetRoot) };
  if (!toInstance) return { sourceRoot, targetRoot: sourceRoot };
  const presence = readInstancePresence(sourceRoot, String(toInstance));
  if (!presence?.root) {
    throw new SnapshotError(`instance ${toInstance} is not registered in ${sourceRoot}; pass --target-root <dir>`, 'UNKNOWN_INSTANCE', 404);
  }
  return { sourceRoot, targetRoot: path.resolve(presence.root) };
}

/** Restore one snapshot into the target generation and durable state directory. */
export async function restoreSnapshot({
  root,
  id = null,
  at = null,
  dryRun = false,
  overwrite = false,
  toInstance = null,
  targetRoot = null,
  backupFile = null,
} = {}) {
  if (!root) throw new SnapshotError('snapshot root is required', 'SNAPSHOT_INVALID', 400);
  if (!id && (at === null || at === undefined)) {
    throw new SnapshotError('a snapshot id or at timestamp is required', 'SNAPSHOT_REF_INVALID', 400);
  }
  const targetInstance = toInstance ? String(toInstance) : null;
  const { sourceRoot, targetRoot: resolvedTarget } = await resolveSnapshotTarget(root, { toInstance: targetInstance, targetRoot });
  try {
    const stat = await fs.stat(resolvedTarget);
    if (!stat.isDirectory()) throw new SnapshotError(`restore target is not a directory: ${resolvedTarget}`, 'SNAPSHOT_TARGET_INVALID', 400);
  } catch (error) {
    if (error instanceof SnapshotError) throw error;
    if (error?.code !== 'ENOENT') throw error;
  }
  let sourcePresent = false;
  try { sourcePresent = (await fs.stat(snapshotsRoot(sourceRoot))).isDirectory(); } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  }
  if (!sourcePresent) throw new SnapshotError(`no snapshots exist in ${sourceRoot}`, 'SNAPSHOT_NOT_FOUND', 404);
  const release = await acquireSnapshotLock(sourceRoot);
  try {
    const meta = await resolveSnapshotRef(sourceRoot, { id, at });
    const includeState = meta.includeState !== false;
    const targetInfo = await existingDataForRestore(resolvedTarget);
    const existing = targetInfo.existing;
    if (!dryRun && existing && !overwrite) {
      throw new SnapshotError(
        `restore would replace existing data in ${resolvedTarget} (${targetInfo.entriesCount} stored entries, ${targetInfo.overlay.length} root overlay entries, ${targetInfo.stateFiles.length} state files); pass overwrite:true (--overwrite) to replace the generation and durable state`,
        'RESTORE_REQUIRES_OVERWRITE',
        409,
      );
    }
    const referenced = new Map();
    for (const entry of Object.values(meta.entries)) referenced.set(entry.sha256, entry.bytes);
    if (includeState) for (const entry of Object.values(meta.state)) referenced.set(entry.sha256, entry.bytes);
    for (const [sha, bytes] of referenced) await readSnapshotObject(sourceRoot, sha, bytes);
    const targetStateEntries = includeState ? await currentStateEntries(resolvedTarget) : [];
    const changes = diffEntrySets(
      currentSetFor(targetInfo.manifest, targetStateEntries, includeState),
      snapshotSetFor(meta, { includeState }),
    );
    const plan = [];
    for (const rel of Object.keys(meta.entries).sort()) {
      plan.push({ scope: 'generation', path: rel, bytes: meta.entries[rel].bytes, action: 'restore' });
    }
    if (includeState) {
      for (const rel of Object.keys(meta.state).sort()) {
        plan.push({ scope: 'state', path: `state/${rel}`, bytes: meta.state[rel].bytes, action: 'restore' });
      }
    }
    const restored = plan.map((item) => item.path);
    let safetyBackup = null;
    if (!dryRun && overwrite && backupFile && existing) {
      if (!targetInfo.manifest) {
        const migrated = await migrateStoreV2({ root: resolvedTarget });
        if (!migrated.ok) {
          throw new SnapshotError(`pre-restore store migration failed: ${(migrated.problems ?? []).join('; ') || 'unknown error'}`, 'RESTORE_BACKUP_FAILED', 500);
        }
      }
      const safety = await createBackup({ root: resolvedTarget, includeRuns: true, includeProfiles: true, includeSensitive: true });
      safetyBackup = (await writeBackup(backupFile, safety.bundle)).file;
    }
    let verification = null;
    if (!dryRun) {
      let staging = null;
      let stateSwap = null;
      try {
        if (includeState && Object.keys(meta.state).length) {
          staging = await stageSnapshotState(sourceRoot, resolvedTarget, meta, { rewrite: resolvedTarget !== sourceRoot });
        }
        await transactStore(resolvedTarget, async (baseRoot) => {
          for (const name of await fs.readdir(baseRoot)) {
            await fs.rm(path.join(baseRoot, name), { recursive: true, force: true });
          }
          for (const rel of Object.keys(meta.entries).sort()) {
            const entry = meta.entries[rel];
            let data = await readSnapshotObject(sourceRoot, entry.sha256, entry.bytes);
            if (resolvedTarget !== sourceRoot && isRootConfigJsonRel(rel)) {
              data = rewriteGenerationConfig(sourceRoot, rel, data);
            }
            const target = path.join(baseRoot, ...rel.split('/'));
            await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
            await writeAtomicFile(target, data, { mode: 0o600, dirMode: 0o700 });
          }
          if (includeState) {
            stateSwap = await replaceStateDir(resolvedTarget, staging);
            resetStateBackend(resolvedTarget);
            staging = null;
          }
        }, { reason: 'restore-snapshot' });
      } catch (error) {
        if (stateSwap) {
          await stateSwap.rollback().catch(() => {});
          resetStateBackend(resolvedTarget);
        }
        throw error;
      } finally {
        if (staging) await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
      }
      if (stateSwap) await stateSwap.finalize();
      const storeVerification = await verifyStore(resolvedTarget, { deep: true });
      const stateVerification = verifyState(resolvedTarget);
      verification = {
        ok: storeVerification.ok && stateVerification.ok,
        generation: storeVerification.generation,
        entries: storeVerification.entries,
        problems: [...(storeVerification.problems ?? []), ...(stateVerification.problems ?? [])],
        store: storeVerification,
        state: stateVerification,
      };
    }
    const targetManifest = dryRun ? targetInfo.manifest : await readStoreManifest(resolvedTarget);
    return {
      root: resolvedTarget,
      sourceRoot,
      snapshot: summarizeSnapshot(meta),
      targetInstance,
      dryRun: Boolean(dryRun),
      overwrite: Boolean(overwrite),
      requiresOverwrite: Boolean(existing && !overwrite),
      wouldReplace: Boolean(existing),
      restored,
      plan,
      changes,
      includeState,
      safetyBackup,
      generation: targetManifest?.generation ?? null,
      generationId: targetManifest?.generationId ?? null,
      verified: dryRun ? null : verification?.ok === true,
      verification: dryRun ? null : verification,
    };
  } finally {
    await release();
  }
}
