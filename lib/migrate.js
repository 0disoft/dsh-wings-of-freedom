/** One-time migration from legacy root files or schemaVersion 2 to schemaVersion 3. */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AUDIT_DEFAULTS } from './audit.js';
import { migrateAuditLedger } from './audit-ledger.js';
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
import { upgradeLegacyJobs } from './jobs.js';
import { upgradeLegacyExtensions } from './extension-lifecycle.js';
import { upgradeLegacyPacks } from './packs.js';
import { upgradeLegacyProfiles } from './profile.js';
import { upgradeLegacyRuns } from './store.js';
import { createStoreV2, migrateStoreV2 as migrateStoreV2Store, verifyStore, withStoreReadExisting } from './store-v2.js';
import {
  initState, listStateFilesSync, readStateBufferSync, readStateTextSync, stateRoot,
  STATE_DIRS, STATE_MANIFEST_PATH, STATE_SCHEMA, STATE_VERSION,
} from './state/core.js';
import { INSTANCE_SCHEMA, listInstancePresence } from './state/instances.js';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const STATE_DIR_LIST = [...STATE_DIRS];

function stateDirStatus(root) {
  const dir = stateRoot(root);
  if (!existsSync(dir)) {
    return {
      root: dir, present: false, manifestPresent: false, manifest: null, manifestValid: false,
      missingDirs: STATE_DIR_LIST.slice(), files: [], needsInit: true,
    };
  }
  const text = readStateTextSync(root, STATE_MANIFEST_PATH);
  let parsed = null;
  if (text !== null) {
    try { parsed = JSON.parse(text); } catch { parsed = null; }
  }
  const valid = isObject(parsed)
    && parsed.schema === STATE_SCHEMA
    && parsed.version === STATE_VERSION
    && parsed.root === dir
    && Array.isArray(parsed.dirs)
    && STATE_DIR_LIST.every((name) => parsed.dirs.includes(name));
  const missingDirs = STATE_DIR_LIST.filter((name) => !existsSync(path.join(dir, name)));
  const files = listStateFilesSync(root);
  return {
    root: dir, present: true, manifestPresent: text !== null, manifest: valid ? parsed : null, manifestValid: valid,
    missingDirs, files, needsInit: !valid || missingDirs.length > 0,
  };
}

function auditPendingCount(report) {
  if (!isObject(report)) return 0;
  const logs = Array.isArray(report.logs) ? report.logs : [];
  let total = 0;
  for (const log of logs) {
    if (!isObject(log)) continue;
    const planned = Number(log.planned ?? 0);
    if (Number.isFinite(planned) && planned > 0) total += planned;
  }
  return total;
}

function auditNeedsMigration(report) {
  if (!isObject(report)) return false;
  if (auditPendingCount(report) > 0) return true;
  if (report.dryRun) return false;
  return Number(report.migrated ?? 0) > 0;
}

function auditProblemsOf(report) {
  if (!isObject(report) || report.ok !== false) return [];
  const entries = Array.isArray(report.errors) ? report.errors : [];
  const detail = entries.slice(0, 3).map((item) => {
    const where = [item?.log ?? 'audit', item?.scope ?? '', item?.line].filter((part) => part !== '' && part !== null && part !== undefined).join(':');
    return `${where} ${item?.code ?? ''} ${item?.message ?? ''}`.replace(/\s+/g, ' ').trim();
  }).filter(Boolean).join('; ');
  return [`audit ledger migration reported problems${detail ? `: ${detail}` : ''}`];
}

async function previewStateMigration(root) {
  const status = stateDirStatus(root);
  const audit = await migrateAuditLedger(root, { dryRun: true });
  const auditPending = auditNeedsMigration(audit);
  return { status, audit, auditPending, pending: status.needsInit || auditPending };
}

function summarizeStatePreview(preview) {
  return {
    requested: true,
    already: !preview.pending,
    pending: Boolean(preview.pending),
    ok: preview.audit?.ok !== false,
    changed: false,
    initialized: false,
    manifest: preview.status.manifest,
    manifestPresent: preview.status.manifestPresent,
    missingDirs: preview.status.missingDirs,
    auditPending: preview.auditPending,
    audit: preview.audit,
    stateRoot: preview.status.root,
  };
}

