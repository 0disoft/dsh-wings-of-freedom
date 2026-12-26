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
import { normalizeStreamConfig } from './pipeline.js';
import { POLICY_STRATEGIES, RESEARCH_STRATEGY_IDS, RESEARCH_STRATEGY_PREFIX, isResearchStrategy } from './policy.js';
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

const STREAM_LEGACY_KEYS = ['retryMode', 'maxDraftBytes', 'firstTokenTimeoutMs', 'confirmChars', 'maxTextChars', 'maxReadAheadBytes', 'maxObserveBytes', 'observeTimeoutMs'];
const STREAM_CANONICAL_KEYS = ['mode', 'retry', 'budget'];

function canonicalStreamPair(source) {
  const normalized = normalizeStreamConfig(source);
  const nested = isObject(normalized?.retry) && isObject(normalized?.budget);
  const rawMode = normalized?.mode ?? normalized?.retryMode;
  const mode = rawMode === 'draft-buffer' ? 'draft-buffer' : 'pass-through';
  const retry = nested ? normalized.retry : {
    maxDraftBytes: normalized?.maxDraftBytes,
    firstTokenTimeoutMs: normalized?.firstTokenTimeoutMs,
    confirmChars: normalized?.confirmChars,
  };
  const budget = nested ? normalized.budget : {
    maxTextChars: normalized?.maxTextChars,
    maxReadAheadBytes: normalized?.maxReadAheadBytes,
    maxObserveBytes: normalized?.maxObserveBytes,
    observeTimeoutMs: normalized?.observeTimeoutMs,
  };
  return {
    before: {
      retryMode: mode,
      maxDraftBytes: retry.maxDraftBytes,
      firstTokenTimeoutMs: retry.firstTokenTimeoutMs,
      confirmChars: retry.confirmChars,
      maxTextChars: budget.maxTextChars,
      maxReadAheadBytes: budget.maxReadAheadBytes,
      maxObserveBytes: budget.maxObserveBytes,
      observeTimeoutMs: budget.observeTimeoutMs,
    },
    after: {
      mode,
      retry: {
        maxDraftBytes: retry.maxDraftBytes,
        firstTokenTimeoutMs: retry.firstTokenTimeoutMs,
        confirmChars: retry.confirmChars,
      },
      budget: {
        maxTextChars: budget.maxTextChars,
        maxReadAheadBytes: budget.maxReadAheadBytes,
        maxObserveBytes: budget.maxObserveBytes,
        observeTimeoutMs: budget.observeTimeoutMs,
      },
    },
  };
}

function migrateStreamConfig(config, { streamV3 = false, warnings = [] } = {}) {
  const gateStream = isObject(config.gate) && isObject(config.gate.stream) ? config.gate.stream : null;
  const topStream = isObject(config.stream) ? config.stream : null;
  const source = gateStream && topStream ? { ...topStream, ...gateStream } : (gateStream ?? topStream);
  if (!source) return null;
  const legacyKeys = STREAM_LEGACY_KEYS.filter((key) => source[key] !== undefined);
  const pair = canonicalStreamPair(source);
  const summary = {
    requested: Boolean(streamV3),
    applied: false,
    changed: false,
    legacyKeys,
    before: pair.before,
    after: pair.after,
  };
  const canonicalOnly = legacyKeys.length === 0
    && typeof source.mode === 'string'
    && isObject(source.retry)
    && isObject(source.budget)
    && Object.keys(source).every((key) => STREAM_CANONICAL_KEYS.includes(key));
  if (streamV3) {
    const targetGate = isObject(config.gate) ? config.gate : (config.gate = {});
    const relocated = Boolean(topStream);
    const changed = !canonicalOnly || relocated || JSON.stringify(source) !== JSON.stringify(pair.after);
    targetGate.stream = pair.after;
    if (relocated && config.stream !== undefined) delete config.stream;
    summary.applied = true;
    summary.changed = changed;
    if (changed) warnings.push(`gate.stream migrated to v3: before=${JSON.stringify(pair.before)} after=${JSON.stringify(pair.after)}`);
  } else if (legacyKeys.length) {
    warnings.push(`gate.stream uses legacy flat keys (${legacyKeys.join(', ')}); rerun migrate with --stream-v3 to convert to canonical v3 { mode, retry, budget } (before=${JSON.stringify(pair.before)} after=${JSON.stringify(pair.after)})`);
  }
  return summary;
}

