/** One-time migration from 0.12 root files to wings.config.json v2. */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { AUDIT_DEFAULTS } from './audit.js';
import { createBackup, writeBackup } from './backup.js';
import { PLUGIN_ROOT, resolveEffectiveConfig } from './config.js';
import { configPathOf, emptyScopeData, readWingsConfig, validateWingsConfig, writeWingsConfig, WINGS_CONFIG_VERSION } from './config-v2.js';
import { resolveDataRoot } from './paths.js';
import { resolvePolicyPack } from './policy-pack.js';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

function legacyGate(root, snapshot) {
  const file = snapshot.gate?.file;
  if (!file) return null;
  const raw = readJson(file);
  if (!isObject(raw)) return null;
  const gate = structuredClone(raw);
  const auth = gate.authorization?.file;
  if (typeof auth === 'string' && auth.trim() && !path.isAbsolute(auth)) {
    const resolved = path.resolve(path.dirname(file), auth);
    if (path.dirname(resolved) !== path.resolve(root)) gate.authorization.file = resolved;
    else gate.authorization.file = path.relative(root, resolved);
  }
  return gate;
}

function legacyAudit(root) {
  const file = path.join(root, 'audit.json');
  if (!existsSync(file)) return { ...AUDIT_DEFAULTS, enabled: false };
  const raw = readJson(file);
  if (!isObject(raw)) return { ...AUDIT_DEFAULTS, enabled: false };
  return raw;
}

export function buildConfigV2({ root, env = process.env, pluginRoot = PLUGIN_ROOT, warnings = [] } = {}) {
  const dataRoot = resolveDataRoot(root, null, env);
  const snapshot = resolveEffectiveConfig({ root: dataRoot, pluginRoot, env, auditLogs: true, defaultRoot: false });
  warnings.push(...(snapshot.warnings ?? []));
  const armFile = path.join(dataRoot, 'arm.json');
  const rawArm = existsSync(armFile) ? readJson(armFile) : null;
  const rawPolicy = isObject(rawArm?.policy) ? rawArm.policy : snapshot.policy;
  const config = {
    schemaVersion: WINGS_CONFIG_VERSION,
    revision: 0,
    armed: isObject(rawArm) && rawArm.armed !== undefined ? rawArm.armed !== false : snapshot.arm.armed !== false,
    policy: structuredClone(rawPolicy),
    gate: legacyGate(dataRoot, snapshot) ?? undefined,
    endpoints: structuredClone(snapshot.endpoints.config),
    audit: legacyAudit(dataRoot),
    scopes: emptyScopeData(),
    packs: { schema: 'wings-pack-config/v1', items: [] },
  };
  const packFile = path.join(dataRoot, 'policy-pack.json');
  if (existsSync(packFile)) {
    try {
      const resolved = resolvePolicyPack({ root: dataRoot });
      config.policyPack = resolved.source === 'root/policy-pack.json' ? { file: 'policy-pack.json' } : structuredClone(resolved.pack);
    } catch (error) {
      warnings.push(`policy-pack.json is invalid; not included in wings.config.json: ${error?.message ?? error}`);
    }
  }
  validateWingsConfig(config, warnings);
  return { dataRoot, config, warnings, snapshot };
}

export async function migrateRoot({ root, env = process.env, pluginRoot = PLUGIN_ROOT, dryRun = false, backupOut = null } = {}) {
  const dataRoot = resolveDataRoot(root, null, env);
  const existing = readWingsConfig(dataRoot);
  if (existing.config) {
    return { ok: true, already: true, dryRun: Boolean(dryRun), file: existing.file, warnings: [], config: existing.config };
  }
  if (existing.error) {
    return {
      ok: false,
      already: false,
      dryRun: Boolean(dryRun),
      file: existing.file,
      backup: null,
      error: existing.error,
      warnings: [existing.error],
      config: null,
    };
  }
  const warnings = existing.error ? [existing.error] : [];
  const built = buildConfigV2({ root: dataRoot, env, pluginRoot, warnings });
  if (dryRun) {
    return { ok: true, already: false, dryRun: true, file: configPathOf(dataRoot), warnings, config: built.config, snapshot: built.snapshot };
  }
  let backup = null;
  const backupFile = backupOut ? path.resolve(backupOut) : path.join(dataRoot, 'wings-pre-1.0-backup.json');
  try {
    const { bundle, warnings: backupWarnings } = await createBackup({ root: dataRoot, formatVersion: 1 });
    warnings.push(...backupWarnings);
    const written = await writeBackup(backupFile, bundle);
    backup = written.file;
  } catch (error) {
    const message = `pre-migration backup failed: ${error?.message ?? error}`;
    warnings.push(message);
    return {
      ok: false,
      already: false,
      dryRun: false,
      file: null,
      backup: null,
      error: message,
      warnings,
      config: built.config,
    };
  }
  const file = writeWingsConfig(dataRoot, built.config);
  const check = resolveEffectiveConfig({ root: dataRoot, pluginRoot, env, auditLogs: true, defaultRoot: false });
  return { ok: true, already: false, dryRun: false, file, backup, warnings: [...warnings, ...(check.warnings ?? [])], config: built.config, snapshot: check };
}
