/**
 * Versioned Wings configuration document (`wings.config.json`, schemaVersion 3).
 *
 * The document owns armed state, gate, policy, endpoints, audit, policy pack,
 * scopes, extensions, and packs. Only schemaVersion 3 is accepted at runtime;
 * schemaVersion 2 and legacy root files are read exclusively by the migration
 * command (`lib/migrate.js`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { normalizeLimits } from './limits.js';
import { refreshStoreManifestConfig } from './store-v2.js';

export const WINGS_CONFIG_FILE = 'wings.config.json';
export const WINGS_CONFIG_VERSION = 3;
export const WINGS_CONFIG_SCHEMA = 'wings-config/v3';
export const PACK_CONFIG_SCHEMA = 'wings-pack-config/v2';
export const LEGACY_CONFIG_FILES = Object.freeze(['arm.json', 'gate.json', 'live.json', 'audit.json', 'policy-pack.json']);
const CONFIG_LOCK_TIMEOUT_MS = 3000;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* best effort */ }
}

function acquireConfigLock(root) {
  const file = configPathOf(root);
  if (!file) throw new Error('data root is required to write wings.config.json');
  const lock = `${file}.lock`;
  const reclaim = `${lock}.reclaim`;
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + CONFIG_LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx', 0o600);
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() })); } finally { fs.closeSync(fd); }
      return () => { try { fs.rmSync(lock, { force: true }); } catch { /* best effort */ } };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let stale = false;
      try { stale = Date.now() - fs.statSync(lock).mtimeMs > 30_000; } catch { continue; /* lock vanished */ }
      if (stale) {
        let guard = null;
        try {
          guard = fs.openSync(reclaim, 'wx', 0o600);
          try { fs.writeSync(guard, JSON.stringify({ pid: process.pid, at: new Date().toISOString() })); } catch { /* best effort */ }
        } catch (guardError) {
          if (guardError?.code !== 'EEXIST') throw guardError;
          try {
            if (Date.now() - fs.statSync(reclaim).mtimeMs > 30_000) fs.rmSync(reclaim, { force: true });
          } catch { /* guard vanished */ }
        }
        if (guard !== null) {
          try {
            let stillStale = false;
            try { stillStale = Date.now() - fs.statSync(lock).mtimeMs > 30_000; } catch { /* lock vanished */ }
            if (stillStale) {
              const trash = `${lock}.stale.${process.pid}.${Math.random().toString(36).slice(2)}`;
              try { fs.renameSync(lock, trash); } catch (renameError) { if (renameError?.code !== 'ENOENT') throw renameError; }
              try { fs.rmSync(trash, { force: true }); } catch { /* best effort */ }
            }
          } finally {
            try { fs.closeSync(guard); } catch { /* best effort */ }
            try { fs.rmSync(reclaim, { force: true }); } catch { /* best effort */ }
          }
          continue;
        }
      }
      if (Date.now() > deadline) {
        throw Object.assign(new Error('wings.config.json is locked by another writer'), { code: 'CONFIG_LOCKED', status: 409 });
      }
      sleepSync(20);
    }
  }
}

export function configPathOf(root) {
  return root ? path.join(root, WINGS_CONFIG_FILE) : null;
}

export function configHashOf(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return createHash('sha256').update(JSON.stringify(raw)).digest('hex');
}

/** Parse wings.config.json without enforcing the schema version (migration only). */
export function readRawWingsConfig(root) {
  const file = configPathOf(root);
  if (!file) return { file: null, raw: null, config: null, error: null };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isObject(raw)) return { file, raw: null, config: null, error: 'wings.config.json must be an object' };
    return { file, raw, config: raw, error: null };
  } catch (error) {
    if (error?.code === 'ENOENT') return { file, raw: null, config: null, error: null };
    return { file, raw: null, config: null, error: `wings.config.json is not valid JSON: ${error?.message ?? error}` };
  }
}

/** Legacy root config files present in this data root (migration diagnostics only). */
export function findLegacyConfigFiles(root) {
  if (!root) return [];
  const found = [];
  for (const name of LEGACY_CONFIG_FILES) {
    try {
      if (fs.lstatSync(path.join(root, name)).isFile()) found.push(name);
    } catch { /* absent */ }
  }
  return found;
}

/** A clean schemaVersion 3 document used when the root has no config yet. */
export function defaultWingsConfig() {
  return {
    schemaVersion: WINGS_CONFIG_VERSION,
    schema: WINGS_CONFIG_SCHEMA,
    revision: 0,
    armed: true,
    policy: {},
    endpoints: {},
    audit: { enabled: false },
    scopes: emptyScopeData(),
    extensions: { items: [] },
    packs: { schema: PACK_CONFIG_SCHEMA, items: [] },
  };
}

