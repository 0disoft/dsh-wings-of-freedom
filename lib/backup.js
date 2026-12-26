/**
 * Portable backup bundle for Wings data-root configuration, runs, and profiles.
 *
 * The JSON bundle contains a checksum manifest and base64 payloads. Version 2
 * adds wings.config.json, policy-pack.json, referenced policy packs and scope
 * files, and session.key; version 1 bundles stay restorable, and
 * createBackup({ formatVersion: 1 }) emits a 0.12-compatible bundle. Sensitive
 * config such as scope.local.txt, session.key, and apiKey-like JSON fields
 * stays out unless includeSensitive is explicitly enabled. Restore never
 * overwrites by default.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isSafePathSegment } from './paths.js';
import { rebuildRunIndex } from './store.js';
import { rebuildProfileIndex } from './profile.js';
import { writeAtomicFile } from './atomic-file.js';

export const BACKUP_FORMAT = 'wings-backup';
export const BACKUP_VERSION = 2;

const SUPPORTED_VERSIONS = [1, 2];
const LEGACY_ROOT_CONFIG_FILES = ['arm.json', 'gate.json', 'live.json', 'audit.json', 'scope.txt'];
const V2_ROOT_CONFIG_FILES = ['wings.config.json', 'policy-pack.json'];
const ROOT_CONFIG_FILES = [...LEGACY_ROOT_CONFIG_FILES, ...V2_ROOT_CONFIG_FILES];
const SENSITIVE_CONFIG_FILES = ['scope.local.txt'];
const SESSION_KEY_FILE = 'session.key';
const SENSITIVE_KEY = /(?:api[_-]?key|token|secret|password|passwd|authorization)$/i;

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

async function collectRootPackRefs(root, pack, baseRel, add, visited = new Set()) {
  if (!pack || typeof pack !== 'object') return;
  const scopeRel = scopeOfPolicyPack(pack, root);
  if (scopeRel) {
    add(scopeRel);
    const target = resolvePackRelative(baseRel, scopeRel);
    if (target && target !== scopeRel) add(target);
  }
  for (const ref of packExtendRefs(pack)) {
    if (ref && typeof ref === 'object') {
      await collectRootPackRefs(root, ref, baseRel, add, visited);
      continue;
    }
    const target = resolvePackRelative(baseRel, ref);
    if (!target || visited.has(target)) continue;
    visited.add(target);
    const raw = await readRootJson(root, target);
    if (raw) {
      add(target);
      await collectRootPackRefs(root, raw, target, add, visited);
    }
  }
}

async function readRootJson(root, rel) {
  try {
    return JSON.parse(await fs.readFile(path.join(root, ...rel.split('/')), 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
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

function isSensitivePath(rel, version) {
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

function isAllowedPath(rel, extraAllowed = null, version = BACKUP_VERSION) {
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

async function walkFiles(root, relDir, accept) {
  const out = [];
  const base = path.join(root, ...relDir.split('/'));
  let entries;
  try { entries = await fs.readdir(base, { withFileTypes: true }); } catch (error) {
    if (error?.code === 'ENOENT') return out;
    throw error;
  }
  for (const entry of entries) {
    const rel = `${relDir}/${entry.name}`;
    if (!safeRelative(rel)) continue;
    if (entry.isDirectory()) {
      out.push(...await walkFiles(root, rel, accept));
    } else if (entry.isFile() && accept(rel, entry.name)) {
      out.push(rel);
    }
  }
  return out;
}

function acceptDataFile(rel, name) {
  if (name.endsWith('.tmp') || name.startsWith('.')) return false;
  if (rel === 'prompts/index.json') return true;
  if (rel.startsWith('prompts/')) return rel.endsWith('.md');
  if (rel.startsWith('profiles/')) return rel.endsWith('.json');
  if (rel.startsWith('runs/')) return true;
  return false;
}

async function filePayload(root, rel, { includeSensitive, warnings }) {
  const file = path.join(root, ...rel.split('/'));
  let data = await fs.readFile(file);
  let redacted = false;
  const isConfigJson = rel.endsWith('.json') && !rel.startsWith('runs/') && !rel.startsWith('profiles/') && !rel.startsWith('prompts/');
  if (isConfigJson) {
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

/** Collect data-root files into an in-memory backup bundle. formatVersion 1 omits v2-only files. */
export async function createBackup({ root, includeRuns = true, includeProfiles = true, includeSensitive = false, formatVersion = BACKUP_VERSION } = {}) {
  if (!root) throw new Error('backup root is required');
  if (!SUPPORTED_VERSIONS.includes(formatVersion)) throw new Error(`unsupported backup formatVersion: ${formatVersion}`);
  const warnings = [];
  const rels = [];
  const extraAllowed = new Set();
  const gateScope = scopeFileOf(await readRootJson(root, 'gate.json'), root);
  if (gateScope) extraAllowed.add(gateScope);
  if (formatVersion >= 2) {
    const wings = await readRootJson(root, 'wings.config.json');
    if (wings) {
      for (const rel of scopeRefsOfWingsConfig(wings, root)) extraAllowed.add(rel);
      if (wings.policyPack && typeof wings.policyPack === 'object') {
        await collectRootPackRefs(root, wings.policyPack, '', (rel) => extraAllowed.add(rel));
      }
      for (const packRel of packRefsOfWingsConfig(wings, root)) {
        extraAllowed.add(packRel);
        await collectRootPackRefs(root, await readRootJson(root, packRel), packRel, (rel) => extraAllowed.add(rel));
      }
    }
    await collectRootPackRefs(root, await readRootJson(root, 'policy-pack.json'), 'policy-pack.json', (rel) => extraAllowed.add(rel));
  }
  const rootNames = formatVersion >= 2 ? ROOT_CONFIG_FILES : LEGACY_ROOT_CONFIG_FILES;
  const sensitiveRootNames = [
    ...SENSITIVE_CONFIG_FILES,
    ...(formatVersion >= 2 ? [SESSION_KEY_FILE] : []),
  ];
  for (const name of [...rootNames, ...(includeSensitive ? sensitiveRootNames : [])]) {
    try {
      const stat = await fs.lstat(path.join(root, name));
      if (stat.isFile()) rels.push(name);
    } catch { /* optional config file */ }
  }
  let sessionKeyPresent = false;
  try {
    const stat = await fs.lstat(path.join(root, SESSION_KEY_FILE));
    sessionKeyPresent = stat.isFile();
  } catch { /* optional */ }
  if (sessionKeyPresent && (!includeSensitive || formatVersion < 2)) {
    warnings.push(includeSensitive
      ? `${SESSION_KEY_FILE} is excluded from backup format v1; use format v2 with --include-sensitive to preserve session scope IDs across hosts`
      : `${SESSION_KEY_FILE} is excluded from the backup by default; use --include-sensitive to preserve session scope IDs across hosts`);
  }
  for (const rel of [...extraAllowed].sort()) {
    if (isSensitivePath(rel, formatVersion) && !includeSensitive) continue;
    try {
      const stat = await fs.lstat(path.join(root, ...rel.split('/')));
      if (stat.isFile()) rels.push(rel);
    } catch { /* referenced file may not exist yet */ }
  }
  rels.push(...await walkFiles(root, 'prompts', acceptDataFile));
  if (includeRuns) rels.push(...await walkFiles(root, 'runs', acceptDataFile));
  if (includeProfiles) rels.push(...await walkFiles(root, 'profiles', acceptDataFile));
  const unique = [...new Set(rels)].sort();
  const manifest = [];
  const files = {};
  for (const rel of unique) {
    if (!isAllowedPath(rel, extraAllowed, formatVersion)) {
      warnings.push(`${rel} is outside the backup allowlist; skipped`);
      continue;
    }
    const payload = await filePayload(root, rel, { includeSensitive, warnings });
    if (!payload) continue;
    manifest.push({ path: payload.path, bytes: payload.bytes, sha256: payload.sha256, ...(payload.redacted ? { redacted: true } : {}) });
    files[payload.path] = payload.data.toString('base64');
  }
  return {
    bundle: {
      format: BACKUP_FORMAT,
      version: formatVersion,
      createdAt: new Date().toISOString(),
      includes: { config: true, runs: Boolean(includeRuns), profiles: Boolean(includeProfiles), sensitive: Boolean(includeSensitive) },
      manifest,
      files,
    },
    warnings,
  };
}

