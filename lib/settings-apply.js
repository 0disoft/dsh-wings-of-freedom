/**
 * Serialized transactional settings apply, recovery, undo, and restore.
 *
 * wings.config.json keeps its existing schema. Provenance, history, the active
 * journal, and the last-good snapshot live in separate files under the data
 * root. All panel writes that opt into this coordinator acquire one lock,
 * validate before mutation, write via temp+rename, verify file hashes, and
 * require runtime acknowledgement before reporting runtime-applied.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  appendConfigAudit,
  configHashOf,
  configPathOf,
  defaultWingsConfig,
  readWingsConfig,
  writeWingsConfig,
  WINGS_CONFIG_VERSION,
} from './config-schema.js';
import { resolveEffectiveConfig } from './config.js';
import { buildPolicyCandidate, PolicyApplyError } from './policy-apply.js';
import { createPolicyLock, readPolicyLock } from './policy-lock.js';
import { buildPresetChange, loadPreset } from './presets.js';
import {
  changedManagedPaths,
  directManagedPaths,
  fillMissingDefaults,
  inferProvenance,
  intentManagedPaths,
  isSystemAuto,
  MANAGED_PATHS,
  nextProvenance,
  protectionViolations,
  PROVENANCE_SCHEMA,
  setProvenanceSource,
  userSettingViolations,
} from './settings-policy.js';

export const SETTINGS_STATE_SCHEMA = 'wings-auto/v1';
export const SETTINGS_JOURNAL_SCHEMA = 'wings-auto-journal/v1';
export const SETTINGS_SNAPSHOT_SCHEMA = 'wings-auto-snapshot/v1';
export const SETTINGS_RUNTIME_SCHEMA = 'wings-auto-runtime/v1';
export const SETTINGS_STATE_FILE = 'wings-auto.json';
export const SETTINGS_JOURNAL_FILE = 'wings-auto-pending.json';
export const SETTINGS_RUNTIME_FILE = 'wings-auto-runtime.json';
export const SETTINGS_LOCK_FILE = 'wings-auto.lock';
export const CONFIG_REL = 'wings.config.json';
export const POLICY_LOCK_REL = 'wings-policy-lock.json';
const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 5_000;
const HISTORY_LIMIT = 50;
const PROCESS_BOOT = randomUUID();

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export class SettingsApplyError extends Error {
  constructor(message, code = 'SETTINGS_APPLY', status = 400, details = null) {
    super(message);
    this.name = 'SettingsApplyError';
    this.code = code;
    this.status = status;
    if (details) this.details = details;
  }
}

const sleepSync = (ms) => {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* best effort */ }
};

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

function nowIso() { return new Date().toISOString(); }

function rootOf(root) {
  if (!root) throw new SettingsApplyError('data root is required', 'CONFIG_MISSING', 409);
  return path.resolve(root);
}

function rootPath(root, relative) {
  const clean = String(relative || '').split('/').filter(Boolean).join(path.sep);
  const file = path.resolve(root, clean);
  const base = path.resolve(root);
  if (file !== base && !file.startsWith(base + path.sep)) throw new SettingsApplyError(`unsafe settings file path: ${relative}`, 'SETTINGS_PATH');
  return file;
}

function readTextOrNull(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function contentState(content) {
  if (content === null || content === undefined) return { exists: false, sha256: null, content: null };
  const text = String(content);
  return { exists: true, sha256: createHash('sha256').update(text).digest('hex'), content: text };
}

function fileState(root, relative) {
  const file = rootPath(root, relative);
  return { path: relative, ...contentState(readTextOrNull(file)) };
}

function publicState(state) {
  return { path: state.path, exists: state.exists, sha256: state.sha256 };
}

function writeAtomic(file, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(temp, content, { encoding: 'utf8', mode });
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch { /* best effort */ }
    throw error;
  }
}

function writeJsonAtomic(file, value) {
  writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback;
    if (error instanceof SyntaxError) return fallback;
    throw error;
  }
}

function defaultState() {
  return {
    schema: SETTINGS_STATE_SCHEMA,
    enabled: true,
    lastTx: null,
    lastGood: null,
    undo: null,
    conflict: null,
    stopped: null,
    history: [],
    updatedAt: null,
  };
}

function readState(root) {
  const file = rootPath(root, SETTINGS_STATE_FILE);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return defaultState();
    throw error;
  }
  let state;
  try {
    state = JSON.parse(raw);
  } catch (error) {
    return { ...defaultState(), stopped: { txId: null, at: null, phase: 'corrupt-state', error: `settings state is corrupt: ${error?.message ?? error}` } };
  }
  if (!state || typeof state !== 'object' || state.schema !== SETTINGS_STATE_SCHEMA) {
    return { ...defaultState(), stopped: { txId: null, at: null, phase: 'corrupt-state', error: 'settings state has an unsupported schema' } };
  }
  return {
    ...defaultState(),
    ...state,
    enabled: state.enabled !== false,
    history: Array.isArray(state.history) ? state.history : [],
  };
}

function writeState(root, state) {
  const next = { ...state, schema: SETTINGS_STATE_SCHEMA, updatedAt: nowIso() };
  writeJsonAtomic(rootPath(root, SETTINGS_STATE_FILE), next);
  return next;
}

function readJournal(root) {
  const file = rootPath(root, SETTINGS_JOURNAL_FILE);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  let journal;
  try {
    journal = JSON.parse(raw);
  } catch (error) {
    return { schema: SETTINGS_JOURNAL_SCHEMA, corrupt: true, error: `settings journal is corrupt: ${error?.message ?? error}` };
  }
  if (!journal || typeof journal !== 'object' || journal.schema !== SETTINGS_JOURNAL_SCHEMA || !journal.id || !Array.isArray(journal.files)) {
    return { schema: SETTINGS_JOURNAL_SCHEMA, corrupt: true, error: 'settings journal has an unsupported schema' };
  }
  return journal;
}

function writeJournal(root, journal) {
  writeJsonAtomic(rootPath(root, SETTINGS_JOURNAL_FILE), { ...journal, schema: SETTINGS_JOURNAL_SCHEMA });
}

function removeJournal(root) {
  try { fs.rmSync(rootPath(root, SETTINGS_JOURNAL_FILE), { force: true }); } catch { /* best effort */ }
}

function readRuntime(root) {
  const runtime = readJson(rootPath(root, SETTINGS_RUNTIME_FILE), null);
  if (!runtime || runtime.schema !== SETTINGS_RUNTIME_SCHEMA) {
    return { schema: SETTINGS_RUNTIME_SCHEMA, pid: null, active: false, configRevision: null, configHash: null, at: null };
  }
  return runtime;
}

/** Record that this process currently has a runtime loaded at revision/hash. */
export function recordRuntimeSnapshot(root, { revision, hash, active = true, runtimeId = null, baseline = null } = {}) {
  if (!root) return null;
  const resolved = rootOf(root);
  const current = readRuntime(resolved);
  const next = {
    schema: SETTINGS_RUNTIME_SCHEMA,
    pid: process.pid,
    bootId: PROCESS_BOOT,
    runtimeId: runtimeId ?? current.runtimeId ?? null,
    active: active !== false,
    configRevision: revision ?? current.configRevision ?? null,
    configHash: hash ?? current.configHash ?? null,
    baseline: baseline ?? null,
    at: nowIso(),
  };
  writeJsonAtomic(rootPath(resolved, SETTINGS_RUNTIME_FILE), next);
  return next;
}

/** Effective protection baseline of the live runtime, when this process owns it. */
export function readRuntimeBaseline(root) {
  if (!root) return null;
  const runtime = readRuntime(rootOf(root));
  if (runtime.active !== true || runtime.pid !== process.pid || runtime.bootId !== PROCESS_BOOT) return null;
  return runtime.baseline && typeof runtime.baseline === 'object' ? runtime.baseline : null;
}

/** Mark the current runtime detached so status falls back to committed/saved. */
export function markRuntimeDetached(root, runtimeId = null) {
  if (!root) return null;
  const resolved = rootOf(root);
  const current = readRuntime(resolved);
  if (current.pid !== process.pid) return current;
  if (runtimeId && current.runtimeId && current.runtimeId !== runtimeId) return current;
  const next = { ...current, schema: SETTINGS_RUNTIME_SCHEMA, active: false, at: nowIso() };
  writeJsonAtomic(rootPath(resolved, SETTINGS_RUNTIME_FILE), next);
  return next;
}

function runtimeConfirmed(state, runtime) {
  const tx = state.lastTx;
  if (!tx || !runtime || runtime.active !== true || runtime.pid !== process.pid || runtime.bootId !== PROCESS_BOOT) return false;
  return Number(runtime.configRevision) === Number(tx.after.revision) && String(runtime.configHash) === String(tx.after.hash);
}

