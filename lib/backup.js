/**
 * Portable backup bundle v3 for Store v2 generations.
 *
 * A v3 bundle is a snapshot of one complete Store v2 generation: config,
 * prompts, runs, profiles, jobs, extensions, packs, audit logs, lock files and
 * the source store manifest. Sensitive config such as scope.local.txt,
 * session.key, and apiKey-like JSON fields stays out unless includeSensitive
 * is explicitly enabled. Restore validates every hash and atomically replaces
 * a whole generation inside one store transaction; it never skips individual
 * files. Existing data must be replaced explicitly with overwrite, and a
 * backupFile safety backup is written before replacement when requested.
 * Version 1 and 2 bundles are rejected at runtime; use readLegacyBackup() and
 * migrateBackupBundle() to convert them offline.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { isSafePathSegment } from './paths.js';
import { writeAtomicFile } from './atomic-file.js';
import {
  createStoreV2,
  migrateStoreV2,
  readStoreManifest,
  STORE_V2_SCHEMA,
  transactStore,
} from './store-v2.js';
import { listStateFilesSync, readStateBufferSync, resetStateBackend, stateRoot, STATE_DIRS, STATE_SCHEMA, STATE_VERSION } from './state/core.js';

export const BACKUP_FORMAT = 'wings-backup';
export const BACKUP_VERSION = 3;

const LEGACY_VERSIONS = [1, 2];
const LEGACY_ROOT_CONFIG_FILES = ['arm.json', 'gate.json', 'live.json', 'audit.json', 'scope.txt'];
const V2_ROOT_CONFIG_FILES = ['wings.config.json', 'policy-pack.json'];
const SENSITIVE_CONFIG_FILES = ['scope.local.txt'];
const SESSION_KEY_FILE = 'session.key';
const SENSITIVE_KEY = /(?:api[_-]?key|token|secret|password|passwd|authorization)$/i;
const STORE_DOMAIN_DIRS = new Set(['runs', 'profiles', 'jobs', 'extensions', 'packs', 'audit', 'eval']);
const LEGACY_AUDIT_ENTRIES = new Set(['live-requests.jsonl', 'gate-audit.jsonl', 'scopes']);

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function safeRelative(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\\') || rel.includes('\0') || path.posix.isAbsolute(rel)) return false;
  return rel.split('/').every((part) => part && part !== '.' && part !== '..' && isSafePathSegment(part));
}

function normalizeRef(value) {
  if (typeof value !== 'string') return null;
  let rel = value.trim().replace(/\\/g, '/');
  while (rel.startsWith('./')) rel = rel.slice(2);
  return safeRelative(rel) ? rel : null;
}

function rootRelativeRef(root, value) {
  const rel = normalizeRef(value);
  if (rel) return rel;
  if (!root || typeof value !== 'string' || !path.isAbsolute(value)) return null;
  const relative = path.relative(path.resolve(root), path.resolve(value));
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  return normalizeRef(relative.split(path.sep).join('/'));
}

function scopeFileOf(gate, root = null) {
  return rootRelativeRef(root, gate?.authorization?.file);
}

function scopeRefsOfWingsConfig(config, root = null) {
  const refs = [];
  for (const file of [config?.gate?.authorization?.file, config?.authorization?.file]) {
    const rel = rootRelativeRef(root, file);
    if (rel) refs.push(rel);
  }
  return refs;
}

function packFileRef(value, root = null) {
  const candidate = typeof value === 'string'
    ? value
    : (value && typeof value === 'object' && !Array.isArray(value) ? (value.file ?? value.path) : null);
  return rootRelativeRef(root, candidate);
}

function packRefsOfWingsConfig(config, root = null) {
  const refs = [];
  for (const value of [config?.policyPack, config?.policyPackFile, config?.gate?.policyPack]) {
    const rel = packFileRef(value, root);
    if (rel) refs.push(rel);
  }
  return refs;
}

function scopeOfPolicyPack(pack, root = null) {
  return rootRelativeRef(root, pack?.scope?.authorization?.file);
}

function resolvePackRelative(baseRel, ref) {
  const rel = normalizeRef(ref);
  if (!rel) return null;
  const baseDir = baseRel ? path.posix.dirname(baseRel) : '.';
  const joined = path.posix.normalize(path.posix.join(baseDir === '.' ? '' : baseDir, rel));
  return safeRelative(joined) ? joined : null;
}

function packExtendRefs(pack) {
  const refs = [];
  for (const ref of Array.isArray(pack?.extends) ? pack.extends : []) {
    if (typeof ref === 'string') refs.push(ref);
    else if (ref && typeof ref === 'object' && typeof (ref.file ?? ref.path) === 'string') refs.push(ref.file ?? ref.path);
    else if (ref && typeof ref === 'object' && (Array.isArray(ref.extends) || ref.scope)) refs.push(ref);
  }
  return refs;
}

function collectBundlePackRefs(pack, baseRel, add, readJson, visited = new Set()) {
  if (!pack || typeof pack !== 'object') return;
  const scopeRel = scopeOfPolicyPack(pack);
  if (scopeRel) {
    add(scopeRel);
    const target = resolvePackRelative(baseRel, scopeRel);
    if (target && target !== scopeRel) add(target);
  }
  for (const ref of packExtendRefs(pack)) {
    if (ref && typeof ref === 'object') {
      collectBundlePackRefs(ref, baseRel, add, readJson, visited);
      continue;
    }
    const target = resolvePackRelative(baseRel, ref);
    if (!target || visited.has(target)) continue;
    visited.add(target);
    const raw = readJson(target);
    if (raw) {
      add(target);
      collectBundlePackRefs(raw, target, add, readJson, visited);
    }
  }
}

function bundleJson(bundle, rel) {
  const raw = bundle?.files?.[rel];
  if (typeof raw !== 'string' || raw.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(raw)) return null;
  try {
    return JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

function bundleExtraAllowed(bundle, version) {
  const refs = new Set();
  const add = (rel) => { if (rel) refs.add(rel); };
  const readJson = (rel) => bundleJson(bundle, rel);
  add(scopeFileOf(bundleJson(bundle, 'gate.json')));
  if (version >= 2) {
    const wings = bundleJson(bundle, 'wings.config.json');
    if (wings) {
      for (const rel of scopeRefsOfWingsConfig(wings)) add(rel);
      if (wings.policyPack && typeof wings.policyPack === 'object') collectBundlePackRefs(wings.policyPack, '', add, readJson);
      for (const packRel of packRefsOfWingsConfig(wings)) {
        add(packRel);
        collectBundlePackRefs(bundleJson(bundle, packRel), packRel, add, readJson);
      }
    }
    collectBundlePackRefs(bundleJson(bundle, 'policy-pack.json'), 'policy-pack.json', add, readJson);
  }
  return refs;
}

function isSensitivePath(rel, version = BACKUP_VERSION) {
  return SENSITIVE_CONFIG_FILES.includes(rel) || (version >= 2 && rel === SESSION_KEY_FILE);
}

const PROTECTED_EXTRA_FILES = new Set([
  'runs-index.json',
  'profiles-index.json',
  'wings-pack-lock.json',
  'wings-policy-lock.json',
]);

function isAllowedExtraPath(rel) {
  if (!safeRelative(rel)) return false;
  const parts = rel.split('/');
  const normalizedParts = parts.map((part) => part.replace(/[. ]+$/g, '').toLowerCase());
  if (normalizedParts.some((part) => !part || part.startsWith('.') || part.includes(':'))) return false;
  const normalized = normalizedParts.join('/');
  if (normalizedParts[0] === 'extensions' || normalizedParts[0] === 'node_modules') return false;
  if (normalizedParts[0] === 'packs' && parts.length > 2) return false;
  if (PROTECTED_EXTRA_FILES.has(normalized) || normalized.endsWith('.jsonl')) return false;
  if (/\.lock(?:\.reclaim)?$/.test(normalized)) return false;
  return true;
}

function isAllowedLegacyPath(rel, extraAllowed = null, version = 1) {
  if (!safeRelative(rel)) return false;
  if (extraAllowed?.has?.(rel)) return isAllowedExtraPath(rel);
  if (LEGACY_ROOT_CONFIG_FILES.includes(rel) || SENSITIVE_CONFIG_FILES.includes(rel)) return true;
  if (version >= 2 && (V2_ROOT_CONFIG_FILES.includes(rel) || rel === SESSION_KEY_FILE)) return true;
  if (rel === 'prompts/index.json') return true;
  const parts = rel.split('/');
  if (parts[0] === 'prompts') return parts.length >= 2 && rel.endsWith('.md');
  if (parts[0] === 'profiles') return parts.length === 2 && parts[1].endsWith('.json');
  if (parts[0] === 'runs') return parts.length >= 3;
  return false;
}

const OVERLAY_EXCLUDE = new Set(['store', 'runs', 'profiles', 'jobs', 'extensions', 'packs', 'audit', 'scopes', 'live-requests.jsonl', 'gate-audit.jsonl']);

/** Overlay the current root-level config/prompt/lock files into a snapshot copy. */
async function overlaySnapshotRoot(dataRoot, destDir, baseManifest) {
  let entries = [];
  try { entries = await fs.readdir(dataRoot, { withFileTypes: true }); } catch { return baseManifest; }
  const keep = new Set();
  for (const entry of entries) {
    if (OVERLAY_EXCLUDE.has(entry.name) || /^wings-pre-.*\.json$/.test(entry.name)) continue;
    keep.add(entry.name);
    const target = path.join(destDir, entry.name);
    await fs.rm(target, { recursive: true, force: true });
    await fs.cp(path.join(dataRoot, entry.name), target, { recursive: true, dereference: false, preserveTimestamps: true });
  }
  for (const entry of await fs.readdir(destDir, { withFileTypes: true })) {
    if (OVERLAY_EXCLUDE.has(entry.name) || keep.has(entry.name) || /^wings-pre-.*\.json$/.test(entry.name)) continue;
    await fs.rm(path.join(destDir, entry.name), { recursive: true, force: true });
  }
  const files = await walkAllFiles(destDir);
  const snapshotEntries = {};
  for (const rel of files.sort()) {
    const data = await fs.readFile(path.join(destDir, ...rel.split('/')));
    snapshotEntries[rel] = { sha256: sha256(data), bytes: data.length };
  }
  let config = baseManifest?.config ?? { revision: null, sha256: null };
  try {
    const raw = await fs.readFile(path.join(destDir, 'wings.config.json'));
    const parsed = JSON.parse(raw.toString('utf8'));
    config = { revision: Number.isInteger(parsed?.revision) ? parsed.revision : null, sha256: sha256(raw) };
  } catch { /* leave base config metadata */ }
  return { ...(baseManifest ?? {}), entries: snapshotEntries, config };
}

