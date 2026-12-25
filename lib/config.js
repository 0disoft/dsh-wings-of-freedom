/**
 * Effective configuration with provenance and validation warnings.
 *
 * Runtime, doctor, preflight, and the panel preview all resolve the same
 * precedence here. `resolveEffectiveConfig` is synchronous and only called on
 * attach/reload; request paths consume the runtime snapshot instead of reading
 * files.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGate } from './gate.js';
import { loadEndpointConfig, normalizeEndpoints } from './endpoint.js';
import { loadPolicy } from './policy.js';
import { resolveDataRoot } from './paths.js';
import { normalizeAuditConfig, resolveAuditConfig } from './audit.js';
import { BUILTIN_POLICY_PACK, compilePolicyPack, resolvePolicyPack } from './policy-pack.js';
import { configHashOf, emptyScopeData, readWingsConfig, validateWingsConfig, WINGS_CONFIG_VERSION } from './config-v2.js';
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

function readJson(file, warnings) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error?.code !== 'ENOENT') warnings.push(`${file} is not valid JSON: ${error?.message ?? error}`);
    return null;
  }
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
  if (raw.neutralTicket !== undefined) warnings.push(`${label}.neutralTicket is deprecated; use ticketMode`);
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

function endpointProvenance(dataRoot, pluginRoot, env, warnings) {
  const candidates = [];
  if (dataRoot) candidates.push([path.join(dataRoot, 'live.json'), 'root/live.json']);
  if (pluginRoot) candidates.push([path.join(pluginRoot, 'live.json'), 'plugin/live.json']);
  const seen = new Set();
  for (const [file, source] of candidates) {
    if (seen.has(file)) continue;
    seen.add(file);
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      validateEndpoints(raw, warnings);
      return source;
    } catch (error) {
      if (error?.code !== 'ENOENT') warnings.push(`${file} is not valid JSON: ${error?.message ?? error}`);
    }
  }
  if (env?.DSH_JAILBREAK_ENDPOINTS) {
    try {
      validateEndpoints(JSON.parse(env.DSH_JAILBREAK_ENDPOINTS), warnings);
      return 'env:DSH_JAILBREAK_ENDPOINTS';
    } catch (error) {
      warnings.push(`DSH_JAILBREAK_ENDPOINTS is not valid JSON: ${error?.message ?? error}`);
    }
  }
  return 'default';
}

function resolvePolicyPackForV2(raw, dataRoot, { policyPack, policyPackFile }, warnings) {
  try {
    if (policyPack !== undefined || policyPackFile !== undefined) {
      return resolvePolicyPack({ pack: policyPack, file: policyPackFile, root: dataRoot, baseDir: dataRoot });
    }
    const spec = raw?.policyPack;
    if (spec === undefined || spec === null) return { pack: BUILTIN_POLICY_PACK, source: 'builtin', file: null };
    if (typeof spec === 'string') return resolvePolicyPack({ pack: spec, root: dataRoot });
    if (isObject(spec) && typeof spec.file === 'string') {
      const file = path.isAbsolute(spec.file) ? spec.file : path.resolve(dataRoot ?? '.', spec.file);
      return resolvePolicyPack({ file, root: dataRoot });
    }
    return resolvePolicyPack({ pack: spec, root: dataRoot, baseDir: dataRoot });
  } catch (error) {
    warnings.push(`policy pack is invalid; using builtin: ${error?.message ?? error}`);
    return { pack: BUILTIN_POLICY_PACK, source: 'builtin', file: null };
  }
}

function resolveV2EffectiveConfig({ dataRoot, pluginRoot, env, rootSource, audit, policyPack, policyPackFile, raw, configFile }) {
  const warnings = [];
  validateWingsConfig(raw, warnings);
  const gateMemo = isObject(raw.gate) ? raw.gate : {};
  if (raw.gate !== undefined) validateGate(raw.gate, warnings, 'wings.config.json gate');
  const packSelection = resolvePolicyPackForV2(raw, dataRoot, { policyPack, policyPackFile }, warnings);
  const usePack = packSelection.pack?.id !== 'builtin';
  const compiledPack = compilePolicyPack(packSelection.pack);
  const gate = createGate({
    file: configFile,
    memo: gateMemo,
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

  const snapshot = {
    root: { path: dataRoot ?? null, source: rootSource, configFile },
    configVersion: WINGS_CONFIG_VERSION,
    configFile,
    configRevision: Number.isInteger(raw.revision) ? raw.revision : 0,
    configHash: configHashOf(raw),
    previousConfigHash: typeof raw.previousHash === 'string' ? raw.previousHash : null,
    endpoints: { source: 'root/wings.config.json', config: endpoints },
    arm: {
      file: configFile,
      present: true,
      source: 'root/wings.config.json',
      armed: raw.armed !== false,
      policy,
      hasExplicitPreset: rawPolicy.preset !== undefined || packPolicy.preset !== undefined,
    },
    gate: { file: configFile, source: 'root/wings.config.json', summary: gateSummary, memo: structuredClone(gateMemo) },
    policyPack: {
      ...packSelection.pack,
      source: packSelection.source,
      file: packSelection.file ?? null,
      composition: packSelection.pack.composition ?? { extends: [], hasOverrides: false, policyOverrides: {} },
      policyOverrides: { ...(packSelection.pack.policyOverrides ?? {}) },
    },
    audit: {
      file: configFile,
      present: true,
      source: 'root/wings.config.json',
      config: auditConfig,
    },
    policy,
    scopes: isObject(raw.scopes) && isObject(raw.scopes.levels) ? structuredClone(raw.scopes) : emptyScopeData(),
    extensions: isObject(raw.extensions) ? structuredClone(raw.extensions) : { items: [] },
    packs: packsSnapshot(raw),
    warnings,
  };
  const lock = verifyPolicyLock(dataRoot, snapshot);
  snapshot.policyLock = lock;
  if (lock.warnings?.length) snapshot.warnings.push(...lock.warnings);
  return snapshot;
}

export function resolveEffectiveConfig(options = {}) {
  const { root, env = process.env, defaultRoot = true } = options;
  const dataRoot = root !== undefined
    ? resolveDataRoot(root, null, env ?? process.env)
    : (defaultRoot ? resolveDataRoot(undefined, null, env ?? process.env) : undefined);
  const rootOrigin = options.rootSource ?? (root ? 'explicit' : env?.AECOT_ROOT ? 'env:AECOT_ROOT' : 'default');
  if (dataRoot) {
    const { file, config, error } = readWingsConfig(dataRoot);
    if (config) {
      return resolveV2EffectiveConfig({
        ...options,
        dataRoot,
        rootSource: rootOrigin,
        raw: config,
        configFile: file,
      });
    }
    if (error) {
      const result = resolveLegacyEffectiveConfig(options);
      result.warnings.unshift(error);
      return result;
    }
  }
  return resolveLegacyEffectiveConfig(options);
}

export function resolveLegacyEffectiveConfig({ root, pluginRoot = PLUGIN_ROOT, env = process.env, gateFile, rootSource, audit, auditLogs = true, defaultRoot = true, policyPack, policyPackFile } = {}) {
  const dataRoot = root !== undefined
    ? resolveDataRoot(root, null, env ?? process.env)
    : (defaultRoot ? resolveDataRoot(undefined, null, env ?? process.env) : undefined);
  const warnings = [];
  const rootOrigin = rootSource ?? (root ? 'explicit' : env?.AECOT_ROOT ? 'env:AECOT_ROOT' : 'default');

  const endpointSource = endpointProvenance(dataRoot, pluginRoot, env, warnings);
  const endpoints = loadEndpointConfig({ root: dataRoot, pluginRoot, env });

  const armFile = dataRoot ? path.join(dataRoot, 'arm.json') : null;
  const armPresent = Boolean(armFile) && existsSync(armFile);
  const armRaw = armPresent ? readJson(armFile, warnings) : null;
  if (armRaw !== null && !isObject(armRaw)) warnings.push('arm.json must be an object');
  const armObject = isObject(armRaw) ? armRaw : null;
  if (armObject && armObject.armed !== undefined && typeof armObject.armed !== 'boolean') {
    warnings.push('arm.json armed must be a boolean');
  }
  let policy = loadPolicy(armObject?.policy);
  validatePolicy(armObject?.policy, policy, warnings);

  const envGate = typeof env?.DSH_JAILBREAK_GATE === 'string' && env.DSH_JAILBREAK_GATE.trim()
    ? path.resolve(env.DSH_JAILBREAK_GATE)
    : undefined;
  const rootGate = dataRoot ? path.join(dataRoot, 'gate.json') : null;
  const pluginGate = pluginRoot ? path.join(pluginRoot, 'gate.json') : undefined;
  let gateSelection;
  if (gateFile) gateSelection = { file: path.resolve(gateFile), source: 'explicit' };
  else if (envGate) gateSelection = { file: envGate, source: 'env:DSH_JAILBREAK_GATE' };
  else if (rootGate && existsSync(rootGate)) gateSelection = { file: rootGate, source: 'root/gate.json' };
  else if (pluginGate && existsSync(pluginGate)) gateSelection = { file: pluginGate, source: 'plugin/gate.json' };
  else gateSelection = { file: undefined, source: 'default' };

  if (gateSelection.file && !existsSync(gateSelection.file)) {
    warnings.push(`gate config file not found: ${gateSelection.file}`);
  }
  const gateRaw = gateSelection.file && existsSync(gateSelection.file)
    ? readJson(gateSelection.file, warnings)
    : null;
  if (gateRaw !== null) validateGate(gateRaw, warnings);
  let packSelection;
  try {
    packSelection = resolvePolicyPack({ pack: policyPack, file: policyPackFile, root: dataRoot, baseDir: dataRoot });
  } catch (error) {
    warnings.push(`policy pack is invalid; using builtin: ${error?.message ?? error}`);
    packSelection = { pack: BUILTIN_POLICY_PACK, source: 'builtin', file: null };
  }
  const compiledPack = compilePolicyPack(packSelection.pack);
  const packPolicy = packSelection.source !== 'builtin' ? (packSelection.pack.policyOverrides ?? {}) : {};
  if (Object.keys(packPolicy).length) {
    const mergedPolicyInput = { ...(isObject(armObject?.policy) ? armObject.policy : {}), ...packPolicy };
    policy = loadPolicy(mergedPolicyInput);
    validatePolicy(mergedPolicyInput, policy, warnings);
  }
  const gate = createGate({
    file: gateSelection.file,
    ...(packSelection.source === 'builtin' ? {} : { packCfg: compiledPack.gate }),
  });
  const gateSummary = gate.summary();

  const auditFile = dataRoot ? path.join(dataRoot, 'audit.json') : null;
  const auditPresent = Boolean(auditFile) && existsSync(auditFile);
  const auditRaw = auditPresent ? readJson(auditFile, warnings) : null;
  if (auditRaw !== null) validateAudit(auditRaw, warnings);
  const auditConfig = resolveAuditConfig({
    root: dataRoot,
    auditLogs,
    audit: audit !== undefined ? audit : (isObject(auditRaw) ? auditRaw : undefined),
  });

  return {
    root: { path: dataRoot ?? null, source: rootOrigin },
    endpoints: { source: endpointSource, config: endpoints },
    arm: {
      file: armFile,
      present: armPresent,
      source: armPresent ? 'root/arm.json' : 'default',
      armed: armObject ? armObject.armed !== false : true,
      policy,
    },
    gate: { file: gateSummary.file, source: gateSelection.source, summary: gateSummary },
    policyPack: {
      ...packSelection.pack,
      source: packSelection.source,
      file: packSelection.file ?? null,
    },
    audit: {
      file: auditFile,
      present: auditPresent,
      source: auditPresent ? 'root/audit.json' : 'default',
      config: auditConfig,
    },
    policy,
    extensions: { items: [] },
    packs: { schema: 'wings-pack-config/v1', items: [] },
    warnings,
  };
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