export function settingsStatus(root, { recover = true } = {}) {
  if (!root) return null;
  const resolved = rootOf(root);
  if (recover) {
    try { recoverSettingsSync(resolved, { timeoutMs: 25 }); } catch { /* status remains readable while another writer is active */ }
  }
  const state = readState(resolved);
  const journal = readJournal(resolved);
  const runtime = readRuntime(resolved);
  const confirmed = runtimeConfirmed(state, runtime);
  let status = 'idle';
  if (state.stopped) status = 'failed';
  else if (journal?.corrupt) status = 'failed';
  else if (state.conflict) status = 'pending';
  else if (journal) status = 'pending';
  else if (state.lastTx) status = confirmed ? 'applied' : 'saved';
  let restoreAvailable = false;
  if (state.lastGood && state.lastGood.snapshotFile) {
    const snapshotPath = rootPath(resolved, state.lastGood.snapshotFile);
    if (fs.existsSync(snapshotPath)) {
      try {
        const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
        restoreAvailable = Boolean(
          snapshot
          && snapshot.schema === SETTINGS_SNAPSHOT_SCHEMA
          && snapshot.txId === state.lastGood.txId
          && Array.isArray(snapshot.expected)
          && snapshot.expected.every((item) => {
            const current = fileState(resolved, item.path);
            return current.exists === item.exists && (!current.exists || current.sha256 === item.sha256);
          }),
        );
      } catch { restoreAvailable = false; }
    }
  }
  const lastGood = state.lastGood ? {
    txId: state.lastGood.txId,
    at: state.lastGood.at,
    kind: state.lastGood.kind,
    origin: state.lastGood.origin,
    auto: state.lastGood.auto,
    targetRevision: state.lastGood.targetRevision ?? null,
    targetHash: state.lastGood.targetHash ?? null,
    expectedRevision: state.lastGood.expectedRevision ?? null,
    expectedHash: state.lastGood.expectedHash ?? null,
    files: Array.isArray(state.lastGood.files) ? state.lastGood.files : [],
  } : null;
  const undoAvailable = Boolean(state.undo && state.lastGood && state.undo.txId === state.lastGood.txId && state.lastGood.auto);
  const found = readWingsConfig(resolved);
  const inferred = found.config ? inferProvenance(found.config, state.provenance) : null;
  const exceptions = inferred
    ? Object.entries(inferred.entries).filter(([, entry]) => entry.source === 'user').map(([keyPath, entry]) => ({ path: keyPath, exists: entry.exists }))
    : [];
  return {
    schema: SETTINGS_STATE_SCHEMA,
    enabled: state.enabled !== false,
    status,
    runtimeConfirmed: confirmed,
    lastTx: state.lastTx ? {
      id: state.lastTx.id,
      at: state.lastTx.at,
      kind: state.lastTx.kind,
      origin: state.lastTx.origin,
      auto: state.lastTx.auto,
      before: state.lastTx.before,
      after: state.lastTx.after,
      runtimeConfirmed: confirmed,
    } : null,
    runtime: {
      active: runtime.active === true && runtime.pid === process.pid && runtime.bootId === PROCESS_BOOT,
      pid: runtime.pid,
      configRevision: runtime.configRevision,
      configHash: runtime.configHash,
      at: runtime.at,
    },
    lastGood,
    undoAvailable,
    restoreAvailable,
    conflict: state.conflict ?? null,
    stopped: state.stopped ?? (journal?.corrupt ? { txId: null, at: null, phase: 'corrupt-journal', error: journal.error } : null),
    exceptions,
    history: state.history.slice(-20),
  };
}

function sanitizeIntent(kind, intent = {}) {
  if (kind === 'policy') return { patch: isObject(intent.patch) ? intent.patch : isObject(intent.policy) ? intent.policy : {} };
  if (kind === 'scope') return {
    action: intent.action === 'clear' ? 'clear' : 'set',
    level: intent.level,
    id: intent.id,
    ...(intent.patch && typeof intent.patch === 'object' ? { patch: intent.patch } : {}),
  };
  if (kind === 'arm') return { armed: Boolean(intent.armed) };
  if (kind === 'preset-select') return { name: String(intent.name ?? '') };
  if (kind === 'preset-save') return { name: String(intent.name ?? ''), text: String(intent.text ?? ''), mode: intent.mode };
  if (kind === 'preset-delete') return { name: String(intent.name ?? '') };
  if (kind === 'gate') return { gate: isObject(intent.gate) ? intent.gate : isObject(intent.patch) ? intent.patch : {}, ...(intent.updateLock === true ? { updateLock: true } : {}) };
  if (kind === 'policyPack') return { policyPack: intent.policyPack ?? null, ...(intent.updateLock === true ? { updateLock: true } : {}) };
  if (kind === 'policy-apply') return { changes: isObject(intent.changes) ? intent.changes : intent };
  if (kind === 'limit-proposals') return { updates: Array.isArray(intent.updates) ? intent.updates : [] };
  if (kind === 'raw') return { text: String(intent.text ?? '') };
  if (kind === 'defaults') return {};
  return {};
}

function normalizePolicyPatch(currentPolicy, intent) {
  const raw = isObject(intent.policy) ? intent.policy : isObject(intent.patch) ? intent.patch : isObject(intent) ? intent : {};
  const allowed = ['strategy', 'goal', 'seed', 'ticketMode', 'preset', 'retryAttempts', 'retryMode', 'stream', 'limits', 'research'];
  const patch = {};
  for (const key of allowed) {
    if (Object.hasOwn(raw, key)) patch[key] = raw[key];
  }
  if (Object.hasOwn(raw, 'seed')) patch.seed = Number(raw.seed) || 0;
  return { ...(isObject(currentPolicy) ? currentPolicy : {}), ...patch };
}

