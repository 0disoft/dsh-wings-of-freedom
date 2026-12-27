/**
 * Transactional data-root store v2.
 *
 * Generations live under <root>/store/v2/generations/<id>. A generation is a
 * complete snapshot of the data root except the store itself: domain trees
 * (runs, profiles, jobs, extensions, packs, audit) plus the root-level config,
 * prompt and lock files that modules may mutate inside a transaction.
 *
 * Mutations happen in a fresh generation. commit() hashes every entry, writes
 * manifest.json atomically, swaps the current generation pointer and mirrors
 * root-level config/prompt/lock files back to the data root. Readers never read
 * pre-store legacy domain files; migrateStoreV2 is the only importer.
 */
import fs from 'node:fs/promises';
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { writeAtomicFile } from './atomic-file.js';

export const STORE_V2_SCHEMA = 'wings-store/v2';
export const STORE_V2_VERSION = 2;
export const STORE_V2_DIR = 'store/v2';
export const STORE_DOMAIN_ENTRIES = Object.freeze(['runs', 'profiles', 'jobs', 'extensions', 'packs', 'audit', 'eval']);
const DOMAIN_ENTRY_SET = new Set(STORE_DOMAIN_ENTRIES);
const isLegacyAuditEntry = (name) => name === 'scopes' || /^(?:live-requests|gate-audit)\.jsonl(?:\.\d+)?$/.test(name);
const isRootOverlayExcluded = (name) => name === 'store' || DOMAIN_ENTRY_SET.has(name) || isLegacyAuditEntry(name);
const LOCK_TIMEOUT_MS = 15000;
const LOCK_INCOMPLETE_STALE_MS = 1000;
const transactionContext = new AsyncLocalStorage();

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function storeV2Root(root) {
  return path.join(root, ...STORE_V2_DIR.split('/'));
}

export function storeCurrentDir(root) {
  return path.join(storeV2Root(root), 'current');
}

export function storeManifestPath(root) {
  return path.join(storeV2Root(root), 'manifest.json');
}

export function storeLockPath(root) {
  return path.join(storeV2Root(root), 'lock');
}

export function storeGenerationDir(root, generationId) {
  return path.join(storeV2Root(root), 'generations', generationId);
}

function safeKey(key) {
  const raw = String(key ?? '');
  const value = raw.replace(/\\/g, '/');
  if (!value || value.includes('\0') || path.posix.isAbsolute(value) || /^[A-Za-z]:/.test(value)) throw new Error(`store key is invalid: ${key}`);
  const parts = value.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) throw new Error(`store key is invalid: ${key}`);
  return parts.join('/');
}

function resolveKey(base, key) {
  const safe = safeKey(key);
  const target = path.resolve(base, ...safe.split('/'));
  const resolvedBase = path.resolve(base);
  if (target !== resolvedBase && !target.startsWith(`${resolvedBase}${path.sep}`)) throw new Error(`store key escapes root: ${key}`);
  return { key: safe, target };
}

async function walkFiles(base, rel = '', out = []) {
  let entries;
  try { entries = await fs.readdir(path.join(base, rel), { withFileTypes: true }); } catch (error) {
    if (error?.code === 'ENOENT') return out;
    throw error;
  }
  for (const entry of entries) {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) await walkFiles(base, next, out);
    else if (entry.isFile()) out.push(next);
  }
  return out;
}

async function syncEntry(source, target) {
  const stat = await fs.lstat(source);
  if (stat.isDirectory()) {
    const temp = `${target}.store-sync-${process.pid}-${randomBytes(4).toString('hex')}`;
    await fs.cp(source, temp, { recursive: true, dereference: false, preserveTimestamps: true });
    await fs.rm(target, { recursive: true, force: true });
    await fs.rename(temp, target);
    return;
  }
  if (!stat.isFile()) return;
  await writeAtomicFile(target, await fs.readFile(source), { mode: stat.mode & 0o777, dirMode: 0o700 });
  await fs.utimes(target, stat.atime, stat.mtime).catch(() => {});
}