async function applyStateMigration(root) {
  const preview = await previewStateMigration(root);
  const problems = [...auditProblemsOf(preview.audit)];
  let audit = preview.audit;
  let auditMigrated = 0;
  if (preview.auditPending) {
    audit = await migrateAuditLedger(root);
    auditMigrated = Number(audit?.migrated ?? 0);
    problems.push(...auditProblemsOf(audit));
  }
  let initialized = false;
  if (preview.status.needsInit) {
    await initState(root);
    initialized = true;
  }
  const status = stateDirStatus(root);
  if (!status.manifestValid) problems.push('state manifest is missing or invalid after migration');
  const changed = initialized || auditMigrated > 0;
  const ok = problems.length === 0 && audit?.ok !== false && status.manifestValid;
  return {
    requested: true,
    ok,
    changed,
    already: !changed && ok,
    pending: false,
    initialized,
    manifest: status.manifest,
    manifestPresent: status.manifestPresent,
    missingDirs: status.missingDirs,
    auditPending: false,
    audit,
    stateRoot: status.root,
    problems,
  };
}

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

async function runStoreUpgrades(baseRoot) {
  const runs = await upgradeLegacyRuns(baseRoot);
  const profiles = await upgradeLegacyProfiles(baseRoot);
  const jobs = await upgradeLegacyJobs(baseRoot);
  const extensions = upgradeLegacyExtensions(baseRoot);
  const packs = await upgradeLegacyPacks(baseRoot);
  const jobProblems = Array.isArray(jobs.skipped) ? jobs.skipped.map((item) => `jobs/${item.id}: ${item.reason}`) : [];
  const extensionProblems = Array.isArray(extensions.unmigratable) ? extensions.unmigratable.map((item) => item.reason) : [];
  const problems = [
    ...(runs.problems ?? []),
    ...(profiles.problems ?? []),
    ...jobProblems,
    ...(extensions.problems ?? []),
    ...extensionProblems,
    ...(packs.problems ?? []),
  ];
  const changed = Boolean(
    (runs.upgradedRuns ?? 0) > 0
    || (runs.upgradedCheckpoints ?? 0) > 0
    || runs.indexUpgraded
    || (profiles.upgradedProfiles ?? 0) > 0
    || profiles.indexUpgraded
    || (jobs.upgraded?.length ?? 0) > 0
    || (extensions.migrated?.length ?? 0) > 0
    || (packs.upgraded ?? 0) > 0
    || packs.config?.upgraded === true
    || packs.lock?.upgraded === true
  );
  const ok = problems.length === 0 && extensions.ok !== false && packs.ok !== false;
  return { ok, changed, problems, results: { runs, profiles, jobs, extensions, packs } };
}