function buildPrepared({ root, env, kind, intent, expectedRevision, expectedConfigHash, updateLock = false, auto = false, origin = 'panel' }) {
  const resolved = rootOf(root);
  const configFile = fileState(resolved, CONFIG_REL);
  const found = readWingsConfig(resolved);
  if (found.error) throw new SettingsApplyError(found.error, 'CONFIG_INVALID', 400);
  const current = found.config ?? defaultWingsConfig();
  if (current.schemaVersion !== WINGS_CONFIG_VERSION) throw new SettingsApplyError(`wings.config.json schemaVersion must be ${WINGS_CONFIG_VERSION}`, 'CONFIG_INVALID', 400);
  const currentRevision = Number.isInteger(current.revision) ? current.revision : 0;
  const currentHash = configHashOf(current);
  if (expectedRevision !== undefined && expectedRevision !== null && Number(expectedRevision) !== currentRevision) {
    throw new SettingsApplyError(`config revision conflict (expected ${expectedRevision}, current ${currentRevision})`, 'CONFIG_CONFLICT', 409);
  }
  if (expectedConfigHash !== undefined && expectedConfigHash !== null && String(expectedConfigHash) !== currentHash) {
    throw new SettingsApplyError('config hash conflict', 'CONFIG_CONFLICT', 409);
  }
  const state = readState(resolved);
  const provenance = inferProvenance(current, state.provenance);
  const targetProvenance = { schema: PROVENANCE_SCHEMA, entries: provenance.entries };
  const explicitPaths = intentManagedPaths(kind, intent);
  const files = [];
  if (kind === 'preset-save' || kind === 'preset-delete') {
    const change = buildPresetChange(resolved, { action: kind === 'preset-delete' ? 'delete' : 'save', ...intent });
    for (const entry of change.files) {
      files.push({
        path: entry.path,
        kind: 'file',
        before: contentState(entry.before),
        after: contentState(entry.after),
      });
    }
    return {
      id: `tx-${randomUUID()}`,
      kind,
      intent: sanitizeIntent(kind, intent),
      beforeRevision: currentRevision,
      beforeHash: currentHash,
      afterRevision: currentRevision,
      afterHash: currentHash,
      files,
      candidate: null,
      preset: change,
      updateLock: false,
      targetProvenance,
      updateProvenance: false,
      provenance: state.provenance ?? null,
      changedPaths: [],
      addedDefaults: [],
      authority: auto ? (isSystemAuto(origin, auto, kind) ? 'auto' : 'user-auto') : 'manual',
    };
  }
  let candidate = null;
  let filled = [];
  if (kind === 'defaults') {
    const filledDefaults = fillMissingDefaults(structuredClone(current), provenance, { skip: explicitPaths });
    if (!filledDefaults.filled.length) return { noop: true };
    candidate = filledDefaults.config;
    filled = filledDefaults.filled;
    candidate.revision = currentRevision + 1;
    candidate.previousHash = currentHash;
    candidate.updatedAt = new Date().toISOString();
  } else if (kind === 'raw') {
    if (typeof intent.text !== 'string' || !intent.text.trim()) throw new SettingsApplyError('raw config text is required', 'CONFIG_INVALID', 400);
    let parsed;
    try {
      parsed = JSON.parse(intent.text.replace(/^\uFEFF/, ''));
    } catch (error) {
      throw new SettingsApplyError(`raw config is not valid JSON: ${error?.message ?? error}`, 'CONFIG_INVALID', 400);
    }
    if (!isObject(parsed)) throw new SettingsApplyError('raw config must be a JSON object', 'CONFIG_INVALID', 400);
    if (parsed.schemaVersion !== WINGS_CONFIG_VERSION) throw new SettingsApplyError(`wings.config.json schemaVersion must be ${WINGS_CONFIG_VERSION}`, 'CONFIG_INVALID', 400);
    candidate = parsed;
    candidate.revision = currentRevision + 1;
    candidate.previousHash = currentHash;
    candidate.updatedAt = new Date().toISOString();
  } else {
    let changes;
    if (kind === 'policy') {
      changes = { policy: normalizePolicyPatch(current.policy, intent) };
    } else if (kind === 'scope') {
      const patch = intent.action === 'clear' ? null : (isObject(intent.patch) ? intent.patch : {});
      const action = intent.action === 'clear' ? 'clear' : 'set';
      changes = { scopes: [{ level: intent.level, id: intent.id, ...(action === 'clear' ? { action: 'clear' } : { patch }) }] };
    } else if (kind === 'arm') {
      if (typeof intent.armed !== 'boolean') throw new SettingsApplyError('armed must be a boolean', 'CONFIG_INVALID');
      changes = { armed: intent.armed };
    } else if (kind === 'preset-select') {
      const preset = loadPreset(intent.name, { root: resolved });
      changes = { policy: { ...(isObject(current.policy) ? current.policy : {}), preset: preset.name } };
    } else if (kind === 'gate') {
      changes = { gate: isObject(intent.gate) ? intent.gate : isObject(intent.patch) ? intent.patch : {} };
    } else if (kind === 'policyPack') {
      changes = { policyPack: intent.policyPack ?? null };
    } else if (kind === 'policy-apply') {
      changes = isObject(intent.changes) ? intent.changes : intent;
    } else if (kind === 'limit-proposals') {
      const updates = Array.isArray(intent.updates) ? intent.updates : [];
      if (!updates.length) throw new SettingsApplyError('no limit updates were provided', 'CONFIG_INVALID');
      changes = {
        scopes: updates.map((item) => {
          if (!isObject(item) || typeof item.level !== 'string' || typeof item.id !== 'string' || !item.id.trim() || !isObject(item.limits) || !Object.keys(item.limits).length) {
            throw new SettingsApplyError('each limit update requires level, id, and limits', 'CONFIG_INVALID');
          }
          return { level: item.level, id: item.id, patch: { limits: item.limits } };
        }),
      };
    } else {
      throw new SettingsApplyError(`unsupported settings kind: ${kind}`, 'SETTINGS_KIND');
    }
    const built = buildPolicyCandidate(current, changes);
    candidate = built.candidate;
    const filledDefaults = fillMissingDefaults(candidate, provenance, { skip: explicitPaths });
    candidate = filledDefaults.config;
    filled = filledDefaults.filled;
  }
  const before = resolveEffectiveConfig({ root: resolved, env });
  const after = resolveEffectiveConfig({ root: resolved, env, rawConfig: candidate });
  if (after.requiresMigration) throw new SettingsApplyError('candidate configuration requires migration', 'CONFIG_INVALID');
  const changedPaths = changedManagedPaths(current, candidate);
  const systemAuto = isSystemAuto(origin, auto, kind);
  const beforeLockBad = before.policyLock?.present === true && before.policyLock.ok === false;
  const afterLockBad = after.policyLock?.present === true && after.policyLock.ok === false;
  if (auto && beforeLockBad) {
    try { appendConfigAudit(resolved, { event: 'settings-apply-rejected', mode: 'auto', kind, authority: systemAuto ? 'auto' : 'user-auto', reason: 'POLICY_LOCK' }); } catch { /* best effort */ }
    throw new SettingsApplyError('policy lock drifted before this automatic change; restore the pack or update the lock manually', 'POLICY_LOCK', 409);
  }
  if (auto) {
    const fileViolations = protectionViolations(before, after, { systemAuto });
    const baseline = readRuntimeBaseline(resolved);
    const baselineViolations = baseline ? protectionViolations(baseline, after) : [];
    const seen = new Set(fileViolations.map((item) => `${item.path}:${item.message}`));
    const violations = [...fileViolations, ...baselineViolations.filter((item) => !seen.has(`${item.path}:${item.message}`))];
    if (violations.length) {
      appendConfigAudit(resolved, {
        event: 'settings-apply-rejected',
        mode: 'auto',
        kind,
        reason: 'PROTECTION_WEAKENED',
        violations: violations.map((item) => item.path),
      });
      throw new SettingsApplyError(`automatic change weakens protection: ${violations.map((item) => item.message).join('; ')}`, 'PROTECTION_WEAKENED', 409, { violations });
    }
  }
  if (auto) {
    const directPaths = kind === 'limit-proposals' ? directManagedPaths(kind, intent) : systemAuto ? [] : directManagedPaths(kind, intent);
    const violations = userSettingViolations(before, after, provenance, changedPaths, { directPaths });
    if (violations.length) {
      appendConfigAudit(resolved, {
        event: 'settings-apply-rejected',
        mode: 'auto',
        kind,
        reason: 'USER_SETTING_PRESERVED',
        violations: violations.map((item) => item.path),
      });
      throw new SettingsApplyError(`automatic change would overwrite user settings: ${violations.map((item) => item.message).join('; ')}`, 'USER_SETTING_PRESERVED', 409, { violations });
    }
  }
  const beforeWarnings = new Set(before.warnings ?? []);
  const lockWarnings = new Set(after.policyLock?.warnings ?? []);
  const newWarnings = (after.warnings ?? []).filter((warning) => !beforeWarnings.has(warning) && !lockWarnings.has(warning));
  if (newWarnings.length) throw new SettingsApplyError(`invalid configuration: ${newWarnings.join('; ')}`, 'CONFIG_INVALID');
  let effectiveUpdateLock = updateLock;
  if (kind === 'policyPack' && auto && before.policyLock?.present === true && before.policyLock.ok === true && afterLockBad && !effectiveUpdateLock) {
    effectiveUpdateLock = true;
  }
  if (afterLockBad && !beforeLockBad && !effectiveUpdateLock) {
    try { appendConfigAudit(resolved, { event: 'settings-apply-rejected', mode: auto ? 'auto' : 'manual', kind, authority: systemAuto ? 'auto' : (auto ? 'user-auto' : 'manual'), reason: 'POLICY_LOCK' }); } catch { /* best effort */ }
    throw new SettingsApplyError('policy lock mismatch; update the lock or restore the pack', 'POLICY_LOCK', 409);
  }
  const configText = `${JSON.stringify(candidate, null, 2)}\n`;
  files.push({ path: CONFIG_REL, kind: 'config', before: contentState(configFile.content), after: contentState(configText) });
  if (effectiveUpdateLock) {
    const lock = createPolicyLock(resolved, after);
    const lockText = `${JSON.stringify(lock, null, 2)}\n`;
    files.push({ path: POLICY_LOCK_REL, kind: 'lock', before: fileState(resolved, POLICY_LOCK_REL), after: contentState(lockText) });
  }
  const source = kind === 'limit-proposals' ? 'user' : systemAuto ? 'auto' : 'user';
  return {
    id: `tx-${randomUUID()}`,
    kind,
    intent: sanitizeIntent(kind, intent),
    beforeRevision: currentRevision,
    beforeHash: currentHash,
    afterRevision: candidate.revision,
    afterHash: configHashOf(candidate),
    files,
    candidate,
    preset: null,
    updateLock: effectiveUpdateLock,
    beforeWarnings,
    afterWarnings: new Set(after.warnings ?? []),
    targetProvenance,
    updateProvenance: true,
    provenance: nextProvenance(current, candidate, provenance, { source, filled, explicit: explicitPaths }),
    changedPaths,
    addedDefaults: filled,
    authority: auto ? (systemAuto ? 'auto' : 'user-auto') : 'manual',
  };
}


function currentStateMatches(root, file, expected) {
  const current = fileState(root, file.path);
  if (current.exists !== expected.exists) return false;
  if (current.exists && current.sha256 !== expected.sha256) return false;
  return true;
}

function verifyAllBefore(root, files) {
  for (const file of files) {
    if (!currentStateMatches(root, file, file.before)) {
      const current = fileState(root, file.path);
      throw new SettingsApplyError(`file changed externally: ${file.path}`, 'CONFIG_CONFLICT', 409, {
        file: file.path,
        expected: publicState({ ...file.before, path: file.path }),
        current: publicState(current),
      });
    }
  }
}

function writeFileState(root, file, state) {
  const absolute = rootPath(root, file.path);
  if (!state.exists) {
    try { fs.rmSync(absolute, { force: true }); } catch { /* best effort */ }
    return;
  }
  writeAtomic(absolute, state.content, 0o600);
}

function applyFileState(root, file, state, candidate, expectedRevision, expectedHash) {
  if (file.kind === 'config') {
    if (!state.exists) throw new SettingsApplyError('config write target missing', 'CONFIG_MISSING', 409);
    if (file.before.exists) writeWingsConfig(root, candidate, { expectedRevision, expectedConfigHash: expectedHash });
    else writeWingsConfig(root, candidate);
    const actual = fileState(root, file.path);
    if (!actual.exists || actual.sha256 !== state.sha256) {
      throw new SettingsApplyError('written config does not match planned content', 'CONFIG_INVALID');
    }
    return;
  }
  writeFileState(root, file, state);
}