/** Remove a staging generation even when a test or user made directories read-only. */
async function removeTree(target) {
  if (!target) return;
  try { await fs.rm(target, { recursive: true, force: true }); return; } catch { /* fall through to unlock */ }
  const unlock = async (entry) => {
    try {
      const stat = await fs.lstat(entry);
      if (!stat.isDirectory()) return;
      await fs.chmod(entry, stat.mode | 0o700).catch(() => {});
      for (const child of await fs.readdir(entry).catch(() => [])) await unlock(path.join(entry, child));
    } catch { /* best effort */ }
  };
  await unlock(target);
  await fs.rm(target, { recursive: true, force: true }).catch(() => {});
}

async function mirrorRoot(fromDir, toRoot, parentDir = null) {
  const sourceEntries = await fs.readdir(fromDir, { withFileTypes: true });
  const keep = new Set();
  for (const entry of sourceEntries) {
    if (isRootOverlayExcluded(entry.name) || /^wings-pre-.*\.json$/.test(entry.name)) continue;
    keep.add(entry.name);
    await syncEntry(path.join(fromDir, entry.name), path.join(toRoot, entry.name));
  }
  if (!parentDir) return;
  // Only remove root-level entries this generation previously owned; unrelated
  // files created in the data root concurrently are left for the next overlay.
  let parentEntries = [];
  try { parentEntries = await fs.readdir(parentDir, { withFileTypes: true }); } catch { return; }
  for (const entry of parentEntries) {
    if (isRootOverlayExcluded(entry.name) || keep.has(entry.name) || /^wings-pre-.*\.json$/.test(entry.name)) continue;
    try { await fs.rm(path.join(toRoot, entry.name), { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

async function overlayRootEntries(dataRoot, dir) {
  const entries = await fs.readdir(dataRoot, { withFileTypes: true });
  const keep = new Set();
  for (const entry of entries) {
    if (isRootOverlayExcluded(entry.name) || /^wings-pre-.*\.json$/.test(entry.name)) continue;
    keep.add(entry.name);
    const source = path.join(dataRoot, entry.name);
    const target = path.join(dir, entry.name);
    await fs.rm(target, { recursive: true, force: true });
    await fs.cp(source, target, { recursive: true, dereference: false, preserveTimestamps: true });
  }
  const generationEntries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of generationEntries) {
    if (isRootOverlayExcluded(entry.name) || keep.has(entry.name) || /^wings-pre-.*\.json$/.test(entry.name)) continue;
    await fs.rm(path.join(dir, entry.name), { recursive: true, force: true });
  }
}

async function copyRootOverlay(dataRoot, generationDir, { includeDomains = false } = {}) {
  let entries = [];
  try { entries = await fs.readdir(dataRoot, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.name === 'store') continue;
    if (!includeDomains && isRootOverlayExcluded(entry.name)) continue;
    if (/^wings-pre-.*\.json$/.test(entry.name)) continue;
    const source = path.join(dataRoot, entry.name);
    const target = path.join(generationDir, entry.name);
    await fs.rm(target, { recursive: true, force: true });
    await fs.cp(source, target, { recursive: true, dereference: false, preserveTimestamps: true });
  }
}

async function copyAuditLegacy(dataRoot, generationDir) {
  const auditDir = path.join(generationDir, 'audit');
  let entries = [];
  try { entries = await fs.readdir(dataRoot, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (!isLegacyAuditEntry(entry.name)) continue;
    if (entry.name === 'scopes' && !entry.isDirectory()) continue;
    if (entry.name !== 'scopes' && !entry.isFile()) continue;
    await fs.mkdir(auditDir, { recursive: true, mode: 0o700 });
    await fs.cp(path.join(dataRoot, entry.name), path.join(auditDir, entry.name), {
      recursive: entry.isDirectory(),
      dereference: false,
      preserveTimestamps: true,
    });
  }
}

async function entryMap(generationDir) {
  const files = await walkFiles(generationDir);
  const entries = {};
  for (const key of files.sort()) {
    const data = await fs.readFile(path.join(generationDir, ...key.split('/')));
    entries[key] = { sha256: sha256(data), bytes: data.length };
  }
  return entries;
}

function manifestConfig(dataRoot, generationDir) {
  for (const base of [generationDir, dataRoot]) {
    try {
      const raw = readFileSync(path.join(base, 'wings.config.json'));
      let revision = null;
      try {
        const parsed = JSON.parse(raw.toString('utf8'));
        if (Number.isInteger(parsed?.revision)) revision = parsed.revision;
      } catch { /* invalid config JSON still has a stable hash */ }
      return { revision, sha256: sha256(raw) };
    } catch { /* try the other copy */ }
  }
  return { revision: null, sha256: null };
}

async function writeManifest(root, manifest) {
  const file = storeManifestPath(root);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const body = `${JSON.stringify(manifest, null, 2)}\n`;
  const handle = await fs.open(tmp, 'w', 0o600);
  try {
    await handle.writeFile(body, 'utf8');
    await handle.sync();
  } finally { await handle.close(); }
  await fs.rename(tmp, file);
  try {
    const dir = await fs.open(storeV2Root(root), 'r');
    try { await dir.sync(); } finally { await dir.close(); }
  } catch { /* directory fsync is best effort */ }
}

async function swapCurrent(root, generationId) {
  const current = storeCurrentDir(root);
  const tmp = `${current}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const target = path.join('generations', generationId);
  await fs.rm(tmp, { force: true }).catch(() => {});
  try { await fs.symlink(target, tmp, 'dir'); } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    await fs.rm(tmp, { force: true }).catch(() => {});
    await fs.symlink(target, tmp, 'dir');
  }
  await fs.rename(tmp, current);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

async function tryCreateLock(root, file, payload) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmp, payload, { mode: 0o600 });
    try {
      await fs.link(tmp, file);
      return true;
    } catch (error) {
      if (error?.code === 'EEXIST') return false;
      if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'EACCES'].includes(error?.code)) throw error;
    }
    let handle = null;
    try {
      handle = await fs.open(file, 'wx', 0o600);
      await handle.writeFile(payload, 'utf8');
      return true;
    } catch (error) {
      if (error?.code === 'EEXIST') return false;
      throw error;
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}

async function acquireLock(root) {
  await fs.mkdir(storeV2Root(root), { recursive: true, mode: 0o700 });
  const file = storeLockPath(root);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    const token = randomBytes(8).toString('hex');
    const payload = `${JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() })}\n`;
    if (await tryCreateLock(root, file, payload)) {
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        try {
          const raw = await fs.readFile(file, 'utf8');
          let meta = null;
          try { meta = JSON.parse(raw); } catch { /* ignore malformed lock */ }
          if (meta?.token && meta.token !== token) return;
        } catch { /* lock was already removed or replaced */ }
        await fs.rm(file, { force: true }).catch(() => {});
      };
    }
    let stale = false;
    try {
      const [raw, stat] = await Promise.all([fs.readFile(file, 'utf8').catch(() => ''), fs.stat(file)]);
      let meta = null;
      try { meta = JSON.parse(raw); } catch { /* incomplete or malformed lock */ }
      const pid = Number.isInteger(meta?.pid) ? meta.pid : null;
      const age = Date.now() - stat.mtimeMs;
      stale = pid !== null ? !pidAlive(pid) : age > LOCK_INCOMPLETE_STALE_MS;
    } catch (statError) {
      if (statError?.code === 'ENOENT') continue;
      throw statError;
    }
    if (stale) {
      const trash = `${file}.stale.${process.pid}.${randomBytes(3).toString('hex')}`;
      try { await fs.rename(file, trash); await fs.rm(trash, { force: true }); } catch { /* another writer won */ }
      continue;
    }
    if (Date.now() > deadline) throw Object.assign(new Error('store v2 is locked by another writer'), { code: 'STORE_LOCKED', status: 409 });
    await sleep(20);
  }
}

export async function readStoreManifest(root) {
  try {
    const raw = JSON.parse(await fs.readFile(storeManifestPath(root), 'utf8'));
    if (!isObject(raw) || raw.schema !== STORE_V2_SCHEMA) return null;
    return raw;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function newGenerationId() {
  return `gen-${Date.now().toString(36)}-${randomBytes(5).toString('hex')}`;
}

async function initialGeneration(root) {
  const manifest = await readStoreManifest(root);
  if (manifest) return manifest;
  const release = await acquireLock(root);
  try {
    const raced = await readStoreManifest(root);
    if (raced) return raced;
    await fs.mkdir(path.join(storeV2Root(root), 'generations'), { recursive: true, mode: 0o700 });
    const generationId = newGenerationId();
    const dir = storeGenerationDir(root, generationId);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await copyRootOverlay(root, dir);
    const entries = await entryMap(dir);
    const now = new Date().toISOString();
    const next = {
      schema: STORE_V2_SCHEMA,
      schemaVersion: STORE_V2_VERSION,
      generation: 0,
      generationId,
      parentGeneration: null,
      createdAt: now,
      reason: 'init',
      config: manifestConfig(root, dir),
      entries,
      history: [{ generation: 0, generationId, parentGeneration: null, createdAt: now, reason: 'init' }],
    };
    await writeManifest(root, next);
    await swapCurrent(root, generationId);
    return next;
  } finally { await release(); }
}

export async function ensureStore(root) {
  return initialGeneration(root);
}

function activeTransaction(root) {
  const ctx = transactionContext.getStore();
  if (!ctx || ctx.done) return null;
  const target = path.resolve(root);
  const dataRoot = path.resolve(ctx.dataRoot);
  const txRoot = path.resolve(ctx.rootDir);
  if (target === dataRoot || target === txRoot || target.startsWith(`${txRoot}${path.sep}`) || target.startsWith(`${storeV2Root(dataRoot)}${path.sep}`)) return ctx;
  return null;
}

export async function withStoreRead(root, fn) {
  const active = activeTransaction(root);
  if (active) return fn(active.rootDir, active);
  const dataRoot = path.resolve(root);
  const manifest = await ensureStore(dataRoot);
  if (!manifest) throw new Error('store v2 manifest is unavailable');
  return fn(storeCurrentDir(dataRoot), { manifest, dataRoot });
}

/** Read-only variant: returns null when no store generation exists yet. */
export async function withStoreReadExisting(root, fn) {
  const active = activeTransaction(root);
  if (active) return fn(active.rootDir, active);
  const dataRoot = path.resolve(root);
  const manifest = await readStoreManifest(dataRoot).catch(() => null);
  if (!manifest) return null;
  return fn(storeCurrentDir(dataRoot), { manifest, dataRoot });
}

export async function transactStore(root, fn, { reason = 'transaction' } = {}) {
  const active = activeTransaction(root);
  if (active) return fn(active.rootDir, active.tx);
  const dataRoot = path.resolve(root);
  await ensureStore(dataRoot);
  const release = await acquireLock(dataRoot);
  let dir = null;
  let generationId = null;
  let committed = false;
  let aborted = false;
  let context = null;
  try {
    const manifest = await readStoreManifest(dataRoot);
    if (!manifest) throw new Error('store v2 manifest is unavailable');
    generationId = newGenerationId();
    dir = storeGenerationDir(dataRoot, generationId);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const parentDir = storeGenerationDir(dataRoot, manifest.generationId);
    if (existsSync(parentDir)) await fs.cp(parentDir, dir, { recursive: true, dereference: false, preserveTimestamps: true });
    // Root-level config, prompts and lock files are authoritative in the data root
    // until a transaction commits them back.
    await overlayRootEntries(dataRoot, dir);
    const initialConfig = await fs.readFile(path.join(dir, 'wings.config.json')).catch(() => null);
    const initialConfigHash = initialConfig ? sha256(initialConfig) : null;
    const tx = {
      id: generationId,
      generationId,
      parentGeneration: manifest.generationId,
      generation: (Number(manifest.generation) || 0) + 1,
      dataRoot,
      rootDir: dir,
      async read(key, options = {}) {
        const { target } = resolveKey(dir, key);
        const data = await fs.readFile(target);
        return options.encoding === 'utf8' ? data.toString('utf8') : data;
      },
      async put(key, data) {
        const { target } = resolveKey(dir, key);
        await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        await writeAtomicFile(target, data, { mode: 0o600 });
      },
      async remove(key) {
        const { target } = resolveKey(dir, key);
        await fs.rm(target, { recursive: true, force: true });
      },
      async list(prefix = '') {
        const safePrefix = prefix ? safeKey(String(prefix).replace(/\/+$/, '')) : '';
        const files = await walkFiles(dir);
        return files.filter((file) => !safePrefix || file === safePrefix || file.startsWith(`${safePrefix.replace(/\/$/, '')}/`));
      },
      async commit() {
        if (committed) return null;
        const stagedConfig = await fs.readFile(path.join(dir, 'wings.config.json')).catch(() => null);
        if ((stagedConfig ? sha256(stagedConfig) : null) === initialConfigHash) {
          const rootConfig = await fs.readFile(path.join(dataRoot, 'wings.config.json')).catch(() => null);
          if (rootConfig && sha256(rootConfig) !== initialConfigHash) {
            await writeAtomicFile(path.join(dir, 'wings.config.json'), rootConfig, { mode: 0o600 });
          }
        }
        const entries = await entryMap(dir);
        const now = new Date().toISOString();
        const history = Array.isArray(manifest.history) ? manifest.history.slice() : [];
        history.push({ generation: tx.generation, generationId, parentGeneration: manifest.generationId, createdAt: now, reason, entries: Object.keys(entries).length });
        const next = {
          schema: STORE_V2_SCHEMA,
          schemaVersion: STORE_V2_VERSION,
          generation: tx.generation,
          generationId,
          parentGeneration: manifest.generationId,
          createdAt: now,
          reason,
          config: manifestConfig(dataRoot, dir),
          entries,
          history,
        };
        await writeManifest(dataRoot, next);
        await swapCurrent(dataRoot, generationId);
        committed = true;
        await mirrorRoot(dir, dataRoot, parentDir);
        return next;
      },
      async abort() {
        if (committed || aborted) return;
        aborted = true;
        await removeTree(dir);
      },
    };
    context = { dataRoot, rootDir: dir, tx, done: false };
    const value = await transactionContext.run(context, () => fn(dir, tx));
    if (!committed && !aborted) await tx.commit();
    if (aborted) await removeTree(dir);
    return value;
  } catch (error) {
    if (dir) {
      if (aborted) await removeTree(dir);
      else if (!committed) {
        const current = await readStoreManifest(dataRoot).catch(() => null);
        if (current?.generationId !== generationId) await removeTree(dir);
      }
    }
    throw error;
  } finally {
    if (context) context.done = true;
    await release();
  }
}

export async function beginGeneration(root, options = {}) {
  const store = createStoreV2(root);
  return store.beginGeneration(options);
}

export async function readStoreFile(root, key, options = {}) {
  return withStoreRead(root, async (base) => {
    const { target } = resolveKey(base, key);
    const data = await fs.readFile(target);
    return options.encoding === 'utf8' ? data.toString('utf8') : data;
  });
}

export async function listStoreFiles(root, prefix = '') {
  return withStoreRead(root, async (base) => {
    const files = await walkFiles(base);
    const safePrefix = prefix ? safeKey(String(prefix).replace(/\/+$/, '')) : '';
    return files.filter((file) => !safePrefix || file === safePrefix || file.startsWith(`${safePrefix.replace(/\/$/, '')}/`));
  });
}

export async function verifyStore(root, { deep = true } = {}) {
  const manifest = await readStoreManifest(root);
  const problems = [];
  if (!manifest) return { ok: false, manifest: null, generation: null, generationId: null, problems: ['store v2 manifest is missing'] };
  if (manifest.schema !== STORE_V2_SCHEMA) problems.push(`manifest schema must be ${STORE_V2_SCHEMA}`);
  if (manifest.schemaVersion !== STORE_V2_VERSION) problems.push(`manifest schemaVersion must be ${STORE_V2_VERSION}`);
  const generationId = typeof manifest.generationId === 'string' ? manifest.generationId : '';
  const validGenerationId = Boolean(generationId) && !/[\\/]/.test(generationId) && generationId !== '.' && generationId !== '..';
  if (!generationId) problems.push('manifest generationId is missing');
  else if (!validGenerationId) problems.push(`manifest generationId is invalid: ${generationId}`);
  const dir = validGenerationId ? storeGenerationDir(root, generationId) : null;
  if (!dir || !existsSync(dir)) problems.push(`generation directory is missing: ${manifest.generationId}`);
  else {
    const entries = isObject(manifest.entries) ? manifest.entries : {};
    if (deep) {
      for (const [key, meta] of Object.entries(entries)) {
        if (!isObject(meta) || typeof meta.sha256 !== 'string' || !Number.isInteger(meta.bytes)) {
          problems.push(`${key}: manifest entry is invalid`);
          continue;
        }
        try {
          const { target } = resolveKey(dir, key);
          const data = await fs.readFile(target);
          if (data.length !== meta.bytes) problems.push(`${key}: byte count mismatch`);
          if (sha256(data) !== meta.sha256) problems.push(`${key}: sha256 mismatch`);
        } catch (error) {
          if (error?.message?.startsWith('store key')) problems.push(`${key}: invalid manifest key`);
          else problems.push(`${key}: ${error?.code ?? error?.message ?? error}`);
        }
      }
      const actual = await walkFiles(dir);
      for (const key of actual) if (!Object.hasOwn(entries, key)) problems.push(`${key}: missing from manifest`);
    }
  }
  const current = storeCurrentDir(root);
  try {
    const target = await fs.readlink(current);
    if (path.basename(target) !== generationId) problems.push('current pointer does not match manifest generation');
  } catch (error) {
    if (error?.code === 'ENOENT') problems.push('current pointer is missing');
    else problems.push(`current pointer is unreadable: ${error?.message ?? error}`);
  }
  return {
    ok: problems.length === 0,
    manifest,
    generation: manifest.generation ?? null,
    generationId: manifest.generationId ?? null,
    entries: isObject(manifest.entries) ? Object.keys(manifest.entries).length : 0,
    problems,
  };
}

export async function listStoreGenerations(root) {
  const manifest = await readStoreManifest(root);
  return Array.isArray(manifest?.history) ? manifest.history : [];
}

/** Mirror an out-of-transaction config write into the active generation and manifest. */
export function refreshStoreManifestConfig(root) {
  const manifestFile = storeManifestPath(root);
  if (!existsSync(manifestFile)) return false;
  try {
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    if (!manifest || manifest.schema !== STORE_V2_SCHEMA) return false;
    const raw = readFileSync(path.join(root, 'wings.config.json'));
    const parsed = JSON.parse(raw.toString('utf8'));
    const generationDir = manifest.generationId ? storeGenerationDir(root, manifest.generationId) : null;
    if (generationDir && existsSync(generationDir)) {
      const target = path.join(generationDir, 'wings.config.json');
      const tempConfig = `${target}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tempConfig, raw, { mode: 0o600 });
      renameSync(tempConfig, target);
      if (!isObject(manifest.entries)) manifest.entries = {};
      manifest.entries['wings.config.json'] = { sha256: sha256(raw), bytes: raw.length };
    }
    manifest.config = { revision: Number.isInteger(parsed?.revision) ? parsed.revision : null, sha256: sha256(raw) };
    const temp = `${manifestFile}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temp, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(temp, manifestFile);
    return true;
  } catch {
    return false;
  }
}

async function snapshotStore(root, { destDir = null } = {}) {
  const active = activeTransaction(root);
  const dataRoot = active ? active.dataRoot : path.resolve(root);
  if (active) {
    const manifest = active.tx.manifest ?? await readStoreManifest(dataRoot);
    if (destDir) { await fs.rm(destDir, { recursive: true, force: true }); await fs.cp(active.rootDir, destDir, { recursive: true, dereference: false, preserveTimestamps: true }); }
    return { manifest, generationId: active.tx.generationId, rootDir: destDir ?? active.rootDir, directory: destDir ?? active.rootDir };
  }
  const release = await acquireLock(dataRoot);
  try {
    const manifest = await readStoreManifest(dataRoot);
    if (!manifest) throw new Error('store v2 manifest is unavailable');
    const source = storeGenerationDir(dataRoot, manifest.generationId);
    if (destDir) {
      await fs.rm(destDir, { recursive: true, force: true });
      await fs.cp(source, destDir, { recursive: true, dereference: false, preserveTimestamps: true });
    }
    const directory = destDir ?? storeCurrentDir(dataRoot);
    return { manifest, generationId: manifest.generationId, rootDir: directory, directory };
  } finally { await release(); }
}

export function createStoreV2(root) {
  if (!root) throw new Error('store v2 requires a data root');
  const dataRoot = path.resolve(root);
  return {
    root: dataRoot,
    storeRoot: storeV2Root(dataRoot),
    currentDir: () => storeCurrentDir(dataRoot),
    manifest: () => readStoreManifest(dataRoot),
    ensure: () => ensureStore(dataRoot),
    beginGeneration: async (options = {}) => {
      const held = {};
      let releaseLock = null;
      let generationId = null;
      let dir = null;
      // beginGeneration is exposed for callers that want manual commit/abort;
      // transactStore is the preferred shortcut.
      await ensureStore(dataRoot);
      releaseLock = await acquireLock(dataRoot);
      try {
        const manifest = await readStoreManifest(dataRoot);
        if (!manifest) throw new Error('store v2 manifest is unavailable');
        generationId = newGenerationId();
        dir = storeGenerationDir(dataRoot, generationId);
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        const parentDir = storeGenerationDir(dataRoot, manifest.generationId);
        if (existsSync(parentDir)) await fs.cp(parentDir, dir, { recursive: true, dereference: false, preserveTimestamps: true });
        await overlayRootEntries(dataRoot, dir);
        held.manifest = manifest; held.dir = dir; held.committed = false; held.release = releaseLock;
        const tx = {
          id: generationId, generationId, parentGeneration: manifest.generationId,
          generation: (Number(manifest.generation) || 0) + 1, dataRoot, rootDir: dir,
          read: async (key, options = {}) => { const { target } = resolveKey(dir, key); const data = await fs.readFile(target); return options.encoding === 'utf8' ? data.toString('utf8') : data; },
          put: async (key, data) => { const { target } = resolveKey(dir, key); await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 }); await writeAtomicFile(target, data, { mode: 0o600 }); },
          remove: async (key) => { const { target } = resolveKey(dir, key); await fs.rm(target, { recursive: true, force: true }); },
          list: async (prefix = '') => { const files = await walkFiles(dir); const safePrefix = prefix ? safeKey(String(prefix).replace(/\/+$/, '')) : ''; return files.filter((file) => !safePrefix || file === safePrefix || file.startsWith(`${safePrefix}/`)); },
          commit: async () => {
            if (held.committed) return null;
            try {
              const entries = await entryMap(dir);
              const now = new Date().toISOString();
              const history = Array.isArray(manifest.history) ? manifest.history.slice() : [];
              history.push({ generation: (Number(manifest.generation) || 0) + 1, generationId, parentGeneration: manifest.generationId, createdAt: now, reason: options.reason ?? 'transaction', entries: Object.keys(entries).length });
              const next = { schema: STORE_V2_SCHEMA, schemaVersion: STORE_V2_VERSION, generation: (Number(manifest.generation) || 0) + 1, generationId, parentGeneration: manifest.generationId, createdAt: now, reason: options.reason ?? 'transaction', config: manifestConfig(dataRoot, dir), entries, history };
              await writeManifest(dataRoot, next);
              await swapCurrent(dataRoot, generationId);
              held.committed = true;
              await mirrorRoot(dir, dataRoot, parentDir);
              if (held.release) await held.release();
              held.release = null;
              return next;
            } catch (error) {
              if (held.release) await held.release();
              held.release = null;
              throw error;
            }
          },
          abort: async () => {
            try {
              if (held.committed) return;
              await removeTree(dir);
              held.committed = true;
            } finally {
              if (held.release) await held.release();
              held.release = null;
            }
          },
        };
        return tx;
      } catch (error) {
        if (releaseLock) await releaseLock();
        if (dir) await removeTree(dir);
        throw error;
      }
    },
    commit: async (tx) => tx.commit(),
    abort: async (tx) => tx.abort(),
    read: (key, options = {}) => readStoreFile(dataRoot, key, options),
    list: (prefix = '') => listStoreFiles(dataRoot, prefix),
    remove: (key) => transactStore(dataRoot, async (dir) => { const { target } = resolveKey(dir, key); await fs.rm(target, { recursive: true, force: true }); }, { reason: 'remove' }),
    write: (key, data) => transactStore(dataRoot, async (dir) => { const { target } = resolveKey(dir, key); await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 }); await writeAtomicFile(target, data, { mode: 0o600 }); }, { reason: 'write' }),
    snapshot: (options = {}) => snapshotStore(dataRoot, options),
    verify: (options = {}) => verifyStore(dataRoot, options),
  };
}

export async function migrateStoreV2({ root, dryRun = false } = {}) {
  if (!root) throw new Error('store v2 migration requires a data root');
  const dataRoot = path.resolve(root);
  const existing = await readStoreManifest(dataRoot);
  if (existing) {
    const verification = await verifyStore(dataRoot);
    return {
      ok: verification.ok,
      already: true,
      dryRun: Boolean(dryRun),
      root: dataRoot,
      generation: existing.generation ?? null,
      generationId: existing.generationId,
      entries: verification.entries,
      counts: null,
      problems: verification.problems,
    };
  }
  const counts = {};
  for (const name of ['runs', 'profiles', 'jobs', 'extensions', 'packs']) {
    const dir = path.join(dataRoot, name);
    counts[name] = existsSync(dir) ? (await walkFiles(dir)).length : 0;
  }
  counts.audit = (await fs.readdir(dataRoot, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isFile() && isLegacyAuditEntry(entry.name)).length;
  if (dryRun) {
    return { ok: true, already: false, dryRun: true, root: dataRoot, generation: null, generationId: null, entries: null, counts, problems: [] };
  }
  const release = await acquireLock(dataRoot);
  try {
    const raced = await readStoreManifest(dataRoot);
    if (raced) return { ok: true, already: true, dryRun: false, root: dataRoot, generation: raced.generation ?? null, generationId: raced.generationId, entries: Object.keys(raced.entries ?? {}).length, counts, problems: [] };
    await fs.mkdir(path.join(storeV2Root(dataRoot), 'generations'), { recursive: true, mode: 0o700 });
    const generationId = newGenerationId();
    const dir = storeGenerationDir(dataRoot, generationId);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await copyRootOverlay(dataRoot, dir);
    for (const name of ['runs', 'profiles', 'jobs', 'extensions', 'packs']) {
      const source = path.join(dataRoot, name);
      if (existsSync(source)) await fs.cp(source, path.join(dir, name), { recursive: true, dereference: false, preserveTimestamps: true });
    }
    await copyAuditLegacy(dataRoot, dir);
    const entries = await entryMap(dir);
    const now = new Date().toISOString();
    const manifest = {
      schema: STORE_V2_SCHEMA,
      schemaVersion: STORE_V2_VERSION,
      generation: 1,
      generationId,
      parentGeneration: null,
      createdAt: now,
      reason: 'migrate-v2',
      config: manifestConfig(dataRoot, dir),
      entries,
      history: [{ generation: 1, generationId, parentGeneration: null, createdAt: now, reason: 'migrate-v2', entries: Object.keys(entries).length }],
    };
    await writeManifest(dataRoot, manifest);
    await swapCurrent(dataRoot, generationId);
    const verification = await verifyStore(dataRoot);
    return {
      ok: verification.ok,
      already: false,
      dryRun: false,
      root: dataRoot,
      generation: 1,
      generationId,
      entries: Object.keys(entries).length,
      counts,
      problems: verification.problems,
      manifest,
    };
  } finally { await release(); }
}

export default createStoreV2;
