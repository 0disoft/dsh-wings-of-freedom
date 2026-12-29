/** Read-only usage, budget, and SLO forecasting over durable event history. */
import fs from 'node:fs';
import { eventLogRelPath } from './paths.js';
import { readStateTextSync, reverseIndexedStateLines, stateBackendInfo, statePath } from './state/core.js';

export const FORECAST_SCHEMA = 'wings-forecast/v1';
export const SLO_SCHEMA = 'wings-slo/v1';
export const USAGE_SUMMARY_SCHEMA = 'wings-usage-summary/v1';
export const DEFAULT_FORECAST_WINDOW_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_SLO = Object.freeze({
  availability: 0.99,
  errorRate: 0.01,
  limitedRate: 0.05,
  refusalRate: 0.25,
  p95ElapsedMs: 30000,
});

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const toNumber = (value, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};
const round = (value, digits = 9) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
};

export function forecastEventLogPath(instance = 'default') {
  return eventLogRelPath(instance);
}

function eventTimeMs(event) {
  const value = Date.parse(String(event?.at ?? event?.ts ?? ''));
  return Number.isFinite(value) ? value : null;
}

function parseUsageEventLine(line, startAt) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let parsed;
  try { parsed = JSON.parse(trimmed); } catch { return null; }
  if (!isObject(parsed) || typeof parsed.type !== 'string') return null;
  if (startAt !== null) {
    const at = eventTimeMs(parsed);
    if (at !== null && at < startAt) return null;
  }
  return parsed;
}

/** Read the newest matching events from the tail instead of parsing the whole durable log. */
function loadUsageTailSync(root, instance, { limit, startAt }) {
  const file = statePath(root, forecastEventLogPath(instance));
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    if (size <= 0) return [];
    const collected = [];
    const chunkSize = 64 * 1024;
    let end = size;
    const fragments = [];
    while (end > 0 && collected.length < limit) {
      const start = Math.max(0, end - chunkSize);
      const chunk = Buffer.allocUnsafe(end - start);
      let read = 0;
      while (read < chunk.length) {
        const count = fs.readSync(fd, chunk, read, chunk.length - read, start + read);
        if (count <= 0) break;
        read += count;
      }
      if (read === 0) break;
      let right = read;
      while (right > 0 && collected.length < limit) {
        const newline = chunk.lastIndexOf(0x0a, right - 1);
        if (newline < 0 && start > 0) {
          // Keep split UTF-8 bytes until the beginning of the row is known.
          fragments.push(chunk.subarray(0, right));
          break;
        }
        let line;
        if (fragments.length) {
          fragments.push(chunk.subarray(newline + 1, right));
          line = Buffer.concat(fragments.reverse()).toString('utf8');
          fragments.length = 0;
        } else {
          line = chunk.toString('utf8', newline + 1, right);
        }
        const parsed = parseUsageEventLine(line, startAt);
        if (parsed) collected.push(parsed);
        right = newline;
      }
      end = start;
    }
    collected.reverse();
    return collected;
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
    throw error;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* best effort */ } }
  }
}

/** Load durable events for one instance, or use a supplied event-bus snapshot. */
export function loadUsageEvents({ root = null, instance = 'default', events = null, limit = 5000, windowMs = null, now = Date.now() } = {}) {
  let list = [];
  if (Array.isArray(events)) {
    list = events.filter(isObject);
  } else if (root) {
    const startAt = Number.isFinite(Number(windowMs)) && Number(windowMs) > 0 ? now - Number(windowMs) : null;
    const numericLimit = Number(limit);
    const tailLimit = Number.isFinite(numericLimit) && numericLimit > 0 ? Math.trunc(numericLimit) : 0;
    if (tailLimit >= 1 && stateBackendInfo(root).backend !== 'sqlite') {
      list = loadUsageTailSync(root, instance, { limit: tailLimit, startAt });
    } else {
      const log = forecastEventLogPath(instance);
      if (tailLimit >= 1) {
        let indexed = false;
        for (const line of reverseIndexedStateLines(root, log)) {
          indexed = true;
          const parsed = parseUsageEventLine(line, startAt);
          if (parsed) list.push(parsed);
          if (list.length === tailLimit) break;
        }
        if (indexed) return list.reverse();
      }
      // Imported SQLite blobs and unlimited reads still use the complete log.
      const text = readStateTextSync(root, log) ?? '';
      for (const line of text.split(/\r?\n/)) {
        const parsed = parseUsageEventLine(line, startAt);
        if (parsed) list.push(parsed);
      }
    }
  }
  if (Number.isFinite(Number(limit)) && Number(limit) > 0 && list.length > Number(limit)) {
    list = list.slice(-Math.trunc(Number(limit)));
  }
  return list;
}

