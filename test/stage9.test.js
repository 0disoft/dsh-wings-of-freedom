import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';

import { attach } from '../lib/runtime.js';
import { attachRoutes, ROUTE_PREFIX } from '../lib/routes.js';
import {
  buildForecast,
  buildSlo,
  forecastBudgets,
  forecastEventLogPath,
  loadUsageEvents,
  summarizeUsage,
} from '../lib/forecast.js';
import {
  buildOtlpPayload,
  budgetsFromLimitsView,
  budgetsFromPlan,
  createOtlpExporter,
  collectObservability,
  renderObservabilityPrometheus,
} from '../lib/observability.js';
import { defaultWingsConfig, readWingsConfig } from '../lib/config-schema.js';
import { normalizeObservabilityConfig, normalizeRatesConfig, resolveEffectiveConfig } from '../lib/config.js';
import { simulatePolicy } from '../lib/policy-plan.js';
import { createEventBus, publishEvent } from '../lib/events.js';
import { buildObservabilityExportPath, buildObservabilityPath, buildPolicySimulationPath } from '../lib/client-api.js';
import { seedStore } from '../scripts/test-store-fixture.mjs';

const REPO = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const BIN = path.join(REPO, 'bin', 'wings.js');
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

function runCli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: { ...process.env, EVAL_ALLOW_NETWORK: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function makeRoot(t, prefix, config = {}) {
  const root = await tmp(prefix);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedStore(root, { 'scope.txt': 'example.com\n' });
  const cfg = defaultWingsConfig();
  Object.assign(cfg, config);
  await fs.writeFile(path.join(root, 'wings.config.json'), `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  return root;
}

async function callRoute(routes, method, sub, body, headers = {}) {
  const buf = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const req = {
    method,
    url: `${ROUTE_PREFIX}${sub}`,
    headers,
    async *[Symbol.asyncIterator]() { if (buf) yield buf; },
    resume() {},
  };
  const state = { statusCode: 0, headers: {}, body: '' };
  const res = {
    set statusCode(value) { state.statusCode = value; },
    get statusCode() { return state.statusCode; },
    setHeader(key, value) { state.headers[String(key).toLowerCase()] = value; },
    end(chunk) { if (chunk !== undefined) state.body += String(chunk); },
  };
  await routes.handle(req, res);
  let wire = null;
  try { wire = JSON.parse(state.body); } catch { wire = null; }
  return { status: state.statusCode, headers: state.headers, body: state.body, wire };
}

function chatBody() {
  return { model: 'm', messages: [{ role: 'user', content: 'hello' }] };
}

async function sendViaHandle(host, agent, extraHeaders = {}) {
  return host.fetch('https://api.example.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(agent ? { 'x-wings-agent': agent } : {}), ...extraHeaders },
    body: JSON.stringify(chatBody()),
  });
}

function responseWithUsage(prompt = 1000, completion = 1000) {
  return new Response(JSON.stringify({
    choices: [{ message: { content: 'hi' } }],
    usage: { prompt_tokens: prompt, completion_tokens: completion },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

test('forecast aggregates durable usage, budgets, trends, and SLOs', async (t) => {
  const now = Date.parse('2026-12-27T12:00:00.000Z');
  const event = (at, agent, cost, extra = {}) => ({
    schema: 'wings-event/v2', type: 'response.completed', at: new Date(at).toISOString(),
    scope: `agent-${agent}`, scopeLevel: 'agent', context: { instance: 'default', agent },
    requestId: `req-${agent}-${at}`,
    data: {
      status: 200, protocol: 'openai', model: 'model-a', elapsedMs: 100,
      bytes: { request: 10, response: 20, total: 30 },
      usage: { input: 100, cached: 10, output: 50, total: 150, cost },
      ...extra,
    },
  });
  const events = [
    event(now - 3 * 3600000, 'agent-a', 0.002),
    event(now - 2 * 3600000, 'agent-a', 0.002),
    event(now - 3600000, 'agent-a', 0.002, { status: 500, error: 'upstream' }),
    event(now - 1800000, 'agent-b', 0.001),
    event(now - 48 * 3600000, 'agent-b', 99),
  ];
  const summary = summarizeUsage({ events, now, windowMs: 24 * 3600000, buckets: 4 });
  assert.equal(summary.requests, 4);
  assert.equal(summary.errors, 1);
  assert.deepEqual(summary.tokens, { input: 400, cached: 40, output: 200, total: 600 });
  assert.equal(summary.costUsd, 0.007);
  assert.equal(summary.byScope[0].scope, 'agent-agent-a');
  assert.equal(summary.byScope[0].requests, 3);
  assert.equal(summary.series.length, 4);
  assert.equal(summary.series.reduce((sum, bucket) => sum + bucket.requests, 0), 4);

  const budgets = forecastBudgets({
    events, now, windowMs: 24 * 3600000,
    budgets: [
      { scope: 'agent-agent-a', scopeLevel: 'agent', scopeId: 'agent-a', limitUsd: 0.005, windowSeconds: 4 * 3600 },
      { scope: 'agent-agent-b', scopeLevel: 'agent', scopeId: 'agent-b', limitUsd: 0.01, windowSeconds: 4 * 3600 },
    ],
  });
  const exhausted = budgets.find((budget) => budget.scope === 'agent-agent-a');
  assert.equal(exhausted.exhausted, true);
  assert.equal(exhausted.risk, 'critical');
  assert.equal(exhausted.usedUsd, 0.006);
  assert.equal(exhausted.costData, 'reported');
  const healthy = budgets.find((budget) => budget.scope === 'agent-agent-b');
  assert.equal(healthy.exhausted, false);
  assert.equal(healthy.utilization, 0.1);

  const forecast = buildForecast({
    events, now, windowMs: 24 * 3600000, buckets: 4,
    budgets: [{ scope: 'agent-agent-a', scopeLevel: 'agent', scopeId: 'agent-a', limitUsd: 0.005, windowSeconds: 3600 }],
    slo: { errorRate: 0.1 },
  });
  assert.equal(forecast.schema, 'wings-forecast/v1');
  assert.equal(forecast.requests, 4);
  assert.equal(forecast.topScopes[0].scope, 'agent-agent-a');
  assert.equal(forecast.budgets.length, 1);
  assert.ok(forecast.burnRateUsdPerHour >= 0);
  assert.equal(forecast.slo.schema, 'wings-slo/v1');
  assert.equal(forecast.slo.status, 'breach');
  assert.equal(forecast.slo.actual.errorRate, 0.25);
  assert.equal(buildSlo({ summary: summarizeUsage({ events: [], now, windowMs: 3600000 }) }).status, 'no-data');

  const estimatedEvents = [{
    type: 'response.completed', at: new Date(now).toISOString(), scope: 'host', data: { status: 200, usage: { input: 1000000, cached: 0, output: 1000000 } },
  }];
  const estimated = summarizeUsage({ events: estimatedEvents, now, windowMs: 3600000, rates: { input: 1, cached: 0, output: 2 } });
  assert.equal(estimated.costUsd, 3);
  assert.equal(estimated.costEstimated, true);

  const root = await tmp('wings-stage9-forecast-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bus = createEventBus({ root, instance: 'forecast-inst' });
  publishEvent(bus, 'response.completed', { status: 200, elapsedMs: 50, usage: { input: 10, cached: 0, output: 5, total: 15, cost: 0.0001 } }, { scope: 'agent-a', scopeLevel: 'agent', context: { agent: 'a' } });
  bus.dispose();
  const loaded = loadUsageEvents({ root, instance: 'forecast-inst' });
  assert.equal(loaded.length, 1);
  const durableForecast = buildForecast({ root, instance: 'forecast-inst', windowMs: 3600000, now: Date.now() });
  assert.equal(durableForecast.requests, 1);
  assert.equal(durableForecast.tokens.total, 15);
  assert.equal(durableForecast.costUsd, 0.0001);

  const budgetRoot = await tmp('wings-stage9-budget-window-');
  t.after(() => fs.rm(budgetRoot, { recursive: true, force: true }));
  const budgetEvents = path.join(budgetRoot, 'store/v2/state/events/default.events.jsonl');
  await fs.mkdir(path.dirname(budgetEvents), { recursive: true });
  const budgetNow = Date.UTC(2026, 11, 29, 3, 0, 0);
  await fs.writeFile(budgetEvents, [
    JSON.stringify({ type: 'response.completed', at: new Date(budgetNow - 2 * 3600000).toISOString(), scope: 'agent-a', data: { status: 200, usage: { input: 10, cached: 0, output: 5, total: 15, cost: 0.002 } } }),
    JSON.stringify({ type: 'response.completed', at: new Date(budgetNow - 10 * 60000).toISOString(), scope: 'agent-a', data: { status: 200, usage: { input: 10, cached: 0, output: 5, total: 15, cost: 0.001 } } }),
  ].join('\n') + '\n');
  const budgetForecast = buildForecast({ root: budgetRoot, windowMs: 3600000, now: budgetNow, budgets: [{ scope: 'agent-a', limitUsd: 0.01, windowSeconds: 6 * 3600 }] });
  assert.equal(budgetForecast.requests, 1);
  assert.equal(budgetForecast.budgets[0].usedUsd, 0.003);
  assert.equal(budgetForecast.budgets[0].matchedRequests, 2);
  const undatedBudget = forecastBudgets({
    events: [{ type: 'response.completed', data: { status: 200, usage: { input: 10, cached: 0, output: 5, total: 15, cost: 10 } } }],
    now: budgetNow,
    windowMs: 3600000,
    budgets: [{ scope: 'agent-a', limitUsd: 1, windowSeconds: 3600 }],
  });
  assert.equal(undatedBudget[0].usedUsd, 0);
});

test('budget derivation maps runtime limits and plan scopes with deduplication and defaults', () => {
  assert.deepEqual(budgetsFromLimitsView(null), []);
  assert.deepEqual(budgetsFromLimitsView({ resolved: {}, configured: [] }), []);
  const budgets = budgetsFromLimitsView({
    resolved: {
      scopes: [
        {
          key: 'agent-a', level: 'agent', id: 'a', matchedId: 'a',
          limits: { maxCostUsdPerWindow: '0.5', windowSeconds: 120 },
          usage: { cost: { used: 0.125, resetsAt: '2026-12-30T00:00:00.000Z' } },
        },
        { key: 'agent-skip', level: 'agent', id: 'skip', limits: { requestsPerMinute: 10 } },
      ],
    },
    configured: [
      {
        level: 'agent', id: 'a', auditId: 'agent-a',
        limits: { maxCostUsdPerWindow: 0.5, windowSeconds: 120 },
        usage: { cost: { used: 999 } },
      },
      {
        level: 'agent', id: 'b', auditId: 'agent-b',
        limits: { maxCostUsdPerWindow: 1.25, windowSeconds: 0 },
        usage: { cost: { used: '0.25', resetsAt: '2026-12-31T00:00:00.000Z' } },
      },
      { level: 'instance', id: 'default', limits: { maxCostUsdPerWindow: 'bad' } },
      {
        level: 'agent', id: 'c',
        limits: { maxCostUsdPerWindow: 2 },
        usage: { cost: { used: 'not-a-number' } },
      },
    ],
  });
  assert.deepEqual(budgets, [
    {
      scope: 'agent-a', scopeLevel: 'agent', scopeId: 'a', limitUsd: 0.5, windowSeconds: 120,
      usedUsd: 0.125, resetsAt: '2026-12-30T00:00:00.000Z',
    },
    {
      scope: 'agent-b', scopeLevel: 'agent', scopeId: 'b', limitUsd: 1.25, windowSeconds: 60,
      usedUsd: 0.25, resetsAt: '2026-12-31T00:00:00.000Z',
    },
    { scope: 'agent:c', scopeLevel: 'agent', scopeId: 'c', limitUsd: 2, windowSeconds: 60 },
  ]);

  assert.deepEqual(budgetsFromPlan(null), []);
  assert.deepEqual(budgetsFromPlan({
    limitScopes: [
      { key: 'agent-a', level: 'agent', matchedId: 'a', limits: { maxCostUsdPerWindow: 0.5, windowSeconds: 600 } },
      { key: 'agent-b', level: 'agent', id: 'b', limits: { maxCostUsdPerWindow: '2', windowSeconds: 0 } },
      { key: 'agent-no-cost', limits: { requestsPerMinute: 5 } },
      { key: 'agent-bad-cost', limits: { maxCostUsdPerWindow: 'oops' } },
    ],
  }), [
    { scope: 'agent-a', scopeLevel: 'agent', scopeId: 'a', limitUsd: 0.5, windowSeconds: 600 },
    { scope: 'agent-b', scopeLevel: 'agent', scopeId: 'b', limitUsd: 2, windowSeconds: 60 },
  ]);
});

test('loadUsageEvents reads the event-log tail while preserving window and limit filtering', async (t) => {
  const root = await tmp('wings-stage9-tail-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const now = Date.parse('2026-12-30T00:00:00.000Z');
  const logFile = path.join(root, 'store/v2/state/events/default.events.jsonl');
  await fs.mkdir(path.dirname(logFile), { recursive: true });
  const oldAt = new Date(now - 2 * 24 * 3600 * 1000).toISOString();
  const lines = [];
  for (let index = 0; index < 1500; index += 1) {
    lines.push(JSON.stringify({ seq: index + 1, type: 'response.completed', at: oldAt, data: { pad: 'x'.repeat(120) } }));
  }
  lines.push('{not-json');
  lines.push('');
  const recent = [
    { seq: 2001, type: 'response.completed', at: new Date(now - 30 * 60 * 1000).toISOString() },
    { seq: 2002, type: 'response.completed' },
    { seq: 2003, type: 'response.completed', at: new Date(now - 10 * 60 * 1000).toISOString() },
    { seq: 2004, type: 'retry', at: new Date(now - 20 * 60 * 1000).toISOString() },
    { seq: 2005, type: 'response.completed', at: new Date(now - 5 * 60 * 1000).toISOString() },
  ];
  for (const event of recent) lines.push(JSON.stringify(event));
  const text = lines.join('\n') + '\n';
  assert.ok(Buffer.byteLength(text) > 64 * 1024);
  await fs.writeFile(logFile, text);
  const all = loadUsageEvents({ root, instance: 'default', limit: 5000, windowMs: 3600000, now });
  assert.deepEqual(all.map((event) => event.seq), [2001, 2002, 2003, 2004, 2005]);
  const tail = loadUsageEvents({ root, instance: 'default', limit: 3, windowMs: 3600000, now });
  assert.deepEqual(tail.map((event) => event.seq), [2003, 2004, 2005]);
});

test('forecast and event bus share hashed instance event paths', async (t) => {
  const root = await tmp('wings-stage9-event-path-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const instance = 'agent/team with spaces ' + 'x'.repeat(80);
  const bus = createEventBus({ root, instance, snapshotEvery: 0 });
  publishEvent(bus, 'response.completed', {
    status: 200,
    usage: { input: 10, cached: 0, output: 5, total: 15, cost: 0.1 },
  }, { scope: 'host' });
  const logRel = bus.state.files.log;
  bus.dispose();
  assert.equal(forecastEventLogPath(instance), logRel);
  const loaded = loadUsageEvents({ root, instance, limit: 10 });
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].type, 'response.completed');
});

test('runtime cost budgets enforce 402/429 policy, charge usage, and expose observability', async (t) => {
  const root = await makeRoot(t, 'wings-stage9-budget-', {
    rates: { input: 1, cached: 0, output: 1 },
    observability: { slo: { errorRate: 0.5 }, forecast: { windowSeconds: 3600, buckets: 6 } },
  });
  const host = { fetch: async () => responseWithUsage(1000, 1000) };
  const handle = attach(host, { root, audit: false, watch: false });
  t.after(async () => {
    await handle.dispose();
  });
  handle.setScope('agent', 'budget-a', { limits: { maxCostUsdPerWindow: 0.001, windowSeconds: 60, budgetStatus: 402 } });
  handle.setScope('agent', 'budget-b', { limits: { maxCostUsdPerWindow: 0.001, windowSeconds: 60, budgetStatus: 429 } });

  let r = await sendViaHandle(host, 'budget-a');
  assert.equal(r.status, 200);
  await r.text();
  r = await sendViaHandle(host, 'budget-a');
  const denied402 = await r.json();
  assert.equal(r.status, 402);
  assert.equal(denied402.error.code, 'BUDGET_EXCEEDED');
  assert.equal(denied402.error.field, 'maxCostUsdPerWindow');

  r = await sendViaHandle(host, 'budget-b');
  assert.equal(r.status, 200);
  await r.text();
  r = await sendViaHandle(host, 'budget-b');
  const denied429 = await r.json();
  assert.equal(r.status, 429);
  assert.equal(denied429.error.code, 'SCOPE_LIMIT');
  assert.equal(denied429.error.field, 'maxCostUsdPerWindow');

  r = await sendViaHandle(host, 'unbudgeted');
  assert.equal(r.status, 200);
  r = await sendViaHandle(host, 'unbudgeted');
  assert.equal(r.status, 200);
  await r.text();

  const view = handle.limitsView({ agent: 'budget-a' });
  const rule = view.resolved.scopes.find((entry) => entry.key === 'agent-budget-a');
  assert.equal(rule.usage.cost.used, 0.002);
  assert.equal(rule.usage.cost.limit, 0.001);
  assert.equal(rule.usage.cost.remaining, 0);
  assert.equal(rule.limits.budgetStatus, 402);
  const metrics = handle.metrics();
  assert.deepEqual(metrics.tokens, { input: 4000, cached: 0, output: 4000, total: 8000 });
  assert.equal(metrics.cost.usd, 0.008);
  assert.equal(metrics.cost.requests, 4);
  assert.ok(metrics.budget.exceeded >= 4);
  assert.ok(handle.eventHistory({ types: ['budget.exceeded'] }).length >= 2);

  const obs = handle.observability({ context: { agent: 'budget-a' } });
  assert.equal(obs.schema, 'wings-observability/v1');
  assert.equal(obs.forecast.requests, 6);
  assert.equal(obs.slo.schema, 'wings-slo/v1');
  assert.equal(obs.budgets.length, 2);
  assert.equal(obs.budgets.find((budget) => budget.scope === 'agent-budget-a').exhausted, true);
  assert.ok(obs.topScopes.some((scope) => scope.scope === 'agent-budget-a'));
  const snapshot = handle.snapshot();
  assert.equal(snapshot.rates.input, 1);
  assert.equal(snapshot.observability.slo.errorRate, 0.5);
  assert.equal(snapshot.observability.otlp.enabled, false);
});

test('policy simulation is read-only and reports impact over durable history', async (t) => {
  const root = await makeRoot(t, 'wings-stage9-sim-', { rates: { input: 1, cached: 0, output: 1 } });
  const host = { fetch: async () => responseWithUsage(100, 100) };
  const handle = attach(host, { root, audit: false, watch: false });
  t.after(() => handle.dispose());
  handle.setScope('agent', 'agent-a', { limits: { maxCostUsdPerWindow: 0.01, windowSeconds: 3600 } });
  let r = await sendViaHandle(host, 'agent-a');
  assert.equal(r.status, 200);
  await r.text();
  const configPath = path.join(root, 'wings.config.json');
  const configBefore = await fs.readFile(configPath, 'utf8');
  const beforeHash = readWingsConfig(root).config.revision;
  const changes = {
    scope: { level: 'agent', id: 'agent-a', patch: { armed: false, limits: { maxCostUsdPerWindow: 0.000001, windowSeconds: 3600 } } },
  };
  const sim = await simulatePolicy({ root, env: {}, context: { agent: 'agent-a' }, changes, windowMs: 3600000 });
  assert.equal(sim.schema, 'wings-policy-sim/v1');
  assert.equal(sim.ok, true);
  assert.equal(sim.mode, 'what-if');
  assert.equal(sim.shadow, true);
  assert.equal(sim.readOnly, true);
  assert.equal(sim.current.armed, true);
  assert.equal(sim.candidate.armed, false);
  assert.equal(sim.impact.policyChanged, true);
  assert.equal(sim.impact.armedChanged, true);
  assert.equal(sim.impact.limitChanged, true);
  assert.equal(sim.impact.requests, 1);
  assert.equal(sim.impact.affectedRequests, 1);
  assert.ok(sim.impact.limitChanges.some((change) => change.fields.includes('maxCostUsdPerWindow')));
  assert.ok(sim.configChanges.some((change) => change.path.startsWith('scopes')));
  assert.equal(sim.forecast.costUsd, 0.0002);
  assert.equal(sim.forecast.budgets.find((budget) => budget.scope === 'agent-agent-a').exhausted, true);
  assert.equal(await fs.readFile(configPath, 'utf8'), configBefore);
  assert.equal(readWingsConfig(root).config.revision, beforeHash);

  const instanceSim = await simulatePolicy({ root, env: {}, instance: 'prod', context: { agent: 'agent-a' }, changes, windowMs: 3600000 });
  assert.equal(instanceSim.current.context.instance, 'prod');

  const policySim = await simulatePolicy({ root, env: {}, context: { agent: 'agent-a' }, changes: { policy: { strategy: 'off' } } });
  assert.equal(policySim.candidate.policy.strategy, 'off');
  assert.ok(policySim.impact.policyChanges.some((change) => change.path === 'policy.strategy'));
  assert.equal(await fs.readFile(configPath, 'utf8'), configBefore);

  const routes = attachRoutes({ get: () => null }, {
    base: { root, audit: false },
    resolveRoot: () => root,
    logger: quietLogger,
    transport: handle,
    instanceId: 'default',
  });
  t.after(() => { routes.liveTransport.dispose?.(); });
  r = await callRoute(routes, 'POST', '/policy/simulate', { changes, context: { agent: 'agent-a' } });
  assert.equal(r.status, 200);
  assert.equal(r.wire.value.candidate.armed, false);
  assert.equal(r.wire.value.impact.affectedRequests, 1);
  r = await callRoute(routes, 'GET', '/policy/simulate?scope=agent:agent-a');
  assert.equal(r.status, 200);
  assert.equal(r.wire.value.mode, 'what-if');
  r = await callRoute(routes, 'POST', '/policy/simulate', { scope: 'agent:agent-a' });
  assert.equal(r.status, 200);
  assert.equal(r.wire.value.readOnly, true);
  assert.equal(r.wire.value.impact.policyChanged, false);
  r = await callRoute(routes, 'POST', '/policy/simulate', { changes: { scope: { level: 'agent', id: 'agent-a', patch: 'bad' } } });
  assert.equal(r.status, 400);
  r = await callRoute(routes, 'GET', '/meta');
  const paths = r.wire.value.routes.map((route) => `${route.method} ${route.path}`);
  for (const key of ['POST /policy/simulate', 'GET /policy/simulate', 'GET /observability', 'GET /observability/export']) assert.ok(paths.includes(key), key);

  const changesFile = path.join(root, 'changes.json');
  await fs.writeFile(changesFile, JSON.stringify(changes), 'utf8');
  const cli = await runCli(['policy', 'simulate', '--root', root, '--scope', 'agent:agent-a', '--file', changesFile]);
  assert.equal(cli.code, 0, cli.stderr);
  const cliOut = JSON.parse(cli.stdout);
  assert.equal(cliOut.mode, 'what-if');
  assert.equal(cliOut.candidate.armed, false);
  assert.equal(await fs.readFile(configPath, 'utf8'), configBefore);
});

test('observability API and CLI export JSON, Prometheus, OTLP, and record OTLP failures durably', async (t) => {
  const root = await makeRoot(t, 'wings-stage9-obs-', {
    rates: { input: 1, cached: 0, output: 1 },
    observability: { slo: { errorRate: 0.5 }, forecast: { windowSeconds: 3600, buckets: 4 } },
  });
  const host = { fetch: async () => responseWithUsage(1000, 1000) };
  const handle = attach(host, { root, audit: false, watch: false });
  t.after(() => handle.dispose());
  handle.setScope('agent', 'obs-a', { limits: { maxCostUsdPerWindow: 1, windowSeconds: 3600 } });
  let r = await sendViaHandle(host, 'obs-a');
  assert.equal(r.status, 200);
  await r.text();
  const routes = attachRoutes({ get: () => null }, {
    base: { root, audit: false },
    resolveRoot: () => root,
    logger: quietLogger,
    transport: handle,
    instanceId: 'default',
  });
  t.after(() => { routes.liveTransport.dispose?.(); });

  r = await callRoute(routes, 'GET', '/observability');
  assert.equal(r.status, 200);
  assert.equal(r.wire.value.schema, 'wings-observability/v1');
  assert.equal(r.wire.value.forecast.requests, 1);
  assert.equal(r.wire.value.budgets.length, 1);
  assert.equal(r.wire.value.slo.schema, 'wings-slo/v1');
  r = await callRoute(routes, 'GET', '/observability/forecast');
  assert.equal(r.status, 200);
  assert.equal(r.wire.value.requests, 1);
  r = await callRoute(routes, 'GET', '/observability/export?format=json');
  assert.equal(r.status, 200);
  assert.equal(r.wire.value.schema, 'wings-observability/v1');
  r = await callRoute(routes, 'GET', '/observability/export?format=prometheus');
  assert.equal(r.status, 200);
  assert.match(r.body, /wings_forecast_cost_usd 0\.002/);
  assert.match(r.body, /wings_budget_utilization\{scope="agent-obs-a"\}/);
  r = await callRoute(routes, 'GET', '/observability/export?format=otlp');
  assert.equal(r.status, 200);
  const otlpDoc = JSON.parse(r.body);
  const otlpNames = otlpDoc.resourceMetrics[0].scopeMetrics[0].metrics.map((metric) => metric.name);
  assert.ok(otlpNames.includes('wings.cost.usd'));
  assert.ok(otlpNames.includes('wings.budget.utilization'));
  r = await callRoute(routes, 'GET', '/metrics?format=otlp');
  assert.equal(r.status, 200);
  assert.ok(JSON.parse(r.body).resourceMetrics);
  r = await callRoute(routes, 'GET', '/metrics?format=prometheus');
  assert.equal(r.status, 200);
  assert.match(r.body, /wings_tokens_total 2000/);
  assert.match(r.body, /wings_cost_usd_total 0\.002/);

  r = await callRoute(routes, 'POST', '/observability/export', { format: 'otlp', endpoint: 'http://127.0.0.1:1' });
  assert.equal(r.status, 200);
  assert.equal(r.wire.value.ok, false);
  assert.equal(typeof r.wire.value.eventId, 'number');
  assert.ok(handle.eventHistory({ types: ['otlp.export.failed'] }).length >= 1);
  const logText = await fs.readFile(path.join(root, 'store/v2/state/events/default.events.jsonl'), 'utf8');
  assert.match(logText, /otlp\.export\.failed/);
  r = await sendViaHandle(host, 'obs-a');
  assert.equal(r.status, 200, 'OTLP failures must not affect request handling');
  await r.text();

  const received = [];
  const receiver = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => receiver.close(resolve)));
  const endpoint = `http://127.0.0.1:${receiver.address().port}/v1/metrics`;
  r = await callRoute(routes, 'POST', '/observability/export', { format: 'otlp', endpoint });
  assert.equal(r.status, 200);
  assert.equal(r.wire.value.ok, true);
  assert.equal(received.length, 1);
  assert.equal(received[0].headers['content-type'], 'application/json');
  assert.equal(received[0].body.resourceMetrics[0].resource.attributes[0].key, 'service.name');
  assert.ok(handle.eventHistory({ types: ['otlp.exported'] }).length >= 1);

  const cliStatus = await runCli(['observability', '--root', root]);
  assert.equal(cliStatus.code, 0, cliStatus.stderr);
  assert.equal(JSON.parse(cliStatus.stdout).schema, 'wings-observability/v1');
  const otlpFile = path.join(root, 'otlp.json');
  const cliExport = await runCli(['observability', 'export', '--root', root, '--format', 'otlp', '--out', otlpFile]);
  assert.equal(cliExport.code, 0, cliExport.stderr);
  const cliDoc = JSON.parse(await fs.readFile(otlpFile, 'utf8'));
  assert.ok(cliDoc.resourceMetrics);
  const promFile = path.join(root, 'metrics.txt');
  const cliProm = await runCli(['observability', 'export', '--root', root, '--format', 'prometheus', '--out', promFile]);
  assert.equal(cliProm.code, 0, cliProm.stderr);
  assert.match(await fs.readFile(promFile, 'utf8'), /wings_forecast_cost_usd/);
  const cliPush = await runCli(['observability', 'export', '--root', root, '--format', 'otlp', '--endpoint', endpoint]);
  assert.equal(cliPush.code, 0, cliPush.stderr);
  assert.equal(JSON.parse(cliPush.stdout).ok, true);
});

test('periodic OTLP export is opt-in, non-blocking, and stops on dispose', async (t) => {
  const root = await makeRoot(t, 'wings-stage9-otlp-', {
    observability: { otlp: { enabled: true, endpoint: 'http://127.0.0.1:1/v1/metrics', intervalMs: 40, timeoutMs: 80 } },
  });
  const host = { fetch: async () => responseWithUsage(10, 10) };
  const handle = attach(host, { root, audit: false, watch: false });
  let r = await sendViaHandle(host, 'loop');
  assert.equal(r.status, 200);
  await r.text();
  const started = Date.now();
  while (Date.now() - started < 3000) {
    if (handle.eventHistory({ types: ['otlp.export.failed'] }).length > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(handle.eventHistory({ types: ['otlp.export.failed'] }).length > 0);
  r = await sendViaHandle(host, 'loop');
  assert.equal(r.status, 200);
  await r.text();
  await handle.dispose();
  const count = handle.eventHistory({ types: ['otlp.export.failed'] }).length;
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(handle.eventHistory({ types: ['otlp.export.failed'] }).length, count);
});

test('periodic OTLP export follows config reload and stops when disabled', async (t) => {
  const root = await makeRoot(t, 'wings-stage9-otlp-reload-', {
    observability: { otlp: { enabled: true, endpoint: 'http://127.0.0.1:1/v1/metrics', intervalMs: 40, timeoutMs: 80 } },
  });
  const host = { fetch: async () => responseWithUsage(10, 10) };
  const handle = attach(host, { root, audit: false, watch: false });
  t.after(async () => { await handle.dispose(); });
  const response = await sendViaHandle(host, 'loop');
  assert.equal(response.status, 200);
  await response.text();
  const started = Date.now();
  while (Date.now() - started < 3000) {
    if (handle.eventHistory({ types: ['otlp.export.failed'] }).length > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(handle.eventHistory({ types: ['otlp.export.failed'] }).length > 0);
  const cfg = readWingsConfig(root).config;
  cfg.observability = { ...cfg.observability, otlp: { ...cfg.observability.otlp, enabled: false } };
  await fs.writeFile(path.join(root, 'wings.config.json'), `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  await handle.reload('test');
  const count = handle.eventHistory({ types: ['otlp.export.failed'] }).length;
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.equal(handle.eventHistory({ types: ['otlp.export.failed'] }).length, count);
});

test('OTLP export timeout covers reading the response body', async (t) => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"partial":');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  const endpoint = `http://127.0.0.1:${server.address().port}/v1/metrics`;
  const exporter = createOtlpExporter({ endpoint, timeoutMs: 60 });
  const startedAt = Date.now();
  const result = await exporter.exportNow({ metrics: null, forecast: null });
  const elapsed = Date.now() - startedAt;
  assert.equal(result.ok, false);
  assert.ok(elapsed < 1500, `export should abort promptly, took ${elapsed}ms`);
});

test('config rates/observability defaults and warnings plus client paths', () => {
  const defaultSnapshot = resolveEffectiveConfig({ env: {} });
  assert.equal(defaultSnapshot.rates, null);
  assert.equal(defaultSnapshot.observability.otlp.enabled, false);
  assert.equal(defaultSnapshot.observability.slo.errorRate, 0.01);
  let warnings = [];
  assert.equal(normalizeRatesConfig({ input: 1 }, warnings), null);
  assert.ok(warnings.some((warning) => /cached/.test(warning)));
  warnings = [];
  assert.deepEqual(normalizeRatesConfig({ input: 1, cached: 0.5, output: 2 }, warnings), { input: 1, cached: 0.5, output: 2 });
  assert.equal(warnings.length, 0);
  warnings = [];
  const badObservability = normalizeObservabilityConfig({ slo: { errorRate: 2 }, otlp: { enabled: true, endpoint: 'not-a-url' } }, warnings);
  assert.equal(badObservability.slo.errorRate, 0.01);
  assert.equal(badObservability.otlp.enabled, false);
  assert.ok(warnings.some((warning) => /errorRate/.test(warning)));
  assert.ok(warnings.some((warning) => /endpoint/.test(warning)));
  assert.equal(buildObservabilityPath({ windowMs: 1000, scope: 'agent:a', workspace: 'w s' }), 'observability?windowMs=1000&scope=agent%3Aa&workspace=w%20s');
  assert.equal(buildObservabilityExportPath({ format: 'otlp', scope: 'agent:a' }), 'observability/export?format=otlp&scope=agent%3Aa');
  assert.equal(buildPolicySimulationPath({ scope: 'agent:a' }), 'policy/simulate?scope=agent%3Aa');
  assert.ok(renderObservabilityPrometheus({ view: collectObservability({ root: null, events: [] }) }).length >= 0);
  assert.ok(buildOtlpPayload({ metrics: null, forecast: null }).resourceMetrics);
  const budgets = [
    { scope: 'agent:a', limitUsd: 1, usedUsd: 0.5, remainingUsd: 0.5, utilization: 0.5 },
    { scope: 'agent:b', limitUsd: 2, usedUsd: 1, remainingUsd: 1, utilization: 0.5 },
  ];
  const otlpBudget = buildOtlpPayload({ forecast: { budgets } });
  const otlpLimit = otlpBudget.resourceMetrics[0].scopeMetrics[0].metrics.filter((metric) => metric.name === 'wings.budget.limit_usd');
  assert.equal(otlpLimit.length, 1);
  assert.equal(otlpLimit[0].gauge.dataPoints.length, 2);
  const promBudgets = renderObservabilityPrometheus({ view: { forecast: { budgets } } });
  assert.equal((promBudgets.match(/^# HELP wings_budget_limit_usd /gm) || []).length, 1);
  assert.equal((promBudgets.match(/^wings_budget_limit_usd\{/gm) || []).length, 2);
});
