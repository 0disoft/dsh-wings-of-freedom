/** Context-aware policy planning used by CLI, panel routes, and config preview. */
import { resolveEffectiveConfig } from './config.js';
import { auditScopeId, createScopeStore } from './scopes.js';
import { verifyPolicyLock } from './policy-lock.js';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function normalizePolicyContext(input = {}) {
  const source = isObject(input) ? input : {};
  const context = {};
  for (const key of ['instance', 'workspace', 'agent', 'session']) {
    const value = source[key];
    if (value !== undefined && value !== null && String(value).trim()) context[key] = String(value).trim();
  }
  return context;
}

/** Parse `workspace:ws-1,agent:team-*` or `workspace=ws-1` scope selectors. */
export function parseScopeSelector(value) {
  const out = {};
  const items = Array.isArray(value) ? value : String(value ?? '').split(',');
  for (const item of items) {
    const text = String(item ?? '').trim();
    if (!text) continue;
    const index = text.search(/[:=]/);
    if (index < 0) throw new Error(`invalid scope selector: ${text} (use level:id)`);
    const level = text.slice(0, index).trim();
    const id = text.slice(index + 1).trim();
    if (!['instance', 'workspace', 'agent', 'session'].includes(level) || !id) {
      throw new Error(`invalid scope selector: ${text}`);
    }
    out[level] = id;
  }
  return out;
}

export function planPolicy({ root, env = process.env, context = {}, snapshot = null, scopeStore = null } = {}) {
  const effective = snapshot ?? resolveEffectiveConfig({ root, env, defaultRoot: root === undefined });
  const normalized = normalizePolicyContext(context);
  const instance = normalized.instance ?? scopeStore?.instance ?? 'default';
  const store = scopeStore ?? createScopeStore({
    instance,
    data: effective.scopes ?? { levels: { instance: {}, workspace: {}, agent: {}, session: {} } },
  });
  const baseArmed = effective.arm?.armed !== false;
  const resolved = store.resolve({ ...normalized, instance }, {
    armed: baseArmed,
    policy: effective.policy,
    limits: effective.policyPack?.limits ?? {},
    ...(effective.arm?.legacyPreset !== undefined ? { legacyPreset: effective.arm.legacyPreset } : {}),
  });
  const pack = effective.policyPack ?? { id: 'builtin', version: 1, source: 'builtin' };
  const applied = [{
    source: 'config',
    configVersion: effective.configVersion ?? null,
    revision: effective.configRevision ?? 0,
    hash: effective.configHash ?? null,
    fields: ['armed', 'gate', 'policy', 'endpoints', 'audit'],
  }];
  if (pack.id !== 'builtin') {
    applied.push({
      source: 'policyPack',
      id: pack.id,
      version: pack.version ?? null,
      sourceDetail: pack.source ?? null,
      file: pack.file ?? null,
      policyOverrides: { ...(pack.policyOverrides ?? pack.composition?.policyOverrides ?? {}) },
    });
  }
  for (const entry of resolved.applied ?? []) {
    applied.push({
      source: 'scope',
      level: entry.level,
      id: entry.id,
      pattern: entry.pattern === true,
      matchedId: resolved.context?.[entry.level] ?? entry.id,
      auditId: auditScopeId(entry.level, resolved.context?.[entry.level] ?? entry.id),
      patch: entry.patch ?? null,
    });
  }
  const lock = verifyPolicyLock(root ?? effective.root?.path ?? null, effective);
  const warnings = [...new Set([...(effective.warnings ?? []), ...(lock.warnings ?? [])])];
  return {
    ok: warnings.length === 0,
    context: {
      instance,
      workspace: resolved.context?.workspace ?? null,
      agent: resolved.context?.agent ?? null,
      session: resolved.context?.session ?? null,
    },
    config: {
      root: effective.root?.path ?? root ?? null,
      configVersion: effective.configVersion ?? null,
      configFile: effective.configFile ?? null,
      revision: effective.configRevision ?? 0,
      hash: effective.configHash ?? null,
      previousHash: effective.previousConfigHash ?? null,
    },
    armed: resolved.armed,
    policy: resolved.policy,
    limits: resolved.limits,
    policyPack: {
      id: pack.id ?? 'builtin',
      version: pack.version ?? null,
      schema: pack.schema ?? null,
      source: pack.source ?? null,
      file: pack.file ?? null,
      lock,
    },
    policyLock: lock,
    gate: effective.gate?.summary ?? null,
    applied,
    warnings,
  };
}
