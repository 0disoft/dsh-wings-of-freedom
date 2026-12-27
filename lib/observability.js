/** Read-only observability views plus Prometheus/JSON/OTLP export helpers. */
import { OBSERVABILITY_DEFAULTS } from './config.js';
import { publishEvent, renderPrometheusMetrics } from './events.js';
import { redactUrlCredentials } from './endpoint.js';
import { buildForecast, DEFAULT_FORECAST_WINDOW_MS } from './forecast.js';

export const OBSERVABILITY_SCHEMA = 'wings-observability/v1';
export const OTLP_EXPORT_SCHEMA = 'wings-observability-otlp/v1';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function finiteNonNegative(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Build budget rules from a runtime limitsView result. */
export function budgetsFromLimitsView(limitsView = null) {
  if (!isObject(limitsView)) return [];
  const budgets = [];
  const seen = new Set();
  const add = (entry, scope, scopeId) => {
    const limits = isObject(entry?.limits) ? entry.limits : null;
    if (!limits || !Number.isFinite(Number(limits.maxCostUsdPerWindow))) return;
    const key = `${scope}|${limits.maxCostUsdPerWindow}|${limits.windowSeconds ?? 60}`;
    if (seen.has(key)) return;
    seen.add(key);
    const usage = isObject(entry?.usage?.cost) ? entry.usage.cost : null;
    budgets.push({
      scope,
      scopeLevel: entry.level ?? null,
      scopeId: scopeId ?? entry.matchedId ?? entry.id ?? null,
      limitUsd: finiteNonNegative(limits.maxCostUsdPerWindow),
      windowSeconds: Number.isFinite(Number(limits.windowSeconds)) && Number(limits.windowSeconds) >= 1 ? Number(limits.windowSeconds) : 60,
      ...(usage && Number.isFinite(Number(usage.used)) ? { usedUsd: Number(usage.used) } : {}),
      ...(usage?.resetsAt ? { resetsAt: usage.resetsAt } : {}),
    });
  };
  for (const entry of Array.isArray(limitsView.resolved?.scopes) ? limitsView.resolved.scopes : []) {
    add(entry, entry.key, entry.matchedId ?? entry.id ?? null);
  }
  for (const entry of Array.isArray(limitsView.configured) ? limitsView.configured : []) {
    add(entry, entry.auditId ?? `${entry.level}:${entry.id}`, entry.id ?? null);
  }
  return budgets;
}

/** Build budget rules from a policy plan's limitScopes (no live usage). */
export function budgetsFromPlan(plan = null) {
  const budgets = [];
  for (const rule of Array.isArray(plan?.limitScopes) ? plan.limitScopes : []) {
    const limits = isObject(rule?.limits) ? rule.limits : {};
    if (!Number.isFinite(Number(limits.maxCostUsdPerWindow))) continue;
    budgets.push({
      scope: rule.key,
      scopeLevel: rule.level ?? null,
      scopeId: rule.matchedId ?? rule.id ?? null,
      limitUsd: finiteNonNegative(limits.maxCostUsdPerWindow),
      windowSeconds: Number.isFinite(Number(limits.windowSeconds)) && Number(limits.windowSeconds) >= 1 ? Number(limits.windowSeconds) : 60,
    });
  }
  return budgets;
}

/** Compose the forecast, budgets, SLO, and safe config metadata. */
export function collectObservability({
  root = null,
  instance = 'default',
  events = null,
  snapshot = null,
  rates = null,
  limitsView = null,
  budgets = null,
  windowMs = null,
  buckets = null,
  now = Date.now(),
  limit = 5000,
  filter = null,
  observability = null,
} = {}) {
  const config = observability ?? snapshot?.observability ?? OBSERVABILITY_DEFAULTS;
  const effectiveRates = rates ?? snapshot?.rates ?? null;
  const window = Number.isFinite(Number(windowMs)) && Number(windowMs) > 0
    ? Number(windowMs)
    : finiteNonNegative(config.forecast?.windowSeconds, OBSERVABILITY_DEFAULTS.forecast.windowSeconds) * 1000;
  const budgetRules = Array.isArray(budgets) ? budgets : budgetsFromLimitsView(limitsView);
  const forecast = buildForecast({
    root,
    instance,
    events,
    rates: effectiveRates,
    budgets: budgetRules,
    windowMs: window || DEFAULT_FORECAST_WINDOW_MS,
    buckets: Number.isFinite(Number(buckets)) ? Number(buckets) : (config.forecast?.buckets ?? OBSERVABILITY_DEFAULTS.forecast.buckets),
    slo: config.slo ?? OBSERVABILITY_DEFAULTS.slo,
    now,
    limit,
    warnRatio: config.forecast?.warnRatio ?? OBSERVABILITY_DEFAULTS.forecast.warnRatio,
    criticalRatio: config.forecast?.criticalRatio ?? OBSERVABILITY_DEFAULTS.forecast.criticalRatio,
    filter,
  });
  const otlp = config.otlp ?? OBSERVABILITY_DEFAULTS.otlp;
  return {
    schema: OBSERVABILITY_SCHEMA,
    generatedAt: new Date(Number.isFinite(Number(now)) ? Number(now) : Date.now()).toISOString(),
    instance,
    windowMs: forecast.windowMs,
    rates: forecast.rates,
    forecast,
    budgets: forecast.budgets,
    topScopes: forecast.topScopes,
    slo: forecast.slo,
    config: {
      slo: { ...(config.slo ?? OBSERVABILITY_DEFAULTS.slo) },
      forecast: { ...(config.forecast ?? OBSERVABILITY_DEFAULTS.forecast) },
      otlp: {
        enabled: otlp?.enabled === true,
        endpoint: otlp?.endpoint ?? null,
        intervalMs: otlp?.intervalMs ?? OBSERVABILITY_DEFAULTS.otlp.intervalMs,
        timeoutMs: otlp?.timeoutMs ?? OBSERVABILITY_DEFAULTS.otlp.timeoutMs,
        serviceName: otlp?.serviceName ?? OBSERVABILITY_DEFAULTS.otlp.serviceName,
        headerNames: Object.keys(isObject(otlp?.headers) ? otlp.headers : {}),
      },
    },
  };
}

function attr(key, value) {
  if (typeof value === 'boolean') return { key, value: { boolValue: value } };
  if (typeof value === 'number' && Number.isFinite(value)) {
    return { key, value: Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value } };
  }
  return { key, value: { stringValue: String(value ?? '') } };
}

