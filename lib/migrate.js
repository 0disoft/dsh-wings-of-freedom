/** One-time migration from legacy root files or schemaVersion 2 to schemaVersion 3. */
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { AUDIT_DEFAULTS } from './audit.js';
import { createBackup, writeBackup } from './backup.js';
import { PLUGIN_ROOT, resolveEffectiveConfig } from './config.js';
import {
  configPathOf, defaultWingsConfig, emptyScopeData, readRawWingsConfig,
  validateWingsConfig, WINGS_CONFIG_SCHEMA, WINGS_CONFIG_VERSION, writeWingsConfig,
} from './config-schema.js';
import { loadEndpointConfig } from './endpoint.js';
import { dataRootHasContent, legacyDefaultDataRoot, resolveDataRoot } from './paths.js';
import { resolvePolicyPack } from './policy-pack.js';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

function legacyAudit(root) {
  const file = path.join(root, 'audit.json');
  if (!existsSync(file)) return { ...AUDIT_DEFAULTS, enabled: false };
  const raw = readJson(file);
  if (!isObject(raw)) return { ...AUDIT_DEFAULTS, enabled: false };
  return raw;
}

function normalizeLegacyPolicy(raw, warnings) {
  if (!isObject(raw)) return {};
  const policy = structuredClone(raw);
  if (Object.hasOwn(policy, 'neutralTicket')) {
    if (policy.ticketMode === undefined) policy.ticketMode = policy.neutralTicket === false ? 'label' : 'none';
    delete policy.neutralTicket;
    warnings.push('legacy policy neutralTicket mapped to ticketMode');
  }
  return policy;
}

function convertV2(raw, warnings) {
  const config = {
    ...structuredClone(raw),
    schemaVersion: WINGS_CONFIG_VERSION,
    schema: WINGS_CONFIG_SCHEMA,
    revision: Number.isInteger(raw.revision) ? raw.revision : 0,
    scopes: isObject(raw.scopes) ? structuredClone(raw.scopes) : emptyScopeData(),
  };
  // v2 treated an absent gate as the non-strict DEFAULT_GATE; keep that behavior.
  if (raw.gate === undefined) config.gate = {};
  validateWingsConfig(config, warnings);
  return config;
}

function buildFromLegacy({ dataRoot, env, pluginRoot, warnings }) {
  const config = defaultWingsConfig();
  const armFile = path.join(dataRoot, 'arm.json');
  if (existsSync(armFile)) {
    const arm = readJson(armFile);
    if (isObject(arm)) {
      config.armed = arm.armed !== false;
      config.policy = normalizeLegacyPolicy(arm.policy, warnings);
    } else {
      warnings.push('arm.json is not valid JSON or an object; using defaults');
    }
  }
  const rootGate = path.join(dataRoot, 'gate.json');
  const pluginGate = pluginRoot ? path.join(pluginRoot, 'gate.json') : null;
  const gateFile = existsSync(rootGate) ? rootGate : (pluginGate && existsSync(pluginGate) ? pluginGate : null);
  if (gateFile) {
    const gate = readJson(gateFile);
    if (isObject(gate)) config.gate = gate;
    else warnings.push(`${gateFile} is not valid JSON; gate defaults will be used`);
  }
  config.endpoints = loadEndpointConfig({ root: dataRoot, pluginRoot, env, includeLegacyRoot: true });
  config.audit = legacyAudit(dataRoot);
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
  return config;
}

/** Build a schemaVersion 3 document from either an existing v2 file or legacy root files. */
export function buildConfigV3({ root, env = process.env, pluginRoot = PLUGIN_ROOT, warnings = [] } = {}) {
  const dataRoot = resolveDataRoot(root, null, env);
  const parsed = readRawWingsConfig(dataRoot);
  if (parsed.error) {
    return { dataRoot, config: null, warnings: [...warnings, parsed.error], error: parsed.error, source: null };
  }
  if (parsed.raw) {
    if (parsed.raw.schemaVersion === WINGS_CONFIG_VERSION) {
      return { dataRoot, config: parsed.raw, warnings: [...warnings], error: null, source: 'v3' };
    }
    if (parsed.raw.schemaVersion !== 2) {
      const error = `unsupported wings.config.json schemaVersion ${JSON.stringify(parsed.raw.schemaVersion ?? null)}; only 2 or ${WINGS_CONFIG_VERSION} can be migrated`;
      return { dataRoot, config: null, warnings: [...warnings, error], error, source: null };
    }
    return { dataRoot, config: convertV2(parsed.raw, warnings), warnings: [...warnings], error: null, source: 'v2' };
  }
  return { dataRoot, config: buildFromLegacy({ dataRoot, env, pluginRoot, warnings }), warnings: [...warnings], error: null, source: 'legacy' };
}