export function readWingsConfig(root) {
  const parsed = readRawWingsConfig(root);
  if (parsed.error || !parsed.raw) return { file: parsed.file, config: null, error: parsed.error };
  if (parsed.raw.schemaVersion !== WINGS_CONFIG_VERSION) {
    return {
      file: parsed.file,
      config: null,
      error: `wings.config.json schemaVersion must be ${WINGS_CONFIG_VERSION} (found ${JSON.stringify(parsed.raw.schemaVersion ?? null)}); run dsh-wings migrate --root <dir>`,
    };
  }
  return { file: parsed.file, config: parsed.raw, error: null };
}

export function validateWingsConfig(raw, warnings = []) {
  if (!isObject(raw)) {
    warnings.push('wings.config.json must be an object');
    return false;
  }
  if (raw.schemaVersion !== WINGS_CONFIG_VERSION) {
    warnings.push(`wings.config.json schemaVersion must be ${WINGS_CONFIG_VERSION} (found ${JSON.stringify(raw.schemaVersion ?? null)})`);
  }
  for (const key of ['armed']) {
    if (raw[key] !== undefined && typeof raw[key] !== 'boolean') warnings.push(`wings.config.json ${key} must be a boolean`);
  }
  for (const key of ['gate', 'policy', 'endpoints', 'audit', 'scopes', 'extensions']) {
    if (raw[key] !== undefined && !isObject(raw[key])) warnings.push(`wings.config.json ${key} must be an object`);
  }
  if (isObject(raw.extensions) && raw.extensions.items !== undefined) {
    if (!Array.isArray(raw.extensions.items)) {
      warnings.push('wings.config.json extensions.items must be an array');
    } else {
      raw.extensions.items.forEach((item, index) => {
        const label = `wings.config.json extensions.items[${index}]`;
        if (!isObject(item)) { warnings.push(`${label} must be an object`); return; }
        for (const key of ['id', 'version', 'configHash']) {
          if (typeof item[key] !== 'string' || !item[key].trim()) warnings.push(`${label}.${key} must be a non-empty string`);
        }
        if (item.enabled !== undefined && typeof item.enabled !== 'boolean') warnings.push(`${label}.enabled must be a boolean`);
      });
    }
  }
  if (raw.policyPack !== undefined && !isObject(raw.policyPack) && typeof raw.policyPack !== 'string') {
    warnings.push('wings.config.json policyPack must be an object or string');
  }
  if (raw.packs !== undefined) {
    if (!Array.isArray(raw.packs) && !isObject(raw.packs)) {
      warnings.push('wings.config.json packs must be an object');
    } else {
      if (isObject(raw.packs) && raw.packs.schema !== undefined && raw.packs.schema !== PACK_CONFIG_SCHEMA) {
        warnings.push(`wings.config.json packs.schema must be ${PACK_CONFIG_SCHEMA}`);
      }
      const items = Array.isArray(raw.packs) ? raw.packs : raw.packs.items;
      if (items !== undefined && !Array.isArray(items)) {
        warnings.push('wings.config.json packs.items must be an array');
      } else if (Array.isArray(items)) {
        items.forEach((item, index) => {
          const label = `wings.config.json packs.items[${index}]`;
          if (!isObject(item)) { warnings.push(`${label} must be an object`); return; }
          for (const key of ['id', 'version']) {
            if (typeof item[key] !== 'string' || !item[key].trim()) warnings.push(`${label}.${key} must be a non-empty string`);
          }
          for (const key of ['hash', 'manifestHash', 'dir', 'source']) {
            if (item[key] !== undefined && typeof item[key] !== 'string') warnings.push(`${label}.${key} must be a string`);
          }
          for (const key of ['enabled', 'pinned']) {
            if (item[key] !== undefined && typeof item[key] !== 'boolean') warnings.push(`${label}.${key} must be a boolean`);
          }
          for (const key of ['extensions', 'policyPacks', 'corpora', 'evalFixtures']) {
            if (Array.isArray(item.components?.[key]) && !item.components[key].every((entry) => typeof entry === 'string')) {
              warnings.push(`${label}.components.${key} must be an array of strings`);
            }
          }
        });
      }
    }
  }
  if (raw.revision !== undefined && (!Number.isInteger(raw.revision) || raw.revision < 0)) {
    warnings.push('wings.config.json revision must be a non-negative integer');
  }
  if (isObject(raw.scopes) && raw.scopes.levels !== undefined && !isObject(raw.scopes.levels)) {
    warnings.push('wings.config.json scopes.levels must be an object');
  }
  for (const level of ['instance', 'workspace', 'agent', 'session']) {
    const rows = raw.scopes?.levels?.[level];
    if (rows !== undefined && !isObject(rows)) warnings.push(`wings.config.json scopes.levels.${level} must be an object`);
    if (isObject(rows)) {
      for (const [id, patch] of Object.entries(rows)) {
        if (!isObject(patch)) {
          warnings.push(`wings.config.json scopes.levels.${level}.${id} must be an object`);
          continue;
        }
        if (patch.limits !== undefined) {
          try {
            normalizeLimits(patch.limits, { fillDefaults: false });
          } catch (error) {
            warnings.push(`wings.config.json scopes.levels.${level}.${id}.limits is invalid: ${error?.message ?? error}`);
          }
        }
      }
    }
  }
  return warnings.length === 0;
}