async function pendingStoreUpgrades(root) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'wings-migrate-preview-'));
  try {
    await createStoreV2(root).snapshot({ destDir: tempDir });
    return await runStoreUpgrades(tempDir);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function applyStoreUpgrades(root, { forceCommit = false, reason = 'migrate-domains' } = {}) {
  const store = createStoreV2(root);
  const tx = await store.beginGeneration({ reason });
  try {
    const result = await runStoreUpgrades(tx.rootDir);
    if (!result.changed && !forceCommit) {
      await tx.abort();
      return { ...result, applied: false, generation: null, generationId: null };
    }
    const manifest = await tx.commit();
    return { ...result, applied: true, generation: manifest?.generation ?? null, generationId: manifest?.generationId ?? null };
  } catch (error) {
    try { await tx.abort(); } catch { /* keep original error */ }
    throw error;
  }
}

function summarizeStore({ base, upgrade, verification, requested }) {
  const upgradeProblems = upgrade?.problems ?? [];
  const baseProblems = base?.problems ?? [];
  const verificationProblems = verification?.problems ?? [];
  const ok = base?.ok !== false && upgrade?.ok !== false && verification?.ok !== false;
  return {
    ok,
    requested: Boolean(requested),
    already: Boolean(base?.already) && !upgrade?.applied && !upgrade?.changed,
    applied: Boolean(upgrade?.applied),
    generation: verification?.generation ?? base?.generation ?? null,
    generationId: verification?.generationId ?? base?.generationId ?? null,
    entries: verification?.entries ?? base?.entries ?? null,
    counts: base?.counts ?? null,
    problems: [...baseProblems, ...upgradeProblems, ...verificationProblems],
    upgrades: upgrade?.results ?? null,
  };
}

/**
 * Migrate a data root into Store v2, optionally upgrading legacy run/profile/job/
 * extension/pack records. Returns the Store v2 migration summary plus verification.
 */
export async function migrateStoreV2({ root, env = process.env, dryRun = false } = {}) {
  const dataRoot = resolveDataRoot(root, null, env);
  const base = await migrateStoreV2Store({ root: dataRoot, dryRun });
  if (!base.ok || dryRun) return { ...base, root: dataRoot, upgrades: null };
  const upgrade = await applyStoreUpgrades(dataRoot);
  const verification = await verifyStore(dataRoot);
  const problems = [...(base.problems ?? []), ...(upgrade.problems ?? []), ...(verification.problems ?? [])];
  return {
    ...base,
    ok: verification.ok && upgrade.ok !== false,
    already: Boolean(base.already) && !upgrade.changed,
    dryRun: false,
    root: dataRoot,
    upgrades: upgrade.results,
    upgradeApplied: upgrade.applied,
    verify: { ok: verification.ok, generation: verification.generation, generationId: verification.generationId, entries: verification.entries, problems: verification.problems },
    problems,
  };
}


function hashReferenceFile(file) {
  const data = readFileSync(file);
  return { bytes: data.byteLength, sha256: createHash('sha256').update(data).digest('hex') };
}

/** Collect files referenced by the converted config: prompts/**, scope files, gate scope file, and policy pack. */
function referenceAssetInventory(root, config) {
  const files = new Set();
  const promptsDir = path.join(root, 'prompts');
  if (existsSync(promptsDir)) {
    for (const rel of walkFilesSync(root, 'prompts')) files.add(rel);
  }
  if (existsSync(path.join(root, 'scope.txt'))) files.add('scope.txt');
  if (existsSync(path.join(root, 'scope.local.txt'))) files.add('scope.local.txt');
  if (existsSync(path.join(root, 'policy-pack.json'))) files.add('policy-pack.json');
  const gateScope = typeof config?.gate?.authorization?.file === 'string' ? config.gate.authorization.file.trim() : '';
  if (gateScope && (gateScope !== 'scope.txt' || existsSync(path.join(root, gateScope)))) {
    const rel = path.relative(root, path.resolve(root, gateScope));
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) files.add(rel.split(path.sep).join('/'));
  }
  const packFile = typeof config?.policyPack?.file === 'string' ? config.policyPack.file.trim() : '';
  if (packFile) {
    const rel = path.relative(root, path.resolve(root, packFile));
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) files.add(rel.split(path.sep).join('/'));
  }
  return [...files].sort().map((rel) => {
    const abs = path.join(root, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) return { path: rel, missing: true };
    return { path: rel, missing: false, ...hashReferenceFile(abs) };
  });
}

function inspectReferenceAssets(sourceRoot, cloneRoot, assets) {
  return assets.map((asset) => {
    if (asset.missing) return { ...asset, status: 'missing' };
    if (sourceRoot === cloneRoot) return { ...asset, status: 'present' };
    const target = path.join(cloneRoot, asset.path);
    if (!existsSync(target) || !statSync(target).isFile()) return { ...asset, status: 'copy' };
    const current = hashReferenceFile(target);
    return { ...asset, status: current.sha256 === asset.sha256 && current.bytes === asset.bytes ? 'same' : 'conflict' };
  });
}

function verifyCopiedReferenceAssets(sourceRoot, destRoot, assets) {
  const problems = [];
  const report = assets.map((asset) => {
    if (asset.missing) return { ...asset, status: 'missing' };
    const target = path.join(destRoot, asset.path);
    if (!existsSync(target) || !statSync(target).isFile()) {
      problems.push(`${asset.path}: missing after copy`);
      return { ...asset, status: 'missing' };
    }
    const current = hashReferenceFile(target);
    if (current.sha256 !== asset.sha256 || current.bytes !== asset.bytes) {
      problems.push(`${asset.path}: hash mismatch after copy`);
      return { ...asset, status: 'conflict' };
    }
    return { ...asset, status: 'same' };
  });
  return { report, problems };
}

