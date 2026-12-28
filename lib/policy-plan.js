/** Context-aware policy planning used by CLI, panel routes, and config preview. */
import { diffConfigSnapshots, resolveEffectiveConfig } from './config.js';
import { readWingsConfig } from './config-schema.js';
import { buildForecast, loadUsageEvents, summarizeUsage } from './forecast.js';
import { budgetsFromPlan } from './observability.js';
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
    limitScopes: (resolved.limitScopes ?? []).map((rule) => ({
      key: rule.key,
      level: rule.level,
      id: rule.id,
      matchedId: rule.matchedId ?? null,
      pattern: rule.pattern === true,
      limits: { ...(rule.limits ?? {}) },
    })),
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

function contextMatchesEvent(event, context) {
  if (!isObject(context) || !Object.keys(context).length) return true;
  const data = isObject(event?.context) ? event.context : {};
  for (const key of ['instance', 'workspace', 'agent', 'session']) {
    if (context[key] === undefined || context[key] === null) continue;
    const value = data[key];
    if (value !== undefined && value !== null && String(value) !== String(context[key])) return false;
  }
  return true;
}

function policyFieldChanges(current, candidate) {
  const changes = [];
  if (current.armed !== candidate.armed) changes.push({ path: 'armed', before: current.armed, after: candidate.armed });
  const keys = new Set([...Object.keys(current.policy ?? {}), ...Object.keys(candidate.policy ?? {})]);
  for (const key of [...keys].sort()) {
    const before = current.policy?.[key];
    const after = candidate.policy?.[key];
    if (JSON.stringify(before) !== JSON.stringify(after)) changes.push({ path: `policy.${key}`, before: before ?? null, after: after ?? null });
  }
  return changes;
}

function limitScopeChanges(current, candidate) {
  const before = new Map((current.limitScopes ?? []).map((rule) => [rule.key, rule]));
  const after = new Map((candidate.limitScopes ?? []).map((rule) => [rule.key, rule]));
  const keys = new Set([...before.keys(), ...after.keys()]);
  const changes = [];
  for (const key of [...keys].sort()) {
    const left = before.get(key);
    const right = after.get(key);
    const leftLimits = left?.limits ?? {};
    const rightLimits = right?.limits ?? {};
    const fields = new Set([...Object.keys(leftLimits), ...Object.keys(rightLimits)]);
    const changed = [];
    const diff = {};
    for (const field of [...fields].sort()) {
      if (JSON.stringify(leftLimits[field] ?? null) !== JSON.stringify(rightLimits[field] ?? null)) {
        changed.push(field);
        diff[field] = { before: leftLimits[field] ?? null, after: rightLimits[field] ?? null };
      }
    }
    if (!changed.length) continue;
    changes.push({
      scope: key,
      level: right?.level ?? left?.level ?? null,
      id: right?.matchedId ?? right?.id ?? left?.matchedId ?? left?.id ?? null,
      fields: changed,
      before: { ...leftLimits },
      after: { ...rightLimits },
      diff,
    });
  }
  return changes;
}

/**
 * Read-only what-if/shadow simulation of candidate policy/scope/pack changes
 * against durable usage history. It never writes config or mutates state.
 */
