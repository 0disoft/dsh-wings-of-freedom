/** Atomic, version-checked changes to wings.config.json v3 policy state. */
import { appendConfigAudit, configHashOf, readWingsConfig, writeWingsConfig, WINGS_CONFIG_VERSION } from './config-schema.js';
import { resolveEffectiveConfig } from './config.js';
import { createScopeStore } from './scopes.js';
import { restorePolicyLock, snapshotPolicyLock, writePolicyLock } from './policy-lock.js';
import { planPolicy } from './policy-plan.js';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function mergeObject(base, patch) {
  if (!isObject(patch)) return structuredClone(patch);
  const out = structuredClone(isObject(base) ? base : {});
  for (const [key, value] of Object.entries(patch)) {
    out[key] = isObject(value) && isObject(out[key]) ? mergeObject(out[key], value) : structuredClone(value);
  }
  return out;
}

export class PolicyApplyError extends Error {
  constructor(message, code = 'POLICY_APPLY', status = 400) {
    super(message);
    this.name = 'PolicyApplyError';
    this.code = code;
    this.status = status;
  }
}

function changesOf(input) {
  if (!isObject(input)) throw new PolicyApplyError('policy apply body must be an object');
  const out = {};
  const scopes = [];
  if (Array.isArray(input.scopes)) scopes.push(...input.scopes);
  if (isObject(input.scope)) scopes.push(input.scope);
  if (input.level !== undefined || input.id !== undefined) {
    scopes.push({ level: input.level, id: input.id, patch: input.patch, action: input.action });
  }
  if (scopes.length) out.scopes = scopes;
  for (const key of ['policy', 'gate', 'policyPack', 'armed']) {
    if (Object.hasOwn(input, key)) out[key] = input[key];
  }
  if (isObject(input.changes)) {
    for (const key of ['policy', 'gate', 'policyPack', 'armed']) {
      if (Object.hasOwn(input.changes, key) && !Object.hasOwn(out, key)) out[key] = input.changes[key];
    }
    if (Array.isArray(input.changes.scopes) && !out.scopes) out.scopes = input.changes.scopes;
  }
  if (!Object.keys(out).length) throw new PolicyApplyError('no policy changes were provided');
  if (out.scopes) {
    for (const change of out.scopes) {
      if (!isObject(change) || typeof change.level !== 'string' || typeof change.id !== 'string' || !change.id.trim()) {
        throw new PolicyApplyError('each scope change requires level and id');
      }
      const clear = change.action === 'clear' || change.patch === null;
      if (!clear && !isObject(change.patch)) throw new PolicyApplyError('scope change requires a patch object or action: clear');
    }
  }
  for (const key of ['policy', 'gate']) {
    if (out[key] !== null && out[key] !== undefined && !isObject(out[key])) throw new PolicyApplyError(`${key} must be an object or null`);
  }
  if (out.armed !== undefined && typeof out.armed !== 'boolean') throw new PolicyApplyError('armed must be a boolean');
  if (out.policyPack !== null && out.policyPack !== undefined && typeof out.policyPack !== 'string' && !isObject(out.policyPack)) {
    throw new PolicyApplyError('policyPack must be an object, string, or null');
  }
  return out;
}

/** Build a candidate v3 config document in memory without writing it. */
export function buildPolicyCandidate(previous, changes) {
  if (!isObject(previous)) throw new PolicyApplyError('wings.config.json is missing; run `dsh-wings migrate` first', 'CONFIG_MISSING', 409);
  if (previous.schemaVersion !== WINGS_CONFIG_VERSION) throw new PolicyApplyError(`wings.config.json schemaVersion must be ${WINGS_CONFIG_VERSION}`, 'CONFIG_INVALID');
  const previousRevision = Number.isInteger(previous.revision) ? previous.revision : 0;
  const previousHash = configHashOf(previous);
  const patch = changesOf(changes);
  const candidate = structuredClone(previous);
  if (patch.scopes) {
    const store = createScopeStore({ data: candidate.scopes });
    for (const change of patch.scopes) {
      if (change.action === 'clear' || change.patch === null) store.clear(change.level, change.id);
      else store.set(change.level, change.id, change.patch);
    }
    candidate.scopes = { ...(isObject(candidate.scopes) ? candidate.scopes : {}), ...store.serialize() };
  }
  for (const key of ['policy', 'gate', 'policyPack', 'armed']) {
    if (!Object.hasOwn(patch, key)) continue;
    if (patch[key] === null && key !== 'armed') delete candidate[key];
    else if (key === 'policy' || key === 'gate') candidate[key] = mergeObject(candidate[key], patch[key]);
    else candidate[key] = structuredClone(patch[key]);
  }
  candidate.revision = previousRevision + 1;
  candidate.previousHash = previousHash;
  candidate.updatedAt = new Date().toISOString();
  return { candidate, patch, previousRevision, previousHash };
}

