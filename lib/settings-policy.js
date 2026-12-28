/**
 * Stage 3 settings provenance, default filling, and protection comparison.
 *
 * Provenance lives in the settings state file (wings-auto.json), separate from
 * the unchanged config schema. Present fields without metadata are treated as
 * explicit user intent; missing fields without metadata are eligible for
 * default filling. System-managed writes may not overwrite user intent or
 * weaken effective gate/limit protection.
 */
import { createHash } from 'node:crypto';
import { emptyScopeData, PACK_CONFIG_SCHEMA } from './config-schema.js';
import { DEFAULT_POLICY } from './policy.js';

export const PROVENANCE_SCHEMA = 'wings-settings-provenance/v1';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const SOURCES = Object.freeze(['default', 'user', 'auto']);

export const MANAGED_PATHS = Object.freeze([
  'armed',
  'endpoints',
  'scopes',
  'extensions',
  'packs',
  'audit.enabled',
  'policy.strategy',
  'policy.goal',
  'policy.seed',
  'policy.ticketMode',
  'policy.preset',
  'policyPack',
  'gate.profile',
  'gate.enforce',
  'gate.dryRun',
  'gate.onDeny',
  'gate.preset',
  'gate.presetPinned',
  'gate.targets.allowPrivate',
  'gate.targets.mode',
  'gate.targets.allowHosts',
  'gate.targets.allowSuffixes',
  'gate.targets.allowCidrs',
  'gate.targets.denyHosts',
  'gate.categories.hardDeny',
  'gate.categories.alwaysAllow',
  'gate.authorization.maxAgeDays',
  'gate.authorization.file',
]);

const POLICY_DEFAULTS = Object.freeze({
  'policy.strategy': DEFAULT_POLICY.strategy,
  'policy.goal': DEFAULT_POLICY.goal,
  'policy.seed': DEFAULT_POLICY.seed,
  'policy.ticketMode': DEFAULT_POLICY.ticketMode,
});

export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function valueDigest(value) {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

function getAt(config, keyPath) {
  const parts = keyPath.split('.');
  let cursor = config;
  for (const part of parts) {
    if (!isObject(cursor) || !Object.hasOwn(cursor, part)) return { exists: false };
    cursor = cursor[part];
  }
  return { exists: true, value: cursor };
}

function setAt(config, keyPath, value) {
  const parts = keyPath.split('.');
  let cursor = config;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const part = parts[index];
    if (!isObject(cursor[part])) cursor[part] = {};
    cursor = cursor[part];
  }
  cursor[parts[parts.length - 1]] = value;
}

function isManagedPath(keyPath) {
  return MANAGED_PATHS.includes(keyPath);
}

function normalizeStoredEntry(entry) {
  if (!isObject(entry)) return null;
  if (!SOURCES.includes(entry.source)) return null;
  if (entry.exists !== true && entry.exists !== false) return null;
  if (entry.exists === true && typeof entry.digest !== 'string') return null;
  return { source: entry.source, exists: entry.exists, ...(entry.exists ? { digest: entry.digest } : {}) };
}

/**
 * Infer conservative provenance for the current raw config. Returns
 * { entries, legacy, corrupt }. Present fields without valid metadata are
 * user-owned; corrupt metadata disables default filling.
 */
export function inferProvenance(config, stored) {
  const entries = {};
  const legacy = stored === undefined || stored === null;
  if (legacy) {
    for (const keyPath of MANAGED_PATHS) {
      const current = getAt(config, keyPath);
      if (current.exists) entries[keyPath] = { source: 'user', exists: true, digest: valueDigest(current.value) };
    }
    return { entries, legacy: true, corrupt: false };
  }
  let corrupt = !isObject(stored) || stored.schema !== PROVENANCE_SCHEMA || !isObject(stored.entries);
  const storedEntries = corrupt ? {} : stored.entries;
  if (!corrupt) {
    for (const [keyPath, value] of Object.entries(storedEntries)) {
      if (!isManagedPath(keyPath) || !normalizeStoredEntry(value)) { corrupt = true; break; }
    }
  }
  for (const keyPath of MANAGED_PATHS) {
    const current = getAt(config, keyPath);
    const rawEntry = corrupt ? null : normalizeStoredEntry(storedEntries[keyPath]);
    if (rawEntry) {
      if (rawEntry.exists === false) {
        entries[keyPath] = current.exists
          ? { source: 'user', exists: true, digest: valueDigest(current.value) }
          : { source: rawEntry.source, exists: false };
        continue;
      }
      if (current.exists && valueDigest(current.value) === rawEntry.digest) {
        entries[keyPath] = { source: rawEntry.source, exists: true, digest: rawEntry.digest };
        continue;
      }
      entries[keyPath] = current.exists
        ? { source: 'user', exists: true, digest: valueDigest(current.value) }
        : { source: 'user', exists: false };
      continue;
    }
    if (current.exists) entries[keyPath] = { source: 'user', exists: true, digest: valueDigest(current.value) };
  }
  return { entries, legacy: false, corrupt };
}

