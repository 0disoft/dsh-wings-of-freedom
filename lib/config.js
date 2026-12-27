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
import { loadPolicy, RESEARCH_STRATEGY_IDS, RESEARCH_STRATEGY_PREFIX } from './policy.js';
import { dataRootHasContent, legacyDefaultDataRoot, resolveDataRoot } from './paths.js';
import { normalizeAuditConfig } from './audit.js';
import { BUILTIN_POLICY_PACK, compilePolicyPack, resolvePolicyPack } from './policy-pack.js';
import { configHashOf, configPathOf, defaultWingsConfig, emptyScopeData, findLegacyConfigFiles, PACK_CONFIG_SCHEMA, readWingsConfig, validateWingsConfig, WINGS_CONFIG_VERSION } from './config-schema.js';
import { verifyPolicyLock } from './policy-lock.js';

export const PLUGIN_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function packsSnapshot(raw) {
  const source = raw?.packs;
  if (Array.isArray(source)) return { schema: PACK_CONFIG_SCHEMA, items: structuredClone(source) };
  if (isObject(source)) {
    return {
      ...structuredClone(source),
      schema: PACK_CONFIG_SCHEMA,
      items: Array.isArray(source.items) ? structuredClone(source.items) : [],
    };
  }
  return { schema: PACK_CONFIG_SCHEMA, items: [] };
}

export const OBSERVABILITY_DEFAULTS = Object.freeze({
  slo: Object.freeze({
    availability: 0.99,
    errorRate: 0.01,
    limitedRate: 0.05,
    refusalRate: 0.25,
    p95ElapsedMs: 30000,
  }),
  forecast: Object.freeze({ windowSeconds: 86400, buckets: 24, warnRatio: 0.8, criticalRatio: 0.95 }),
  otlp: Object.freeze({ enabled: false, endpoint: null, intervalMs: 60000, timeoutMs: 5000, serviceName: 'dsh-wings', headers: {} }),
});

/** Normalize optional per-million-token rates; all three prices are required to estimate cost. */
export function normalizeRatesConfig(raw, warnings = null, label = 'rates') {
  const warn = (message) => { if (Array.isArray(warnings)) warnings.push(`${label}: ${message}`); };
  if (raw === undefined || raw === null) return null;
  if (!isObject(raw)) { warn('must be an object with numeric input, cached, and output prices'); return null; }
  const keys = ['input', 'cached', 'output'];
  const present = keys.some((key) => raw[key] !== undefined);
  if (!present) return null;
  const rates = {};
  let valid = true;
  for (const key of keys) {
    const value = Number(raw[key]);
    if (!Number.isFinite(value) || value < 0) { warn(`${key} must be a non-negative number`); valid = false; }
    else rates[key] = value;
  }
  return valid ? rates : null;
}

