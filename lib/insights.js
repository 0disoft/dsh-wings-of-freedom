/** Stage 4 read-only insights plus safe strengthening limit proposals. */
import { createHash } from 'node:crypto';
import { configHashOf, readWingsConfig } from './config-schema.js';
import { applySettingsIntent, settingsStatus } from './settings-apply.js';

export const INSIGHTS_SCHEMA = 'wings-insights/v1';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const finite = (value) => Number.isFinite(Number(value));
const round2 = (value) => Math.round(Number(value) * 100) / 100;

function scopeKeyOf(entry) {
  const level = entry?.level ?? null;
  const id = entry?.id ?? entry?.matchedId ?? null;
  return level && id !== null && id !== undefined ? `${level}:${id}` : String(entry?.auditId ?? entry?.id ?? 'scope');
}

function trackedFor(entry, trackedByKey) {
  return trackedByKey.get(entry?.auditId) ?? trackedByKey.get(entry?.id) ?? trackedByKey.get(scopeKeyOf(entry)) ?? null;
}

function usageRatios(usage) {
  const out = {};
  const push = (field, used, limit) => {
    if (!finite(limit) || Number(limit) <= 0 || !finite(used)) return;
    out[field] = { used: Number(used), limit: Number(limit), ratio: Number(used) / Number(limit) };
  };
  if (isObject(usage?.requests) && finite(usage.requests.remaining)) push('requestsPerMinute', Number(usage.requests.limit) - Number(usage.requests.remaining), usage.requests.limit);
  if (isObject(usage?.concurrent)) push('maxConcurrentRequests', usage.concurrent.active, usage.concurrent.limit);
  if (isObject(usage?.runs)) push('maxConcurrentRuns', usage.runs.active, usage.runs.limit);
  if (isObject(usage?.targetCalls)) push('maxTargetCallsPerWindow', usage.targetCalls.used, usage.targetCalls.limit);
  if (isObject(usage?.bytes)) push('maxBytes', usage.bytes.used, usage.bytes.limit);
  if (isObject(usage?.cost)) push('maxCostUsdPerWindow', usage.cost.used, usage.cost.limit);
  return out;
}

function relaxValue(field, limit) {
  if (field === 'maxCostUsdPerWindow') return round2(limit + Math.max(0.01, limit * 0.5));
  return Math.max(limit + 1, Math.ceil(limit * 1.5));
}

function strengthenValue(field, observed) {
  if (field === 'maxCostUsdPerWindow') return Math.max(0.01, round2(observed * 1.5));
  return Math.max(1, Math.ceil(observed * 1.25));
}

/**
 * Derive limit proposals from observed usage. Adding a missing complementary
 * limit is protection-strengthening and auto-applicable; raising an existing
 * limit is a relaxation and always requires explicit confirmation.
 */
