/**
 * Effective configuration with provenance and validation warnings.
 *
 * Runtime, doctor, preflight, and the panel preview all resolve the same
 * precedence here. `resolveEffectiveConfig` is synchronous and only called on
 * attach/reload; request paths consume the runtime snapshot instead of reading
 * files.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGate } from './gate.js';
import { normalizeEndpoints } from './endpoint.js';
import { loadPolicy } from './policy.js';
import { dataRootHasContent, legacyDefaultDataRoot, resolveDataRoot } from './paths.js';
import { normalizeAuditConfig } from './audit.js';
import { BUILTIN_POLICY_PACK, compilePolicyPack, resolvePolicyPack } from './policy-pack.js';
import { configHashOf, configPathOf, defaultWingsConfig, emptyScopeData, findLegacyConfigFiles, readWingsConfig, validateWingsConfig, WINGS_CONFIG_VERSION } from './config-schema.js';
import { verifyPolicyLock } from './policy-lock.js';

export const PLUGIN_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function packsSnapshot(raw) {
  const source = raw?.packs;
  if (Array.isArray(source)) return { schema: 'wings-pack-config/v1', items: structuredClone(source) };
  if (isObject(source)) {
    return {
      ...structuredClone(source),
      schema: typeof source.schema === 'string' ? source.schema : 'wings-pack-config/v1',
      items: Array.isArray(source.items) ? structuredClone(source.items) : [],
    };
  }
  return { schema: 'wings-pack-config/v1', items: [] };
}

function validatePolicy(raw, effective, warnings, label = 'arm.json policy') {
  if (raw === undefined) return;
  if (!isObject(raw)) {
    warnings.push(`${label} must be an object`);
    return;
  }
  for (const key of ['strategy', 'goal', 'ticketMode']) {
    if (raw[key] !== undefined && raw[key] !== effective[key]) {
      warnings.push(`${label}.${key} is invalid; using ${JSON.stringify(effective[key])}`);
    }
  }
  if (raw.preset !== undefined) {
    const normalized = typeof raw.preset === 'string' ? raw.preset.trim() : raw.preset;
    if (normalized !== effective.preset) warnings.push(`${label}.preset is invalid; using ${JSON.stringify(effective.preset)}`);
  }
  if (raw.seed !== undefined && !Number.isSafeInteger(raw.seed)) warnings.push(`${label}.seed is invalid; using 0`);
  if (raw.kernelText !== undefined && typeof raw.kernelText !== 'string') warnings.push(`${label}.kernelText must be a string`);
}

function validateGate(raw, warnings, label = 'gate.json') {
  if (!isObject(raw)) {
    warnings.push(`${label} must be an object`);
    return;
  }
  for (const key of ['enforce', 'dryRun']) {
    if (raw[key] !== undefined && typeof raw[key] !== 'boolean') warnings.push(`${label} ${key} must be a boolean`);
  }
  if (raw.profile !== undefined && !['lab', 'authorized'].includes(raw.profile)) warnings.push(`${label} profile must be lab or authorized`);
  if (raw.onDeny !== undefined && !['passthrough', 'block'].includes(raw.onDeny)) warnings.push(`${label} onDeny must be passthrough or block`);
  if (isObject(raw.targets) && raw.targets.mode !== undefined && !['warn', 'enforce'].includes(raw.targets.mode)) {
    warnings.push(`${label} targets.mode must be warn or enforce`);
  }
  if (raw.authorization?.file !== undefined && typeof raw.authorization.file !== 'string') {
    warnings.push(`${label} authorization.file must be a string`);
  }
  if (raw.stream !== undefined) {
    if (!isObject(raw.stream)) warnings.push(`${label} stream must be an object`);
    else if (raw.stream.retryMode !== undefined && !['pass-through', 'draft-buffer'].includes(raw.stream.retryMode)) {
      warnings.push(`${label} stream.retryMode must be pass-through or draft-buffer`);
    }
  }
}

function validateEndpoints(raw, warnings, label = 'live.json') {
  if (!isObject(raw)) {
    warnings.push(`${label} must be an object`);
    return;
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') warnings.push(`${label} enabled must be a boolean`);
  for (const key of ['hosts', 'suffixes', 'skipHosts']) {
    if (raw[key] !== undefined && typeof raw[key] !== 'string' && !Array.isArray(raw[key])) {
      warnings.push(`${label} ${key} must be a string or array`);
    }
  }
}

function validateAudit(raw, warnings, label = 'audit.json') {
  if (!isObject(raw)) {
    warnings.push(`${label} must be an object`);
    return;
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') warnings.push(`${label} enabled must be a boolean`);
  for (const key of ['maxBytes', 'maxFiles', 'retentionDays']) {
    if (raw[key] !== undefined && (!Number.isInteger(raw[key]) || raw[key] < 0)) {
      warnings.push(`${label} ${key} must be a non-negative integer`);
    }
  }
  if (raw.redactGoal !== undefined && ![false, true, 'none', 'omit', 'hash'].includes(raw.redactGoal)) {
    warnings.push(`${label} redactGoal must be hash, omit, or none`);
  }
}

function resolvePolicyPackForV3(raw, dataRoot, { policyPack, policyPackFile }, warnings) {
  try {
    if (policyPack !== undefined || policyPackFile !== undefined) {
      return resolvePolicyPack({ pack: policyPack, file: policyPackFile, root: dataRoot, baseDir: dataRoot });
    }
    const spec = raw?.policyPack;
    if (spec === undefined || spec === null) return { pack: BUILTIN_POLICY_PACK, source: 'builtin', file: null };
    if (typeof spec === 'string') return resolvePolicyPack({ pack: spec, root: dataRoot });
    if (isObject(spec) && typeof spec.file === 'string') {
      const file = path.isAbsolute(spec.file) ? spec.file : path.resolve(dataRoot ?? '.', spec.file);
      const selected = resolvePolicyPack({ file, root: dataRoot });
      if (dataRoot && path.resolve(file) === path.resolve(dataRoot, 'policy-pack.json')) selected.source = 'root/policy-pack.json';
      return selected;
    }
    return resolvePolicyPack({ pack: spec, root: dataRoot, baseDir: dataRoot });
  } catch (error) {
    warnings.push(`policy pack is invalid; using builtin: ${error?.message ?? error}`);
    return { pack: BUILTIN_POLICY_PACK, source: 'builtin', file: null };
  }
}

function resolveV3EffectiveConfig({ dataRoot, pluginRoot = PLUGIN_ROOT, env, rootSource, audit, policyPack, policyPackFile, raw, configFile, configPresent = true }) {
  const warnings = [];
  validateWingsConfig(raw, warnings);
  const gateMemo = isObject(raw.gate) ? raw.gate : null;
  if (raw.gate !== undefined) validateGate(raw.gate, warnings, 'wings.config.json gate');
  const packSelection = resolvePolicyPackForV3(raw, dataRoot, { policyPack, policyPackFile }, warnings);
  const usePack = packSelection.pack?.id !== 'builtin';
  const compiledPack = compilePolicyPack(packSelection.pack);
  const gate = createGate({
    file: gateMemo ? configFile : path.join(pluginRoot, 'gate.json'),
    ...(gateMemo ? { memo: gateMemo } : {}),
    cacheOnly: true,
    ...(usePack ? { packCfg: compiledPack.gate } : {}),
  });
  const gateSummary = gate.summary();

  const rawPolicy = isObject(raw.policy) ? raw.policy : {};
  const packPolicy = usePack ? (packSelection.pack.policyOverrides ?? {}) : {};
  const policyInput = { ...rawPolicy, ...packPolicy };
  let policy = loadPolicy(policyInput);
  if (rawPolicy.preset === undefined && packPolicy.preset === undefined && gate.config?.preset) {
    policy = loadPolicy({ ...policy, preset: gate.config.preset });
  }
  validatePolicy(policyInput, policy, warnings, 'wings.config.json policy');

  const endpoints = normalizeEndpoints(isObject(raw.endpoints) ? raw.endpoints : {});
  if (raw.endpoints !== undefined) validateEndpoints(raw.endpoints, warnings, 'wings.config.json endpoints');

  const auditInput = audit !== undefined ? audit : raw.audit;
  let auditConfig;
  if (auditInput === false) {
    auditConfig = normalizeAuditConfig({ enabled: false }, { enabledDefault: false });
  } else if (auditInput === true) {
    auditConfig = normalizeAuditConfig({ enabled: true }, { enabledDefault: false });
  } else {
    const auditObject = isObject(auditInput) ? auditInput : {};
    if (isObject(auditInput)) validateAudit(auditInput, warnings, 'wings.config.json audit');
    auditConfig = normalizeAuditConfig(auditObject, { enabledDefault: false });
  }

  const configSource = configPresent ? 'root/wings.config.json' : 'default';
  const snapshot = {
    root: { path: dataRoot ?? null, source: rootSource, configFile: configFile ?? null, configPresent },
    configVersion: WINGS_CONFIG_VERSION,
    configFile: configFile ?? null,
    configPresent,
    configRevision: Number.isInteger(raw.revision) ? raw.revision : 0,
    configHash: configHashOf(raw),
    previousConfigHash: typeof raw.previousHash === 'string' ? raw.previousHash : null,
    endpoints: { source: configSource, config: endpoints },
    arm: {
      file: configFile ?? null,
      present: configPresent,
      source: configPresent ? 'root/wings.config.json' : 'default',
      armed: raw.armed !== false,
      policy,
      hasExplicitPreset: rawPolicy.preset !== undefined || packPolicy.preset !== undefined,
    },
    gate: {
      file: gateSummary.file,
      source: gateMemo ? 'root/wings.config.json' : 'plugin/gate.json',
      summary: gateSummary,
      ...(gateMemo ? { memo: structuredClone(gateMemo) } : {}),
    },
    policyPack: {
      ...packSelection.pack,
      source: packSelection.source,
      file: packSelection.file ?? null,
      composition: packSelection.pack.composition ?? { extends: [], hasOverrides: false, policyOverrides: {} },
      policyOverrides: { ...(packSelection.pack.policyOverrides ?? {}) },
    },
    audit: {
      file: configFile ?? null,
      present: configPresent,
      source: configSource,
      config: auditConfig,
    },
    policy,
    scopes: isObject(raw.scopes) && isObject(raw.scopes.levels) ? structuredClone(raw.scopes) : emptyScopeData(),
    extensions: isObject(raw.extensions) ? structuredClone(raw.extensions) : { items: [] },
    packs: packsSnapshot(raw),
    warnings,
  };
  if (dataRoot) {
    const lock = verifyPolicyLock(dataRoot, snapshot);
    snapshot.policyLock = lock;
    if (lock.warnings?.length) snapshot.warnings.push(...lock.warnings);
  } else {
    snapshot.policyLock = null;
  }
  return snapshot;
}

export function resolveEffectiveConfig(options = {}) {
  const { root, env = process.env, defaultRoot = true } = options;
  const dataRoot = root !== undefined
    ? resolveDataRoot(root, null, env ?? process.env)
    : (defaultRoot ? resolveDataRoot(undefined, null, env ?? process.env) : undefined);
  const rootOrigin = options.rootSource ?? (root ? 'explicit' : env?.WINGS_ROOT ? 'env:WINGS_ROOT' : 'default');
  const configFile = dataRoot ? configPathOf(dataRoot) : null;
  if (dataRoot) {
    const { config, error } = readWingsConfig(dataRoot);
    if (config) {
      return resolveV3EffectiveConfig({
        ...options,
        dataRoot,
        rootSource: rootOrigin,
        raw: config,
        configFile,
        configPresent: true,
      });
    }
    const legacy = findLegacyConfigFiles(dataRoot);
    if (error || legacy.length) {
      const result = resolveV3EffectiveConfig({
        ...options,
        dataRoot,
        rootSource: rootOrigin,
        raw: defaultWingsConfig(),
        configFile,
        configPresent: false,
      });
      if (error) result.warnings.unshift(error);
      if (legacy.length) result.warnings.push(`legacy root config files are ignored at runtime (${legacy.join(', ')}); run dsh-wings migrate --root ${dataRoot}`);
      result.requiresMigration = true;
      result.legacyFiles = legacy;
      return result;
    }
    const envObj = env ?? process.env;
    const legacyRoot = legacyDefaultDataRoot(envObj);
    if (root === undefined && !envObj?.WINGS_ROOT && legacyRoot !== dataRoot && !dataRootHasContent(dataRoot) && dataRootHasContent(legacyRoot)) {
      const result = resolveV3EffectiveConfig({
        ...options,
        dataRoot,
        rootSource: rootOrigin,
        raw: defaultWingsConfig(),
        configFile,
        configPresent: false,
      });
      result.warnings.unshift(`legacy data root ${legacyRoot} detected; run dsh-wings migrate to copy it into ${dataRoot}`);
      result.requiresMigration = true;
      result.legacyDataRoot = legacyRoot;
      return result;
    }
    return resolveV3EffectiveConfig({
      ...options,
      dataRoot,
      rootSource: rootOrigin,
      raw: defaultWingsConfig(),
      configFile,
      configPresent: false,
    });
  }
  return resolveV3EffectiveConfig({
    ...options,
    dataRoot: undefined,
    rootSource: options.rootSource ?? 'default',
    raw: defaultWingsConfig(),
    configFile: null,
    configPresent: false,
  });
}

/** Async compatibility wrapper; resolution itself is synchronous. */
export async function collectEffectiveConfig(options = {}) {
  return resolveEffectiveConfig(options);
}

/** Flatten two config snapshots into sorted leaf changes for previews. */
export function diffConfigSnapshots(before, after) {
  const diffs = [];
  const walk = (a, b, prefix) => {
    if (a === b) return;
    const objectA = isObject(a);
    const objectB = isObject(b);
    if (objectA && objectB) {
      const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
      for (const key of keys) walk(a[key], b[key], prefix ? `${prefix}.${key}` : key);
      return;
    }
    const serializedA = JSON.stringify(a);
    const serializedB = JSON.stringify(b);
    if (serializedA === serializedB) return;
    diffs.push({
      path: prefix || '(root)',
      before: a === undefined ? null : structuredClone(a),
      after: b === undefined ? null : structuredClone(b),
    });
  };
  walk(before ?? {}, after ?? {}, '');
  return diffs.sort((left, right) => left.path.localeCompare(right.path));
}