function usageOf(event, rates) {
  const raw = isObject(event?.data?.usage) ? event.data.usage : null;
  if (!raw) return null;
  const input = toNumber(raw.input);
  const cached = Math.min(input, toNumber(raw.cached));
  const output = toNumber(raw.output);
  const total = toNumber(raw.total, input + output);
  let cost = null;
  let estimated = raw.estimated === true;
  if (raw.cost !== null && raw.cost !== undefined && Number.isFinite(Number(raw.cost)) && Number(raw.cost) >= 0) {
    cost = Number(raw.cost);
  } else if (rates && ['input', 'cached', 'output'].every((key) => Number.isFinite(Number(rates[key])) && Number(rates[key]) >= 0)) {
    cost = ((input - cached) * Number(rates.input) + cached * Number(rates.cached) + output * Number(rates.output)) / 1e6;
    estimated = true;
  }
  return { input, cached, output, total, cost, estimated };
}

function isFailed(event) {
  const data = isObject(event?.data) ? event.data : {};
  const status = data.status;
  if (data.error) return true;
  if (status === 'TRANSPORT' || status === 0) return true;
  return Number.isFinite(Number(status)) && Number(status) >= 500;
}

function bucketSeries(items, { startAt, endAt, buckets }) {
  const count = Math.max(1, Math.min(240, Math.trunc(Number(buckets) || 24)));
  const span = Math.max(1, endAt - startAt);
  const size = Math.max(1, Math.floor(span / count));
  const series = Array.from({ length: count }, (_, index) => ({
    bucketStart: new Date(startAt + index * size).toISOString(),
    requests: 0,
    tokens: { input: 0, cached: 0, output: 0, total: 0 },
    costUsd: 0,
  }));
  for (const item of items) {
    const at = item.atMs;
    if (at === null) continue;
    const index = Math.max(0, Math.min(count - 1, Math.floor((at - startAt) / size)));
    const bucket = series[index];
    bucket.requests += 1;
    bucket.tokens.input += item.tokens.input;
    bucket.tokens.cached += item.tokens.cached;
    bucket.tokens.output += item.tokens.output;
    bucket.tokens.total += item.tokens.total;
    bucket.costUsd = round(bucket.costUsd + item.costUsd);
  }
  return series;
}