export async function migrateRoot({
  root,
  env = process.env,
  pluginRoot = PLUGIN_ROOT,
  dryRun = false,
  backupOut = null,
  researchArms = false,
  streamV3 = false,
  to = undefined,
  store = false,
  state = false,
} = {}) {
  const dataRoot = resolveDataRoot(root, null, env);
  if (to !== undefined && to !== null && to !== 'v3') {
    const error = `unsupported migration target: ${JSON.stringify(to)}; only "v3" is supported`;
    return { ok: false, already: false, dryRun: Boolean(dryRun), file: configPathOf(dataRoot), backup: null, error, warnings: [error], errors: [error], config: null, store: null };
  }
  const storeRequested = Boolean(store);
  const stateRequested = Boolean(state);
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
    return { ok: false, already: false, dryRun: Boolean(dryRun), file: parsed.file, backup: null, error: parsed.error, warnings: [parsed.error], config: null };
  }
  let plan = null;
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
        ok: false, already: false, dryRun: Boolean(dryRun), file: parsed.file, backup: null,
        error: errors.join('; '), errors, warnings, config: converted, source: 'v3', streamMigration,
      };
    }
    plan = {
      kind: 'v3', file: parsed.file, config: converted, warnings, errors, streamMigration,
      source: 'v3', changed, already: !changed, sourceRoot,
    };
  } else {
    const warnings = [];
    const built = buildConfigV3({ root: sourceRoot, env, pluginRoot, warnings, researchArms, streamV3 });
    if (built.error || !built.config) {
      return {
        ok: false, already: false, dryRun: Boolean(dryRun), file: configPathOf(dataRoot), backup: null,
        error: built.error ?? 'migration source could not be converted',
        errors: built.errors ?? [], warnings: built.warnings, config: built.config,
        source: built.source, sourceRoot, streamMigration: built.streamMigration ?? null,
        ...(copyFrom ? { copyFrom } : {}),
      };
    }
    plan = {
      kind: 'legacy', file: configPathOf(dataRoot), config: built.config, warnings: built.warnings,
      errors: built.errors ?? [], source: built.source, streamMigration: built.streamMigration ?? null,
      changed: true, already: false, sourceRoot,
    };
  }
  const referenceAssets = plan.config ? referenceAssetInventory(plan.sourceRoot ?? dataRoot, plan.config) : [];
  const configNeedsWrite = !plan.already;
  if (!configNeedsWrite && !storeRequested && !stateRequested) {
    return {
      ok: true, already: true, dryRun: Boolean(dryRun), file: plan.file,
      warnings: plan.warnings, errors: plan.errors, config: plan.config,
      source: plan.source, streamMigration: plan.streamMigration,
    };
  }
  if (dryRun) {
    let base = null;
    if (configNeedsWrite || storeRequested || stateRequested) {
      base = await migrateStoreV2Store({ root: dataRoot, dryRun: true });
    }
    let pending = null;
    if (base?.already) {
      try { pending = await pendingStoreUpgrades(dataRoot); } catch { pending = null; }
    }
    const storePreview = base ? {
      ...base,
      requested: storeRequested,
      upgradesPending: pending ? pending.changed : null,
      ...(pending?.problems?.length ? { upgradeProblems: pending.problems } : {}),
    } : null;
    let statePreview = null;
    let statePreviewError = null;
    if (stateRequested) {
      try {
        statePreview = await previewStateMigration(dataRoot);
      } catch (error) {
        statePreviewError = `state migration preview failed: ${error?.message ?? error}`;
      }
    }
    const stateOk = !statePreviewError && statePreview?.audit?.ok !== false;
    const alreadyNoop = plan.already
      && (!storeRequested || (base?.already === true && pending?.changed === false))
      && (!stateRequested || (statePreview?.pending === false && stateOk));
    return {
      ok: stateOk,
      already: alreadyNoop,
      dryRun: true,
      file: plan.file,
      warnings: statePreviewError ? [...plan.warnings, statePreviewError] : plan.warnings,
      errors: statePreviewError ? [...plan.errors, statePreviewError] : plan.errors,
      ...(statePreviewError ? { error: statePreviewError } : {}),
      config: plan.config,
      source: plan.source,
      sourceRoot,
      streamMigration: plan.streamMigration,
      assets: inspectReferenceAssets(plan.sourceRoot ?? dataRoot, copyFrom ? dataRoot : (plan.sourceRoot ?? dataRoot), referenceAssets),
      ...(copyFrom ? { copyFrom } : {}),
      ...(storePreview ? { store: storePreview } : {}),
      ...(statePreview ? { state: summarizeStatePreview(statePreview) } : {}),
    };
  }
  const failure = (error, extra = {}) => ({
    ok: false, already: false, dryRun: false, file: null, backup: null, error,
    warnings: plan.warnings, errors: plan.errors, config: plan.config, source: plan.source,
    sourceRoot, streamMigration: plan.streamMigration, ...extra,
  });
  let assetReport = null;
  if (copyFrom) {
    try {
      await mkdir(dataRoot, { recursive: true, mode: 0o700 });
      for (const entry of await readdir(copyFrom, { withFileTypes: true })) {
        await cp(path.join(copyFrom, entry.name), path.join(dataRoot, entry.name), { recursive: true, force: false, errorOnExist: false });
      }
    } catch (error) {
      const message = `copying legacy data root failed: ${error?.message ?? error}`;
      plan.warnings.push(message);
      return failure(message);
    }
    const verified = verifyCopiedReferenceAssets(copyFrom, dataRoot, referenceAssets);
    assetReport = verified.report;
    for (const asset of assetReport) {
      if (asset.status === 'missing') plan.warnings.push(`reference asset missing: ${asset.path}`);
    }
    if (verified.problems.length) {
      const message = `reference asset verification failed after copy: ${verified.problems.join('; ')}`;
      plan.warnings.push(message);
      return failure(message, { assets: assetReport });
    }
  } else if (referenceAssets.length) {
    assetReport = inspectReferenceAssets(plan.sourceRoot ?? dataRoot, plan.sourceRoot ?? dataRoot, referenceAssets);
    for (const asset of assetReport) {
      if (asset.status === 'missing') plan.warnings.push(`reference asset missing: ${asset.path}`);
    }
  }
  let baseMigration;
  try {
    baseMigration = await migrateStoreV2Store({ root: dataRoot, dryRun: false });
  } catch (error) {
    const message = `Store v2 migration failed: ${error?.message ?? error}`;
    plan.warnings.push(message);
    return failure(message);
  }
  if (!baseMigration.ok) {
    const message = `Store v2 migration failed: ${(baseMigration.problems ?? []).join('; ') || 'unknown error'}`;
    plan.warnings.push(message);
    return failure(message, { store: { ...baseMigration, requested: storeRequested } });
  }
  if (baseMigration.already && !configNeedsWrite) {
    let pending = null;
    try {
      pending = await pendingStoreUpgrades(dataRoot);
    } catch (error) {
      const message = `Store v2 upgrade preview failed: ${error?.message ?? error}`;
      plan.warnings.push(message);
      return failure(message, { store: { ...baseMigration, requested: storeRequested } });
    }
    let statePreview = null;
    if (stateRequested) {
      try {
        statePreview = await previewStateMigration(dataRoot);
      } catch (error) {
        const message = `state migration preview failed: ${error?.message ?? error}`;
        plan.warnings.push(message);
        return failure(message, { store: { ...baseMigration, requested: storeRequested } });
      }
    }
    if (!pending.changed && !(statePreview?.pending)) {
      const verification = await verifyStore(dataRoot);
      const storeSummary = summarizeStore({ base: baseMigration, upgrade: pending, verification, requested: storeRequested });
      const stateSummary = statePreview ? summarizeStatePreview(statePreview) : null;
      const ok = storeSummary.ok && (!stateSummary || stateSummary.ok);
      const problems = [...storeSummary.problems, ...(stateSummary?.ok === false ? ['audit ledger verification reported problems'] : [])];
      return {
        ok,
        already: true,
        dryRun: false,
        file: plan.file,
        warnings: [...plan.warnings, ...pending.problems],
        errors: plan.errors,
        config: plan.config,
        source: plan.source,
        sourceRoot,
        streamMigration: plan.streamMigration,
        store: storeSummary,
        ...(stateSummary ? { state: stateSummary } : {}),
        ...(ok ? {} : { error: problems.join('; ') || 'Store v2 verification failed' }),
      };
    }
  }
  const backupName = plan.kind === 'v3' ? 'wings-pre-migration-backup.json' : 'wings-pre-2.0.0-backup.json';
  const backupFile = backupOut ? path.resolve(backupOut) : path.join(dataRoot, backupName);
  let backup = null;
  try {
    const { bundle, warnings: backupWarnings } = await createBackup({ root: dataRoot });
    plan.warnings.push(...backupWarnings);
    backup = (await writeBackup(backupFile, bundle)).file;
  } catch (error) {
    const message = `pre-migration backup failed: ${error?.message ?? error}`;
    plan.warnings.push(message);
    return failure(message, { store: { ...baseMigration, requested: storeRequested } });
  }
  let file = plan.file;
  if (configNeedsWrite) {
    try {
      file = writeWingsConfig(dataRoot, plan.config);
    } catch (error) {
      const message = `writing wings.config.json failed: ${error?.message ?? error}`;
      plan.warnings.push(message);
      return failure(message, { backup, store: { ...baseMigration, requested: storeRequested } });
    }
  }
  let upgradeOutcome;
  try {
    upgradeOutcome = await applyStoreUpgrades(dataRoot, { forceCommit: configNeedsWrite, reason: 'migrate-domains' });
  } catch (error) {
    const message = `Store v2 domain upgrade failed: ${error?.message ?? error}`;
    plan.warnings.push(message);
    return failure(message, { backup, file, store: { ...baseMigration, requested: storeRequested } });
  }
  let stateOutcome = null;
  if (stateRequested) {
    try {
      stateOutcome = await applyStateMigration(dataRoot);
    } catch (error) {
      const message = `state migration failed: ${error?.message ?? error}`;
      plan.warnings.push(message);
      return failure(message, { backup, file, store: { ...baseMigration, requested: storeRequested } });
    }
  }
  const verification = await verifyStore(dataRoot);
  const storeSummary = summarizeStore({ base: baseMigration, upgrade: upgradeOutcome, verification, requested: storeRequested });
  const problems = [...(upgradeOutcome.problems ?? []), ...(stateOutcome?.problems ?? []), ...(verification.problems ?? [])];
  const ok = verification.ok && upgradeOutcome.ok !== false && (!stateOutcome || stateOutcome.ok);
  const check = resolveEffectiveConfig({ root: dataRoot, pluginRoot, env, auditLogs: true, defaultRoot: false });
  const result = {
    ok,
    already: false,
    dryRun: false,
    file,
    backup,
    warnings: [...plan.warnings, ...(check.warnings ?? []), ...(upgradeOutcome.problems ?? []), ...(stateOutcome?.problems ?? [])],
    errors: plan.errors,
    config: plan.config,
    snapshot: check,
    source: plan.source,
    sourceRoot,
    streamMigration: plan.streamMigration,
    store: storeSummary,
    ...(assetReport ? { assets: assetReport } : {}),
    ...(stateOutcome ? { state: stateOutcome } : {}),
    ...(copyFrom ? { migratedFrom: copyFrom } : {}),
  };
  if (!ok) result.error = problems.join('; ') || 'Store v2 verification failed';
  return result;
}