/**
 * Apply scope/policy/gate/pack changes atomically. Concurrency guards are
 * optional (`expectedRevision` / `expectedConfigHash`). On validation or lock
 * failure the previous document is restored before throwing.
 */
export async function applyPolicyChange({
  root,
  env = process.env,
  changes,
  expectedRevision,
  expectedConfigHash,
  updateLock = false,
} = {}) {
  if (!root) throw new PolicyApplyError('data root is required');
  const found = readWingsConfig(root);
  if (found.error) throw new PolicyApplyError(found.error, 'CONFIG_INVALID');
  const previous = found.config;
  if (!previous) throw new PolicyApplyError('wings.config.json is missing; run `dsh-wings migrate` first', 'CONFIG_MISSING', 409);
  if (previous.schemaVersion !== WINGS_CONFIG_VERSION) throw new PolicyApplyError(`wings.config.json schemaVersion must be ${WINGS_CONFIG_VERSION}`, 'CONFIG_INVALID');
  const previousRevision = Number.isInteger(previous.revision) ? previous.revision : 0;
  const previousHash = configHashOf(previous);
  if (expectedRevision !== undefined && expectedRevision !== null && Number(expectedRevision) !== previousRevision) {
    throw new PolicyApplyError(`config revision conflict (expected ${expectedRevision}, current ${previousRevision})`, 'CONFIG_CONFLICT', 409);
  }
  if (expectedConfigHash !== undefined && expectedConfigHash !== null && String(expectedConfigHash) !== previousHash) {
    throw new PolicyApplyError('config hash conflict', 'CONFIG_CONFLICT', 409);
  }
  const { candidate, patch } = buildPolicyCandidate(previous, changes);
  const before = resolveEffectiveConfig({ root, env });
  const beforeWarnings = new Set(before.warnings ?? []);
  const previousLock = snapshotPolicyLock(root);
  try {
    writeWingsConfig(root, candidate, { expectedRevision: previousRevision, expectedConfigHash: previousHash });
  } catch (error) {
    if (error?.code === 'CONFIG_CONFLICT' || error?.code === 'CONFIG_LOCKED' || error?.code === 'CONFIG_MISSING') {
      throw new PolicyApplyError(error.message, error.code === 'CONFIG_MISSING' ? 'CONFIG_MISSING' : 'CONFIG_CONFLICT', 409);
    }
    throw error;
  }
  const restore = () => {
    const rollbackErrors = [];
    try {
      writeWingsConfig(root, previous, { expectedRevision: candidate.revision, expectedConfigHash: configHashOf(candidate) });
    } catch (error) { rollbackErrors.push(`config: ${error?.message ?? error}`); }
    if (updateLock) {
      try { restorePolicyLock(previousLock); } catch (error) { rollbackErrors.push(`policy lock: ${error?.message ?? error}`); }
    }
    return rollbackErrors;
  };
  try {
    const after = resolveEffectiveConfig({ root, env });
    const lockWarnings = new Set(after.policyLock?.warnings ?? []);
    const newWarnings = (after.warnings ?? []).filter((warning) => !beforeWarnings.has(warning) && !lockWarnings.has(warning));
    if (newWarnings.length) throw new PolicyApplyError(`invalid policy configuration: ${newWarnings.join('; ')}`, 'CONFIG_INVALID');
    const lock = after.policyLock;
    if (lock?.present && lock.ok === false && !updateLock) {
      throw new PolicyApplyError('policy lock mismatch; update the lock (updateLock/--update-lock) or restore the pack', 'POLICY_LOCK', 409);
    }
    if (updateLock) writePolicyLock(root, after);
    const effective = resolveEffectiveConfig({ root, env });
    appendConfigAudit(root, {
      event: 'policy-apply',
      configRevision: effective.configRevision ?? candidate.revision,
      configHash: effective.configHash ?? configHashOf(candidate),
      previousConfigHash: previousHash,
      changes: Object.keys(patch),
    });
    const plan = planPolicy({ root, env, context: isObject(changes?.context) ? changes.context : {} });
    return {
      ok: true,
      file: found.file,
      before: { revision: previousRevision, hash: previousHash },
      after: { revision: effective.configRevision ?? candidate.revision, hash: effective.configHash ?? configHashOf(candidate) },
      warnings: effective.warnings ?? [],
      policyLock: effective.policyLock ?? null,
      plan,
      previous,
      previousLock,
    };
  } catch (error) {
    const rollbackErrors = restore();
    if (rollbackErrors.length) {
      try { error.rollbackErrors = rollbackErrors; } catch { /* keep original */ }
      try { error.message = `${error?.message ?? error} (rollback incomplete: ${rollbackErrors.join('; ')})`; } catch { /* keep original */ }
    }
    throw error;
  }
}