function otlpMetric(name, value, { kind = 'gauge', unit = null, nowMs = Date.now(), attributes = null, monotonic = false } = {}) {
  const point = {
    timeUnixNano: String(Math.trunc(nowMs) * 1e6),
    startTimeUnixNano: String(Math.trunc(nowMs) * 1e6),
    ...(attributes ? { attributes } : {}),
    ...(Number.isInteger(value) ? { asInt: String(value) } : { asDouble: Number(value) }),
  };
  if (kind === 'sum') {
    return {
      name,
      ...(unit ? { unit } : {}),
      sum: { dataPoints: [point], aggregationTemporality: 2, isMonotonic: monotonic === true },
    };
  }
  return { name, ...(unit ? { unit } : {}), gauge: { dataPoints: [point] } };
}

/** Render an OTLP/HTTP JSON metrics request from event metrics and forecast data. */
export function buildOtlpPayload({ metrics = null, forecast = null, instance = 'default', serviceName = 'dsh-wings', version = null, now = Date.now() } = {}) {
  const m = isObject(metrics) ? metrics : {};
  const f = isObject(forecast) ? forecast : {};
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const points = [];
  const byName = new Map();
  const requests = isObject(m.requests) ? m.requests : {};
  const add = (name, value, options = {}) => {
    if (!Number.isFinite(Number(value))) return;
    const metric = otlpMetric(name, Number(value), { ...options, nowMs });
    const existing = byName.get(name);
    if (existing) {
      const target = existing.gauge?.dataPoints ?? existing.sum?.dataPoints;
      const incoming = metric.gauge?.dataPoints ?? metric.sum?.dataPoints;
      target.push(...incoming);
      return;
    }
    byName.set(name, metric);
    points.push(metric);
  };
  add('wings.requests.total', requests.total ?? f.requests ?? 0, { kind: 'sum', unit: '1', monotonic: true });
  add('wings.requests.completed', requests.completed ?? f.requests ?? 0, { kind: 'sum', unit: '1', monotonic: true });
  add('wings.requests.failed', requests.failed ?? f.errors ?? 0, { kind: 'sum', unit: '1', monotonic: true });
  add('wings.requests.limited', requests.limited ?? f.limited ?? 0, { kind: 'sum', unit: '1', monotonic: true });
  add('wings.requests.transformed', requests.transformed ?? f.transformed ?? 0, { kind: 'sum', unit: '1', monotonic: true });
  const tokens = isObject(f.tokens) ? f.tokens : {};
  add('wings.tokens.input', tokens.input ?? 0, { kind: 'sum', unit: '1', monotonic: true });
  add('wings.tokens.cached', tokens.cached ?? 0, { kind: 'sum', unit: '1', monotonic: true });
  add('wings.tokens.output', tokens.output ?? 0, { kind: 'sum', unit: '1', monotonic: true });
  add('wings.tokens.total', tokens.total ?? 0, { kind: 'sum', unit: '1', monotonic: true });
  add('wings.cost.usd', f.costUsd ?? (isObject(m.cost) ? m.cost.usd : 0), { kind: 'sum', unit: 'USD', monotonic: true });
  add('wings.cost.projected_usd', f.projectedWindowCostUsd ?? 0, { unit: 'USD' });
  add('wings.cost.burn_rate_usd_per_hour', f.burnRateUsdPerHour ?? 0, { unit: 'USD/h' });
  add('wings.budget.exceeded', isObject(m.budget) ? m.budget.exceeded ?? 0 : 0, { kind: 'sum', unit: '1', monotonic: true });
  if (isObject(f.slo) && isObject(f.slo.actual)) {
    const slo = f.slo.actual;
    if (Number.isFinite(Number(slo.errorRate))) add('wings.slo.error_rate', Number(slo.errorRate), { unit: '1' });
    if (Number.isFinite(Number(slo.limitedRate))) add('wings.slo.limited_rate', Number(slo.limitedRate), { unit: '1' });
    if (Number.isFinite(Number(slo.refusalRate))) add('wings.slo.refusal_rate', Number(slo.refusalRate), { unit: '1' });
    if (Number.isFinite(Number(slo.availability))) add('wings.slo.availability', Number(slo.availability), { unit: '1' });
    if (Number.isFinite(Number(slo.p95ElapsedMs))) add('wings.slo.p95_elapsed_ms', Number(slo.p95ElapsedMs), { unit: 'ms' });
  }
  for (const budget of Array.isArray(f.budgets) ? f.budgets : []) {
    const attrs = [attr('wings.budget.scope', budget.scope || 'host')];
    add('wings.budget.limit_usd', budget.limitUsd, { unit: 'USD', attributes: attrs });
    add('wings.budget.used_usd', budget.usedUsd, { unit: 'USD', attributes: attrs });
    add('wings.budget.remaining_usd', budget.remainingUsd, { unit: 'USD', attributes: attrs });
    add('wings.budget.utilization', budget.utilization, { unit: '1', attributes: attrs });
  }
  for (const scope of (Array.isArray(f.topScopes) ? f.topScopes : []).slice(0, 20)) {
    const attrs = [attr('wings.scope', scope.scope ?? 'host')];
    add('wings.scope.requests', scope.requests ?? 0, { kind: 'sum', unit: '1', monotonic: true, attributes: attrs });
    add('wings.scope.cost_usd', scope.costUsd ?? 0, { kind: 'sum', unit: 'USD', monotonic: true, attributes: attrs });
    add('wings.scope.tokens', scope.tokens?.total ?? 0, { kind: 'sum', unit: '1', monotonic: true, attributes: attrs });
  }
  return {
    resourceMetrics: [{
      resource: {
        attributes: [
          attr('service.name', serviceName),
          attr('wings.instance', instance),
          ...(version ? [attr('service.version', version)] : []),
        ],
      },
      scopeMetrics: [{
        scope: { name: 'dsh-wings', ...(version ? { version } : {}) },
        metrics: points,
      }],
    }],
  };
}