export async function simulatePolicy({
  root,
  env = process.env,
  changes = null,
  context = {},
  snapshot = null,
  scopeStore = null,
  windowMs = null,
  now = Date.now(),
  instance = null,
  rates = null,
  history = null,
  limit = 5000,
  buckets = null,
} = {}) {
  const effective = snapshot ?? resolveEffectiveConfig({ root, env, defaultRoot: root === undefined });
  const normalized = normalizePolicyContext(context);
  const instanceId = instance ?? normalized.instance ?? scopeStore?.instance ?? 'default';
  const planContext = normalized.instance === undefined ? { ...normalized, instance: instanceId } : normalized;
  const currentPlan = planPolicy({ root, env, context: planContext, snapshot: effective, scopeStore });
  const hasChanges = isObject(changes) && Object.keys(changes).length > 0;
  let candidateSnapshot = effective;
  if (hasChanges) {
    const found = readWingsConfig(root);
    if (found.error) throw new Error(found.error);
    if (!found.config) throw new Error('wings.config.json is missing; run `dsh-wings migrate` first');
    const { buildPolicyCandidate } = await import('./policy-apply.js');
    const built = buildPolicyCandidate(found.config, changes);
    candidateSnapshot = resolveEffectiveConfig({ root, env, rawConfig: built.candidate });
  }
  const candidatePlan = hasChanges
    ? planPolicy({ root, env, context: planContext, snapshot: candidateSnapshot, scopeStore })
    : currentPlan;
  const configChanges = hasChanges
    ? diffConfigSnapshots(effective, candidateSnapshot).filter((entry) => /^(armed|policy|gate|policyPack|scopes)(\.|$)/.test(entry.path))
    : [];
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const effectiveRates = rates ?? candidateSnapshot.rates ?? effective.rates ?? null;
  const window = Number.isFinite(Number(windowMs)) && Number(windowMs) > 0
    ? Number(windowMs)
    : (candidateSnapshot.observability?.forecast?.windowSeconds ?? effective.observability?.forecast?.windowSeconds ?? 86400) * 1000;
  const events = Array.isArray(history)
    ? history
    : loadUsageEvents({ root, instance: instanceId, limit, windowMs: window, now: nowMs });
  const contextPresent = Object.keys(normalized).length > 0;
  const matchedEvents = contextPresent ? events.filter((event) => contextMatchesEvent(event, normalized)) : events;
  const summary = summarizeUsage({ events, rates: effectiveRates, windowMs: window, now: nowMs, buckets: buckets ?? candidateSnapshot.observability?.forecast?.buckets ?? 24 });
  const matchedSummary = contextPresent
    ? summarizeUsage({ events: matchedEvents, rates: effectiveRates, windowMs: window, now: nowMs, buckets: buckets ?? candidateSnapshot.observability?.forecast?.buckets ?? 24 })
    : summary;
  const candidateBudgets = budgetsFromPlan(candidatePlan);
  const forecast = buildForecast({
    events,
    rates: effectiveRates,
    budgets: candidateBudgets,
    windowMs: window,
    buckets: buckets ?? candidateSnapshot.observability?.forecast?.buckets ?? 24,
    slo: candidateSnapshot.observability?.slo ?? effective.observability?.slo ?? null,
    now: nowMs,
    limit,
    warnRatio: candidateSnapshot.observability?.forecast?.warnRatio ?? 0.8,
    criticalRatio: candidateSnapshot.observability?.forecast?.criticalRatio ?? 0.95,
  });
  const policyChanges = policyFieldChanges(currentPlan, candidatePlan);
  const limitChanges = limitScopeChanges(currentPlan, candidatePlan);
  const affected = policyChanges.length > 0 || limitChanges.length > 0;
  const impact = {
    windowMs: window,
    contextPresent,
    requests: matchedSummary.requests,
    allRequests: summary.requests,
    tokens: matchedSummary.tokens,
    costUsd: matchedSummary.costUsd,
    costEstimated: matchedSummary.costEstimated,
    policyChanged: policyChanges.length > 0,
    armedChanged: currentPlan.armed !== candidatePlan.armed,
    limitChanged: limitChanges.length > 0,
    affectedRequests: affected ? matchedSummary.requests : 0,
    policyChanges,
    limitChanges,
    forecasts: {
      projectedWindowCostUsd: forecast.projectedWindowCostUsd,
      burnRateUsdPerHour: forecast.burnRateUsdPerHour,
      budgets: forecast.budgets,
    },
  };
  return {
    schema: 'wings-policy-sim/v1',
    ok: candidatePlan.ok,
    mode: 'what-if',
    shadow: true,
    readOnly: true,
    at: new Date(nowMs).toISOString(),
    context: candidatePlan.context,
    changes: changes ?? {},
    current: currentPlan,
    candidate: candidatePlan,
    configChanges,
    impact,
    forecast,
    warnings: candidatePlan.warnings ?? [],
  };
}