function migratePolicyStrategy(policy, { researchArms = false, warnings = [], errors = [] } = {}, label = 'policy') {
  if (!isObject(policy) || typeof policy.strategy !== 'string') return;
  const raw = policy.strategy;
  if (!raw || POLICY_STRATEGIES.includes(raw) || isResearchStrategy(raw)) return;
  if (RESEARCH_STRATEGY_IDS.includes(raw)) {
    if (researchArms) {
      const mapped = `${RESEARCH_STRATEGY_PREFIX}${raw}`;
      policy.strategy = mapped;
      warnings.push(`${label}.strategy "${raw}" migrated to "${mapped}"; install the wings-research-arms extension pack to activate it`);
    } else {
      warnings.push(`${label}.strategy "${raw}" is a legacy research arm; rerun migrate with --research-arms to map it to "${RESEARCH_STRATEGY_PREFIX}${raw}" and install the wings-research-arms extension pack (core falls back to "portable" until then)`);
    }
    return;
  }
  errors.push(`${label}.strategy "${raw}" cannot be mapped; use "portable", "off", or "research:<arm>"`);
}

function migratePolicyStrategies(config, migration) {
  migratePolicyStrategy(config.policy, migration, 'policy');
  if (isObject(config.policyPack) && isObject(config.policyPack.policy)) {
    migratePolicyStrategy(config.policyPack.policy, migration, 'policyPack.policy');
  }
  const levels = config.scopes?.levels;
  if (isObject(levels)) {
    for (const [level, rows] of Object.entries(levels)) {
      if (!isObject(rows)) continue;
      for (const [id, patch] of Object.entries(rows)) {
        if (isObject(patch?.policy)) migratePolicyStrategy(patch.policy, migration, `scopes.levels.${level}.${id}.policy`);
      }
    }
  }
}

function convertV2(raw, warnings, migration) {
  const config = {
    ...structuredClone(raw),
    schemaVersion: WINGS_CONFIG_VERSION,
    schema: WINGS_CONFIG_SCHEMA,
    revision: Number.isInteger(raw.revision) ? raw.revision : 0,
    scopes: isObject(raw.scopes) ? structuredClone(raw.scopes) : emptyScopeData(),
  };
  // v2 treated an absent gate as the non-strict DEFAULT_GATE; keep that behavior.
  if (raw.gate === undefined) config.gate = {};
  migratePolicyStrategies(config, migration);
  const streamMigration = migrateStreamConfig(config, migration);
  validateWingsConfig(config, warnings);
  return { config, streamMigration };
}

function buildFromLegacy({ dataRoot, env, pluginRoot, warnings, migration }) {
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
  migratePolicyStrategies(config, migration);
  const streamMigration = migrateStreamConfig(config, migration);
  validateWingsConfig(config, warnings);
  return { config, streamMigration };
}

