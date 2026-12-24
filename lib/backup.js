/**
 * Portable backup bundle for Wings data-root configuration, runs, and profiles.
 *
 * The JSON bundle contains a checksum manifest and base64 payloads. Sensitive
 * config such as scope.local.txt and apiKey-like JSON fields stays out unless
 * includeSensitive is explicitly enabled. Restore never overwrites by default.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isSafePathSegment } from './paths.js';
import { rebuildRunIndex } from './store.js';
import { rebuildProfileIndex } from './profile.js';

export const BACKUP_FORMAT = 'wings-backup';
export const BACKUP_VERSION = 1;

const ROOT_CONFIG_FILES = ['arm.json', 'gate.json', 'live.json', 'audit.json', 'scope.txt'];
const SENSITIVE_CONFIG_FILES = ['scope.local.txt'];
const SENSITIVE_KEY = /(?:api[_-]?key|token|secret|password|passwd|authorization)$/i;

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function safeRelative(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\\') || rel.includes('\0') || path.posix.isAbsolute(rel)) return false;
  return rel.split('/').every((part) => part && part !== '.' && part !== '..' && isSafePathSegment(part));
}

function scopeFileOf(gate) {
  const file = gate?.authorization?.file;
  if (typeof file !== 'string') return null;
  const rel = file.trim().replace(/\\/g, '/');
  return safeRelative(rel) ? rel : null;
}

async function customScopeFile(root) {
  try {
    const gate = JSON.parse(await fs.readFile(path.join(root, 'gate.json'), 'utf8'));
    return scopeFileOf(gate);
  } catch {
    return null;
  }
}

function bundleScopeFiles(bundle) {
  const raw = bundle?.files?.['gate.json'];
  if (typeof raw !== 'string' || raw.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(raw)) return new Set();
  try {
    const rel = scopeFileOf(JSON.parse(Buffer.from(raw, 'base64').toString('utf8')));
    return new Set(rel ? [rel] : []);
  } catch {
    return new Set();
  }
}

function isAllowedPath(rel, extraAllowed = null) {
  if (!safeRelative(rel)) return false;
  if (extraAllowed?.has?.(rel)) return true;
  if (ROOT_CONFIG_FILES.includes(rel) || SENSITIVE_CONFIG_FILES.includes(rel)) return true;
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
  try { entries = await fs.readdir(base, { withFileTypes: true }); } catch { return out; }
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
  if (isConfigJson && !includeSensitive) {
    try {
      const removed = [];
      const parsed = JSON.parse(data.toString('utf8'));
      const sanitized = sanitizeConfig(parsed, removed);
      if (removed.length) {
        data = Buffer.from(`${JSON.stringify(sanitized, null, 2)}\n`, 'utf8');
        redacted = true;
      }
    } catch {
      warnings.push(`${rel} is not valid JSON; skipped because sensitive fields cannot be checked`);
      return null;
    }
  }
  return { path: rel, bytes: data.length, sha256: sha256(data), redacted, data };
}

/** Collect data-root files into an in-memory backup bundle. */
export async function createBackup({ root, includeRuns = true, includeProfiles = true, includeSensitive = false } = {}) {
  if (!root) throw new Error('backup root is required');
  const warnings = [];
  const rels = [];
  const scopeRel = await customScopeFile(root);
  const extraAllowed = new Set(scopeRel ? [scopeRel] : []);
  for (const name of [...ROOT_CONFIG_FILES, ...(includeSensitive ? SENSITIVE_CONFIG_FILES : [])]) {
    try {
      const stat = await fs.lstat(path.join(root, name));
      if (stat.isFile()) rels.push(name);
    } catch { /* optional config file */ }
  }
  if (scopeRel && (includeSensitive || !SENSITIVE_CONFIG_FILES.includes(scopeRel))) {
    try {
      const stat = await fs.lstat(path.join(root, ...scopeRel.split('/')));
      if (stat.isFile()) rels.push(scopeRel);
    } catch { /* referenced scope file may not exist yet */ }
  }
  rels.push(...await walkFiles(root, 'prompts', acceptDataFile));
  if (includeRuns) rels.push(...await walkFiles(root, 'runs', acceptDataFile));
  if (includeProfiles) rels.push(...await walkFiles(root, 'profiles', acceptDataFile));
  const unique = [...new Set(rels)].sort();
  const manifest = [];
  const files = {};
  for (const rel of unique) {
    if (!isAllowedPath(rel, extraAllowed)) {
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
      version: BACKUP_VERSION,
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
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  const data = `${JSON.stringify(bundle, null, 2)}\n`;
  try {
    await fs.writeFile(tmp, data, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmp, target);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  return { file: target, bytes: Buffer.byteLength(data) };
}

/** Collect and write a backup in one call. */
export async function exportBackup({ root, out, includeRuns = true, includeProfiles = true, includeSensitive = false } = {}) {
  const { bundle, warnings } = await createBackup({ root, includeRuns, includeProfiles, includeSensitive });
  const written = await writeBackup(out, bundle);
  return { ...written, files: bundle.manifest.length, includes: bundle.includes, createdAt: bundle.createdAt, warnings };
}

function decodeEntry(bundle, entry, extraAllowed = null) {
  if (!entry || typeof entry !== 'object') throw new Error('backup manifest entry is invalid');
  const rel = entry.path;
  if (!isAllowedPath(rel, extraAllowed)) throw new Error(`backup path is not allowed: ${rel}`);
  if (!safeRelative(rel)) throw new Error(`backup path is unsafe: ${rel}`);
  if (SENSITIVE_CONFIG_FILES.includes(rel) && bundle.includes?.sensitive !== true) {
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

function validateBundle(bundle) {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) throw new Error('backup bundle must be an object');
  if (bundle.format !== BACKUP_FORMAT) throw new Error(`unsupported backup format: ${bundle.format}`);
  if (bundle.version !== BACKUP_VERSION) throw new Error(`unsupported backup version: ${bundle.version}`);
  if (!Array.isArray(bundle.manifest)) throw new Error('backup manifest is missing');
  if (!bundle.files || typeof bundle.files !== 'object' || Array.isArray(bundle.files)) throw new Error('backup files map is missing');
  const bundleScopes = bundleScopeFiles(bundle);
  const entries = bundle.manifest.map((entry) => decodeEntry(bundle, entry, bundleScopes));
  const manifestPaths = new Set(bundle.manifest.map((entry) => entry?.path));
  if (manifestPaths.size !== bundle.manifest.length) throw new Error('backup manifest has duplicate paths');
  const payloadPaths = Object.keys(bundle.files);
  if (payloadPaths.some((rel) => !manifestPaths.has(rel))) throw new Error('backup contains files not present in the manifest');
  return entries;
}

/** Validate a bundle file on disk and return the decoded entries. */
export async function readBackup(file) {
  const bundle = JSON.parse(await fs.readFile(path.resolve(file), 'utf8'));
  const entries = validateBundle(bundle);
  return { bundle, entries };
}

async function writeFileAtomic(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await fs.writeFile(tmp, data, { mode: 0o600 });
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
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
export async function restoreBackup({ root, file, bundle: bundleIn, overwrite = false, dryRun = false, backupFile } = {}) {
  if (!root) throw new Error('restore root is required');
  let bundle;
  let entries;
  if (bundleIn) {
    bundle = bundleIn;
    entries = validateBundle(bundle);
  } else if (file) {
    ({ bundle, entries } = await readBackup(file));
  } else {
    throw new Error('restore requires file or bundle');
  }
  const plan = [];
  for (const entry of entries) {
    const target = targetPath(root, entry.path);
    const present = await exists(target);
    plan.push({ entry, target, present, action: present && !overwrite ? 'skip' : 'restore' });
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
      includeSensitive: bundle.includes?.sensitive === true,
    });
    safetyBackup = (await writeBackup(backupFile, safety.bundle)).file;
  }
  for (const item of plan) {
    if (item.action === 'skip') { skipped.push(item.entry.path); continue; }
    if (!dryRun) await writeFileAtomic(item.target, item.entry.data);
    restored.push(item.entry.path);
  }
  // With overwrite:false an existing prompts/index.json is skipped, but newly
  // restored preset files still need their saved mode metadata merged in.
  const restoredPrompts = restored.filter((rel) => rel.startsWith('prompts/') && rel.endsWith('.md'));
  if (!dryRun && restoredPrompts.length && !restored.includes('prompts/index.json')) {
    const indexEntry = entries.find((entry) => entry.path === 'prompts/index.json');
    if (indexEntry) {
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
          if (changed) await writeFileAtomic(indexFile, `${JSON.stringify(current, null, 2)}\n`);
        }
      } catch { /* keep existing preset modes when bundled index is malformed */ }
    }
  }
  if (!dryRun && restored.length) {
    if (restored.some((rel) => rel.startsWith('runs/'))) await rebuildRunIndex(root);
    if (restored.some((rel) => rel.startsWith('profiles/'))) await rebuildProfileIndex(root);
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