function writeWingsConfigFile(root, config, rawText = null) {
  const file = configPathOf(root);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const payload = typeof rawText === 'string' ? rawText : `${JSON.stringify(config, null, 2)}\n`;
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, payload, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, file);
  try { refreshStoreManifestConfig(root); } catch { /* manifest metadata is best effort */ }
  return file;
}

/** Atomic, cross-process locked write for the v3 document; optional CAS guard. */
export function writeWingsConfig(root, config, { expectedRevision, expectedConfigHash, rawText = null } = {}) {
  if (!root) throw new Error('data root is required to write wings.config.json');
  if (!isObject(config) || config.schemaVersion !== WINGS_CONFIG_VERSION) {
    throw Object.assign(new Error(`wings.config.json must use schemaVersion ${WINGS_CONFIG_VERSION}`), { code: 'CONFIG_INVALID', status: 400 });
  }
  const release = acquireConfigLock(root);
  try {
    if (expectedRevision !== undefined || expectedConfigHash !== undefined) {
      const { config: current, error } = readWingsConfig(root);
      if (error) throw Object.assign(new Error(error), { code: 'CONFIG_INVALID', status: 400 });
      if (!current) throw Object.assign(new Error('wings.config.json is missing; run `dsh-wings migrate --root <dir>` first'), { code: 'CONFIG_MISSING', status: 409 });
      const currentRevision = Number.isInteger(current.revision) ? current.revision : 0;
      if (expectedRevision !== undefined && expectedRevision !== null && Number(expectedRevision) !== currentRevision) {
        throw Object.assign(new Error(`config revision conflict (expected ${expectedRevision}, current ${currentRevision})`), { code: 'CONFIG_CONFLICT', status: 409 });
      }
      if (expectedConfigHash !== undefined && expectedConfigHash !== null && String(expectedConfigHash) !== configHashOf(current)) {
        throw Object.assign(new Error('config hash conflict'), { code: 'CONFIG_CONFLICT', status: 409 });
      }
    }
    return writeWingsConfigFile(root, config, rawText);
  } finally {
    release();
  }
}

export function updateWingsConfig(root, mutate, { expectedRevision, expectedConfigHash, auditKind = null } = {}) {
  if (!root) throw new Error('data root is required to write wings.config.json');
  const release = acquireConfigLock(root);
  try {
    const { config, error } = readWingsConfig(root);
    if (error) throw Object.assign(new Error(error), { code: 'CONFIG_MIGRATION_REQUIRED', status: 409 });
    let current = config;
    if (!current) {
      if (findLegacyConfigFiles(root).length) {
        throw Object.assign(new Error('legacy root config files are not read at runtime; run dsh-wings migrate --root <dir> first'), { code: 'CONFIG_MIGRATION_REQUIRED', status: 409 });
      }
      current = defaultWingsConfig();
    }
    const currentRevision = Number.isInteger(current.revision) ? current.revision : 0;
    if (expectedRevision !== undefined && expectedRevision !== null && Number(expectedRevision) !== currentRevision) {
      throw Object.assign(new Error(`config revision conflict (expected ${expectedRevision}, current ${currentRevision})`), { code: 'CONFIG_CONFLICT', status: 409 });
    }
    if (expectedConfigHash !== undefined && expectedConfigHash !== null && String(expectedConfigHash) !== configHashOf(current)) {
      throw Object.assign(new Error('config hash conflict'), { code: 'CONFIG_CONFLICT', status: 409 });
    }
    const draft = structuredClone(current);
    const previousHash = configHashOf(current);
    const result = mutate(draft);
    if (result === false) return draft;
    draft.revision = currentRevision + 1;
    draft.previousHash = previousHash;
    draft.updatedAt = new Date().toISOString();
    writeWingsConfigFile(root, draft);
    if (auditKind) {
      appendConfigAudit(root, {
        event: 'config-write',
        kind: auditKind,
        configRevision: draft.revision,
        configHash: configHashOf(draft),
        previousConfigHash: previousHash,
      });
    }
    return draft;
  } finally {
    release();
  }
}

/** Append a redacted config lifecycle event for v2 roots. */
export function appendConfigAudit(root, entry = {}) {
  const file = configPathOf(root);
  if (!file || !fs.existsSync(file)) return false;
  try {
    const target = path.join(root, 'config-audit.jsonl');
    fs.appendFileSync(target, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { encoding: 'utf8', mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export function emptyScopeData() {
  return { levels: { instance: {}, workspace: {}, agent: {}, session: {} } };
}
