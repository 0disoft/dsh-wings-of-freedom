import { bad, ok, readJson, sendJson } from './http.js';
import { resolveEffectiveConfig } from '../config.js';
import { configHashOf, readWingsConfig } from '../config-schema.js';
import { normalizePolicyContext, parseScopeSelector, planPolicy, simulatePolicy } from '../policy-plan.js';
import { applyStrengtheningProposals, buildInsights } from '../insights.js';
import {
  buildOtlpPayload,
  collectObservability,
  createOtlpExporter,
  renderObservabilityPrometheus,
} from '../observability.js';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function contextFromUrl(url) {
  const context = parseScopeSelector(url?.searchParams?.get('scope') ?? '');
  for (const key of ['workspace', 'agent', 'session', 'instance']) {
    const value = url?.searchParams?.get(key);
    if (value !== null && String(value).trim()) context[key] = String(value).trim();
  }
  return normalizePolicyContext(context);
}

function scopeMatches(event, selector) {
  if (!isObject(selector) || !Object.keys(selector).length) return true;
  const context = isObject(event?.context) ? event.context : {};
  for (const key of ['instance', 'workspace', 'agent', 'session']) {
    if (selector[key] === undefined) continue;
    const value = context[key];
    if (value !== undefined && value !== null && String(value) !== String(selector[key])) return false;
  }
  return true;
}

function pickChanges(body) {
  if (!isObject(body)) return null;
  if (body.changes !== undefined) return body.changes;
  const out = {};
  for (const key of ['scopes', 'scope', 'policy', 'gate', 'policyPack', 'level', 'id', 'patch', 'action']) {
    if (!Object.hasOwn(body, key)) continue;
    if (key === 'scope' && !isObject(body[key])) continue;
    out[key] = body[key];
  }
  return Object.keys(out).length ? out : null;
}

function parseWindowMs(value) {
  if (value === undefined || value === null || value === '') return { ok: true, value: null };
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return { ok: false };
  return { ok: true, value: n };
}