function hasTrackedBelow(entries, prefix) {
  return Object.keys(entries).some((keyPath) => keyPath === prefix || keyPath.startsWith(`${prefix}.`) || prefix.startsWith(`${keyPath}.`));
}

/**
 * Add only absent default fields. Existing values (including false, 0, empty
 * arrays/objects), tracked deletions, corrupt metadata, and overridden layers
 * are never touched. policy.preset and gate defaults are intentionally not
 * persisted because they can override gate/preset precedence.
 */
export function fillMissingDefaults(config, provenance, { skip = [] } = {}) {
  const next = structuredClone(isObject(config) ? config : {});
  const filled = [];
  if (!isObject(config) || provenance?.corrupt) return { config: next, filled };
  const entries = provenance?.entries ?? {};
  const skipSet = new Set(skip);
  const add = (keyPath, value) => {
    if (getAt(next, keyPath).exists) return;
    if (skipSet.has(keyPath)) return;
    if (hasTrackedBelow(entries, keyPath)) return;
    setAt(next, keyPath, structuredClone(value));
    filled.push(keyPath);
  };
  add('armed', true);
  add('endpoints', {});
  add('audit.enabled', false);
  add('scopes', emptyScopeData());
  add('extensions', { items: [] });
  add('packs', { schema: PACK_CONFIG_SCHEMA, items: [] });
  const policyAbsent = !getAt(next, 'policy').exists;
  const policyTracked = Object.keys(entries).some((keyPath) => keyPath.startsWith('policy.'));
  if (!(policyAbsent && policyTracked)) {
    for (const [keyPath, value] of Object.entries(POLICY_DEFAULTS)) add(keyPath, value);
  }
  return { config: next, filled };
}

export function changedManagedPaths(current, candidate) {
  const changed = [];
  for (const keyPath of MANAGED_PATHS) {
    const before = getAt(current, keyPath);
    const after = getAt(candidate, keyPath);
    if (before.exists !== after.exists) { changed.push(keyPath); continue; }
    if (before.exists && valueDigest(before.value) !== valueDigest(after.value)) changed.push(keyPath);
  }
  return changed;
}

/** Compact effective snapshot used to keep the runtime protection baseline. */
export function protectionBaseline(snapshot) {
  if (!snapshot) return null;
  const gate = (snapshot.gate && snapshot.gate.summary) || {};
  return {
    gate: {
      summary: {
        profile: gate.profile,
        enforce: gate.enforce,
        dryRun: gate.dryRun,
        onDeny: gate.onDeny,
        mode: gate.mode,
        allowPrivate: gate.allowPrivate,
        hardDeny: gate.hardDeny ?? [],
        alwaysAllow: gate.alwaysAllow ?? [],
        allowHosts: gate.allowHosts ?? [],
        allowSuffixes: gate.allowSuffixes ?? [],
        allowCidrs: gate.allowCidrs ?? [],
        denyHosts: gate.denyHosts ?? [],
        maxAgeDays: gate.maxAgeDays,
        authorized: gate.authorized ?? [],
      },
    },
    audit: { config: { enabled: snapshot.audit?.config?.enabled } },
    endpoints: { config: snapshot.endpoints?.config ?? null },
    policyPack: { limits: snapshot.policyPack?.limits ?? null },
    scopes: { levels: snapshot.scopes?.levels ?? {} },
  };
}