function isAllowedV3Path(rel) {
  if (!safeRelative(rel)) return false;
  if (rel === 'store' || rel.startsWith('store/')) return false;
  if (rel === 'state') return false;
  if (rel === 'state/locks' || rel.startsWith('state/locks/')) return false;
  if (rel.endsWith('.tmp')) return false;
  return true;
}

function sanitizeConfig(value, removed) {
  if (Array.isArray(value)) return value.map((item) => sanitizeConfig(item, removed));
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    const authorizationConfig = key.toLowerCase() === 'authorization'
      && item && typeof item === 'object' && !Array.isArray(item)
      && Object.keys(item).every((name) => name === 'file' || name === 'maxAgeDays')
      && (item.file === undefined || typeof item.file === 'string')
      && (item.maxAgeDays === undefined || typeof item.maxAgeDays === 'number');
    if (SENSITIVE_KEY.test(key) && !authorizationConfig) { removed.push(key); continue; }
    out[key] = sanitizeConfig(item, removed);
  }
  return out;
}

function normalizeBackupConfig(rel, parsed, root) {
  if (!root || !parsed || typeof parsed !== 'object') return false;
  let changed = false;
  const rewrite = (holder, key) => {
    if (!holder || typeof holder !== 'object') return;
    const current = holder[key];
    const next = rootRelativeRef(root, current);
    if (next && next !== current) { holder[key] = next; changed = true; }
  };
  if (rel === 'gate.json') {
    rewrite(parsed.authorization, 'file');
  } else if (rel === 'wings.config.json') {
    rewrite(parsed.authorization, 'file');
    rewrite(parsed.gate?.authorization, 'file');
    rewrite(parsed, 'policyPackFile');
    if (typeof parsed.policyPack === 'string') {
      const next = rootRelativeRef(root, parsed.policyPack);
      if (next && next !== parsed.policyPack) { parsed.policyPack = next; changed = true; }
    } else if (parsed.policyPack && typeof parsed.policyPack === 'object') {
      rewrite(parsed.policyPack, 'file');
    }
    if (parsed.gate?.policyPack && typeof parsed.gate.policyPack === 'object') rewrite(parsed.gate.policyPack, 'file');
  } else if (parsed.scope && typeof parsed.scope === 'object') {
    rewrite(parsed.scope.authorization, 'file');
  }
  return changed;
}