/** Policy simulation and observability/OTLP export routes. */
export function observabilityRoutes({ root, transport, instanceId }) {
  const activeInstance = instanceId ?? transport?.instanceId ?? 'default';
  const snapshotOf = () => {
    if (typeof transport?.snapshot === 'function') {
      try { return transport.snapshot(); } catch { /* fall through */ }
    }
    return resolveEffectiveConfig({ root, env: process.env, defaultRoot: root === undefined });
  };
  const resolveView = ({ context = {}, windowMs = null, scope = '' } = {}) => {
    if (typeof transport?.observability === 'function') {
      return transport.observability({ context, windowMs, scope });
    }
    const snapshot = snapshotOf();
    const selector = scope ? parseScopeSelector(scope) : null;
    return collectObservability({
      root: root ?? null,
      instance: activeInstance,
      snapshot,
      windowMs,
      filter: selector ? (event) => scopeMatches(event, selector) : null,
    });
  };
  const runSimulation = async (res, options) => {
    if (!root) { bad(res, 400, 'data root is not resolved', 'ROOT_REQUIRED'); return; }
    try {
      const result = await simulatePolicy({
        root,
        env: process.env,
        changes: options.changes ?? null,
        context: options.context ?? {},
        windowMs: options.windowMs ?? null,
        instance: options.instance ?? activeInstance,
      });
      ok(res, result);
    } catch (error) {
      bad(res, Number(error?.status) || 400, error?.message ?? String(error), error?.code);
    }
  };
  const metricsOf = () => {
    if (typeof transport?.eventBus?.metrics === 'function') return transport.eventBus.metrics();
    if (typeof transport?.metrics === 'function') return transport.metrics();
    return null;
  };
  const exportView = async (res, url, { format: formatOverride = null } = {}) => {
    const format = String(formatOverride ?? url?.searchParams?.get('format') ?? 'json').trim().toLowerCase();
    if (!['json', 'prometheus', 'prom', 'text', 'otlp'].includes(format)) {
      bad(res, 400, 'unsupported export format', 'BAD_REQUEST');
      return;
    }
    const parsed = parseWindowMs(url?.searchParams?.get('windowMs'));
    if (!parsed.ok) { bad(res, 400, 'windowMs must be a positive number', 'BAD_REQUEST'); return; }
    let context = {};
    try { context = contextFromUrl(url); } catch (error) { bad(res, 400, error.message, 'BAD_REQUEST'); return; }
    const scope = url?.searchParams?.get('scope') ?? '';
    const view = resolveView({ context, windowMs: parsed.value, scope });
    if (['prometheus', 'prom', 'text'].includes(format)) {
      const body = renderObservabilityPrometheus({ metrics: metricsOf(), view });
      res.statusCode = 200;
      res.setHeader?.('content-type', 'text/plain; version=0.0.4; charset=utf-8');
      res.setHeader?.('cache-control', 'no-store');
      res.end(body);
      return;
    }
    if (format === 'otlp') {
      const snapshot = snapshotOf();
      const otlp = snapshot?.observability?.otlp ?? {};
      const payload = buildOtlpPayload({
        metrics: metricsOf(),
        forecast: view.forecast,
        instance: activeInstance,
        serviceName: otlp.serviceName ?? 'dsh-wings',
        now: Date.now(),
      });
      res.statusCode = 200;
      res.setHeader?.('content-type', 'application/json; charset=utf-8');
      res.setHeader?.('cache-control', 'no-store');
      res.end(JSON.stringify(payload));
      return;
    }
    ok(res, view);
  };
  const otlpPush = async (res, body) => {
    let result;
    if (typeof transport?.exportOtlp === 'function') {
      result = await transport.exportOtlp({ endpoint: body?.endpoint ?? null, headers: body?.headers ?? null });
    } else {
      const snapshot = snapshotOf();
      const otlp = snapshot?.observability?.otlp ?? {};
      const view = resolveView({});
      const exporter = createOtlpExporter({
        endpoint: body?.endpoint ?? otlp.endpoint ?? null,
        headers: { ...(isObject(otlp.headers) ? otlp.headers : {}), ...(isObject(body?.headers) ? body.headers : {}) },
        timeoutMs: otlp.timeoutMs ?? 5000,
        serviceName: otlp.serviceName ?? 'dsh-wings',
        instance: activeInstance,
        events: transport?.eventBus ?? null,
      });
      result = await exporter.exportNow({ metrics: metricsOf(), forecast: view.forecast });
    }
    ok(res, result);
  };
  const insightContextFromBody = (body) => {
    let context = {};
    try {
      if (typeof body?.scope === 'string') context = parseScopeSelector(body.scope);
    } catch { context = {}; }
    for (const key of ['workspace', 'agent', 'session', 'instance']) {
      if (typeof body?.[key] === 'string') context[key] = body[key];
    }
    if (isObject(body?.context)) context = { ...context, ...body.context };
    return normalizePolicyContext(context);
  };
  const buildInsight = async ({ context, windowMs = null, scope = '' }) => {
    const plan = typeof transport?.planPolicy === 'function'
      ? transport.planPolicy(context)
      : planPolicy({ root, env: process.env, context });
    const simulation = await simulatePolicy({
      root,
      env: process.env,
      changes: null,
      context,
      windowMs,
      instance: activeInstance,
    });
    const observability = resolveView({ context, windowMs, scope });
    const limits = typeof transport?.limitsView === 'function'
      ? transport.limitsView({ ...context, instance: context.instance ?? activeInstance })
      : null;
    return buildInsights({ plan, simulation, observability, limits });
  };
  const reloadCoordinator = () => ({
    ...(typeof transport?.reload === 'function' ? { reload: (options = {}) => transport.reload(options) } : {}),
    ...(typeof transport?.beginSelfWrite === 'function' ? {
      selfWrite: {
        begin: (id, entries) => transport.beginSelfWrite(id, entries),
        end: (id, options) => transport.endSelfWrite(id, options),
      },
    } : {}),
  });
  const handleInsights = async (req, res, url, fromBody = false) => {
    if (!root) { bad(res, 400, 'data root is not resolved', 'ROOT_REQUIRED'); return; }
    let context = {};
    let windowMs = null;
    let scope = '';
    if (fromBody) {
      const body = await readJson(req);
      const parsed = parseWindowMs(body?.windowMs);
      if (!parsed.ok) { bad(res, 400, 'windowMs must be a positive number', 'BAD_REQUEST'); return; }
      windowMs = parsed.value;
      context = insightContextFromBody(body);
      scope = typeof body?.scope === 'string' ? body.scope : '';
    } else {
      const parsed = parseWindowMs(url?.searchParams?.get('windowMs'));
      if (!parsed.ok) { bad(res, 400, 'windowMs must be a positive number', 'BAD_REQUEST'); return; }
      windowMs = parsed.value;
      try { context = contextFromUrl(url); } catch (error) { bad(res, 400, error.message, 'BAD_REQUEST'); return; }
      scope = url?.searchParams?.get('scope') ?? '';
    }
    let base = null;
    const found = readWingsConfig(root);
    if (found.config) base = { revision: Number.isInteger(found.config.revision) ? found.config.revision : 0, hash: configHashOf(found.config) };
    let insights = await buildInsight({ context, windowMs, scope });
    if (!fromBody) { ok(res, insights); return; }
    const autoApplied = await applyStrengtheningProposals({
      root,
      proposals: insights.limitProposals,
      base,
      ...reloadCoordinator(),
    });
    if (autoApplied.updated > 0) {
      insights = await buildInsight({ context, windowMs, scope });
    }
    ok(res, { ...insights, autoApplied });
  };
  return [
    {
      method: 'GET',
      path: '/observability',
      handler: async (req, res, url) => {
        const parsed = parseWindowMs(url.searchParams.get('windowMs'));
        if (!parsed.ok) { bad(res, 400, 'windowMs must be a positive number', 'BAD_REQUEST'); return; }
        let context = {};
        try { context = contextFromUrl(url); } catch (error) { bad(res, 400, error.message, 'BAD_REQUEST'); return; }
        ok(res, resolveView({ context, windowMs: parsed.value, scope: url.searchParams.get('scope') ?? '' }));
      },
    },
    {
      method: 'GET',
      path: '/observability/forecast',
      handler: async (req, res, url) => {
        const parsed = parseWindowMs(url.searchParams.get('windowMs'));
        if (!parsed.ok) { bad(res, 400, 'windowMs must be a positive number', 'BAD_REQUEST'); return; }
        let context = {};
        try { context = contextFromUrl(url); } catch (error) { bad(res, 400, error.message, 'BAD_REQUEST'); return; }
        const view = resolveView({ context, windowMs: parsed.value, scope: url.searchParams.get('scope') ?? '' });
        ok(res, { ...view.forecast, generatedAt: view.generatedAt, instance: view.instance, budgets: view.budgets, slo: view.slo });
      },
    },
    { method: 'GET', path: '/observability/export', handler: async (req, res, url) => exportView(res, url) },
    {
      method: 'POST',
      path: '/observability/export',
      handler: async (req, res) => {
        const body = await readJson(req);
        const format = String(body?.format ?? 'otlp').trim().toLowerCase();
        if (format === 'json') { const view = resolveView({}); ok(res, view); return; }
        if (['prometheus', 'prom', 'text'].includes(format)) {
          const view = resolveView({});
          res.statusCode = 200;
          res.setHeader?.('content-type', 'text/plain; version=0.0.4; charset=utf-8');
          res.end(renderObservabilityPrometheus({ metrics: metricsOf(), view }));
          return;
        }
        if (format !== 'otlp') { bad(res, 400, 'unsupported export format', 'BAD_REQUEST'); return; }
        await otlpPush(res, body);
      },
    },
    { method: 'POST', path: '/observability/otlp', handler: async (req, res) => { const body = await readJson(req); await otlpPush(res, body); } },
    {
      method: 'GET',
      path: '/policy/simulate',
      handler: async (req, res, url) => {
        const parsed = parseWindowMs(url.searchParams.get('windowMs'));
        if (!parsed.ok) { bad(res, 400, 'windowMs must be a positive number', 'BAD_REQUEST'); return; }
        let context = {};
        try { context = contextFromUrl(url); } catch (error) { bad(res, 400, error.message, 'BAD_REQUEST'); return; }
        await runSimulation(res, { changes: null, context, windowMs: parsed.value });
      },
    },
    {
      method: 'POST',
      path: '/policy/simulate',
      handler: async (req, res) => {
        const body = await readJson(req);
        const parsed = parseWindowMs(body?.windowMs);
        if (!parsed.ok) { bad(res, 400, 'windowMs must be a positive number', 'BAD_REQUEST'); return; }
        let context = {};
        try {
          if (typeof body?.scope === 'string') context = parseScopeSelector(body.scope);
        } catch (error) { bad(res, 400, error.message, 'BAD_REQUEST'); return; }
        for (const key of ['workspace', 'agent', 'session', 'instance']) {
          if (typeof body?.[key] === 'string') context[key] = body[key];
        }
        if (isObject(body?.context)) context = { ...context, ...body.context };
        await runSimulation(res, { changes: pickChanges(body), context: normalizePolicyContext(context), windowMs: parsed.value, instance: body?.instance });
      },
    },
    {
      method: 'GET',
      path: '/insights',
      handler: async (req, res, url) => { await handleInsights(req, res, url, false); },
    },
    {
      method: 'POST',
      path: '/insights',
      handler: async (req, res, url) => { await handleInsights(req, res, url, true); },
    },
  ];
}