function rollbackPlan({ root, env, plan, journal, reload, hooks, selfWrite }) {
  const files = plan.files;
  const currentStates = files.map((file) => ({ file, current: fileState(root, file.path) }));
  const unknown = currentStates.filter(({ file, current }) => {
    const matchesBefore = current.exists === file.before.exists && (!current.exists || current.sha256 === file.before.sha256);
    const matchesAfter = current.exists === file.after.exists && (!current.exists || current.sha256 === file.after.sha256);
    return !matchesBefore && !matchesAfter;
  });
  const state = readState(root);
  if (unknown.length) {
    // Restore transaction-owned files even when another file was changed
    // externally. Unknown files are never overwritten; the transaction stops
    // with the conflict surfaced for explicit recovery.
    for (const { file, current } of currentStates) {
      const matchesAfter = current.exists === file.after.exists && (!current.exists || current.sha256 === file.after.sha256);
      if (!matchesAfter) continue;
      if (file.kind === 'config' && file.before.exists) {
        const beforeConfig = JSON.parse(file.before.content);
        const raw = readWingsConfig(root);
        const currentRevision = Number.isInteger(raw.config?.revision) ? raw.config.revision : (plan.beforeRevision ?? 0);
        writeWingsConfig(root, beforeConfig, { expectedRevision: currentRevision, expectedConfigHash: configHashOf(raw.config ?? {}), rawText: file.before.content });
      } else {
        writeFileState(root, file, file.before);
      }
    }
    const stopped = {
      txId: journal?.id ?? plan.id,
      at: nowIso(),
      phase: 'rollback-conflict',
      error: `refusing automatic rollback; external changes detected in: ${unknown.map(({ file }) => file.path).join(', ')}`,
      files: unknown.map(({ file, current }) => ({ path: file.path, expectedBefore: publicState({ ...file.before, path: file.path }), expectedAfter: publicState({ ...file.after, path: file.path }), current: publicState(current) })),
    };
    state.stopped = stopped;
    writeState(root, state);
    if (journal) {
      journal.phase = 'stopped';
      journal.error = stopped.error;
      writeJournal(root, journal);
    }
    throw new SettingsApplyError(stopped.error, 'RECOVERY_CONFLICT', 409, { stopped });
  }
  // Restore only files that currently match the intended after-state.
  const restoreOrder = [...files].sort((a, b) => (a.kind === 'lock' ? 1 : 0) - (b.kind === 'lock' ? 1 : 0));
  let index = 0;
  let restored = false;
  for (const file of restoreOrder) {
    index += 1;
    if (typeof hooks?.beforeRollbackWrite === 'function') hooks.beforeRollbackWrite(file.path, index);
    const current = fileState(root, file.path);
    const matchesAfter = current.exists === file.after.exists && (!current.exists || current.sha256 === file.after.sha256);
    if (matchesAfter) {
      if (file.kind === 'config' && file.before.exists) {
        const beforeConfig = JSON.parse(file.before.content);
        const raw = readWingsConfig(root);
        const currentRevision = Number.isInteger(raw.config?.revision) ? raw.config.revision : (plan.beforeRevision ?? 0);
        const currentHash = configHashOf(raw.config ?? {});
        // Keep the restored document byte-identical to the before-state; config
        // revisions intentionally return to the last committed revision on rollback.
        writeWingsConfig(root, beforeConfig, { expectedRevision: currentRevision, expectedConfigHash: currentHash, rawText: file.before.content });
      } else {
        writeFileState(root, file, file.before);
      }
      restored = true;
    }
  }
  // Verify before-state hashes after the restore.
  for (const file of files) {
    const current = fileState(root, file.path);
    if (current.exists !== file.before.exists || (current.exists && current.sha256 !== file.before.sha256)) {
      throw new SettingsApplyError(`rollback verification failed for ${file.path}`, 'ROLLBACK_FAILED', 500);
    }
  }
  // Post-restore validation.
  const after = resolveEffectiveConfig({ root, env });
  if (after.requiresMigration) throw new SettingsApplyError('rollback produced a migration-required config', 'ROLLBACK_FAILED', 500);
  if (restored && typeof reload === 'function') {
    if (typeof hooks?.beforeRollbackReload === 'function') hooks.beforeRollbackReload();
    return Promise.resolve(reload({ reason: 'settings-rollback' })).then(() => ({ ok: true }));
  }
  return Promise.resolve({ ok: true });
}

function markRollbackStopped(root, journal, plan, cause, error) {
  const state = readState(root);
  if (state.stopped && state.stopped.txId === (journal?.id ?? plan.id)) return { ok: false, error, stopped: state.stopped };
  const stopped = {
    txId: journal?.id ?? plan.id,
    at: nowIso(),
    phase: 'rollback-failed',
    error: String(error?.message ?? error),
    cause: String(cause?.message ?? cause ?? ''),
  };
  state.stopped = stopped;
  writeState(root, state);
  if (journal) {
    journal.phase = 'rollback-failed';
    journal.error = stopped.error;
    writeJournal(root, journal);
  }
  return { ok: false, error, stopped };
}

function tryRollback({ root, env, plan, journal, reload, hooks, selfWrite, cause }) {
  let result;
  try {
    result = rollbackPlan({ root, env, plan, journal, reload, hooks, selfWrite });
  } catch (error) {
    return markRollbackStopped(root, journal, plan, cause, error);
  }
  return Promise.resolve(result).then(
    () => ({ ok: true }),
    (error) => markRollbackStopped(root, journal, plan, cause, error),
  );
}

function restoreRecoveredFiles(root, states) {
  let restoredAny = false;
  for (const { file, current } of states) {
    const matchesAfter = current.exists === file.after.exists && (!current.exists || current.sha256 === file.after.sha256);
    if (!matchesAfter) continue;
    if (file.kind === 'config' && file.before.exists) {
      const beforeConfig = JSON.parse(file.before.content);
      const raw = readWingsConfig(root);
      const currentRevision = Number.isInteger(raw.config?.revision) ? raw.config.revision : 0;
      const currentHash = configHashOf(raw.config ?? {});
      writeWingsConfig(root, beforeConfig, { expectedRevision: currentRevision, expectedConfigHash: currentHash, rawText: file.before.content });
    } else {
      writeFileState(root, file, file.before);
    }
    restoredAny = true;
  }
  return restoredAny;
}