/** Send one OTLP JSON metrics export; failures are returned and optionally recorded as durable events. */
export function createOtlpExporter({
  endpoint = null,
  headers = {},
  timeoutMs = 5000,
  serviceName = 'dsh-wings',
  version = null,
  instance = 'default',
  events = null,
  logger = null,
  fetchImpl = null,
  now = Date.now,
} = {}) {
  const exportNow = async ({ endpoint: endpointOverride = null, metrics = null, forecast = null, headers: headerOverride = null } = {}) => {
    const target = String(endpointOverride ?? endpoint ?? '').trim();
    const at = new Date(typeof now === 'function' ? now() : Date.now()).toISOString();
    if (!target) return { ok: false, skipped: true, error: 'OTLP endpoint is not configured', at };
    const safeEndpoint = redactUrlCredentials(target);
    try {
      const fetcher = fetchImpl ?? (typeof fetch === 'function' ? fetch : null);
      if (!fetcher) throw new Error('fetch is unavailable');
      const payload = buildOtlpPayload({ metrics, forecast, instance, serviceName, version, now: typeof now === 'function' ? now() : Date.now() });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(10, Number(timeoutMs) || 5000));
      timer.unref?.();
      let response;
      let text = '';
      try {
        response = await fetcher(target, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(isObject(headers) ? headers : {}), ...(isObject(headerOverride) ? headerOverride : {}) },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        if (typeof response?.text === 'function') {
          try {
            text = await response.text();
          } catch (error) {
            if (controller.signal.aborted) throw error;
            text = '';
          }
        }
      } finally {
        clearTimeout(timer);
      }
      if (!response?.ok) throw new Error(`OTLP export failed: HTTP ${response?.status ?? 'unknown'}${text ? ` ${String(text).slice(0, 200)}` : ''}`);
      const event = publishEvent(events, 'otlp.exported', { instance, endpoint: safeEndpoint, metrics: payload.resourceMetrics?.[0]?.scopeMetrics?.[0]?.metrics?.length ?? 0, status: response.status ?? 200 }, {});
      return { ok: true, status: response.status ?? 200, endpoint: safeEndpoint, metricCount: payload.resourceMetrics?.[0]?.scopeMetrics?.[0]?.metrics?.length ?? 0, at, eventId: event?.seq ?? null };
    } catch (error) {
      const message = String(error?.message ?? error).slice(0, 500);
      const event = publishEvent(events, 'otlp.export.failed', { instance, endpoint: safeEndpoint, error: message }, {});
      try { logger?.warn?.(`[wings] OTLP export failed: ${message}`); } catch { /* optional */ }
      return { ok: false, endpoint: safeEndpoint, error: message, at, eventId: event?.seq ?? null };
    }
  };
  return { endpoint, timeoutMs, serviceName, exportNow };
}