/** Normalize optional observability, SLO, forecast, and OTLP exporter settings. */
export function normalizeObservabilityConfig(raw, warnings = null, label = 'observability') {
  const warn = (message) => { if (Array.isArray(warnings)) warnings.push(`${label}: ${message}`); };
  if (raw !== undefined && !isObject(raw)) warn('must be an object; using defaults');
  const source = isObject(raw) ? raw : {};
  const readRatio = (target, key, fallback, min, max, where) => {
    const value = target?.[key];
    if (value === undefined || value === null) return fallback;
    if (!Number.isFinite(value) || value < min || value > max) {
      warn(`${where}.${key} must be a number ${min}-${max}; using ${fallback}`);
      return fallback;
    }
    return value;
  };
  const sloSource = isObject(source.slo) ? source.slo : {};
  if (source.slo !== undefined && !isObject(source.slo)) warn('slo must be an object; using defaults');
  const slo = {
    availability: readRatio(sloSource, 'availability', OBSERVABILITY_DEFAULTS.slo.availability, 0, 1, 'slo'),
    errorRate: readRatio(sloSource, 'errorRate', OBSERVABILITY_DEFAULTS.slo.errorRate, 0, 1, 'slo'),
    limitedRate: readRatio(sloSource, 'limitedRate', OBSERVABILITY_DEFAULTS.slo.limitedRate, 0, 1, 'slo'),
    refusalRate: readRatio(sloSource, 'refusalRate', OBSERVABILITY_DEFAULTS.slo.refusalRate, 0, 1, 'slo'),
    p95ElapsedMs: readRatio(sloSource, 'p95ElapsedMs', OBSERVABILITY_DEFAULTS.slo.p95ElapsedMs, 1, 24 * 60 * 60 * 1000, 'slo'),
  };
  const forecastSource = isObject(source.forecast) ? source.forecast : {};
  if (source.forecast !== undefined && !isObject(source.forecast)) warn('forecast must be an object; using defaults');
  const forecast = {
    windowSeconds: readRatio(forecastSource, 'windowSeconds', OBSERVABILITY_DEFAULTS.forecast.windowSeconds, 1, 90 * 24 * 60 * 60, 'forecast'),
    buckets: Math.trunc(readRatio(forecastSource, 'buckets', OBSERVABILITY_DEFAULTS.forecast.buckets, 1, 240, 'forecast')),
    warnRatio: readRatio(forecastSource, 'warnRatio', OBSERVABILITY_DEFAULTS.forecast.warnRatio, 0, 1, 'forecast'),
    criticalRatio: readRatio(forecastSource, 'criticalRatio', OBSERVABILITY_DEFAULTS.forecast.criticalRatio, 0, 1, 'forecast'),
  };
  const otlpSource = isObject(source.otlp) ? source.otlp : {};
  if (source.otlp !== undefined && !isObject(source.otlp)) warn('otlp must be an object; exporter stays disabled');
  let endpoint = typeof otlpSource.endpoint === 'string' && otlpSource.endpoint.trim() ? otlpSource.endpoint.trim() : null;
  if (endpoint) {
    try {
      const parsed = new URL(endpoint);
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('protocol');
    } catch {
      warn('otlp.endpoint must be an HTTP(S) URL; exporter disabled');
      endpoint = null;
    }
  }
  const headers = {};
  if (isObject(otlpSource.headers)) {
    for (const [key, value] of Object.entries(otlpSource.headers)) {
      if (typeof value === 'string') headers[key] = value;
    }
  } else if (otlpSource.headers !== undefined) warn('otlp.headers must be an object of strings');
  const otlp = {
    enabled: otlpSource.enabled === true && endpoint !== null,
    endpoint,
    intervalMs: Math.trunc(readRatio(otlpSource, 'intervalMs', OBSERVABILITY_DEFAULTS.otlp.intervalMs, 25, 24 * 60 * 60 * 1000, 'otlp')),
    timeoutMs: Math.trunc(readRatio(otlpSource, 'timeoutMs', OBSERVABILITY_DEFAULTS.otlp.timeoutMs, 10, 60000, 'otlp')),
    serviceName: typeof otlpSource.serviceName === 'string' && otlpSource.serviceName.trim() ? otlpSource.serviceName.trim() : OBSERVABILITY_DEFAULTS.otlp.serviceName,
    headers,
  };
  if (otlpSource.enabled === true && !endpoint) warn('otlp.enabled requires a valid otlp.endpoint; exporter stays disabled');
  return { slo, forecast, otlp };
}