export function deriveLimitProposals(limitsView = null, observability = null) {
  const proposals = [];
  if (!isObject(limitsView)) return proposals;
  const trackedByKey = new Map((Array.isArray(limitsView.tracked) ? limitsView.tracked : []).filter(isObject).map((row) => [row.key, row]));
  const add = (proposal) => {
    if (!proposals.some((item) => item.id === proposal.id)) proposals.push(proposal);
  };
  for (const entry of Array.isArray(limitsView.configured) ? limitsView.configured : []) {
    if (!isObject(entry) || entry.pattern === true) continue;
    const level = entry.level;
    const id = entry.id;
    if (!level || id === undefined || id === null || id === '') continue;
    const limits = isObject(entry.limits) ? entry.limits : {};
    const effectiveLimits = isObject(entry.effectiveLimits) ? entry.effectiveLimits : limits;
    const rawLimits = isObject(entry.patchLimits) ? entry.patchLimits : null;
    const usage = isObject(entry.usage) ? entry.usage : {};
    const tracked = trackedFor(entry, trackedByKey);
    const scope = { level, id: String(id) };
    const scopeKey = scopeKeyOf(entry);
    const base = { scope, auditId: entry.auditId ?? null };
    const trackedActive = Number(tracked?.activeRequests);
    const trackedRuns = Number(tracked?.runs);
    const window = isObject(tracked?.window) ? tracked.window : null;
    const windowSeconds = finite(effectiveLimits.windowSeconds) && Number(effectiveLimits.windowSeconds) >= 1
      ? Number(effectiveLimits.windowSeconds)
      : finite(limits.windowSeconds) && Number(limits.windowSeconds) >= 1 ? Number(limits.windowSeconds) : 60;
    const observedWindow = window && finite(window.windowSeconds) && Number(window.windowSeconds) > 0 ? Number(window.windowSeconds) : 60;
    const scale = windowSeconds / observedWindow;
    const missing = (field) => {
      if (rawLimits && Object.hasOwn(rawLimits, field)) return false;
      return effectiveLimits[field] === null || effectiveLimits[field] === undefined;
    };
    if (missing('maxConcurrentRequests') && trackedActive > 0) {
      add({ ...base, id: `${scopeKey}:maxConcurrentRequests:tighten`, field: 'maxConcurrentRequests', current: null, proposed: Math.max(1, Math.ceil(trackedActive * 2)), action: 'tighten', autoApply: true, requiresConfirmation: false, reason: 'observed active concurrency', observed: trackedActive });
    }
    if (missing('maxConcurrentRuns') && trackedRuns > 0) {
      add({ ...base, id: `${scopeKey}:maxConcurrentRuns:tighten`, field: 'maxConcurrentRuns', current: null, proposed: Math.max(1, Math.ceil(trackedRuns * 2)), action: 'tighten', autoApply: true, requiresConfirmation: false, reason: 'observed concurrent runs', observed: trackedRuns });
    }
    if (window && finite(window.calls) && Number(window.calls) > 0) {
      if (missing('maxTargetCallsPerWindow')) {
        add({ ...base, id: `${scopeKey}:maxTargetCallsPerWindow:tighten`, field: 'maxTargetCallsPerWindow', current: null, proposed: strengthenValue('maxTargetCallsPerWindow', Number(window.calls) * scale), action: 'tighten', autoApply: true, requiresConfirmation: false, reason: 'observed target-call window usage', observed: Number(window.calls) });
      }
      if (finite(window.bytes) && Number(window.bytes) > 0 && missing('maxBytes')) {
        add({ ...base, id: `${scopeKey}:maxBytes:tighten`, field: 'maxBytes', current: null, proposed: strengthenValue('maxBytes', Number(window.bytes) * scale), action: 'tighten', autoApply: true, requiresConfirmation: false, reason: 'observed byte window usage', observed: Number(window.bytes) });
      }
      if (finite(window.costUsd) && Number(window.costUsd) > 0 && missing('maxCostUsdPerWindow')) {
        add({ ...base, id: `${scopeKey}:maxCostUsdPerWindow:tighten`, field: 'maxCostUsdPerWindow', current: null, proposed: strengthenValue('maxCostUsdPerWindow', Number(window.costUsd) * scale), action: 'tighten', autoApply: true, requiresConfirmation: false, reason: 'observed cost window usage', observed: Number(window.costUsd) });
      }
    }
    const ratios = usageRatios(usage);
    for (const [field, ratio] of Object.entries(ratios)) {
      if (ratio.ratio <= 0.8 || ratio.limit <= 0) continue;
      const proposed = relaxValue(field, ratio.limit);
      add({ ...base, id: `${scopeKey}:${field}:relax`, field, current: ratio.limit, proposed, action: 'relax', autoApply: false, requiresConfirmation: true, reason: 'limit utilization above 80%', observed: ratio.used, utilization: Math.round(ratio.ratio * 10000) / 10000 });
    }
  }
  return proposals;
}

/** Build alerts from forecast budgets, SLO status, and recent quota denials. */
export function deriveAlerts(observability = null, limitsView = null) {
  const alerts = [];
  const push = (alert) => {
    if (!alerts.some((item) => item.id === alert.id)) alerts.push(alert);
  };
  for (const budget of Array.isArray(observability?.budgets) ? observability.budgets : []) {
    if (!isObject(budget) || !['warn', 'critical'].includes(budget.risk)) continue;
    const scope = budget.scope || 'host';
    push({
      id: `budget:${scope}`,
      level: budget.risk === 'critical' ? 'fail' : 'warn',
      kind: 'budget',
      key: 'forecastSpend',
      value: `${scope} $${budget.usedUsd ?? 0}/${budget.limitUsd ?? 0} (${budget.risk})`,
      scope,
      risk: budget.risk,
      utilization: budget.utilization ?? null,
    });
  }
  const slo = observability?.slo;
  if (isObject(slo) && slo.status === 'breach') {
    push({ id: 'slo:breach', level: 'fail', kind: 'slo', key: 'sloStatus', value: 'breach', status: slo.status });
  }
  const recent = Array.isArray(limitsView?.recent) ? limitsView.recent : [];
  for (const event of recent) {
    if (!isObject(event) || !event.field) continue;
    const scope = event.scopeKey ?? event.scope ?? 'limit';
    const id = `quota:${scope}:${event.field}`;
    push({
      id,
      level: 'warn',
      kind: 'quota',
      key: 'limited',
      value: `${scope} ${event.field} (limit ${event.limit ?? '—'})`,
      scope,
      field: event.field,
      at: event.at ?? null,
    });
  }
  return alerts.sort((left, right) => (left.level === right.level ? left.id.localeCompare(right.id) : left.level === 'fail' ? -1 : 1));
}