function promLabel(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

/** Render event metrics plus forecast/budget/SLO gauges as Prometheus text. */
export function renderObservabilityPrometheus({ metrics = null, view = null } = {}) {
  let text = metrics ? renderPrometheusMetrics(metrics) : '';
  if (text && !text.endsWith('\n')) text += '\n';
  const forecast = isObject(view?.forecast) ? view.forecast : null;
  if (!forecast) return text;
  const lines = [];
  const add = (name, value, help, type = 'gauge') => {
    if (!Number.isFinite(Number(value))) return;
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, `${name} ${Number(value)}`);
  };
  add('wings_forecast_requests', forecast.requests, 'Requests observed in the forecast window.', 'gauge');
  add('wings_forecast_tokens_total', forecast.tokens?.total ?? 0, 'Tokens observed in the forecast window.', 'gauge');
  add('wings_forecast_cost_usd', forecast.costUsd, 'Cost observed in the forecast window.', 'gauge');
  add('wings_forecast_burn_rate_usd_per_hour', forecast.burnRateUsdPerHour, 'Recent cost burn rate.', 'gauge');
  add('wings_forecast_projected_window_cost_usd', forecast.projectedWindowCostUsd, 'Projected cost for the forecast window.', 'gauge');
  const budgetMetrics = [
    ['wings_budget_limit_usd', 'limitUsd', 'Configured cost budget in USD.'],
    ['wings_budget_used_usd', 'usedUsd', 'Cost budget used in USD.'],
    ['wings_budget_remaining_usd', 'remainingUsd', 'Remaining cost budget in USD.'],
    ['wings_budget_utilization', 'utilization', 'Cost budget utilization ratio.'],
  ];
  const budgets = Array.isArray(forecast.budgets) ? forecast.budgets : [];
  for (const [name, field, help] of budgetMetrics) {
    const samples = budgets.filter((budget) => Number.isFinite(Number(budget[field])));
    if (!samples.length) continue;
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
    for (const budget of samples) {
      lines.push(`${name}{scope="${promLabel(budget.scope ?? 'host')}"} ${Number(budget[field])}`);
    }
  }
  const actual = forecast.slo?.actual ?? {};
  for (const [key, name, help] of [
    ['availability', 'wings_slo_availability', 'Observed availability ratio.'],
    ['errorRate', 'wings_slo_error_rate', 'Observed error rate.'],
    ['limitedRate', 'wings_slo_limited_rate', 'Observed rate-limited request ratio.'],
    ['refusalRate', 'wings_slo_refusal_rate', 'Observed refusal ratio.'],
    ['p95ElapsedMs', 'wings_slo_p95_elapsed_ms', 'Observed p95 elapsed time in ms.'],
  ]) {
    if (Number.isFinite(Number(actual[key]))) lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${Number(actual[key])}`);
  }
  return text + (lines.length ? `${lines.join('\n')}\n` : '');
}
