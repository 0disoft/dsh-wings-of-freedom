/**
 * Versioned Wings configuration document (`wings.config.json`, schemaVersion 2).
 *
 * The document owns armed state, gate, policy, endpoints, audit, policy pack,
 * and scope definitions. Legacy root files are read only as a migration
 * fallback until `dsh-wings migrate` writes this document.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { normalizeLimits } from './limits.js';

export const WINGS_CONFIG_FILE = 'wings.config.json';
export const WINGS_CONFIG_VERSION = 2;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function configPathOf(root) {
  return root ? path.join(root, WINGS_CONFIG_FILE) : null;
}

export function configHashOf(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return createHash('sha256').update(JSON.stringify(raw)).digest('hex');
}

export function readWingsConfig(root) {
  const file = configPathOf(root);
  if (!file) return { file: null, config: null, error: null };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { file, config: isObject(raw) ? raw : null, error: isObject(raw) ? null : 'wings.config.json must be an object' };
  } catch (error) {
    if (error?.code === 'ENOENT') return { file, config: null, error: null };
    return { file, config: null, error: `wings.config.json is not valid JSON: ${error?.message ?? error}` };
  }
}

export function validateWingsConfig(raw, warnings = []) {
  if (!isObject(raw)) {
    warnings.push('wings.config.json must be an object');
    return false;
  }
  if (raw.schemaVersion !== WINGS_CONFIG_VERSION) {
    warnings.push(`wings.config.json schemaVersion must be ${WINGS_CONFIG_VERSION}`);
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

/** Atomic write for the v2 document. Unknown fields are preserved by callers. */
export function writeWingsConfig(root, config) {
  if (!root) throw new Error('data root is required to write wings.config.json');
  const file = configPathOf(root);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const payload = `${JSON.stringify(config, null, 2)}\n`;
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, payload, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, file);
  return file;
}

export function updateWingsConfig(root, mutate) {
  const { config, error } = readWingsConfig(root);
  if (error) throw new Error(error);
  if (!config) throw new Error('wings.config.json is missing; run `dsh-wings migrate --root <dir>` first');
  const draft = structuredClone(config);
  const previousHash = configHashOf(config);
  const result = mutate(draft);
  if (result === false) return draft;
  draft.revision = (Number.isInteger(draft.revision) ? draft.revision : 0) + 1;
  draft.previousHash = previousHash;
  draft.updatedAt = new Date().toISOString();
  writeWingsConfig(root, draft);
  return draft;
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