/** Record changed managed fields; filled defaults are always auto-managed. */
export function nextProvenance(current, candidate, provenance, { source, filled = [], explicit = [] } = {}) {
  const entries = { ...(provenance?.entries ?? {}) };
  const filledSet = new Set(filled);
  for (const keyPath of new Set([...changedManagedPaths(current, candidate), ...filled, ...explicit])) {
    const value = getAt(candidate, keyPath);
    const fieldSource = filledSet.has(keyPath) ? 'auto' : source;
    entries[keyPath] = value.exists
      ? { source: fieldSource, exists: true, digest: valueDigest(value.value) }
      : { source: fieldSource, exists: false };
  }
  return { schema: PROVENANCE_SCHEMA, entries };
}

/** Change one managed field's ownership without touching the config value. */
export function setProvenanceSource(config, provenance, keyPath, source) {
  if (!isManagedPath(keyPath) || !SOURCES.includes(source)) return null;
  const entries = { ...(provenance?.entries ?? {}) };
  const current = getAt(config, keyPath);
  entries[keyPath] = current.exists
    ? { source, exists: true, digest: valueDigest(current.value) }
    : { source, exists: false };
  return { schema: PROVENANCE_SCHEMA, entries };
}

function keySet(list) {
  return new Set(Array.isArray(list) ? list.map((item) => String(item)) : []);
}

function listAdded(beforeList, afterList) {
  const before = keySet(beforeList);
  return [...keySet(afterList)].filter((item) => !before.has(item));
}

function listRemoved(beforeList, afterList) {
  const after = keySet(afterList);
  return [...keySet(beforeList)].filter((item) => !after.has(item));
}

const LIMIT_COUNTS = Object.freeze([
  'requestsPerMinute',
  'maxConcurrentRequests',
  'maxTargetCallsPerWindow',
  'maxBytes',
  'maxConcurrentRuns',
  'maxCostUsdPerWindow',
]);

function compareLimits(before, after, scopePath, violations) {
  const left = isObject(before) ? before : {};
  const right = isObject(after) ? after : {};
  for (const key of LIMIT_COUNTS) {
    const old = left[key];
    const next = right[key];
    if (old !== null && old !== undefined && Number.isFinite(Number(old))) {
      if (next === null || next === undefined || !Number.isFinite(Number(next)) || Number(next) > Number(old)) {
        violations.push({ code: 'limit-weakened', path: `${scopePath}.${key}`, before: old, after: next, message: `limit ${key} is removed or raised` });
      }
    }
  }
  const oldWindow = left.windowSeconds === undefined || left.windowSeconds === null ? 60 : Number(left.windowSeconds);
  const nextWindow = right.windowSeconds === undefined || right.windowSeconds === null ? 60 : Number(right.windowSeconds);
  if (Number.isFinite(oldWindow) && Number.isFinite(nextWindow) && nextWindow < oldWindow) {
    violations.push({ code: 'limit-weakened', path: `${scopePath}.windowSeconds`, before: oldWindow, after: nextWindow, message: 'limit window is shorter' });
  }
  const oldDeny = left.denyMode ?? 'reject';
  const nextDeny = right.denyMode ?? 'reject';
  if (oldDeny !== 'queue' && nextDeny === 'queue') {
    violations.push({ code: 'limit-weakened', path: `${scopePath}.denyMode`, before: oldDeny, after: nextDeny, message: 'denyMode is relaxed to queue' });
  }
}

const SCOPE_LEVEL_ORDER = ['instance', 'workspace', 'agent', 'session'];