function isRootConfigJson(rel) {
  if (rel.includes('/')) return false;
  if (!rel.endsWith('.json')) return false;
  if (rel === 'runs-index.json' || rel === 'profiles-index.json') return false;
  if (rel.endsWith('-lock.json')) return false;
  if (/^wings-pre-.*\.json$/.test(rel)) return false;
  return true;
}

async function walkAllFiles(base, rel = '', out = []) {
  let entries;
  try { entries = await fs.readdir(path.join(base, rel), { withFileTypes: true }); } catch (error) {
    if (error?.code === 'ENOENT') return out;
    throw error;
  }
  for (const entry of entries) {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) await walkAllFiles(base, next, out);
    else if (entry.isFile()) out.push(next);
  }
  return out;
}

async function snapshotPayload(root, baseDir, rel, { includeSensitive, warnings }) {
  let data = await fs.readFile(path.join(baseDir, ...rel.split('/')));
  let redacted = false;
  if (isRootConfigJson(rel)) {
    let parsed = null;
    try {
      parsed = JSON.parse(data.toString('utf8'));
    } catch {
      if (!includeSensitive) {
        warnings.push(`${rel} is not valid JSON; skipped because sensitive fields cannot be checked`);
        return null;
      }
    }
    if (parsed && typeof parsed === 'object') {
      let changed = normalizeBackupConfig(rel, parsed, root);
      if (!includeSensitive) {
        const removed = [];
        const sanitized = sanitizeConfig(parsed, removed);
        if (removed.length) {
          parsed = sanitized;
          redacted = true;
          changed = true;
        }
      }
      if (changed) data = Buffer.from(`${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
    }
  }
  return { path: rel, bytes: data.length, sha256: sha256(data), redacted, data };
}

/** Collect a complete Store v2 generation snapshot into an in-memory v3 backup bundle. */
export async function createBackup({ root, includeRuns = true, includeProfiles = true, includeSensitive = false, formatVersion = BACKUP_VERSION } = {}) {
  if (!root) throw new Error('backup root is required');
  if (formatVersion !== BACKUP_VERSION) {
    throw Object.assign(
      new Error(`unsupported backup formatVersion: ${formatVersion}; only format version ${BACKUP_VERSION} can be created; convert legacy v1/v2 bundles offline with migrateBackupBundle()`),
      { code: 'BACKUP_VERSION_UNSUPPORTED' },
    );
  }
  const dataRoot = path.resolve(root);
  const warnings = [];
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-backup-snapshot-'));
  try {
    let snapshot;
    try {
      snapshot = await createStoreV2(dataRoot).snapshot({ destDir: tempDir });
    } catch (error) {
      if (/manifest is unavailable/i.test(error?.message ?? '')) {
        throw Object.assign(
          new Error(`Store v2 is not initialized at ${dataRoot}; run dsh-wings migrate --root ${dataRoot} --to v3 --store before creating a v3 backup`),
          { code: 'STORE_MIGRATION_REQUIRED' },
        );
      }
      throw error;
    }
    const snapshotManifest = await overlaySnapshotRoot(dataRoot, tempDir, snapshot.manifest);
    const files = (await walkAllFiles(tempDir)).sort();
    const sessionKeyPresent = files.includes(SESSION_KEY_FILE);
    if (sessionKeyPresent && !includeSensitive) {
      warnings.push(`${SESSION_KEY_FILE} is excluded from the backup by default; use --include-sensitive to preserve session scope IDs across hosts`);
    }
    const manifest = [];
    const bundleFiles = {};
    for (const rel of files) {
      if (rel.endsWith('.tmp')) continue;
      if (!includeRuns && (rel.startsWith('runs/') || rel === 'runs-index.json')) continue;
      if (!includeProfiles && (rel.startsWith('profiles/') || rel === 'profiles-index.json')) continue;
      if (isSensitivePath(rel, BACKUP_VERSION) && !includeSensitive) continue;
      if (!isAllowedV3Path(rel)) {
        warnings.push(`${rel} is outside the backup allowlist; skipped`);
        continue;
      }
      const payload = await snapshotPayload(dataRoot, tempDir, rel, { includeSensitive, warnings });
      if (!payload) continue;
      manifest.push({ path: payload.path, bytes: payload.bytes, sha256: payload.sha256, ...(payload.redacted ? { redacted: true } : {}) });
      bundleFiles[payload.path] = payload.data.toString('base64');
    }
    let statePresent = false;
    try {
      statePresent = (await fs.stat(stateRoot(dataRoot))).isDirectory();
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (statePresent) {
      for (const rel of listStateFilesSync(dataRoot)) {
        if (rel.endsWith('.tmp')) continue;
        const bundleRel = `state/${rel}`;
        if (!isAllowedV3Path(bundleRel)) {
          warnings.push(`${bundleRel} is outside the backup allowlist; skipped`);
          continue;
        }
        const data = await Promise.resolve(readStateBufferSync(dataRoot, rel));
        if (data === null) continue;
        manifest.push({ path: bundleRel, bytes: data.length, sha256: sha256(data) });
        bundleFiles[bundleRel] = data.toString('base64');
      }
    }
    const includes = {
      config: true,
      runs: Boolean(includeRuns),
      profiles: Boolean(includeProfiles),
      sensitive: Boolean(includeSensitive),
      jobs: true,
      extensions: true,
      packs: true,
      audit: true,
      store: true,
      state: statePresent,
    };
    return {
      bundle: {
        format: BACKUP_FORMAT,
        version: BACKUP_VERSION,
        createdAt: new Date().toISOString(),
        includes,
        storeManifest: snapshotManifest ?? null,
        manifest,
        files: bundleFiles,
      },
      warnings,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

/** Write a bundle with an atomic rename. */
export async function writeBackup(file, bundle) {
  if (!file) throw new Error('backup output file is required');
  const target = path.resolve(file);
  const data = `${JSON.stringify(bundle, null, 2)}\n`;
  await writeAtomicFile(target, data, { dirMode: 0o700 });
  return { file: target, bytes: Buffer.byteLength(data) };
}

/** Collect and write a v3 backup in one call. */
export async function exportBackup({ root, out, includeRuns = true, includeProfiles = true, includeSensitive = false, formatVersion = BACKUP_VERSION } = {}) {
  const { bundle, warnings } = await createBackup({ root, includeRuns, includeProfiles, includeSensitive, formatVersion });
  const written = await writeBackup(out, bundle);
  return { ...written, version: bundle.version, files: bundle.manifest.length, includes: bundle.includes, createdAt: bundle.createdAt, warnings };
}

function decodeV3Entry(bundle, entry, { includeSensitive = false } = {}) {
  if (!entry || typeof entry !== 'object') throw new Error('backup manifest entry is invalid');
  const rel = entry.path;
  if (!isAllowedV3Path(rel)) throw new Error(`backup path is not allowed: ${rel}`);
  if (!safeRelative(rel)) throw new Error(`backup path is unsafe: ${rel}`);
  if (isSensitivePath(rel, BACKUP_VERSION) && !includeSensitive) {
    throw new Error(`sensitive backup path requires includeSensitive: ${rel}`);
  }
  const raw = bundle.files?.[rel];
  if (typeof raw !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(raw) || raw.length % 4 !== 0) {
    throw new Error(`backup payload is missing or invalid base64: ${rel}`);
  }
  const data = Buffer.from(raw, 'base64');
  if (!Number.isInteger(entry.bytes) || data.length !== entry.bytes) throw new Error(`backup byte count mismatch: ${rel}`);
  if (sha256(data) !== entry.sha256) throw new Error(`backup checksum mismatch: ${rel}`);
  return { path: rel, data, redacted: entry.redacted === true };
}

function decodeLegacyEntry(bundle, entry, extraAllowed = null, { includeSensitive = false } = {}) {
  if (!entry || typeof entry !== 'object') throw new Error('backup manifest entry is invalid');
  const rel = entry.path;
  if (!isAllowedLegacyPath(rel, extraAllowed, bundle.version)) throw new Error(`backup path is not allowed: ${rel}`);
  if (!safeRelative(rel)) throw new Error(`backup path is unsafe: ${rel}`);
  if (isSensitivePath(rel, bundle.version) && !includeSensitive) {
    throw new Error(`sensitive backup path requires includeSensitive: ${rel}`);
  }
  const raw = bundle.files?.[rel];
  if (typeof raw !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(raw) || raw.length % 4 !== 0) {
    throw new Error(`backup payload is missing or invalid base64: ${rel}`);
  }
  const data = Buffer.from(raw, 'base64');
  if (!Number.isInteger(entry.bytes) || data.length !== entry.bytes) throw new Error(`backup byte count mismatch: ${rel}`);
  if (sha256(data) !== entry.sha256) throw new Error(`backup checksum mismatch: ${rel}`);
  return { path: rel, data, redacted: entry.redacted === true };
}

function validateBundle(bundle, { includeSensitive = false } = {}) {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) throw new Error('backup bundle must be an object');
  if (bundle.format !== BACKUP_FORMAT) throw new Error(`unsupported backup format: ${bundle.format}`);
  if (LEGACY_VERSIONS.includes(bundle.version)) {
    throw Object.assign(
      new Error(`backup version ${bundle.version} is not restorable at runtime; convert it offline to version ${BACKUP_VERSION} with migrateBackupBundle() (or read it with readLegacyBackup())`),
      { code: 'BACKUP_VERSION_UNSUPPORTED', legacyVersion: bundle.version },
    );
  }
  if (bundle.version !== BACKUP_VERSION) throw new Error(`unsupported backup version: ${bundle.version}`);
  if (!Array.isArray(bundle.manifest)) throw new Error('backup manifest is missing');
  if (!bundle.files || typeof bundle.files !== 'object' || Array.isArray(bundle.files)) throw new Error('backup files map is missing');
  if (bundle.storeManifest !== undefined) {
    if (!bundle.storeManifest || typeof bundle.storeManifest !== 'object' || Array.isArray(bundle.storeManifest) || bundle.storeManifest.schema !== STORE_V2_SCHEMA) {
      throw new Error('backup store manifest is invalid');
    }
  }
  const entries = bundle.manifest.map((entry) => decodeV3Entry(bundle, entry, { includeSensitive }));
  const manifestPaths = new Set(bundle.manifest.map((entry) => entry?.path));
  if (manifestPaths.size !== bundle.manifest.length) throw new Error('backup manifest has duplicate paths');
  const payloadPaths = Object.keys(bundle.files);
  if (payloadPaths.some((rel) => !manifestPaths.has(rel))) throw new Error('backup contains files not present in the manifest');
  const stateManifestEntry = entries.find((entry) => entry.path === 'state/manifest.json');
  if (stateManifestEntry) {
    let parsed;
    try {
      parsed = JSON.parse(stateManifestEntry.data.toString('utf8'));
    } catch {
      throw new Error('backup state manifest is invalid');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schema !== STATE_SCHEMA || parsed.version !== STATE_VERSION) {
      throw new Error('backup state manifest is invalid');
    }
  }
  return entries;
}

function validateLegacyBundle(bundle, { includeSensitive = false } = {}) {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) throw new Error('backup bundle must be an object');
  if (bundle.format !== BACKUP_FORMAT) throw new Error(`unsupported backup format: ${bundle.format}`);
  if (!LEGACY_VERSIONS.includes(bundle.version)) throw new Error(`backup bundle version ${bundle.version} is not a legacy v1/v2 bundle`);
  if (!Array.isArray(bundle.manifest)) throw new Error('backup manifest is missing');
  if (!bundle.files || typeof bundle.files !== 'object' || Array.isArray(bundle.files)) throw new Error('backup files map is missing');
  const bundleScopes = bundleExtraAllowed(bundle, bundle.version);
  const entries = bundle.manifest.map((entry) => decodeLegacyEntry(bundle, entry, bundleScopes, { includeSensitive }));
  const manifestPaths = new Set(bundle.manifest.map((entry) => entry?.path));
  if (manifestPaths.size !== bundle.manifest.length) throw new Error('backup manifest has duplicate paths');
  const payloadPaths = Object.keys(bundle.files);
  if (payloadPaths.some((rel) => !manifestPaths.has(rel))) throw new Error('backup contains files not present in the manifest');
  return entries;
}

/** Validate a v3 bundle file on disk and return the decoded entries. */
export async function readBackup(file, options = {}) {
  const bundle = JSON.parse(await fs.readFile(path.resolve(file), 'utf8'));
  const entries = validateBundle(bundle, options);
  return { bundle, entries };
}

/** Read and validate a legacy v1/v2 bundle for offline conversion; v3 is rejected. */
export async function readLegacyBackup(file, options = {}) {
  const bundle = typeof file === 'string' ? JSON.parse(await fs.readFile(path.resolve(file), 'utf8')) : file;
  if (bundle?.version === BACKUP_VERSION) {
    throw new Error(`backup bundle is already version ${BACKUP_VERSION}; use readBackup()`);
  }
  const entries = validateLegacyBundle(bundle, options);
  return { bundle, entries };
}

/** Convert a legacy v1/v2 bundle into a v3 bundle offline. */
export async function migrateBackupBundle(input, { includeSensitive = false, out = null } = {}) {
  const source = typeof input === 'string' ? JSON.parse(await fs.readFile(path.resolve(input), 'utf8')) : input;
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw new Error('backup bundle must be an object');
  if (source.version === BACKUP_VERSION) throw new Error(`backup bundle is already version ${BACKUP_VERSION}`);
  const entries = validateLegacyBundle(source, { includeSensitive });
  const manifest = [];
  const files = {};
  for (const entry of entries) {
    manifest.push({ path: entry.path, bytes: entry.data.length, sha256: sha256(entry.data), ...(entry.redacted ? { redacted: true } : {}) });
    files[entry.path] = entry.data.toString('base64');
  }
  const bundle = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: source.createdAt ?? new Date().toISOString(),
    migratedAt: new Date().toISOString(),
    migratedFrom: { version: source.version, createdAt: source.createdAt ?? null },
    includes: {
      config: source.includes?.config !== false,
      runs: source.includes?.runs !== false,
      profiles: source.includes?.profiles !== false,
      sensitive: entries.some((entry) => isSensitivePath(entry.path, BACKUP_VERSION)),
      jobs: entries.some((entry) => entry.path.startsWith('jobs/')),
      extensions: entries.some((entry) => entry.path.startsWith('extensions/')),
      packs: entries.some((entry) => entry.path.startsWith('packs/')),
      audit: entries.some((entry) => entry.path.startsWith('audit/')),
      store: false,
      state: entries.some((entry) => entry.path.startsWith('state/')),
    },
    manifest,
    files,
  };
  validateBundle(bundle, { includeSensitive });
  const warnings = [];
  if (out) {
    const written = await writeBackup(out, bundle);
    return { bundle, warnings, ...written };
  }
  return { bundle, warnings };
}

function targetPath(root, rel) {
  const base = path.resolve(root);
  const target = path.resolve(base, ...rel.split('/'));
  if (target !== base && !target.startsWith(`${base}${path.sep}`)) throw new Error(`backup path escapes root: ${rel}`);
  return target;
}

async function existingData(root) {
  const resolved = path.resolve(root);
  const manifest = await readStoreManifest(resolved);
  const entriesCount = manifest && manifest.entries && typeof manifest.entries === 'object'
    ? Object.keys(manifest.entries).length
    : 0;
  const overlay = [];
  try {
    for (const entry of await fs.readdir(resolved, { withFileTypes: true })) {
      if (entry.name === 'store' || STORE_DOMAIN_DIRS.has(entry.name) || LEGACY_AUDIT_ENTRIES.has(entry.name)) continue;
      if (/^wings-pre-.*\.json$/.test(entry.name)) continue;
      overlay.push(entry.name);
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  let stateEntries = 0;
  try {
    stateEntries = listStateFilesSync(resolved).length;
  } catch { /* an unreadable state dir is still replaced by restore */ }
  return { manifest, entriesCount, overlay, stateEntries, existing: entriesCount > 0 || overlay.length > 0 || stateEntries > 0 };
}

/** Stage state/ manifest files into a sibling directory so the swap stays on one filesystem. */
async function stageState(root, stateEntries) {
  const parent = path.dirname(stateRoot(root));
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  const staging = path.join(parent, `.state-staging-${process.pid}-${randomBytes(4).toString('hex')}`);
  await fs.mkdir(staging, { recursive: true, mode: 0o700 });
  try {
    for (const entry of stateEntries) {
      const rel = entry.path.slice('state/'.length);
      const target = path.join(staging, ...rel.split('/'));
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await writeAtomicFile(target, entry.data, { mode: 0o600, dirMode: 0o700 });
    }
    for (const dir of STATE_DIRS) await fs.mkdir(path.join(staging, dir), { recursive: true, mode: 0o700 });
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  return staging;
}

/** Swap the staged state dir into place, returning rollback/finalize hooks. */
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

/** Restore a v3 bundle by atomically replacing the whole Store v2 generation. */
export async function restoreBackup({ root, file, bundle: bundleIn, overwrite = false, dryRun = false, backupFile, includeSensitive = false, formatVersion } = {}) {
  if (!root) throw new Error('restore root is required');
  if (formatVersion !== undefined && Number(formatVersion) !== BACKUP_VERSION) {
    throw Object.assign(
      new Error(`backup format version ${formatVersion} is not restorable at runtime; only version ${BACKUP_VERSION} is supported; convert legacy bundles with migrateBackupBundle()`),
      { code: 'BACKUP_VERSION_UNSUPPORTED' },
    );
  }
  let bundle;
  let entries;
  if (bundleIn) {
    bundle = bundleIn;
    entries = validateBundle(bundle, { includeSensitive });
  } else if (file) {
    ({ bundle, entries } = await readBackup(file, { includeSensitive }));
  } else {
    throw new Error('restore requires file or bundle');
  }
  entries = entries.slice().sort((left, right) => left.path.localeCompare(right.path));
  const stateEntries = entries.filter((entry) => entry.path.startsWith('state/'));
  const generationEntries = entries.filter((entry) => !entry.path.startsWith('state/'));
  const state = await existingData(root);
  const existing = state.existing;
  if (!dryRun && existing && !overwrite) {
    throw Object.assign(
      new Error(`restore would replace existing data in ${path.resolve(root)} (${state.entriesCount} stored entries, ${state.overlay.length} root overlay entries); pass overwrite:true (--overwrite) to replace the store generation`),
      { code: 'RESTORE_REQUIRES_OVERWRITE' },
    );
  }
  const plan = entries.map((entry) => ({
    path: entry.path,
    bytes: entry.data.length,
    action: 'restore',
    ...(entry.redacted ? { redacted: true } : {}),
  }));
  const restored = plan.map((item) => item.path);
  let safetyBackup = null;
  if (!dryRun && overwrite && backupFile && existing) {
    if (!state.manifest) {
      const migrated = await migrateStoreV2({ root });
      if (!migrated.ok) throw new Error(`pre-restore store migration failed: ${(migrated.problems ?? []).join('; ') || 'unknown error'}`);
    }
    const safety = await createBackup({ root, includeRuns: true, includeProfiles: true, includeSensitive });
    safetyBackup = (await writeBackup(backupFile, safety.bundle)).file;
  }
  if (!dryRun) {
    let staging = null;
    let stateSwap = null;
    try {
      if (stateEntries.length) staging = await stageState(root, stateEntries);
      await transactStore(root, async (baseRoot) => {
        for (const name of await fs.readdir(baseRoot)) {
          await fs.rm(path.join(baseRoot, name), { recursive: true, force: true });
        }
        for (const entry of generationEntries) {
          const target = targetPath(baseRoot, entry.path);
          await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
          await writeAtomicFile(target, entry.data, { mode: 0o600, dirMode: 0o700 });
        }
        stateSwap = await replaceStateDir(root, staging);
        resetStateBackend(root);
        staging = null;
      }, { reason: 'restore-backup' });
    } catch (error) {
      if (stateSwap) {
        await stateSwap.rollback().catch(() => {});
        resetStateBackend(root);
      }
      throw error;
    } finally {
      if (staging) await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
    if (stateSwap) await stateSwap.finalize();
  }
  const manifest = dryRun ? state.manifest : await readStoreManifest(root);
  return {
    root: path.resolve(root),
    restored,
    skipped: [],
    plan,
    dryRun: Boolean(dryRun),
    overwrite: Boolean(overwrite),
    requiresOverwrite: existing && !overwrite,
    wouldReplace: existing,
    total: entries.length,
    safetyBackup,
    includes: bundle.includes ?? null,
    createdAt: bundle.createdAt ?? null,
    generation: manifest?.generation ?? null,
    generationId: manifest?.generationId ?? null,
  };
}