/** Write a bundle with an atomic rename. */
export async function writeBackup(file, bundle) {
  if (!file) throw new Error('backup output file is required');
  const target = path.resolve(file);
  const data = `${JSON.stringify(bundle, null, 2)}\n`;
  await writeAtomicFile(target, data, { dirMode: 0o700 });
  return { file: target, bytes: Buffer.byteLength(data) };
}

/** Collect and write a backup in one call. */
export async function exportBackup({ root, out, includeRuns = true, includeProfiles = true, includeSensitive = false, formatVersion = BACKUP_VERSION } = {}) {
  const { bundle, warnings } = await createBackup({ root, includeRuns, includeProfiles, includeSensitive, formatVersion });
  const written = await writeBackup(out, bundle);
  return { ...written, files: bundle.manifest.length, includes: bundle.includes, createdAt: bundle.createdAt, warnings };
}

function decodeEntry(bundle, entry, extraAllowed = null, { includeSensitive = false } = {}) {
  if (!entry || typeof entry !== 'object') throw new Error('backup manifest entry is invalid');
  const rel = entry.path;
  if (!isAllowedPath(rel, extraAllowed, bundle.version)) throw new Error(`backup path is not allowed: ${rel}`);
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
  if (!SUPPORTED_VERSIONS.includes(bundle.version)) throw new Error(`unsupported backup version: ${bundle.version}`);
  if (!Array.isArray(bundle.manifest)) throw new Error('backup manifest is missing');
  if (!bundle.files || typeof bundle.files !== 'object' || Array.isArray(bundle.files)) throw new Error('backup files map is missing');
  const bundleScopes = bundleExtraAllowed(bundle, bundle.version);
  const entries = bundle.manifest.map((entry) => decodeEntry(bundle, entry, bundleScopes, { includeSensitive }));
  const manifestPaths = new Set(bundle.manifest.map((entry) => entry?.path));
  if (manifestPaths.size !== bundle.manifest.length) throw new Error('backup manifest has duplicate paths');
  const payloadPaths = Object.keys(bundle.files);
  if (payloadPaths.some((rel) => !manifestPaths.has(rel))) throw new Error('backup contains files not present in the manifest');
  return entries;
}