export async function migrateRoot({ root, env = process.env, pluginRoot = PLUGIN_ROOT, dryRun = false, backupOut = null } = {}) {
  const dataRoot = resolveDataRoot(root, null, env);
  const explicitRoot = root !== undefined || Boolean(env?.WINGS_ROOT);
  const legacyDefault = legacyDefaultDataRoot(env);
  let sourceRoot = dataRoot;
  let copyFrom = null;
  if (!explicitRoot && dataRoot !== legacyDefault && !dataRootHasContent(dataRoot) && dataRootHasContent(legacyDefault)) {
    sourceRoot = legacyDefault;
    copyFrom = legacyDefault;
  }
  const parsed = readRawWingsConfig(dataRoot);
  if (parsed.error) {
    return {
      ok: false,
      already: false,
      dryRun: Boolean(dryRun),
      file: parsed.file,
      backup: null,
      error: parsed.error,
      warnings: [parsed.error],
      config: null,
    };
  }
  if (parsed.raw && parsed.raw.schemaVersion === WINGS_CONFIG_VERSION) {
    const warnings = [];
    validateWingsConfig(parsed.raw, warnings);
    return { ok: true, already: true, dryRun: Boolean(dryRun), file: parsed.file, warnings, config: parsed.raw, source: 'v3' };
  }
  const warnings = [];
  const built = buildConfigV3({ root: sourceRoot, env, pluginRoot, warnings });
  if (built.error || !built.config) {
    return {
      ok: false,
      already: false,
      dryRun: Boolean(dryRun),
      file: configPathOf(dataRoot),
      backup: null,
      error: built.error ?? 'migration source could not be converted',
      warnings: built.warnings,
      config: built.config,
      source: built.source,
      sourceRoot,
      ...(copyFrom ? { copyFrom } : {}),
    };
  }
  if (dryRun) {
    return {
      ok: true,
      already: false,
      dryRun: true,
      file: configPathOf(dataRoot),
      warnings: built.warnings,
      config: built.config,
      source: built.source,
      sourceRoot,
      ...(copyFrom ? { copyFrom } : {}),
    };
  }
  if (copyFrom) {
    try {
      await mkdir(dataRoot, { recursive: true, mode: 0o700 });
      for (const entry of await readdir(copyFrom, { withFileTypes: true })) {
        await cp(path.join(copyFrom, entry.name), path.join(dataRoot, entry.name), { recursive: true, force: false, errorOnExist: false });
      }
    } catch (error) {
      const message = `copying legacy data root failed: ${error?.message ?? error}`;
      built.warnings.push(message);
      return {
        ok: false,
        already: false,
        dryRun: false,
        file: null,
        backup: null,
        error: message,
        warnings: built.warnings,
        config: built.config,
        source: built.source,
        sourceRoot: copyFrom,
      };
    }
  }
  let backup = null;
  const backupFile = backupOut ? path.resolve(backupOut) : path.join(dataRoot, 'wings-pre-2.0.0-backup.json');
  try {
    const { bundle, warnings: backupWarnings } = await createBackup({ root: dataRoot });
    built.warnings.push(...backupWarnings);
    const written = await writeBackup(backupFile, bundle);
    backup = written.file;
  } catch (error) {
    const message = `pre-migration backup failed: ${error?.message ?? error}`;
    built.warnings.push(message);
    return {
      ok: false,
      already: false,
      dryRun: false,
      file: null,
      backup: null,
      error: message,
      warnings: built.warnings,
      config: built.config,
      source: built.source,
    };
  }
  const file = writeWingsConfig(dataRoot, built.config);
  const check = resolveEffectiveConfig({ root: dataRoot, pluginRoot, env, auditLogs: true, defaultRoot: false });
  return {
    ok: true,
    already: false,
    dryRun: false,
    file,
    backup,
    warnings: [...built.warnings, ...(check.warnings ?? [])],
    config: built.config,
    snapshot: check,
    source: built.source,
    sourceRoot,
    ...(copyFrom ? { migratedFrom: copyFrom } : {}),
  };
}