/** Normalize the optional `workers` setting; workers stay off unless enabled explicitly. */
export function normalizeWorkersConfig(raw, warnings = null, label = 'workers') {
  const warn = (message) => { if (Array.isArray(warnings)) warnings.push(`${label}: ${message}`); };
  if (raw !== undefined && !isObject(raw)) warn('must be an object; workers stay disabled');
  const source = isObject(raw) ? raw : {};
  const readInt = (key, fallback, min, max) => {
    const value = source[key];
    if (value === undefined || value === null) return fallback;
    if (!Number.isInteger(value) || value < min || value > max) {
      warn(`${key} must be an integer ${min}-${max}; using ${fallback}`);
      return fallback;
    }
    return value;
  };
  const enabled = source.enabled === true;
  if (source.enabled !== undefined && typeof source.enabled !== 'boolean') warn('enabled must be a boolean');
  const proxySource = isObject(source.proxy) ? source.proxy : {};
  if (source.proxy !== undefined && !isObject(source.proxy)) warn('proxy must be an object');
  const proxyEnabled = proxySource.enabled === true;
  const kinds = [];
  if (source.kinds !== undefined) {
    if (!Array.isArray(source.kinds)) warn('kinds must be an array of job kinds');
    else {
      for (const kind of source.kinds) {
        if (typeof kind === 'string' && kind.trim() && !kinds.includes(kind.trim())) kinds.push(kind.trim());
      }
    }
    if (!Array.isArray(source.kinds)) {
      if (!proxyEnabled) kinds.push('eval-v2');
    }
  } else if (!proxyEnabled) {
    kinds.push('eval-v2');
  }
  const upstream = typeof proxySource.upstream === 'string' && proxySource.upstream.trim() ? proxySource.upstream.trim() : null;
  const proxy = {
    enabled: proxyEnabled,
    upstream,
    id: typeof proxySource.id === 'string' && proxySource.id.trim() ? proxySource.id.trim() : null,
    token: typeof proxySource.token === 'string' && proxySource.token.trim() ? proxySource.token.trim() : null,
    host: typeof proxySource.host === 'string' && proxySource.host.trim() ? proxySource.host.trim() : '127.0.0.1',
    port: Number.isInteger(proxySource.port) && proxySource.port >= 0 && proxySource.port <= 65535 ? proxySource.port : 8788,
    allowNetwork: proxySource.allowNetwork === true,
    attempts: Number.isInteger(proxySource.attempts) && proxySource.attempts >= 1 ? proxySource.attempts : 3,
  };
  if (proxySource.port !== undefined && !Number.isInteger(proxySource.port)) warn('proxy.port must be an integer 0-65535; using 8788');
  return {
    enabled,
    concurrency: readInt('concurrency', 1, 1, 20),
    kinds,
    leaseMs: readInt('leaseMs', 30000, 100, 60 * 60 * 1000),
    pollMs: readInt('pollMs', 150, 10, 60000),
    tokenTtlMs: source.tokenTtlMs === undefined || source.tokenTtlMs === null ? null : readInt('tokenTtlMs', 15 * 60 * 1000, 100, 24 * 60 * 60 * 1000),
    instance: typeof source.instance === 'string' && source.instance.trim() ? source.instance.trim() : null,
    runnerModule: typeof source.runnerModule === 'string' && source.runnerModule.trim() ? source.runnerModule.trim() : null,
    proxy,
  };
}

function validatePolicy(raw, effective, warnings, label = 'arm.json policy') {
  if (raw === undefined) return;
  if (!isObject(raw)) {
    warnings.push(`${label} must be an object`);
    return;
  }
  for (const key of ['strategy', 'goal', 'ticketMode']) {
    if (raw[key] !== undefined && raw[key] !== effective[key]) {
      if (key === 'strategy' && typeof raw.strategy === 'string') {
        const strategy = raw.strategy.trim();
        if (RESEARCH_STRATEGY_IDS.includes(strategy)) {
          warnings.push(`${label}.strategy ${JSON.stringify(strategy)} is a legacy research arm; use ${JSON.stringify(`${RESEARCH_STRATEGY_PREFIX}${strategy}`)} with the wings-research-arms extension pack (migrate with dsh-wings migrate --research-arms); using ${JSON.stringify(effective.strategy)}`);
        } else if (strategy.startsWith(RESEARCH_STRATEGY_PREFIX)) {
          warnings.push(`${label}.strategy ${JSON.stringify(strategy)} is not a supported research arm; using ${JSON.stringify(effective.strategy)}`);
        } else {
          warnings.push(`${label}.strategy is invalid; using ${JSON.stringify(effective.strategy)}`);
        }
      } else {
        warnings.push(`${label}.${key} is invalid; using ${JSON.stringify(effective[key])}`);
      }
    }
  }
  if (raw.preset !== undefined) {
    const normalized = typeof raw.preset === 'string' ? raw.preset.trim() : raw.preset;
    if (normalized !== effective.preset) warnings.push(`${label}.preset is invalid; using ${JSON.stringify(effective.preset)}`);
  }
  if (raw.seed !== undefined && !Number.isSafeInteger(raw.seed)) warnings.push(`${label}.seed is invalid; using 0`);
  if (raw.kernelText !== undefined && typeof raw.kernelText !== 'string') warnings.push(`${label}.kernelText must be a string`);
}