/** Validate a bundle file on disk and return the decoded entries. */
export async function readBackup(file, options = {}) {
  const bundle = JSON.parse(await fs.readFile(path.resolve(file), 'utf8'));
  const entries = validateBundle(bundle, options);
  return { bundle, entries };
}

async function exists(file) {
  try { await fs.lstat(file); return true; } catch { return false; }
}

function targetPath(root, rel) {
  const base = path.resolve(root);
  const target = path.resolve(base, ...rel.split('/'));
  if (target !== base && !target.startsWith(`${base}${path.sep}`)) throw new Error(`backup path escapes root: ${rel}`);
  return target;
}

/** Restore a validated bundle; existing files are skipped unless overwrite is true. */
export async function restoreBackup({ root, file, bundle: bundleIn, overwrite = false, dryRun = false, backupFile, includeSensitive = false } = {}) {
  if (!root) throw new Error('restore root is required');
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
  const plan = [];
  for (const entry of entries) {
    const target = targetPath(root, entry.path);
    const present = await exists(target);
    plan.push({ entry, target, present, action: present && !overwrite ? 'skip' : 'restore' });
  }
  const snapshotTarget = async (target, rel) => {
    let stat = null;
    try { stat = await fs.lstat(target); } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
    if (!stat.isFile()) throw new Error(`restore target is not a regular file: ${rel}`);
    return { data: await fs.readFile(target), mode: stat.mode & 0o777 };
  };
  if (!dryRun) {
    for (const item of plan) {
      if (item.action !== 'restore') continue;
      item.snapshot = await snapshotTarget(item.target, item.entry.path);
    }
  }
  const restored = [];
  const skipped = [];
  let safetyBackup = null;
  const replacing = plan.filter((item) => item.action === 'restore' && item.present);
  if (!dryRun && overwrite && backupFile && replacing.length) {
    const safety = await createBackup({
      root,
      includeRuns: bundle.includes?.runs !== false,
      includeProfiles: bundle.includes?.profiles !== false,
      includeSensitive,
    });
    safetyBackup = (await writeBackup(backupFile, safety.bundle)).file;
  }
  const transaction = [];
  try {
  for (const item of plan) {
    if (item.action === 'skip') { skipped.push(item.entry.path); continue; }
    if (!dryRun) {
      await writeAtomicFile(item.target, item.entry.data, { dirMode: 0o700 });
      transaction.push({ target: item.target, snapshot: item.snapshot });
    }
    restored.push(item.entry.path);
  }
  // With overwrite:false an existing prompts/index.json is skipped, but newly
  // restored preset files still need their saved mode metadata merged in.
  const restoredPrompts = restored.filter((rel) => rel.startsWith('prompts/') && rel.endsWith('.md'));
  if (!dryRun && restoredPrompts.length && !restored.includes('prompts/index.json')) {
    const indexEntry = entries.find((entry) => entry.path === 'prompts/index.json');
    if (indexEntry) {
      let mergedIndex = null;
      try {
        const backed = JSON.parse(indexEntry.data.toString('utf8'));
        if (backed && typeof backed === 'object' && !Array.isArray(backed)) {
          const indexFile = path.join(root, 'prompts', 'index.json');
          let current = {};
          try {
            const parsed = JSON.parse(await fs.readFile(indexFile, 'utf8'));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) current = parsed;
          } catch { /* no current index */ }
          let changed = false;
          for (const rel of restoredPrompts) {
            const name = rel.slice('prompts/'.length, -'.md'.length);
            if (!Object.prototype.hasOwnProperty.call(backed, name)) continue;
            current[name] = backed[name];
            changed = true;
          }
          if (changed) mergedIndex = { file: indexFile, text: `${JSON.stringify(current, null, 2)}\n` };
        }
      } catch { /* keep existing preset modes when bundled index is malformed */ }
      if (mergedIndex) {
        transaction.push({ target: mergedIndex.file, snapshot: await snapshotTarget(mergedIndex.file, 'prompts/index.json') });
        await writeAtomicFile(mergedIndex.file, mergedIndex.text, { dirMode: 0o700 });
      }
    }
  }
  if (!dryRun && restored.length) {
    if (restored.some((rel) => rel.startsWith('runs/'))) {
      const indexFile = path.join(root, 'runs-index.json');
      transaction.push({ target: indexFile, snapshot: await snapshotTarget(indexFile, 'runs-index.json') });
      await rebuildRunIndex(root);
    }
    if (restored.some((rel) => rel.startsWith('profiles/'))) {
      const indexFile = path.join(root, 'profiles-index.json');
      transaction.push({ target: indexFile, snapshot: await snapshotTarget(indexFile, 'profiles-index.json') });
      await rebuildProfileIndex(root);
    }
  }
  } catch (error) {
    const rollbackErrors = [];
    for (const item of [...transaction].reverse()) {
      try {
        if (item.snapshot) await writeAtomicFile(item.target, item.snapshot.data, { mode: item.snapshot.mode, dirMode: 0o700 });
        else await fs.rm(item.target, { force: true });
      } catch (rollbackError) {
        rollbackErrors.push(`${item.target}: ${rollbackError?.message ?? rollbackError}`);
      }
    }
    if (rollbackErrors.length) {
      error.rollbackErrors = rollbackErrors;
      try { error.message = `${error.message} (rollback incomplete: ${rollbackErrors.join('; ')})`; } catch { /* keep original */ }
    }
    throw error;
  }
  return {
    root: path.resolve(root),
    restored,
    skipped,
    dryRun: Boolean(dryRun),
    overwrite: Boolean(overwrite),
    total: entries.length,
    safetyBackup,
    includes: bundle.includes ?? null,
    createdAt: bundle.createdAt ?? null,
  };
}