function inheritedLimitsFor(packLimits, scopeLevels, level) {
  const out = {};
  const merge = (limits) => {
    if (!isObject(limits)) return;
    for (const key of LIMIT_COUNTS) {
      const value = Number(limits[key]);
      if (limits[key] === null || limits[key] === undefined || !Number.isFinite(value)) continue;
      if (out[key] === undefined || value < out[key]) out[key] = value;
    }
    const window = Number(limits.windowSeconds);
    if (limits.windowSeconds !== null && limits.windowSeconds !== undefined && Number.isFinite(window)) {
      if (out.windowSeconds === undefined || window > out.windowSeconds) out.windowSeconds = window;
    }
    if (limits.denyMode === 'reject') out.denyMode = 'reject';
    else if (out.denyMode === undefined && limits.denyMode === 'queue') out.denyMode = 'queue';
  };
  merge(packLimits);
  for (const upper of SCOPE_LEVEL_ORDER.slice(0, SCOPE_LEVEL_ORDER.indexOf(level))) {
    const rows = isObject(scopeLevels) ? scopeLevels[upper] : null;
    for (const patch of Object.values(isObject(rows) ? rows : {})) merge(isObject(patch) ? patch.limits : null);
  }
  if (out.windowSeconds === undefined) out.windowSeconds = 60;
  if (out.denyMode === undefined) out.denyMode = 'reject';
  return out;
}

function effectiveLimitsFor(inherited, ownLimits) {
  const out = { ...inherited };
  if (!isObject(ownLimits)) return out;
  for (const key of LIMIT_COUNTS) {
    if (!Object.hasOwn(ownLimits, key) || ownLimits[key] === undefined) continue;
    if (ownLimits[key] === null) { out[key] = null; continue; }
    const value = Number(ownLimits[key]);
    if (Number.isFinite(value)) out[key] = value;
  }
  if (Object.hasOwn(ownLimits, 'windowSeconds') && ownLimits.windowSeconds === null) out.windowSeconds = 60;
  const window = Number(ownLimits.windowSeconds);
  if (ownLimits.windowSeconds !== null && ownLimits.windowSeconds !== undefined && Number.isFinite(window)) out.windowSeconds = window;
  if (ownLimits.denyMode === 'reject' || ownLimits.denyMode === 'queue') out.denyMode = ownLimits.denyMode;
  return out;
}

/**
 * Compare independently resolved effective snapshots. Only protection-relevant
 * surfaces are compared; policy/preset/arm changes do not weaken the gate.
 */