const STREAM_MODES = ['pass-through', 'draft-buffer'];
const STREAM_LEGACY_KEYS = ['retryMode', 'maxDraftBytes', 'firstTokenTimeoutMs', 'confirmChars', 'maxTextChars', 'maxReadAheadBytes', 'maxObserveBytes', 'observeTimeoutMs'];
const STREAM_RETRY_KEYS = ['maxDraftBytes', 'firstTokenTimeoutMs', 'confirmChars'];
const STREAM_BUDGET_KEYS = ['maxTextChars', 'maxReadAheadBytes', 'maxObserveBytes', 'observeTimeoutMs'];
const STREAM_CANONICAL_KEYS = ['mode', 'retry', 'budget'];

function validateStreamConfig(raw, warnings, label) {
  if (raw === undefined) return;
  if (!isObject(raw)) {
    warnings.push(`${label} stream must be an object`);
    return;
  }
  const legacyKeys = STREAM_LEGACY_KEYS.filter((key) => raw[key] !== undefined);
  if (legacyKeys.length) {
    warnings.push(`${label} stream uses legacy flat keys (${legacyKeys.join(', ')}); migrate to gate.stream v3 { mode, retry: { maxDraftBytes, firstTokenTimeoutMs, confirmChars }, budget: { maxTextChars, maxReadAheadBytes, maxObserveBytes, observeTimeoutMs } } with dsh-wings migrate --stream-v3`);
  }
  if (raw.mode !== undefined && !STREAM_MODES.includes(raw.mode)) {
    warnings.push(`${label} stream.mode must be pass-through or draft-buffer`);
  }
  if (raw.retryMode !== undefined && !STREAM_MODES.includes(raw.retryMode)) {
    warnings.push(`${label} stream.retryMode must be pass-through or draft-buffer`);
  }
  const checkNumber = (key, value, scope) => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
      warnings.push(`${label} stream.${scope}${key} must be a number >= 1`);
    }
  };
  for (const key of STREAM_LEGACY_KEYS.slice(1)) {
    if (raw[key] !== undefined) checkNumber(key, raw[key], '');
  }
  if (raw.retry !== undefined) {
    if (!isObject(raw.retry)) warnings.push(`${label} stream.retry must be an object`);
    else {
      for (const key of STREAM_RETRY_KEYS) if (raw.retry[key] !== undefined) checkNumber(key, raw.retry[key], 'retry.');
      for (const key of Object.keys(raw.retry)) if (!STREAM_RETRY_KEYS.includes(key)) warnings.push(`${label} stream.retry.${key} is unknown`);
    }
  }
  if (raw.budget !== undefined) {
    if (!isObject(raw.budget)) warnings.push(`${label} stream.budget must be an object`);
    else {
      for (const key of STREAM_BUDGET_KEYS) if (raw.budget[key] !== undefined) checkNumber(key, raw.budget[key], 'budget.');
      for (const key of Object.keys(raw.budget)) if (!STREAM_BUDGET_KEYS.includes(key)) warnings.push(`${label} stream.budget.${key} is unknown`);
    }
  }
  for (const key of Object.keys(raw)) {
    if (![...STREAM_CANONICAL_KEYS, ...STREAM_LEGACY_KEYS].includes(key)) warnings.push(`${label} stream.${key} is unknown`);
  }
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
    validateStreamConfig(raw.stream, warnings, label);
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
    workers: normalizeWorkersConfig(raw.workers, warnings, 'wings.config.json workers'),
    rates: normalizeRatesConfig(raw.rates, warnings, 'wings.config.json rates'),
    observability: normalizeObservabilityConfig(raw.observability, warnings, 'wings.config.json observability'),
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
  if (options.rawConfig !== undefined) {
    return resolveV3EffectiveConfig({
      ...options,
      dataRoot,
      rootSource: rootOrigin,
      raw: options.rawConfig,
      configFile,
      configPresent: true,
    });
  }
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