function sortedPercentile(sorted, p) {
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

/** Aggregate response.completed events into request/token/cost/SLO inputs. */
export function summarizeUsage({ events = [], rates = null, windowMs = null, now = Date.now(), buckets = 24, filter = null } = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const window = Number.isFinite(Number(windowMs)) && Number(windowMs) > 0 ? Number(windowMs) : null;
  const startAt = window ? nowMs - window : null;
  const rawEvents = Array.isArray(events) ? events : [];
  const completed = [];
  for (const event of rawEvents) {
    if (!isObject(event) || event.type !== 'response.completed') continue;
    const atMs = eventTimeMs(event);
    if (startAt !== null && (atMs === null || atMs < startAt || atMs > nowMs)) continue;
    if (typeof filter === 'function' && !filter(event)) continue;
    const usage = usageOf(event, rates);
    completed.push({ event, atMs, usage });
  }
  const tokens = { input: 0, cached: 0, output: 0, total: 0 };
  let costUsd = 0;
  let costEstimated = false;
  let requestsWithUsage = 0;
  let requestsWithCost = 0;
  let errors = 0;
  let limited = 0;
  let refused = 0;
  let transformed = 0;
  const bytes = { request: 0, response: 0, total: 0 };
  const elapsed = [];
  const scopes = new Map();
  const models = new Map();
  const protocols = new Map();
  const statuses = {};
  const items = [];
  for (const { event, atMs, usage } of completed) {
    const data = isObject(event.data) ? event.data : {};
    const failed = isFailed(event);
    const status = data.status === undefined || data.status === null ? 'unknown' : String(data.status);
    statuses[status] = (statuses[status] ?? 0) + 1;
    if (failed) errors += 1;
    if (data.limited === true) limited += 1;
    if (data.refused === true) refused += 1;
    if (data.changed === true) transformed += 1;
    const itemTokens = usage ? { input: usage.input, cached: usage.cached, output: usage.output, total: usage.total } : { input: 0, cached: 0, output: 0, total: 0 };
    const itemCost = usage?.cost ?? 0;
    if (usage) {
      requestsWithUsage += 1;
      tokens.input += itemTokens.input;
      tokens.cached += itemTokens.cached;
      tokens.output += itemTokens.output;
      tokens.total += itemTokens.total;
    }
    if (usage?.cost !== null && usage?.cost !== undefined) {
      requestsWithCost += 1;
      costUsd += itemCost;
      if (usage.estimated) costEstimated = true;
    }
    if (isObject(data.bytes)) {
      bytes.request += toNumber(data.bytes.request);
      bytes.response += toNumber(data.bytes.response);
      bytes.total += toNumber(data.bytes.total, toNumber(data.bytes.request) + toNumber(data.bytes.response));
    }
    const elapsedMs = Number(data.elapsedMs);
    if (Number.isFinite(elapsedMs) && elapsedMs >= 0) elapsed.push(elapsedMs);
    const scopeKey = event.scope ?? data.scope ?? 'host';
    const scope = scopes.get(scopeKey) ?? {
      scope: scopeKey,
      scopeLevel: event.scopeLevel ?? data.scopeLevel ?? null,
      context: isObject(event.context) ? { ...event.context } : (isObject(data.context) ? { ...data.context } : null),
      requests: 0, errors: 0, limited: 0, refused: 0, transformed: 0,
      tokens: { input: 0, cached: 0, output: 0, total: 0 },
      costUsd: 0, costEstimated: false, requestsWithCost: 0,
      elapsedMs: 0, lastAt: null,
    };
    scope.requests += 1;
    if (failed) scope.errors += 1;
    if (data.limited === true) scope.limited += 1;
    if (data.refused === true) scope.refused += 1;
    if (data.changed === true) scope.transformed += 1;
    scope.tokens.input += itemTokens.input;
    scope.tokens.cached += itemTokens.cached;
    scope.tokens.output += itemTokens.output;
    scope.tokens.total += itemTokens.total;
    scope.costUsd = round(scope.costUsd + itemCost);
    if (usage?.cost !== null && usage?.cost !== undefined) { scope.requestsWithCost += 1; if (usage.estimated) scope.costEstimated = true; }
    if (Number.isFinite(elapsedMs) && elapsedMs >= 0) scope.elapsedMs += elapsedMs;
    const atIso = event.at ?? null;
    if (atIso && (!scope.lastAt || atIso > scope.lastAt)) scope.lastAt = atIso;
    scopes.set(scopeKey, scope);
    if (data.model) {
      const key = String(data.model);
      const entry = models.get(key) ?? { model: key, requests: 0, tokens: { input: 0, cached: 0, output: 0, total: 0 }, costUsd: 0 };
      entry.requests += 1;
      entry.tokens.input += itemTokens.input;
      entry.tokens.cached += itemTokens.cached;
      entry.tokens.output += itemTokens.output;
      entry.tokens.total += itemTokens.total;
      entry.costUsd = round(entry.costUsd + itemCost);
      models.set(key, entry);
    }
    if (data.protocol) {
      const key = String(data.protocol);
      const entry = protocols.get(key) ?? { protocol: key, requests: 0, errors: 0 };
      entry.requests += 1;
      if (failed) entry.errors += 1;
      protocols.set(key, entry);
    }
    items.push({ atMs, tokens: itemTokens, costUsd: itemCost });
  }
  const endAt = nowMs;
  const seriesStart = startAt ?? (items.length ? Math.min(...items.map((item) => item.atMs ?? endAt)) : endAt - 3600000);
  const series = bucketSeries(items, { startAt: seriesStart, endAt, buckets });
  const byScope = [...scopes.values()].map((entry) => ({
    ...entry,
    tokens: { ...entry.tokens },
    avgCostUsd: entry.requests ? round(entry.costUsd / entry.requests) : 0,
    elapsedAvgMs: entry.requests ? round(entry.elapsedMs / entry.requests) : 0,
  })).sort((left, right) => right.costUsd - left.costUsd || right.requests - left.requests || left.scope.localeCompare(right.scope));
  const requestCount = completed.length;
  const elapsedTotal = elapsed.reduce((sum, value) => sum + value, 0);
  elapsed.sort((a, b) => a - b);
  const summary = {
    schema: USAGE_SUMMARY_SCHEMA,
    generatedAt: new Date(nowMs).toISOString(),
    windowMs: window,
    windowStart: startAt === null ? null : new Date(startAt).toISOString(),
    windowEnd: new Date(endAt).toISOString(),
    requests: requestCount,
    errors,
    limited,
    refused,
    transformed,
    statuses,
    requestsWithUsage,
    requestsWithCost,
    tokens,
    costUsd: round(costUsd),
    costEstimated,
    avgTokens: requestCount ? round(tokens.total / requestCount) : 0,
    avgCostUsd: requestCount ? round(costUsd / requestCount) : 0,
    bytes,
    elapsedMs: { count: elapsed.length, total: elapsedTotal, avg: elapsed.length ? round(elapsedTotal / elapsed.length) : 0, p50: sortedPercentile(elapsed, 50), p95: sortedPercentile(elapsed, 95), p99: sortedPercentile(elapsed, 99) },
    byScope,
    byModel: [...models.values()].sort((left, right) => right.requests - left.requests).map((entry) => ({ ...entry, tokens: { ...entry.tokens } })),
    byProtocol: [...protocols.values()].sort((left, right) => right.requests - left.requests),
    series,
  };
  for (const entry of summary.byScope) delete entry.elapsedMs;
  return summary;
}

/** @param {{summary?: Partial<ReturnType<typeof summarizeUsage>>, targets?: Partial<Record<keyof typeof DEFAULT_SLO, number>> | null}} [options] */
export function buildSlo({ summary, targets = null } = {}) {
  const input = isObject(targets) ? targets : {};
  const target = {};
  for (const key of ['availability', 'errorRate', 'limitedRate', 'refusalRate', 'p95ElapsedMs']) {
    const value = input[key];
    target[key] = value === undefined || value === null || !Number.isFinite(Number(value)) || Number(value) < 0 ? DEFAULT_SLO[key] : Number(value);
  }
  const requests = toNumber(summary?.requests);
  const metric = (count) => (requests > 0 ? count / requests : null);
  const actual = {
    availability: requests > 0 ? 1 - toNumber(summary?.errors) / requests : null,
    errorRate: metric(toNumber(summary?.errors)),
    limitedRate: metric(toNumber(summary?.limited)),
    refusalRate: metric(toNumber(summary?.refused)),
    p95ElapsedMs: summary?.elapsedMs?.p95 ?? null,
  };
  const objectives = [];
  const check = (id, comparator) => {
    const value = actual[id];
    const limit = target[id];
    const ok = value === null || value === undefined ? null : comparator(value, limit);
    objectives.push({ id, target: limit, actual: value, ok });
  };
  check('availability', (value, limit) => value >= limit);
  check('errorRate', (value, limit) => value <= limit);
  check('limitedRate', (value, limit) => value <= limit);
  check('refusalRate', (value, limit) => value <= limit);
  check('p95ElapsedMs', (value, limit) => value <= limit);
  let status = 'no-data';
  if (requests > 0) status = objectives.some((objective) => objective.ok === false) ? 'breach' : 'ok';
  return { schema: SLO_SCHEMA, status, requests, targets: target, actual, objectives };
}

function indexBudget(index, key, budget) {
  const group = index.get(key);
  if (group) group.push(budget);
  else index.set(key, [budget]);
}

function addBudgetUsage(budget, at, usage) {
  if (at < budget.windowStartMs) return;
  budget.matchedCount++;
  if (!usage) return;
  budget.tokens += usage.total;
  if (usage.cost !== null) {
    budget.costAvailable = true;
    budget.costUsd += usage.cost;
    if (usage.estimated) budget.costEstimated = true;
  }
}

/** Forecast budget burn, utilization, and exhaustion for explicit budget rules. */
export function forecastBudgets({ events = [], budgets = [], rates = null, now = Date.now(), windowMs = null, warnRatio = 0.8, criticalRatio = 0.95 } = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const defaultWindowMs = Number.isFinite(Number(windowMs)) && Number(windowMs) > 0 ? Number(windowMs) : DEFAULT_FORECAST_WINDOW_MS;
  const rules = [];
  const globalRules = [];
  const byScope = new Map();
  const byLevel = new Map();
  for (const rule of Array.isArray(budgets) ? budgets : []) {
    if (!isObject(rule) || !Number.isFinite(Number(rule.limitUsd))) continue;
    const limitUsd = Math.max(0, Number(rule.limitUsd));
    const windowSeconds = Number.isFinite(Number(rule.windowSeconds)) && Number(rule.windowSeconds) >= 1 ? Number(rule.windowSeconds) : defaultWindowMs / 1000;
    const effectiveWindowMs = windowSeconds * 1000;
    const resetMs = rule.resetsAt ? Date.parse(rule.resetsAt) : NaN;
    const hasReset = Number.isFinite(resetMs) && resetMs > nowMs;
    const windowEndMs = hasReset ? resetMs : nowMs;
    const windowStartMs = windowEndMs - effectiveWindowMs;
    const nextResetMs = hasReset ? resetMs : nowMs + effectiveWindowMs;
    const scope = String(rule.scope ?? '').trim();
    const budget = {
      rule, scope, limitUsd, windowSeconds, effectiveWindowMs, hasReset, windowStartMs, nextResetMs,
      matchedCount: 0, costUsd: 0, tokens: 0, costEstimated: false, costAvailable: false,
    };
    rules.push(budget);
    if (!scope) {
      globalRules.push(budget);
      continue;
    }
    indexBudget(byScope, scope, budget);
    const level = rule.scopeLevel;
    const id = rule.scopeId ?? rule.matchedId;
    if (level && id != null) {
      if (!byLevel.has(level)) byLevel.set(level, new Map());
      indexBudget(byLevel.get(level), String(id), budget);
    }
  }
  if (!rules.length) return [];

  for (const event of Array.isArray(events) ? events : []) {
    if (!isObject(event) || event.type !== 'response.completed') continue;
    const at = eventTimeMs(event);
    if (at === null || at > nowMs) continue;
    const usage = usageOf(event, rates);
    for (const budget of globalRules) addBudgetUsage(budget, at, usage);
    const direct = byScope.get(event.scope);
    if (direct) for (const budget of direct) addBudgetUsage(budget, at, usage);
    if (!isObject(event.context)) continue;
    for (const [level, groups] of byLevel) {
      const matches = groups.get(String(event.context[level] ?? ''));
      if (!matches) continue;
      for (const budget of matches) {
        // A direct scope match already charged this rule for the event.
        if (budget.scope !== event.scope) addBudgetUsage(budget, at, usage);
      }
    }
  }

  const out = [];
  for (const budget of rules) {
    const { rule, limitUsd, windowSeconds, effectiveWindowMs, hasReset, windowStartMs, nextResetMs,
      matchedCount, costUsd, tokens, costEstimated } = budget;
    let costAvailable = budget.costAvailable;
    const hasOverride = Number.isFinite(Number(rule.usedUsd));
    const usedUsd = hasOverride ? Math.max(0, Number(rule.usedUsd)) : costUsd;
    if (hasOverride) costAvailable = true;
    const remainingUsd = Math.max(0, limitUsd - usedUsd);
    const utilization = limitUsd > 0 ? usedUsd / limitUsd : (usedUsd > 0 ? 1 : 0);
    const exhausted = usedUsd >= limitUsd;
    const elapsedMs = hasReset ? Math.max(1, nowMs - windowStartMs) : Math.max(1, effectiveWindowMs);
    const burnRateUsdPerHour = round(usedUsd / (elapsedMs / 3600000));
    const projectedWindowCostUsd = round(burnRateUsdPerHour * (effectiveWindowMs / 3600000));
    let projectedExhaustAt = null;
    if (!exhausted && costAvailable && burnRateUsdPerHour > 0) {
      projectedExhaustAt = new Date(nowMs + (remainingUsd / burnRateUsdPerHour) * 3600000).toISOString();
    }
    let risk = 'ok';
    if (!costAvailable && !hasOverride) risk = 'unknown';
    else if (exhausted || utilization >= criticalRatio) risk = 'critical';
    else if (utilization >= warnRatio) risk = 'warn';
    out.push({
      scope: rule.scope ?? '',
      scopeLevel: rule.scopeLevel ?? null,
      limitUsd: round(limitUsd, 6),
      windowSeconds,
      usedUsd: round(usedUsd, 6),
      remainingUsd: round(remainingUsd, 6),
      utilization: round(utilization, 4),
      exhausted,
      risk,
      costData: costAvailable ? (costEstimated ? 'estimated' : 'reported') : 'missing',
      burnRateUsdPerHour,
      projectedWindowCostUsd,
      projectedExhaustAt,
      resetsAt: new Date(nextResetMs).toISOString(),
      matchedRequests: matchedCount,
      tokens,
    });
  }
  return out.sort((left, right) => right.utilization - left.utilization || right.usedUsd - left.usedUsd);
}

/** Combine usage history, trend, top scopes, budgets, and SLO into one forecast view. */
export function buildForecast({
  events = null,
  root = null,
  instance = 'default',
  rates = null,
  budgets = [],
  windowMs = DEFAULT_FORECAST_WINDOW_MS,
  buckets = 24,
  slo = null,
  now = Date.now(),
  limit = 5000,
  warnRatio = 0.8,
  criticalRatio = 0.95,
  filter = null,
} = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const window = Number.isFinite(Number(windowMs)) && Number(windowMs) > 0 ? Number(windowMs) : DEFAULT_FORECAST_WINDOW_MS;
  const budgetWindowMs = Math.max(window, ...(Array.isArray(budgets) ? budgets : []).map((rule) => {
    const seconds = Number(rule?.windowSeconds);
    return Number.isFinite(seconds) && seconds >= 1 ? seconds * 1000 : 0;
  }));
  const loaded = Array.isArray(events) ? events : loadUsageEvents({ root, instance, events: null, limit, windowMs: budgetWindowMs, now: nowMs });
  const summary = summarizeUsage({ events: loaded, rates, windowMs: window, now: nowMs, buckets, filter });
  const budgetForecasts = forecastBudgets({ events: loaded, budgets, rates, now: nowMs, windowMs: window, warnRatio, criticalRatio });
  const series = summary.series;
  const half = Math.max(1, Math.floor(series.length / 2));
  const recentCost = series.slice(-half).reduce((sum, bucket) => sum + bucket.costUsd, 0);
  const recentSpanMs = Math.max(1, (half * window) / Math.max(1, series.length));
  const burnRateUsdPerHour = round(recentCost / (recentSpanMs / 3600000));
  const projectedWindowCostUsd = round(burnRateUsdPerHour * (window / 3600000));
  return {
    ...summary,
    schema: FORECAST_SCHEMA,
    instance,
    rates: rates ? { input: Number(rates.input), cached: Number(rates.cached), output: Number(rates.output) } : null,
    usage: summary,
    topScopes: summary.byScope.slice(0, 10),
    burnRateUsdPerHour,
    projectedWindowCostUsd,
    budgets: budgetForecasts,
    slo: buildSlo({ summary, targets: slo }),
  };
}