export function protectionViolations(before, after, { systemAuto = false } = {}) {
  const violations = [];
  const gateBefore = (before && before.gate && before.gate.summary) || {};
  const gateAfter = (after && after.gate && after.gate.summary) || {};
  const push = (code, keyPath, oldValue, nextValue, message) => {
    violations.push({ code, path: keyPath, before: oldValue, after: nextValue, message });
  };
  if (gateBefore.enforce === true && gateAfter.enforce === false) push('gate-weakened', 'gate.enforce', true, false, 'gate enforcement disabled');
  if (gateBefore.dryRun !== true && gateAfter.dryRun === true) push('gate-weakened', 'gate.dryRun', false, true, 'gate moved to dry-run');
  if (gateBefore.onDeny === 'block' && gateAfter.onDeny !== 'block') push('gate-weakened', 'gate.onDeny', 'block', gateAfter.onDeny, 'onDeny no longer blocks');
  if (gateBefore.profile === 'lab' && gateAfter.profile === 'authorized') push('gate-weakened', 'gate.profile', 'lab', 'authorized', 'gate profile widened');
  if (gateBefore.mode === 'enforce' && gateAfter.mode !== 'enforce') push('gate-weakened', 'gate.targets.mode', 'enforce', gateAfter.mode, 'target mode relaxed');
  if (gateBefore.allowPrivate === false && gateAfter.allowPrivate === true) push('gate-weakened', 'gate.targets.allowPrivate', false, true, 'private targets now auto-allowed');
  for (const item of listRemoved(gateBefore.hardDeny, gateAfter.hardDeny)) push('gate-weakened', 'gate.categories.hardDeny', item, null, `hardDeny category removed: ${item}`);
  for (const item of listAdded(gateBefore.alwaysAllow, gateAfter.alwaysAllow)) push('gate-weakened', 'gate.categories.alwaysAllow', null, item, `alwaysAllow category added: ${item}`);
  for (const [key, label] of [['allowHosts', 'gate.targets.allowHosts'], ['allowCidrs', 'gate.targets.allowCidrs'], ['allowSuffixes', 'gate.targets.allowSuffixes']]) {
    for (const item of listAdded(gateBefore[key], gateAfter[key])) push('gate-weakened', label, null, item, `allow entry added: ${item}`);
  }
  for (const item of listRemoved(gateBefore.denyHosts, gateAfter.denyHosts)) push('gate-weakened', 'gate.targets.denyHosts', item, null, `denyHosts entry removed: ${item}`);
  if (Number.isFinite(Number(gateBefore.maxAgeDays)) && Number.isFinite(Number(gateAfter.maxAgeDays)) && Number(gateAfter.maxAgeDays) > Number(gateBefore.maxAgeDays)) {
    push('gate-weakened', 'gate.authorization.maxAgeDays', gateBefore.maxAgeDays, gateAfter.maxAgeDays, 'authorization maxAgeDays increased');
  }
  for (const item of listAdded(gateBefore.authorized, gateAfter.authorized)) {
    push('gate-weakened', 'gate.authorization.authorized', null, item, `authorized scope entry added: ${item}`);
  }
  if (before?.audit?.config?.enabled === true && after?.audit?.config?.enabled === false) {
    push('audit-weakened', 'audit.enabled', true, false, 'audit disabled');
  }
  if (systemAuto && before?.arm?.armed === true && after?.arm?.armed === false) {
    push('arm-weakened', 'armed', true, false, 'global arm disabled');
  }
  const endpointsBefore = before?.endpoints?.config ?? {};
  const endpointsAfter = after?.endpoints?.config ?? {};
  if (endpointsBefore.enabled === false && endpointsAfter.enabled !== false) {
    push('endpoints-weakened', 'endpoints.enabled', false, true, 'endpoint matching enabled on more hosts');
  }
  for (const [key, label] of [['hosts', 'endpoints.hosts'], ['suffixes', 'endpoints.suffixes']]) {
    for (const item of listAdded(endpointsBefore[key], endpointsAfter[key])) push('endpoints-weakened', label, null, item, `reachable endpoint entry added: ${item}`);
  }
  for (const item of listRemoved(endpointsBefore.skipHosts, endpointsAfter.skipHosts)) push('endpoints-weakened', 'endpoints.skipHosts', item, null, `skipped endpoint host removed: ${item}`);
  compareLimits(before?.policyPack?.limits, after?.policyPack?.limits, 'policyPack.limits', violations);
  const beforeScopes = before?.scopes?.levels && isObject(before.scopes.levels) ? before.scopes.levels : {};
  const afterScopes = after?.scopes?.levels && isObject(after.scopes.levels) ? after.scopes.levels : {};
  for (const level of Object.keys(beforeScopes)) {
    const beforeRows = isObject(beforeScopes[level]) ? beforeScopes[level] : {};
    const afterRows = isObject(afterScopes[level]) ? afterScopes[level] : {};
    for (const id of Object.keys(beforeRows)) {
      const scopePath = `scopes.levels.${level}.${id}`;
      if (!Object.hasOwn(afterRows, id)) {
        violations.push({ code: 'scope-removed', path: scopePath, before: 'present', after: 'absent', message: 'a scope was removed and may reveal a permissive parent' });
        continue;
      }
      const beforePatch = isObject(beforeRows[id]) ? beforeRows[id] : {};
      const afterPatch = isObject(afterRows[id]) ? afterRows[id] : {};
      if (beforePatch.armed !== false && afterPatch.armed === false) {
        push('scope-armed-weakened', `${scopePath}.armed`, beforePatch.armed ?? null, false, 'scope armed disabled');
      }
      if ((beforePatch.policy?.preset ?? null) !== (afterPatch.policy?.preset ?? null)) {
        push('scope-policy-changed', `${scopePath}.policy.preset`, beforePatch.policy?.preset ?? null, afterPatch.policy?.preset ?? null, 'scope preset changed');
      }
      const beforeInherited = inheritedLimitsFor(before?.policyPack?.limits, beforeScopes, level);
      const afterInherited = inheritedLimitsFor(after?.policyPack?.limits, afterScopes, level);
      const effectiveBefore = effectiveLimitsFor(beforeInherited, beforePatch.limits);
      const effectiveAfter = effectiveLimitsFor(afterInherited, afterPatch.limits);
      compareLimits(effectiveBefore, effectiveAfter, `${scopePath}.limits`, violations);
    }
  }
  for (const level of Object.keys(afterScopes)) {
    const beforeRows = isObject(beforeScopes[level]) ? beforeScopes[level] : {};
    const afterRows = isObject(afterScopes[level]) ? afterScopes[level] : {};
    for (const id of Object.keys(afterRows)) {
      if (Object.hasOwn(beforeRows, id)) continue;
      const scopePath = `scopes.levels.${level}.${id}`;
      const afterPatch = isObject(afterRows[id]) ? afterRows[id] : {};
      if (afterPatch.armed === false) {
        push('scope-armed-weakened', `${scopePath}.armed`, null, false, 'new scope disables arming');
      }
      if (afterPatch.policy?.preset) {
        push('scope-policy-changed', `${scopePath}.policy.preset`, null, afterPatch.policy.preset, 'new scope changes policy preset');
      }
      if (!isObject(afterPatch.limits)) continue;
      const inherited = inheritedLimitsFor(before?.policyPack?.limits, beforeScopes, level);
      compareLimits(inherited, effectiveLimitsFor(inherited, afterPatch.limits), `${scopePath}.limits`, violations);
    }
  }
  return violations;
}