async function runPrepared({ root, env, plan, kind, origin, auto, reload, selfWrite, hooks, restoreMode = null }) {
  const resolved = rootOf(root);
  const journal = {
    schema: SETTINGS_JOURNAL_SCHEMA,
    id: plan.id,
    at: nowIso(),
    kind,
    origin,
    auto,
    base: { revision: plan.beforeRevision, hash: plan.beforeHash },
    after: { revision: plan.afterRevision, hash: plan.afterHash },
    files: plan.files.map((file) => ({
      path: file.path,
      kind: file.kind,
      before: publicState({ ...file.before, path: file.path }),
      after: publicState({ ...file.after, path: file.path }),
      beforeContent: file.before.content,
      afterContent: file.after.content,
    })),
    phase: 'prepared',
    error: null,
  };
  writeJournal(resolved, journal);
  if (typeof hooks?.beforeWrite === 'function') hooks.beforeWrite('journal', 0);
  let ledgerEntries = plan.files.map((file) => ({ path: rootPath(resolved, file.path), exists: file.after.exists, sha256: file.after.sha256 }));
  const beginLedger = () => {
    if (typeof selfWrite?.begin === 'function') selfWrite.begin(plan.id, ledgerEntries);
  };
  const endLedger = (invalidated = false) => {
    if (typeof selfWrite?.end === 'function') selfWrite.end(plan.id, { invalidated });
  };
  let journalActive = true;
  let mutatedByUs = false;
  let committed = false;
  let createdSnapshot = null;
  let cleanupSnapshot = null;
  try {
    // The journal must be durable before any mutation.
    verifyAllBefore(resolved, plan.files);
    beginLedger();
    for (let index = 0; index < plan.files.length; index += 1) {
      const file = plan.files[index];
      if (typeof hooks?.beforeWrite === 'function') hooks.beforeWrite(file.path, index);
      // Re-verify immediately before each mutation to catch concurrent edits.
      // A non-cooperating external writer can still race between this check
      // and the atomic rename; unknown states are never overwritten on recovery.
      if (!currentStateMatches(resolved, file, file.before)) {
        throw new SettingsApplyError(`file changed externally before write: ${file.path}`, 'CONFIG_CONFLICT', 409, { file: file.path });
      }
      mutatedByUs = true;
      applyFileState(resolved, file, file.after, plan.candidate, plan.beforeRevision, plan.beforeHash);
      journal.written = Array.isArray(journal.written) ? [...journal.written, file.path] : [file.path];
      journal.phase = 'writing';
      writeJournal(resolved, journal);
      if (typeof hooks?.afterWrite === 'function') hooks.afterWrite(file.path, index);
    }
    journal.phase = 'verifying';
    writeJournal(resolved, journal);
    // Post-write verification against the resolved candidate.
    const after = resolveEffectiveConfig({ root: resolved, env });
    if (after.requiresMigration) throw new SettingsApplyError('written configuration requires migration', 'CONFIG_INVALID');
    const expectedWarnings = new Set([...(plan.beforeWarnings ?? []), ...(plan.afterWarnings ?? [])]);
    const unexpectedWarnings = (after.warnings ?? []).filter((warning) => !expectedWarnings.has(warning));
    if (unexpectedWarnings.length) throw new SettingsApplyError(`post-write validation failed: ${unexpectedWarnings.join('; ')}`, 'CONFIG_INVALID');
    if (plan.candidate) {
      const check = readWingsConfig(resolved);
      if (check.error || !check.config || configHashOf(check.config) !== plan.afterHash) {
        throw new SettingsApplyError('written config hash does not match candidate', 'CONFIG_INVALID');
      }
    }
    journal.phase = 'applying';
    writeJournal(resolved, journal);
    if (typeof hooks?.beforeReload === 'function') hooks.beforeReload();
    if (typeof reload === 'function') {
      const loaded = await reload({ reason: restoreMode ? `settings-${restoreMode}` : 'settings-auto', id: plan.id });
      if (loaded && loaded.snapshot && plan.candidate) {
        const snap = loaded.snapshot;
        if (snap.configHash && snap.configHash !== plan.afterHash) {
          throw new SettingsApplyError('runtime loaded a different config hash', 'RUNTIME_MISMATCH', 500);
        }
      }
    }
    journal.phase = 'commit';
    writeJournal(resolved, journal);
    if (typeof hooks?.beforeCommit === 'function') hooks.beforeCommit();
    const state = readState(resolved);
    const filesMeta = plan.files.map((file) => ({ path: file.path, before: publicState({ ...file.before, path: file.path }), after: publicState({ ...file.after, path: file.path }) }));
    const txMeta = {
      id: plan.id,
      at: nowIso(),
      kind,
      origin,
      auto,
      authority: plan.authority ?? (auto ? 'user-auto' : 'manual'),
      status: 'committed',
      before: { revision: plan.beforeRevision, hash: plan.beforeHash },
      after: { revision: plan.afterRevision, hash: plan.afterHash },
      files: filesMeta,
      changedPaths: plan.changedPaths ?? [],
      addedDefaults: plan.addedDefaults ?? [],
    };
    let snapshotFile = null;
    if (!restoreMode) {
      const configFile = plan.files.find((file) => file.path === CONFIG_REL);
      const restoreSafe = !configFile || configFile.before.exists;
      snapshotFile = restoreSafe ? `wings-auto-last-good-${plan.id}.json` : null;
      const snapshot = restoreSafe ? {
        schema: SETTINGS_SNAPSHOT_SCHEMA,
        txId: plan.id,
        at: nowIso(),
        kind,
        origin,
        auto,
        provenance: plan.targetProvenance ?? null,
        target: plan.files.map((file) => ({
          path: file.path,
          exists: file.before.exists,
          content: file.before.content,
        })),
        expected: plan.files.map((file) => ({
          path: file.path,
          exists: file.after.exists,
          sha256: file.after.sha256,
        })),
      } : null;
      if (snapshot) {
        writeJsonAtomic(rootPath(resolved, snapshotFile), snapshot);
        createdSnapshot = snapshotFile;
        if (typeof hooks?.afterSnapshot === 'function') hooks.afterSnapshot(snapshotFile);
      }
      const previousSnapshot = state.lastGood?.snapshotFile;
      state.lastGood = restoreSafe ? {
          txId: plan.id,
          at: txMeta.at,
          kind,
          origin,
          auto,
          snapshotFile,
          targetRevision: plan.beforeRevision,
          targetHash: plan.beforeHash,
          expectedRevision: plan.afterRevision,
          expectedHash: plan.afterHash,
          files: filesMeta,
          provenance: plan.targetProvenance ?? null,
        } : null;
      state.undo = auto && restoreSafe ? { txId: plan.id, at: txMeta.at, kind } : null;
      if (plan.updateProvenance !== false) state.provenance = plan.provenance;
      if (previousSnapshot && previousSnapshot !== snapshotFile) {
        cleanupSnapshot = previousSnapshot;
      }
    } else {
      // A completed undo/restore becomes the current known-good state and
      // clears the previous rollback target so repeated clicks cannot rewind
      // history unexpectedly.
      const previousSnapshot = state.lastGood?.snapshotFile;
      const restoredProvenance = state.lastGood?.provenance
        ?? (plan.candidate ? { schema: PROVENANCE_SCHEMA, entries: inferProvenance(plan.candidate, undefined).entries } : state.provenance)
        ?? null;
      state.lastGood = null;
      state.undo = null;
      state.provenance = restoredProvenance;
      if (previousSnapshot) {
        cleanupSnapshot = previousSnapshot;
      }
    }
    state.lastTx = txMeta;
    state.stopped = null;
    state.conflict = null;
    state.history = [...state.history, { ...txMeta, runtimeRequested: typeof reload === 'function' }].slice(-HISTORY_LIMIT);
    writeState(resolved, state);
    committed = true;
    if (cleanupSnapshot) {
      try { fs.rmSync(rootPath(resolved, cleanupSnapshot), { force: true }); } catch { /* best effort */ }
    }
    if (typeof hooks?.afterCommit === 'function') hooks.afterCommit();
    removeJournal(resolved);
    journalActive = false;
    // Keep the self-write ledger entries for the TTL so late duplicate events
    // from the same atomic rename are suppressed as well.
    endLedger(false);
    try {
      appendConfigAudit(resolved, {
        event: restoreMode ? `settings-${restoreMode}` : 'settings-apply',
        mode: auto ? 'auto' : 'manual',
        kind,
        authority: plan.authority ?? (auto ? 'user-auto' : 'manual'),
        changedPaths: plan.changedPaths ?? [],
        addedDefaults: plan.addedDefaults ?? [],
        configRevision: plan.afterRevision,
        configHash: plan.afterHash,
        previousConfigHash: plan.beforeHash,
        files: plan.files.map((file) => file.path),
      });
      if (plan.candidate && !restoreMode) {
        const auditKind = kind === 'scope' ? 'scope' : kind === 'arm' || kind === 'policy' || kind === 'preset-select' ? 'arm' : kind;
        appendConfigAudit(resolved, {
          event: 'config-write',
          kind: auditKind,
          configRevision: plan.afterRevision,
          configHash: plan.afterHash,
          previousConfigHash: plan.beforeHash,
          authority: plan.authority ?? (auto ? 'user-auto' : 'manual'),
        });
      }
    } catch { /* audit is best effort after the transaction committed */ }
    const status = settingsStatus(resolved, { recover: false });
    return {
      ok: true,
      id: plan.id,
      kind,
      origin,
      auto,
      authority: plan.authority ?? (auto ? 'user-auto' : 'manual'),
      changedPaths: plan.changedPaths ?? [],
      addedDefaults: plan.addedDefaults ?? [],
      status: status.status,
      auto: status,
      before: { revision: plan.beforeRevision, hash: plan.beforeHash },
      after: { revision: plan.afterRevision, hash: plan.afterHash },
      files: filesMeta,
      preset: plan.preset ? {
        action: plan.preset.action,
        name: plan.preset.name,
        removed: Boolean(plan.preset.removed),
        mode: plan.preset.mode ?? null,
      } : null,
      runtimeRequested: typeof reload === 'function',
      restored: restoreMode || undefined,
    };
  } catch (error) {
    if (!mutatedByUs) {
      if (auto && error?.code === 'CONFIG_CONFLICT') {
        const current = readWingsConfig(resolved);
        const state = readState(resolved);
        const config = current.config;
        state.conflict = {
          id: `conflict-${randomUUID()}`,
          at: nowIso(),
          kind,
          auto: true,
          origin,
          intent: sanitizeIntent(kind, plan.intent ?? plan.preset ?? {}),
          base: { revision: plan.beforeRevision ?? null, hash: plan.beforeHash ?? null },
          current: { revision: Number.isInteger(config?.revision) ? config.revision : 0, hash: configHashOf(config) },
          reason: String(error?.message ?? error),
        };
        writeState(resolved, state);
      }
      removeJournal(resolved);
      endLedger(true);
      throw error;
    }
    if (committed) {
      removeJournal(resolved);
      endLedger(false);
      try {
        appendConfigAudit(resolved, {
          event: restoreMode ? `settings-${restoreMode}` : 'settings-apply',
          mode: auto ? 'auto' : 'manual',
          kind,
          authority: plan.authority ?? (auto ? 'user-auto' : 'manual'),
          changedPaths: plan.changedPaths ?? [],
          addedDefaults: plan.addedDefaults ?? [],
          configRevision: plan.afterRevision,
          configHash: plan.afterHash,
          previousConfigHash: plan.beforeHash,
          files: plan.files.map((file) => file.path),
          cleanupError: String(error?.message ?? error),
        });
      } catch { /* best effort */ }
      throw error;
    }
    // Roll back only transaction-owned files. If rollback cannot proceed, the
    // coordinator stops and surfaces the unresolved state.
    let rollback = null;
    if (journalActive || !!readJournal(resolved)) {
      // Use the journal file if it was already persisted, otherwise the plan.
      const active = plan;
      try {
        rollback = await tryRollback({ root: resolved, env, plan: active, journal: readJournal(resolved) ?? journal, reload, hooks, selfWrite, cause: error });
      } catch (rollbackError) {
        rollback = { ok: false, error: rollbackError };
      }
    }
    endLedger(true);
    if (rollback?.ok) {
      if (createdSnapshot) {
        try { fs.rmSync(rootPath(resolved, createdSnapshot), { force: true }); } catch { /* best effort */ }
      }
      try {
        appendConfigAudit(resolved, {
          event: 'settings-apply-failed',
          mode: auto ? 'auto' : 'manual',
          kind,
          authority: plan.authority ?? (auto ? 'user-auto' : 'manual'),
          error: String(error?.message ?? error),
          configRevision: plan.beforeRevision,
          configHash: plan.beforeHash,
          previousConfigHash: plan.afterHash,
          files: plan.files.map((file) => file.path),
        });
      } catch { /* failure audit is independent of reverted settings */ }
      const state = readState(resolved);
      const failed = {
        id: plan.id,
        at: nowIso(),
        kind,
        origin,
        auto,
        authority: plan.authority ?? (auto ? 'user-auto' : 'manual'),
        status: 'failed',
        rolledBack: true,
        before: { revision: plan.beforeRevision, hash: plan.beforeHash },
        after: { revision: plan.afterRevision, hash: plan.afterHash },
        error: String(error?.message ?? error),
      };
      state.history = [...state.history, failed].slice(-HISTORY_LIMIT);
      if (state.stopped?.txId === plan.id) state.stopped = null;
      writeState(resolved, state);
      removeJournal(resolved);
      throw error;
    }
    try {
      appendConfigAudit(resolved, {
        event: 'settings-apply-failed',
        mode: auto ? 'auto' : 'manual',
        kind,
        authority: plan.authority ?? (auto ? 'user-auto' : 'manual'),
        error: String(rollback?.stopped?.error ?? error?.message ?? error),
        stopped: true,
        configRevision: plan.beforeRevision,
        configHash: plan.beforeHash,
        previousConfigHash: plan.afterHash,
        files: plan.files.map((file) => file.path),
      });
    } catch { /* best effort */ }
    throw new SettingsApplyError(
      rollback?.stopped?.error ?? String(error?.message ?? error),
      'ROLLBACK_FAILED',
      500,
      { cause: String(error?.message ?? error), stopped: rollback?.stopped ?? null },
    );
  }
}