export function buildInsights({ plan = null, simulation = null, observability = null, limits = null, generatedAt = new Date().toISOString() } = {}) {
  const limitProposals = deriveLimitProposals(limits, observability);
  const alerts = [
    ...deriveAlerts(observability, limits),
    ...limitProposals.filter((item) => item.action === 'relax' && item.requiresConfirmation).map((item) => ({
      id: `relax:${item.scope.level}:${item.scope.id}:${item.field}`,
      level: 'warn',
      kind: 'relax',
      key: 'advancedSettings',
      target: 'scopes',
      value: `${item.scope.level}:${item.scope.id} ${item.field} ${item.current}→${item.proposed}`,
      scope: item.scope,
      field: item.field,
      proposalId: item.id,
    })),
  ];
  const signature = createHash('sha256').update(JSON.stringify({
    planRevision: plan?.configRevision ?? plan?.revision ?? null,
    forecastAt: observability?.generatedAt ?? null,
    proposals: limitProposals.map((item) => item.id),
    alerts: alerts.map((item) => item.id),
  })).digest('hex').slice(0, 16);
  return {
    schema: INSIGHTS_SCHEMA,
    generatedAt,
    signature,
    plan,
    simulation,
    observability,
    limits,
    limitProposals,
    alerts,
  };
}

function proposalLimits(proposals) {
  const updates = new Map();
  for (const proposal of proposals) {
    if (!proposal || proposal.action !== 'tighten' || proposal.autoApply !== true) continue;
    if (!proposal.scope || !proposal.scope.level || proposal.scope.id === undefined || proposal.scope.id === null || !proposal.field) continue;
    const key = `${proposal.scope.level}:${proposal.scope.id}`;
    const entry = updates.get(key) ?? { level: proposal.scope.level, id: String(proposal.scope.id), limits: {} };
    entry.limits[proposal.field] = proposal.proposed;
    updates.set(key, entry);
  }
  return [...updates.values()];
}

/**
 * Apply only strengthening limit proposals atomically through the settings
 * coordinator. Relaxations are never applied here.
 */
export async function applyStrengtheningProposals({ root, proposals = [], base = null, reload = null, selfWrite = null } = {}) {
  const selected = (Array.isArray(proposals) ? proposals : []).filter((item) => item && item.action === 'tighten' && item.autoApply === true);
  const updates = proposalLimits(selected);
  if (!updates.length) return { applied: [], updated: 0, proposals: [] };
  if (!root) return { applied: [], updated: 0, proposals: selected.map((item) => item.id), error: 'data root is not resolved' };
  try {
    if (settingsStatus(root, { recover: false }).enabled === false) {
      return { applied: [], updated: 0, proposals: selected.map((item) => item.id), skipped: true };
    }
  } catch { /* missing state lets the apply call report the real error */ }
  const found = readWingsConfig(root);
  if (found.error || !found.config) return { applied: [], updated: 0, proposals: selected.map((item) => item.id), error: found.error ?? 'wings.config.json is missing' };
  const revision = Number.isInteger(found.config.revision) ? found.config.revision : 0;
  const hash = configHashOf(found.config);
  if (base && (Number(base.revision) !== revision || String(base.hash) !== hash)) {
    return { applied: [], updated: 0, proposals: selected.map((item) => item.id), error: 'configuration changed while insights were being computed', code: 'CONFIG_CONFLICT' };
  }
  try {
    const result = await applySettingsIntent({
      root,
      kind: 'limit-proposals',
      intent: { updates },
      expectedRevision: revision,
      expectedConfigHash: hash,
      auto: true,
      origin: 'auto',
      recordConflict: false,
      ...(typeof reload === 'function' ? { reload } : {}),
      ...(selfWrite && typeof selfWrite === 'object' ? { selfWrite } : {}),
    });
    return {
      applied: selected.map((item) => item.id),
      updated: selected.length,
      revision: result?.after?.revision ?? null,
      proposals: selected.map((item) => item.id),
    };
  } catch (error) {
    return {
      applied: [],
      updated: 0,
      proposals: selected.map((item) => item.id),
      error: String(error?.message ?? error),
      code: error?.code ?? null,
    };
  }
}