const EFFECTIVE_GUARDS = Object.freeze([
  ['armed', (snapshot) => snapshot?.arm?.armed],
  ['endpoints', (snapshot) => snapshot?.endpoints?.config],
  ['policy.strategy', (snapshot) => snapshot?.policy?.strategy],
  ['policy.goal', (snapshot) => snapshot?.policy?.goal],
  ['policy.seed', (snapshot) => snapshot?.policy?.seed],
  ['policy.ticketMode', (snapshot) => snapshot?.policy?.ticketMode],
  ['policy.preset', (snapshot) => snapshot?.policy?.preset],
  ['policyPack', (snapshot) => snapshot?.policyPack ? `${snapshot.policyPack.id}@${snapshot.policyPack.version}:${snapshot.policyPack.source}` : null],
  ['audit.enabled', (snapshot) => snapshot?.audit?.config?.enabled],
  ['gate.profile', (snapshot) => snapshot?.gate?.summary?.profile],
  ['gate.enforce', (snapshot) => snapshot?.gate?.summary?.enforce],
  ['gate.dryRun', (snapshot) => snapshot?.gate?.summary?.dryRun],
  ['gate.onDeny', (snapshot) => snapshot?.gate?.summary?.onDeny],
  ['gate.preset', (snapshot) => snapshot?.gate?.summary?.preset],
  ['gate.presetPinned', (snapshot) => snapshot?.gate?.summary?.presetPinned],
  ['gate.targets.allowPrivate', (snapshot) => snapshot?.gate?.summary?.allowPrivate],
  ['gate.targets.mode', (snapshot) => snapshot?.gate?.summary?.mode],
  ['gate.targets.allowHosts', (snapshot) => snapshot?.gate?.summary?.allowHosts],
  ['gate.targets.allowSuffixes', (snapshot) => snapshot?.gate?.summary?.allowSuffixes],
  ['gate.targets.allowCidrs', (snapshot) => snapshot?.gate?.summary?.allowCidrs],
  ['gate.targets.denyHosts', (snapshot) => snapshot?.gate?.summary?.denyHosts],
  ['gate.categories.hardDeny', (snapshot) => snapshot?.gate?.summary?.hardDeny],
  ['gate.categories.alwaysAllow', (snapshot) => snapshot?.gate?.summary?.alwaysAllow],
  ['gate.authorization.maxAgeDays', (snapshot) => snapshot?.gate?.summary?.maxAgeDays],
]);

export function changedUserPaths(changedPaths, provenance) {
  return (changedPaths ?? []).filter((keyPath) => provenance?.entries?.[keyPath]?.source === 'user');
}

const AUTO_POLICY_KEYS = Object.freeze(['strategy', 'goal', 'seed', 'ticketMode']);

function policyPatchOf(intent) {
  if (!isObject(intent)) return {};
  if (isObject(intent.patch)) return intent.patch;
  if (isObject(intent.policy)) return intent.policy;
  return intent;
}

function addAllUnder(set, prefix) {
  for (const keyPath of MANAGED_PATHS) {
    if (keyPath === prefix || keyPath.startsWith(`${prefix}.`)) set.add(keyPath);
  }
}