function acquireLock(root, timeoutMs = LOCK_TIMEOUT_MS) {
  const lockFile = rootPath(root, SETTINGS_LOCK_FILE);
  const guardFile = `${lockFile}.reclaim`;
  fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, token, at: nowIso() })); } finally { fs.closeSync(fd); }
      return () => {
        try {
          const current = readJson(lockFile, null);
          if (current?.token === token) fs.rmSync(lockFile, { force: true });
        } catch { /* best effort */ }
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let info = null;
      let age = 0;
      try {
        const raw = readJson(lockFile, null);
        info = raw;
        age = Date.now() - fs.statSync(lockFile).mtimeMs;
      } catch { continue; /* lock vanished */ }
      const ownerDead = Boolean(info && Number.isInteger(info.pid) && info.pid !== process.pid && !processAlive(info.pid));
      const stale = ownerDead || (!info && age > LOCK_STALE_MS);
      if (stale) {
        let guard = null;
        try {
          guard = fs.openSync(guardFile, 'wx', 0o600);
          try { fs.writeSync(guard, JSON.stringify({ pid: process.pid, token, at: nowIso() })); } finally { fs.closeSync(guard); }
        } catch (guardError) {
          if (guardError?.code !== 'EEXIST') throw guardError;
          try {
            const guardInfo = readJson(guardFile, null);
            if (Date.now() - fs.statSync(guardFile).mtimeMs > LOCK_STALE_MS && (!guardInfo || !processAlive(guardInfo.pid))) {
              fs.rmSync(guardFile, { force: true });
            }
          } catch { /* guard vanished */ }
        }
        if (guard !== null) {
          try {
            const again = readJson(lockFile, null);
            const againAge = (() => { try { return Date.now() - fs.statSync(lockFile).mtimeMs; } catch { return Number.POSITIVE_INFINITY; } })();
            const stillStale = Boolean(again && Number.isInteger(again.pid) && again.pid !== process.pid && !processAlive(again.pid))
              || (!again && againAge > LOCK_STALE_MS);
            if (stillStale) {
              const trash = `${lockFile}.stale.${process.pid}.${Math.random().toString(36).slice(2)}`;
              try { fs.renameSync(lockFile, trash); } catch (renameError) { if (renameError?.code !== 'ENOENT') throw renameError; }
              try { fs.rmSync(trash, { force: true }); } catch { /* best effort */ }
            }
          } finally {
            try { fs.rmSync(guardFile, { force: true }); } catch { /* best effort */ }
          }
          continue;
        }
      }
      if (Date.now() > deadline) {
        throw new SettingsApplyError('settings are locked by another writer', 'SETTINGS_LOCKED', 409);
      }
      sleepSync(20);
    }
  }
}

const queues = new Map();

function enqueue(root, task) {
  const key = path.resolve(rootOf(root));
  const previous = queues.get(key) || Promise.resolve();
  const run = previous.then(() => task());
  const tail = run.catch(() => {});
  queues.set(key, tail);
  tail.finally(() => { if (queues.get(key) === tail) queues.delete(key); });
  return run;
}

function reloadUnavailable() {
  return null;
}

export async function applySettingsIntent({
  root,
  env = process.env,
  kind,
  intent = {},
  expectedRevision,
  expectedConfigHash,
  origin = 'panel',
  auto = false,
  reload = reloadUnavailable,
  selfWrite = null,
  hooks = null,
  retry = false,
  confirm = false,
  recordConflict = true,
  lockTimeoutMs = LOCK_TIMEOUT_MS,
} = {}) {
  const resolved = rootOf(root);
  return enqueue(resolved, async () => {
    const release = acquireLock(resolved, lockTimeoutMs);
    try {
      recoverLocked(resolved, { env });
      let state = readState(resolved);
      if (state.stopped) {
        throw new SettingsApplyError(`settings recovery is stopped: ${state.stopped.error}`, 'RECOVERY_STOPPED', 409, { stopped: state.stopped });
      }
      if (auto && state.enabled === false) {
        throw new SettingsApplyError('automatic apply is disabled', 'AUTO_DISABLED', 409);
      }
      let effectiveKind = kind;
      let effectiveIntent = intent;
      let effectiveOrigin = origin;
      let baseRevision = expectedRevision;
      let baseHash = expectedConfigHash;
      if (retry) {
        if (!state.conflict) throw new SettingsApplyError('no pending conflict to retry', 'NO_CONFLICT', 409);
        if (!confirm) throw new SettingsApplyError('conflict retry requires explicit confirmation', 'CONFIRM_REQUIRED', 409);
        effectiveKind = state.conflict.kind;
        effectiveIntent = state.conflict.intent;
        if (typeof state.conflict.origin === 'string' && state.conflict.origin) effectiveOrigin = state.conflict.origin;
        baseRevision = state.conflict.current?.revision;
        baseHash = state.conflict.current?.hash;
      }
      const normalizedIntent = sanitizeIntent(effectiveKind, effectiveIntent);
      let plan;
      try {
        plan = buildPrepared({
          root: resolved,
          env,
          kind: effectiveKind,
          intent: normalizedIntent,
          expectedRevision: baseRevision,
          expectedConfigHash: baseHash,
          updateLock: (effectiveIntent?.updateLock ?? intent?.updateLock) === true,
          auto,
          origin: effectiveOrigin,
        });
      } catch (error) {
        if (auto && recordConflict && error?.code === 'CONFIG_CONFLICT') {
          const current = readWingsConfig(resolved);
          const config = current.config;
          state = readState(resolved);
          state.conflict = {
            id: `conflict-${randomUUID()}`,
            at: nowIso(),
            kind: effectiveKind,
            auto: true,
            origin: effectiveOrigin,
            intent: normalizedIntent,
            base: { revision: baseRevision ?? null, hash: baseHash ?? null },
            current: { revision: Number.isInteger(config?.revision) ? config.revision : 0, hash: configHashOf(config) },
            reason: String(error.message ?? error),
          };
          writeState(resolved, state);
        }
        throw error;
      }
      if (plan?.noop) {
        const status = settingsStatus(resolved, { recover: false });
        return { ok: true, noop: true, kind: effectiveKind, origin: effectiveOrigin, auto, status: status.status, auto: status, changed: false };
      }
      return runPrepared({
        root: resolved,
        env,
        plan,
        kind: effectiveKind,
        origin: effectiveOrigin,
        auto,
        reload,
        selfWrite,
        hooks,
      });
    } finally {
      release();
    }
  });
}

function restoreStateTarget({ root, env, kind = 'restore' } = {}) {
  const resolved = rootOf(root);
  const state = readState(resolved);
  if (state.stopped) throw new SettingsApplyError(`settings recovery is stopped: ${state.stopped.error}`, 'RECOVERY_STOPPED', 409, { stopped: state.stopped });
  if (kind === 'undo' && !(state.undo && state.undo.txId === state.lastGood.txId && state.lastGood.auto)) {
    throw new SettingsApplyError('no automatic change is available to undo', 'NO_UNDO', 409);
  }
  if (!state.lastGood || !state.lastGood.snapshotFile) throw new SettingsApplyError('no last-good settings snapshot is available', 'NO_LAST_GOOD', 409);
  const snapshot = readJson(rootPath(resolved, state.lastGood.snapshotFile), null);
  if (!snapshot || snapshot.schema !== SETTINGS_SNAPSHOT_SCHEMA || snapshot.txId !== state.lastGood.txId) {
    throw new SettingsApplyError('last-good snapshot is missing or invalid', 'SNAPSHOT_INVALID', 409);
  }
  const expectedByPath = new Map((snapshot.expected ?? []).map((item) => [item.path, item]));
  const targetByPath = new Map((snapshot.target ?? []).map((item) => [item.path, item]));
  for (const item of snapshot.expected ?? []) {
    const current = fileState(resolved, item.path);
    if (current.exists !== item.exists || (current.exists && current.sha256 !== item.sha256)) {
      throw new SettingsApplyError(`cannot restore; file changed since the last transaction: ${item.path}`, 'CONFIG_CONFLICT', 409, { file: item.path });
    }
  }
  const configBefore = readWingsConfig(resolved);
  if (configBefore.error || !configBefore.config) throw new SettingsApplyError('current config is unavailable for restore', 'CONFIG_MISSING', 409);
  const currentRevision = Number.isInteger(configBefore.config.revision) ? configBefore.config.revision : 0;
  const currentHash = configHashOf(configBefore.config);
  const files = [];
  let nextConfig = null;
  for (const item of snapshot.target ?? []) {
    const target = targetByPath.get(item.path);
    const expected = expectedByPath.get(item.path);
    if (!target) continue;
    if (item.path === CONFIG_REL) {
      if (!target.exists) throw new SettingsApplyError('snapshot has no config to restore', 'SNAPSHOT_INVALID', 409);
      const parsed = JSON.parse(target.content);
      nextConfig = {
        ...parsed,
        revision: currentRevision + 1,
        previousHash: currentHash,
        updatedAt: nowIso(),
      };
      const text = `${JSON.stringify(nextConfig, null, 2)}\n`;
      files.push({ path: CONFIG_REL, kind: 'config', before: fileState(resolved, CONFIG_REL), after: contentState(text) });
    } else {
      const before = fileState(resolved, item.path);
      files.push({ path: item.path, kind: 'file', before, after: contentState(target.exists ? target.content : null) });
    }
  }
  if (nextConfig) {
    const before = resolveEffectiveConfig({ root: resolved, env });
    const after = resolveEffectiveConfig({ root: resolved, env, rawConfig: nextConfig });
    if (after.requiresMigration) throw new SettingsApplyError('restored configuration requires migration', 'CONFIG_INVALID');
    const newWarnings = (after.warnings ?? []).filter((warning) => !(before.warnings ?? []).includes(warning));
    if (newWarnings.length) throw new SettingsApplyError(`restored configuration is invalid: ${newWarnings.join('; ')}`, 'CONFIG_INVALID');
  }
  return { snapshot, files, beforeRevision: currentRevision, beforeHash: currentHash, afterRevision: nextConfig ? nextConfig.revision : currentRevision, afterHash: nextConfig ? configHashOf(nextConfig) : currentHash, candidate: nextConfig, beforeWarnings: new Set(resolveEffectiveConfig({ root: resolved, env }).warnings ?? []), afterWarnings: new Set(nextConfig ? resolveEffectiveConfig({ root: resolved, env, rawConfig: nextConfig }).warnings ?? [] : resolveEffectiveConfig({ root: resolved, env }).warnings ?? []) };
}