function walkFilesSync(base, rel = '', out = []) {
  let entries = [];
  try { entries = readdirSync(path.join(base, rel), { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walkFilesSync(base, next, out);
    else if (entry.isFile()) out.push(next);
  }
  return out;
}

function summarizeEventsState(root, files) {
  const entries = [];
  for (const rel of files.filter((name) => name.startsWith('events/'))) {
    const buffer = readStateBufferSync(root, rel);
    if (buffer === null) continue;
    const base = { path: rel, bytes: buffer.length };
    if (rel.endsWith('.jsonl')) {
      let lines = 0;
      let valid = 0;
      let seq = null;
      let cursor = null;
      let schema = null;
      let last = null;
      for (const line of buffer.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        lines += 1;
        try {
          const row = JSON.parse(line);
          valid += 1;
          if (isObject(row)) {
            if (!schema && typeof row.schema === 'string') schema = row.schema;
            if (Number.isInteger(row.seq)) seq = seq === null ? row.seq : Math.max(seq, row.seq);
            if (row.cursor !== undefined) cursor = row.cursor;
            else if (Number.isInteger(row.seq)) cursor = row.seq;
            last = row;
          }
        } catch { /* corrupt line is counted but not parsed */ }
      }
      entries.push({ ...base, kind: 'jsonl', lines, valid, schema, seq, cursor: cursor ?? seq, lastAt: last?.at ?? null });
    } else if (rel.endsWith('.json')) {
      let parsed = null;
      try { parsed = JSON.parse(buffer.toString('utf8')); } catch { parsed = null; }
      const parsedObject = isObject(parsed) ? parsed : null;
      const seqValue = parsedObject?.seq ?? parsedObject?.lastSeq ?? null;
      entries.push({
        ...base, kind: 'json', schema: parsedObject?.schema ?? null, seq: seqValue,
        cursor: parsedObject?.cursor ?? seqValue, keys: parsedObject ? Object.keys(parsedObject) : [],
      });
    } else if (rel.endsWith('.seq')) {
      let seqValue = null;
      try {
        const parsed = JSON.parse(buffer.toString('utf8'));
        if (typeof parsed === 'number' && Number.isFinite(parsed)) seqValue = parsed;
      } catch { seqValue = null; }
      entries.push({ ...base, kind: 'seq', seq: seqValue });
    } else {
      entries.push({ ...base, kind: 'other' });
    }
  }
  const cursors = {};
  const instanceOf = (rel) => {
    const base = rel.slice('events/'.length);
    for (const suffix of ['.events.jsonl', '.snapshot.json', '.seq']) {
      if (base.endsWith(suffix)) return base.slice(0, -suffix.length);
    }
    return base;
  };
  for (const entry of entries) {
    if (!entry.path.startsWith('events/')) continue;
    const instance = instanceOf(entry.path);
    const cursor = cursors[instance] ?? (cursors[instance] = { instance, schema: null, seq: null, cursor: null, sources: [] });
    if (entry.schema && !cursor.schema) cursor.schema = entry.schema;
    if (entry.seq !== null && entry.seq !== undefined && Number.isFinite(Number(entry.seq))) {
      const value = Number(entry.seq);
      if (cursor.seq === null || value > cursor.seq) cursor.seq = value;
    }
    if (entry.cursor !== null && entry.cursor !== undefined) cursor.cursor = entry.cursor;
    cursor.sources.push(entry.path);
  }
  return { files: entries, cursors };
}

function summarizeLimitsState(root, files) {
  const entries = [];
  for (const rel of files.filter((name) => name.startsWith('limits/'))) {
    const buffer = readStateBufferSync(root, rel);
    if (buffer === null) continue;
    const base = { path: rel, bytes: buffer.length };
    if (!rel.endsWith('.json')) {
      entries.push({ ...base, kind: 'other' });
      continue;
    }
    let parsed = null;
    try { parsed = JSON.parse(buffer.toString('utf8')); } catch { parsed = null; }
    if (!isObject(parsed)) {
      entries.push({ ...base, kind: 'json', valid: false });
      continue;
    }
    const summary = { ...base, kind: 'json', valid: true, schema: parsed.schema ?? null, version: parsed.version ?? null };
    if (typeof parsed.instance === 'string') summary.instance = parsed.instance;
    if (typeof parsed.updatedAt === 'string') summary.updatedAt = parsed.updatedAt;
    for (const key of ['buckets', 'windows', 'slots', 'reservations', 'recent', 'counters', 'states']) {
      const value = parsed[key];
      if (Array.isArray(value)) summary[key] = value.length;
      else if (isObject(value)) summary[key] = Object.keys(value).length;
    }
    if (isObject(parsed.states)) {
      let activeRequests = 0;
      let runs = 0;
      for (const state of Object.values(parsed.states)) {
        if (Array.isArray(state?.activeRequests)) activeRequests += state.activeRequests.length;
        if (Array.isArray(state?.runs)) runs += state.runs.length;
      }
      summary.activeRequests = activeRequests;
      summary.runs = runs;
    }
    summary.keys = Object.keys(parsed);
    entries.push(summary);
  }
  return { files: entries };
}

function summarizeInstancesState(root) {
  try {
    const records = listInstancePresence(root);
    return {
      schema: INSTANCE_SCHEMA,
      count: records.length,
      active: records.filter((record) => record.active !== false).length,
      records: records.map((record) => ({
        id: record.id,
        instanceId: record.instanceId,
        active: record.active !== false,
        pid: record.pid,
        root: record.root,
        heartbeatAt: record.heartbeatAt ?? null,
        stoppedAt: record.stoppedAt ?? null,
      })),
    };
  } catch (error) {
    return { schema: INSTANCE_SCHEMA, count: 0, active: 0, records: [], error: String(error?.message ?? error) };
  }
}

async function summarizeAuditState(dataRoot) {
  const files = [];
  await withStoreReadExisting(dataRoot, async (base) => {
    const auditBase = path.join(base, 'audit');
    for (const rel of walkFilesSync(auditBase).sort()) {
      let data;
      try { data = readFileSync(path.join(auditBase, ...rel.split('/'))); } catch { continue; }
      const entry = { path: `audit/${rel}`, bytes: data.length, kind: 'other' };
      if (rel.endsWith('.jsonl')) {
        let lines = 0;
        let valid = 0;
        for (const line of data.toString('utf8').split('\n')) {
          if (!line.trim()) continue;
          lines += 1;
          try { JSON.parse(line); valid += 1; } catch { /* corrupt line */ }
        }
        entry.kind = 'jsonl';
        entry.lines = lines;
        entry.valid = valid;
      } else if (rel.endsWith('.json')) {
        entry.kind = 'json';
        try {
          const parsed = JSON.parse(data.toString('utf8'));
          if (isObject(parsed)) {
            entry.schema = parsed.schema ?? null;
            if (rel.startsWith('ledger/')) {
              entry.ledger = true;
              for (const key of ['log', 'scope', 'chainId', 'headHash', 'headSeq', 'seq', 'records', 'updatedAt']) {
                if (parsed[key] !== undefined) entry[key] = parsed[key];
              }
            }
          }
        } catch { entry.valid = false; }
      }
      files.push(entry);
    }
  });
  const legacyRootFiles = [];
  for (const name of ['live-requests.jsonl', 'gate-audit.jsonl']) {
    if (existsSync(path.join(dataRoot, name))) legacyRootFiles.push(name);
  }
  for (const rel of walkFilesSync(path.join(dataRoot, 'scopes')).sort()) legacyRootFiles.push(`scopes/${rel}`);
  return { files, legacyRootFiles };
}

/** Summarize durable state, cursors, limits, audit, and instances for rollback. */
export async function exportLegacyState({ root, env = process.env } = {}) {
  const dataRoot = resolveDataRoot(root, null, env);
  const status = stateDirStatus(dataRoot);
  const stateFiles = status.files.map((rel) => {
    const buffer = readStateBufferSync(dataRoot, rel);
    return { path: rel, bytes: buffer ? buffer.length : null };
  });
  return {
    schema: 'wings-legacy-export/v1',
    root: dataRoot,
    createdAt: new Date().toISOString(),
    state: {
      root: status.root,
      present: status.present,
      schema: status.manifest?.schema ?? null,
      version: status.manifest?.version ?? null,
      manifest: status.manifest,
      manifestPresent: status.manifestPresent,
      files: stateFiles,
    },
    events: summarizeEventsState(dataRoot, status.files),
    limits: summarizeLimitsState(dataRoot, status.files),
    instances: summarizeInstancesState(dataRoot),
    audit: await summarizeAuditState(dataRoot),
  };
}