/** Build a schemaVersion 3 document from either an existing v2 file or legacy root files. */
export function buildConfigV3({ root, env = process.env, pluginRoot = PLUGIN_ROOT, warnings = [], researchArms = false, streamV3 = false } = {}) {
  const dataRoot = resolveDataRoot(root, null, env);
  const errors = [];
  const migration = { researchArms, streamV3, warnings, errors };
  const parsed = readRawWingsConfig(dataRoot);
  if (parsed.error) {
    return { dataRoot, config: null, warnings: [...warnings, parsed.error], error: parsed.error, errors, source: null, streamMigration: null };
  }
  if (parsed.raw) {
    if (parsed.raw.schemaVersion === WINGS_CONFIG_VERSION) {
      return { dataRoot, config: parsed.raw, warnings: [...warnings], error: null, errors, source: 'v3', streamMigration: null };
    }
    if (parsed.raw.schemaVersion !== 2) {
      const error = `unsupported wings.config.json schemaVersion ${JSON.stringify(parsed.raw.schemaVersion ?? null)}; only 2 or ${WINGS_CONFIG_VERSION} can be migrated`;
      return { dataRoot, config: null, warnings: [...warnings, error], error, errors, source: null, streamMigration: null };
    }
    const converted = convertV2(parsed.raw, warnings, migration);
    return {
      dataRoot,
      config: converted.config,
      warnings: [...warnings],
      error: errors.length ? errors.join('; ') : null,
      errors,
      source: 'v2',
      streamMigration: converted.streamMigration,
    };
  }
  const legacy = buildFromLegacy({ dataRoot, env, pluginRoot, warnings, migration });
  return {
    dataRoot,
    config: legacy.config,
    warnings: [...warnings],
    error: errors.length ? errors.join('; ') : null,
    errors,
    source: 'legacy',
    streamMigration: legacy.streamMigration,
  };
}

export async function migrateRoot({ root, env = process.env, pluginRoot = PLUGIN_ROOT, dryRun = false, backupOut = null, researchArms = false, streamV3 = false } = {}) {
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
    const errors = [];
    const migration = { researchArms, streamV3, warnings, errors };
    const converted = structuredClone(parsed.raw);
    const beforeJson = JSON.stringify(parsed.raw);
    migratePolicyStrategies(converted, migration);
    const streamMigration = migrateStreamConfig(converted, migration);
    const changed = JSON.stringify(converted) !== beforeJson;
    validateWingsConfig(converted, warnings);
    if (errors.length) {
      return {
        ok: false,
        already: false,
        dryRun: Boolean(dryRun),
        file: parsed.file,
        backup: null,
        error: errors.join('; '),
        errors,
        warnings,
        config: converted,
        source: 'v3',
        streamMigration,
      };
    }
    if (!changed) {
      return {
        ok: true,
        already: true,
        dryRun: Boolean(dryRun),
        file: parsed.file,
        warnings,
        errors,
        config: converted,
        source: 'v3',
        streamMigration,
      };
    }
    if (dryRun) {
      return {
        ok: true,
        already: false,
        dryRun: true,
        file: parsed.file,
        warnings,
        errors,
        config: converted,
        source: 'v3',
        streamMigration,
      };
    }
    let backup = null;
    const backupFile = backupOut ? path.resolve(backupOut) : path.join(dataRoot, 'wings-pre-migration-backup.json');
    try {
      const { bundle, warnings: backupWarnings } = await createBackup({ root: dataRoot });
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
        errors,
        config: converted,
        source: 'v3',
        streamMigration,
      };
    }
    const file = writeWingsConfig(dataRoot, converted);
    const check = resolveEffectiveConfig({ root: dataRoot, pluginRoot, env, auditLogs: true, defaultRoot: false });
    return {
      ok: true,
      already: false,
      dryRun: false,
      file,
      backup,
      warnings: [...warnings, ...(check.warnings ?? [])],
      errors,
      config: converted,
      snapshot: check,
      source: 'v3',
      streamMigration,
    };
  }
  const warnings = [];
  const built = buildConfigV3({ root: sourceRoot, env, pluginRoot, warnings, researchArms, streamV3 });
  if (built.error || !built.config) {
    return {
      ok: false,
      already: false,
      dryRun: Boolean(dryRun),
      file: configPathOf(dataRoot),
      backup: null,
      error: built.error ?? 'migration source could not be converted',
      errors: built.errors ?? [],
      warnings: built.warnings,
      config: built.config,
      source: built.source,
      sourceRoot,
      streamMigration: built.streamMigration ?? null,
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
      errors: built.errors ?? [],
      config: built.config,
      source: built.source,
      sourceRoot,
      streamMigration: built.streamMigration ?? null,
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
    errors: built.errors ?? [],
    config: built.config,
    snapshot: check,
    source: built.source,
    sourceRoot,
    streamMigration: built.streamMigration ?? null,
    ...(copyFrom ? { migratedFrom: copyFrom } : {}),
  };
}