async function restoreImpl({ root, env = process.env, kind = 'restore', reload = reloadUnavailable, selfWrite = null, hooks = null, lockTimeoutMs = LOCK_TIMEOUT_MS } = {}) {
  const resolved = rootOf(root);
  return enqueue(resolved, async () => {
    const release = acquireLock(resolved, lockTimeoutMs);
    try {
      recoverLocked(resolved, { env });
      const state = readState(resolved);
      if (state.stopped) throw new SettingsApplyError(`settings recovery is stopped: ${state.stopped.error}`, 'RECOVERY_STOPPED', 409, { stopped: state.stopped });
      if (state.conflict) throw new SettingsApplyError('resolve the pending conflict before restoring', 'CONFLICT_PENDING', 409);
      const plan = restoreStateTarget({ root: resolved, env, kind });
      const result = await runPrepared({
        root: resolved,
        env,
        plan: { ...plan, id: `tx-${randomUUID()}`, kind: `settings-${kind}` },
        kind: `settings-${kind}`,
        origin: 'panel',
        auto: false,
        reload,
        selfWrite,
        hooks,
        restoreMode: kind,
      });
      return result;
    } finally {
      release();
    }
  });
}

export async function undoLastAuto(options = {}) {
  return restoreImpl({ ...options, kind: 'undo' });
}

export async function restoreLastGood(options = {}) {
  return restoreImpl({ ...options, kind: 'restore' });
}

/**
 * Explicit recovery after a stopped transaction. Requires confirm:true and
 * only proceeds when every transaction file matches a known before/after state
 * (or there is no journal to classify and the current config validates).
 */
export async function recoverSettings({ root, env = process.env, confirm = false, reload = reloadUnavailable, selfWrite = null, lockTimeoutMs = LOCK_TIMEOUT_MS } = {}) {
  if (!root) throw new SettingsApplyError('data root is required', 'ROOT_MISSING', 400);
  if (confirm !== true) throw new SettingsApplyError('explicit confirmation required for settings recovery', 'CONFIRM_REQUIRED', 400);
  const resolved = rootOf(root);
  return enqueue(resolved, async () => {
    const release = acquireLock(resolved, lockTimeoutMs);
    try {
      let result;
      const journal = readJournal(resolved);
      if (journal?.corrupt) {
        const state = readState(resolved);
        const current = readWingsConfig(resolved);
        if (current.error || !current.config) throw new SettingsApplyError(current.error ?? 'current configuration is invalid', 'CONFIG_INVALID', 400);
        const effective = resolveEffectiveConfig({ root: resolved, env, rawConfig: current.config });
        if (effective.requiresMigration) throw new SettingsApplyError('configuration requires migration before recovery', 'CONFIG_INVALID', 400);
        fs.rmSync(rootPath(resolved, SETTINGS_JOURNAL_FILE), { force: true });
        if (state.stopped && String(state.stopped.phase || '').startsWith('corrupt-')) {
          state.stopped = null;
          writeState(resolved, state);
        }
        result = { recovered: true, cleared: true, journal: 'corrupt' };
      } else if (!journal) {
        const state = readState(resolved);
        if (!state.stopped) return { recovered: false, auto: settingsStatus(resolved, { recover: false }) };
        if (Array.isArray(state.stopped.files) && state.stopped.files.length) {
          throw new SettingsApplyError('stopped transaction files require a recovery journal', 'RECOVERY_CONFLICT', 409, { stopped: state.stopped });
        }
        const current = readWingsConfig(resolved);
        if (current.error || !current.config) throw new SettingsApplyError('current configuration is invalid', 'CONFIG_INVALID', 400);
        const effective = resolveEffectiveConfig({ root: resolved, env, rawConfig: current.config });
        if (effective.requiresMigration) throw new SettingsApplyError('configuration requires migration before recovery', 'CONFIG_INVALID', 400);
        state.stopped = null;
        writeState(resolved, state);
        result = { recovered: true, cleared: true };
      } else {
        result = recoverLocked(resolved, { env, force: true });
        const after = readState(resolved);
        if (after.stopped) {
          throw new SettingsApplyError(after.stopped.error, 'RECOVERY_CONFLICT', 409, { stopped: after.stopped });
        }
      }
      if (typeof reload === 'function') {
        try {
          await reload({ reason: 'settings-recover' });
        } catch (error) {
          const state = readState(resolved);
          state.stopped = { txId: journal?.id ?? null, at: nowIso(), phase: 'recovery-reload-failed', error: String(error?.message ?? error) };
          writeState(resolved, state);
          throw new SettingsApplyError(`runtime reload failed after recovery: ${error?.message ?? error}`, 'RECOVERY_FAILED', 500);
        }
      }
      return { ...result, auto: settingsStatus(resolved, { recover: false }) };
    } finally {
      release();
    }
  });
}

/** Serialize a legacy policy write with settings transactions, recovery, and undo. */
export async function withSettingsLock(root, task) {
  const resolved = rootOf(root);
  return enqueue(resolved, async () => {
    const release = acquireLock(resolved);
    try {
      recoverLocked(resolved, { env: process.env });
      const state = readState(resolved);
      if (state.stopped) throw new SettingsApplyError(`settings recovery is stopped: ${state.stopped.error}`, 'RECOVERY_STOPPED', 409, { stopped: state.stopped });
      return await task();
    } finally {
      release();
    }
  });
}

export function setAutoEnabled(root, enabled) {
  const resolved = rootOf(root);
  const release = acquireLock(resolved);
  try {
    recoverLocked(resolved, { env: process.env });
    const state = readState(resolved);
    if (state.stopped) throw new SettingsApplyError(`settings recovery is stopped: ${state.stopped.error}`, 'RECOVERY_STOPPED', 409, { stopped: state.stopped });
    state.enabled = Boolean(enabled);
    writeState(resolved, state);
    try { appendConfigAudit(resolved, { event: 'settings-auto', enabled: Boolean(enabled) }); } catch { /* audit is best effort */ }
    return settingsStatus(resolved, { recover: false });
  } finally {
    release();
  }
}

/** Mark or release a user-owned exception to automatic settings management. */
export function setAutoException(root, { path: keyPath, source } = {}) {
  if (!root) throw new SettingsApplyError('data root is required', 'ROOT_REQUIRED', 400);
  if (!MANAGED_PATHS.includes(keyPath)) throw new SettingsApplyError('unknown managed settings path', 'CONFIG_INVALID', 400);
  if (source !== 'user' && source !== 'auto') throw new SettingsApplyError('source must be user or auto', 'CONFIG_INVALID', 400);
  const resolved = rootOf(root);
  const release = acquireLock(resolved);
  try {
    recoverLocked(resolved, { env: process.env });
    const state = readState(resolved);
    if (state.stopped) throw new SettingsApplyError(`settings recovery is stopped: ${state.stopped.error}`, 'RECOVERY_STOPPED', 409, { stopped: state.stopped });
    const found = readWingsConfig(resolved);
    if (found.error || !found.config) throw new SettingsApplyError(found.error ?? 'wings.config.json is missing', 'CONFIG_MISSING', 409);
    const provenance = inferProvenance(found.config, state.provenance);
    state.provenance = setProvenanceSource(found.config, provenance, keyPath, source);
    writeState(resolved, state);
    try { appendConfigAudit(resolved, { event: 'settings-exception', path: keyPath, source }); } catch { /* audit is best effort */ }
    return settingsStatus(resolved, { recover: false });
  } finally {
    release();
  }
}