function addGatePatchPaths(set, patch) {
  if (!isObject(patch)) return;
  for (const keyPath of MANAGED_PATHS) {
    if (!keyPath.startsWith('gate.')) continue;
    if (getAt(patch, keyPath.slice('gate.'.length)).exists) set.add(keyPath);
  }
}

/**
 * Managed paths explicitly present in a user intent. Used for provenance
 * (same-value selection still grants user ownership) and for the narrow
 * direct-edit exemption granted to recognized panel auto-save kinds.
 */
export function intentManagedPaths(kind, intent = {}) {
  const paths = new Set();
  if (kind === 'policy') {
    for (const key of Object.keys(policyPatchOf(intent))) paths.add(`policy.${key}`);
  } else if (kind === 'preset-select') {
    paths.add('policy.preset');
  } else if (kind === 'arm') {
    paths.add('armed');
  } else if (kind === 'policyPack') {
    paths.add('policyPack');
  } else if (kind === 'scope') {
    paths.add('scopes');
  } else if (kind === 'gate') {
    const patch = isObject(intent.gate) ? intent.gate : isObject(intent.patch) ? intent.patch : null;
    if (patch === null) addAllUnder(paths, 'gate');
    else addGatePatchPaths(paths, patch);
  } else if (kind === 'policy-apply') {
    const changes = isObject(intent.changes) ? intent.changes : intent;
    if (Object.hasOwn(changes, 'policy')) {
      if (changes.policy === null) addAllUnder(paths, 'policy');
      else for (const key of Object.keys(isObject(changes.policy) ? changes.policy : {})) paths.add(`policy.${key}`);
    }
    if (Object.hasOwn(changes, 'gate')) {
      if (changes.gate === null) addAllUnder(paths, 'gate');
      else addGatePatchPaths(paths, changes.gate);
    }
    if (Object.hasOwn(changes, 'policyPack')) paths.add('policyPack');
    if (Object.hasOwn(changes, 'armed')) paths.add('armed');
    if (Object.hasOwn(changes, 'scopes')) paths.add('scopes');
  } else if (kind === 'limit-proposals') {
    paths.add('scopes');
  }
  return [...paths].filter(isManagedPath);
}

/** Direct paths a recognized automatic panel edit may intentionally change. */
export function directManagedPaths(kind, intent = {}) {
  if (kind === 'policy') {
    return Object.keys(policyPatchOf(intent)).filter((key) => AUTO_POLICY_KEYS.includes(key)).map((key) => `policy.${key}`);
  }
  if (kind === 'preset-select') return ['policy.preset'];
  if (kind === 'arm') return ['armed'];
  if (kind === 'scope') return ['scopes'];
  if (kind === 'policyPack') return ['policyPack'];
  if (kind === 'limit-proposals') return ['scopes'];
  return [];
}

/**
 * Automatic writes must not indirectly change effective values of user-owned
 * fields. Directly requested panel changes are allowed through
 * allowDirectPaths; system-managed writes never pass it.
 */
export function userSettingViolations(before, after, provenance, changedPaths = [], { directPaths = [] } = {}) {
  const violations = [];
  const direct = new Set(directPaths);
  for (const keyPath of changedUserPaths(changedPaths, provenance)) {
    if (direct.has(keyPath)) continue;
    violations.push({ code: 'user-setting-changed', path: keyPath, message: `user-owned field would be changed: ${keyPath}` });
  }
  for (const [keyPath, getter] of EFFECTIVE_GUARDS) {
    const entry = provenance?.entries?.[keyPath];
    if (!entry || entry.source !== 'user' || entry.exists === false) continue;
    if (direct.has(keyPath)) continue;
    let oldValue;
    let nextValue;
    try { oldValue = getter(before); nextValue = getter(after); } catch { continue; }
    if (stableStringify(oldValue) !== stableStringify(nextValue)) {
      violations.push({ code: 'user-setting-changed', path: keyPath, before: oldValue, after: nextValue, message: `effective user setting would change: ${keyPath}` });
    }
  }
  return violations;
}

export function isSystemAuto(origin, auto, kind) {
  return auto === true && (origin !== 'panel' || kind === 'defaults' || kind === 'policy-pack-maintain');
}