function snapshotNameFor(id) {
  return `wings-auto-last-good-${id}.json`;
}

function snapshotFromJournal(journal, lastGood = null) {
  return {
    schema: SETTINGS_SNAPSHOT_SCHEMA,
    txId: journal.id,
    at: journal.at ?? nowIso(),
    kind: journal.kind,
    origin: journal.origin,
    auto: journal.auto,
    provenance: lastGood?.provenance ?? null,
    target: (journal.files ?? []).map((item) => ({
      path: item.path,
      exists: item.before?.exists === true,
      content: item.beforeContent ?? null,
    })),
    expected: (journal.files ?? []).map((item) => ({
      path: item.path,
      exists: item.after?.exists === true,
      sha256: item.after?.sha256 ?? null,
    })),
  };
}

function removeOrphanSnapshot(root, journalId, state) {
  if (!journalId || state.lastGood?.txId === journalId) return;
  try { fs.rmSync(rootPath(root, snapshotNameFor(journalId)), { force: true }); } catch { /* best effort */ }
}

/** Locked recovery helper: only transaction-owned before/after states are touched. */
function recoverLocked(root, { env = process.env, force = false } = {}) {
  const journal = readJournal(root);
  if (!journal) return { recovered: false };
  if (journal.corrupt) {
    const state = readState(root);
    if (state.stopped?.phase === 'corrupt-journal') return { recovered: false, stopped: true, error: journal.error };
    state.stopped = {
      txId: null,
      at: nowIso(),
      phase: 'corrupt-journal',
      error: state.stopped?.error ? `${state.stopped.error}; ${journal.error}` : journal.error,
    };
    writeState(root, state);
    try { appendConfigAudit(root, { event: 'settings-recovery-stopped', phase: 'corrupt-journal', error: state.stopped.error }); } catch { /* best effort */ }
    return { recovered: false, stopped: true, error: journal.error };
  }
  const state = readState(root);
  if (!force && (state.stopped || journal.phase === 'stopped' || journal.phase === 'rollback-failed')) return { recovered: false, stopped: true };
  const committed = Boolean(journal.id && (state.lastTx?.id === journal.id || state.history.some((item) => item.id === journal.id && item.status === 'committed')));
  if (!committed) removeOrphanSnapshot(root, journal.id, state);
  const files = (journal.files ?? []).map((item) => ({
    path: item.path,
    kind: item.kind,
    before: contentState(item.beforeContent ?? null),
    after: contentState(item.afterContent ?? null),
  }));
  const states = files.map((file) => ({ file, current: fileState(root, file.path) }));
  if (committed) {
    const unknown = states.filter(({ file, current }) => !(current.exists === file.after.exists && (!current.exists || current.sha256 === file.after.sha256)));
    if (unknown.length) {
      const wasStopped = Boolean(state.stopped);
      state.stopped = {
        txId: journal.id,
        at: nowIso(),
        phase: 'recovery-conflict',
        error: `committed transaction files differ from the committed state: ${unknown.map(({ file }) => file.path).join(', ')}`,
      };
      writeState(root, state);
      journal.phase = 'stopped';
      writeJournal(root, journal);
      if (!wasStopped) {
        try {
          appendConfigAudit(root, { event: 'settings-recovery-stopped', txId: journal.id, kind: journal.kind, error: state.stopped.error });
        } catch { /* best effort */ }
      }
      return { recovered: false, stopped: true };
    }
    const lastGood = state.lastGood;
    if (lastGood?.txId === journal.id && lastGood.snapshotFile) {
      const file = rootPath(root, lastGood.snapshotFile);
      if (!fs.existsSync(file)) {
        try { writeJsonAtomic(file, snapshotFromJournal(journal, lastGood)); } catch { /* best effort */ }
      }
    }
    if (state.stopped?.txId === journal.id) {
      state.stopped = null;
      writeState(root, state);
    }
    removeJournal(root);
    try {
      appendConfigAudit(root, {
        event: 'settings-recovery-committed',
        txId: journal.id,
        kind: journal.kind,
        auto: journal.auto,
        configRevision: state.lastTx?.after?.revision ?? null,
        configHash: state.lastTx?.after?.hash ?? null,
      });
    } catch { /* best effort */ }
    return { recovered: true, completed: true };
  }
  const unknown = states.filter(({ file, current }) => {
    const matchesBefore = current.exists === file.before.exists && (!current.exists || current.sha256 === file.before.sha256);
    const matchesAfter = current.exists === file.after.exists && (!current.exists || current.sha256 === file.after.sha256);
    return !matchesBefore && !matchesAfter;
  });
  if (unknown.length) {
    let restoredAny = false;
    try {
      restoredAny = restoreRecoveredFiles(root, states);
    } catch (error) {
      const wasStopped = Boolean(state.stopped);
      state.stopped = {
        txId: journal.id,
        at: nowIso(),
        phase: 'rollback-failed',
        error: String(error?.message ?? error),
      };
      writeState(root, state);
      journal.phase = 'rollback-failed';
      journal.error = String(error?.message ?? error);
      writeJournal(root, journal);
      if (!wasStopped) {
        try {
          appendConfigAudit(root, { event: 'settings-recovery-failed', txId: journal.id, kind: journal.kind, error: String(error?.message ?? error), stopped: true });
        } catch { /* best effort */ }
      }
      return { recovered: false, stopped: true, error: String(error?.message ?? error) };
    }
    const wasStopped = Boolean(state.stopped);
    state.stopped = {
      txId: journal.id,
      at: nowIso(),
      phase: 'recovery-conflict',
      error: `unfinished transaction has files changed outside the transaction: ${unknown.map(({ file }) => file.path).join(', ')}`,
      files: unknown.map(({ file, current }) => ({ path: file.path, current: publicState(current) })),
    };
    writeState(root, state);
    journal.phase = 'stopped';
    writeJournal(root, journal);
    if (!wasStopped) {
      try {
        appendConfigAudit(root, { event: 'settings-recovery-stopped', txId: journal.id, kind: journal.kind, error: state.stopped.error });
      } catch { /* best effort */ }
    }
    return { recovered: false, stopped: true, restored: restoredAny };
  }
  let restoredAny = false;
  try {
    // Restore config first or last? Preserve config lock ordering; all under
    // the settings lock. Restore only files that match the intended after-state.
    restoredAny = restoreRecoveredFiles(root, states);
    for (const { file } of states) {
      const current = fileState(root, file.path);
      if (current.exists !== file.before.exists || (current.exists && current.sha256 !== file.before.sha256)) {
        throw new Error(`recovery verification failed for ${file.path}`);
      }
    }
    const after = resolveEffectiveConfig({ root, env });
    if (after.requiresMigration) throw new Error('recovery produced a migration-required configuration');
    const failed = {
      id: journal.id,
      at: nowIso(),
      kind: journal.kind,
      origin: journal.origin,
      auto: journal.auto,
      status: 'failed',
      rolledBack: true,
      recovered: true,
      error: journal.error ?? 'unfinished transaction recovered',
    };
    state.history = [...state.history, failed].slice(-HISTORY_LIMIT);
    if (state.stopped?.txId === journal.id) state.stopped = null;
    try {
      appendConfigAudit(root, { event: 'settings-recovery-failed', txId: journal.id, kind: journal.kind, error: journal.error ?? 'unfinished transaction recovered', recovered: true, rolledBack: true });
    } catch { /* best effort */ }
    writeState(root, state);
    removeJournal(root);
    return { recovered: true, restored: restoredAny };
  } catch (error) {
    const wasStopped = Boolean(state.stopped);
    state.stopped = {
      txId: journal.id,
      at: nowIso(),
      phase: 'rollback-failed',
      error: String(error?.message ?? error),
    };
    writeState(root, state);
    journal.phase = 'rollback-failed';
    journal.error = String(error?.message ?? error);
    writeJournal(root, journal);
    if (!wasStopped) {
      try {
        appendConfigAudit(root, { event: 'settings-recovery-failed', txId: journal.id, kind: journal.kind, error: String(error?.message ?? error), stopped: true });
      } catch { /* best effort */ }
    }
    return { recovered: false, stopped: true, error: String(error?.message ?? error) };
  }
}

/** Synchronous recovery entry point used before a runtime loads its snapshot. */
export function recoverSettingsSync(root, { env = process.env, timeoutMs = LOCK_TIMEOUT_MS } = {}) {
  if (!root) return { recovered: false };
  const resolved = rootOf(root);
  if (!fs.existsSync(rootPath(resolved, SETTINGS_JOURNAL_FILE)) && !fs.existsSync(rootPath(resolved, SETTINGS_LOCK_FILE))) return { recovered: false };
  let release;
  try {
    release = acquireLock(resolved, timeoutMs);
  } catch (error) {
    if (error?.code === 'SETTINGS_LOCKED') return { recovered: false, busy: true };
    throw error;
  }
  try {
    return recoverLocked(resolved, { env });
  } finally {
    release();
  }
}

export function getSettingsLockStatus(root) {
  const resolved = rootOf(root);
  const info = readJson(rootPath(resolved, SETTINGS_LOCK_FILE), null);
  return { locked: Boolean(info), ownerPid: info?.pid ?? null, alive: processAlive(info?.pid), at: info?.at ?? null };
}

export function readSettingsStateForTests(root) {
  const resolved = rootOf(root);
  return { state: readState(resolved), journal: readJournal(resolved), runtime: readRuntime(resolved) };
}
