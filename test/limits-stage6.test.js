import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  LIMIT_DEFAULTS,
  DENY_MODES,
  createLimitManager,
  normalizeLimits,
} from '../lib/limits.js';
import { createScopeStore } from '../lib/scopes.js';
import { normalizePolicyPack } from '../lib/policy-pack.js';
import { loadPolicy } from '../lib/policy.js';
import { attach } from '../lib/runtime.js';
import { attachRoutes, ROUTE_PREFIX } from '../lib/routes.js';
import { createJobManager } from '../lib/jobs.js';
import { createHub } from '../lib/hub.js';
import { readAuditLog } from '../lib/audit.js';
import { readWingsConfig, validateWingsConfig, WINGS_CONFIG_VERSION } from '../lib/config-schema.js';

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function makeRoot(t, config = {}) {
  const root = await tmp('wings-limits-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({
    schemaVersion: WINGS_CONFIG_VERSION,
    revision: 0,
    gate: { enforce: false },
    audit: true,
    endpoints: { enabled: true, hosts: ['*'], suffixes: ['/chat/completions'] },
    ...config,
  }, null, 2));
  return root;
}

function jsonResponse(payload = { choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 2 } }) {
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
}

async function waitFor(fn, { timeout = 3000, interval = 10 } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

function sendChat(host, headers = {}, body = { model: 'm', messages: [{ role: 'user', content: 'hello' }] }) {
  return host.fetch(new Request('https://api.example.test/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }));
}

function makeScopeState(limitsInput) {
  const limits = normalizeLimits(limitsInput, { fillDefaults: true });
  return {
    scope: { level: 'agent', id: 'agent-a', auditId: 'agent-agent-a' },
    limits,
    limitScopes: [{ key: 'agent-agent-a', level: 'agent', id: 'agent-a', matchedId: 'agent-a', pattern: false, limits }],
  };
}

test('limits normalize, compose through policy packs, and resolve scope layers', () => {
  assert.deepEqual(normalizeLimits({ requestsPerMinute: 3, denyMode: 'queue' }), { requestsPerMinute: 3, denyMode: 'queue' });
  assert.deepEqual(normalizeLimits({}, { fillDefaults: true }), LIMIT_DEFAULTS);
  assert.deepEqual([...DENY_MODES], ['reject', 'queue']);
  assert.throws(() => normalizeLimits({ requestsPerMinute: -1 }), /non-negative integer/);
  assert.throws(() => normalizeLimits({ maxBytes: 1.5 }), /non-negative integer/);
  assert.throws(() => normalizeLimits({ unknown: 1 }), /not supported/);
  assert.throws(() => normalizeLimits({ denyMode: 'drop' }), /reject or queue/);
  assert.throws(() => normalizeLimits({ windowSeconds: 0 }), /windowSeconds/);
  assert.throws(() => normalizeLimits('nope'), /limits must be an object/);

  const pack = normalizePolicyPack({
    id: 'limited',
    version: 1,
    limits: { requestsPerMinute: 10 },
    overrides: { limits: { windowSeconds: 30, denyMode: 'queue' } },
  });
  assert.equal(pack.limits.requestsPerMinute, 10);
  assert.equal(pack.limits.windowSeconds, 30);
  assert.equal(pack.limits.denyMode, 'queue');
  const extended = normalizePolicyPack({ id: 'child', extends: [pack], limits: { maxBytes: 500 } });
  assert.equal(extended.limits.requestsPerMinute, 10);
  assert.equal(extended.limits.windowSeconds, 30);
  assert.equal(extended.limits.maxBytes, 500);
  assert.throws(() => normalizePolicyPack({ id: 'bad', limits: { maxRows: 3 } }), /not supported/);
  assert.equal(Object.hasOwn(normalizePolicyPack({ id: 'v1', rules: { dryRun: true } }), 'limits'), false);

  const store = createScopeStore({ instance: 'inst-1' });
  store.set('instance', 'inst-1', { limits: { requestsPerMinute: 20, maxConcurrentRuns: 5 } });
  store.set('workspace', 'ws-1', { limits: { maxConcurrentRequests: 3 } });
  store.set('agent', 'team-a', { limits: { requestsPerMinute: 5, denyMode: 'queue' } });
  const resolved = store.resolve({ workspace: 'ws-1', agent: 'team-a' }, {
    armed: true,
    policy: loadPolicy({}),
    limits: { maxTargetCallsPerWindow: 50, windowSeconds: 15 },
  });
  assert.equal(resolved.limits.requestsPerMinute, 5);
  assert.equal(resolved.limits.maxConcurrentRequests, 3);
  assert.equal(resolved.limits.maxTargetCallsPerWindow, 50);
  assert.equal(resolved.limits.windowSeconds, 15);
  assert.equal(resolved.limits.maxConcurrentRuns, 5);
  assert.equal(resolved.limits.denyMode, 'queue');
  assert.deepEqual(resolved.limitScopes.map((rule) => [rule.key, rule.limits.requestsPerMinute, rule.limits.maxConcurrentRequests, rule.limits.maxTargetCallsPerWindow, rule.limits.windowSeconds, rule.limits.maxConcurrentRuns]), [
    ['instance-inst-1', 20, null, 50, 15, 5],
    ['workspace-ws-1', null, 3, null, 15, null],
    ['agent-team-a', 5, null, null, 15, null],
  ]);
  assert.equal(resolved.limitScopes[2].limits.denyMode, 'queue');
  assert.equal(resolved.limitScopes[1].limits.denyMode, 'reject');

  const patternStore = createScopeStore({ instance: 'i' });
  patternStore.set('agent', 'team-*', { limits: { requestsPerMinute: 2 } });
  const pattern = patternStore.resolve({ agent: 'team-b' }, { armed: true, policy: loadPolicy({}), limits: {} });
  assert.equal(pattern.limitScopes[0].key, 'agent-team-b');
  assert.equal(pattern.limitScopes[0].pattern, true);
  assert.equal(pattern.limits.requestsPerMinute, 2);
  assert.throws(() => store.set('agent', 'bad', { limits: { requestsPerMinute: -2 } }), /non-negative/);

  const warnings = [];
  validateWingsConfig({
    schemaVersion: WINGS_CONFIG_VERSION,
    scopes: { levels: { agent: { bad: { limits: { requestsPerMinute: -1 } } } } },
  }, warnings);
  assert.ok(warnings.some((line) => /scopes\.levels\.agent\.bad\.limits is invalid/.test(line)));
});

test('limit manager enforces buckets, concurrency, target calls, bytes, and run slots', () => {
  let t = 1_000_000;
  const manager = createLimitManager({ now: () => t, instance: 'inst' });
  const scope = makeScopeState({
    requestsPerMinute: 2,
    maxConcurrentRequests: 1,
    maxTargetCallsPerWindow: 2,
    windowSeconds: 10,
    maxBytes: 100,
    maxConcurrentRuns: 1,
    denyMode: 'reject',
  });

  const first = manager.admitRequest({ scopeState: scope, bytes: 20 });
  assert.equal(first.ok, true);
  assert.equal(first.reservation.bytes, 20);
  const second = manager.admitRequest({ scopeState: scope, bytes: 20 });
  assert.equal(second.ok, false);
  assert.ok(second.violations.some((item) => item.field === 'maxConcurrentRequests'));
  first.reservation.release();

  const third = manager.admitRequest({ scopeState: scope, bytes: 20 });
  assert.equal(third.ok, true);
  assert.equal(third.reservation.recordTargetCall().ok, true);
  const extraCall = third.reservation.recordTargetCall();
  assert.equal(extraCall.ok, false);
  assert.equal(extraCall.field, 'maxTargetCallsPerWindow');
  third.reservation.chargeBytes(50);
  third.reservation.chargeBytes(20);
  third.reservation.release();
  third.reservation.release();

  t += 30_000;
  const fourth = manager.admitRequest({ scopeState: scope, bytes: 10 });
  assert.equal(fourth.ok, true);
  assert.equal(fourth.reservation.bytes, 10);
  fourth.reservation.release();

  const bucketScope = makeScopeState({ requestsPerMinute: 1 });
  const bucketFirst = manager.admitRequest({ scopeState: bucketScope, bytes: 0 });
  assert.equal(bucketFirst.ok, true);
  bucketFirst.reservation.release();
  const bucketSecond = manager.admitRequest({ scopeState: bucketScope, bytes: 0 });
  assert.equal(bucketSecond.ok, false);
  assert.equal(bucketSecond.field, 'requestsPerMinute');
  assert.ok(bucketSecond.retryAfter >= 1);

  const runFirst = manager.reserveRun({ scopeState: scope, runId: 'r1' });
  assert.equal(runFirst.ok, true);
  const runSecond = manager.reserveRun({ scopeState: scope, runId: 'r2' });
  assert.equal(runSecond.ok, false);
  assert.equal(runSecond.field, 'maxConcurrentRuns');
  assert.equal(runSecond.denyMode, 'reject');
  runFirst.reservation.release();
  const runThird = manager.reserveRun({ scopeState: scope, runId: 'r3' });
  assert.equal(runThird.ok, true);
  runThird.reservation.release();

  const usage = manager.usageFor(scope);
  assert.equal(usage.length, 1);
  assert.equal(usage[0].key, 'agent-agent-a');
  assert.equal(usage[0].usage.requests.limit, 2);
  assert.equal(usage[0].usage.runs.limit, 1);
  assert.ok(manager.usageAll().some((row) => row.key === 'agent-agent-a'));
  assert.ok(manager.recent(10).some((event) => event.field === 'maxConcurrentRuns'));
  assert.ok(manager.size > 0);
  manager.reset();
  assert.equal(manager.size, 0);
  assert.deepEqual(manager.usageAll(), []);
});

test('runtime admission returns 429 SCOPE_LIMIT with Retry-After, audit, and request log', async (t) => {
  const root = await makeRoot(t);
  let upstream = 0;
  const host = { fetch: async () => { upstream += 1; return jsonResponse(); } };
  const handle = attach(host, { root, audit: true, watch: false });
  t.after(() => handle.dispose());
  handle.setScope('agent', 'agent-a', { limits: { requestsPerMinute: 1 } });

  const first = await sendChat(host, { 'x-deepseek-harness-agent-id': 'agent-a' });
  assert.equal(first.status, 200);
  const second = await sendChat(host, { 'x-deepseek-harness-agent-id': 'agent-a' });
  assert.equal(second.status, 429);
  assert.ok(Number(second.headers.get('retry-after')) >= 1);
  assert.equal(second.headers.get('x-wings-scope-limit'), 'requestsPerMinute');
  const denied = await second.json();
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'SCOPE_LIMIT');
  assert.equal(denied.error.field, 'requestsPerMinute');
  assert.equal(upstream, 1);

  const resolved = handle.resolveScope({ agent: 'agent-a' });
  assert.equal(resolved.limits.requestsPerMinute, 1);
  assert.equal(resolved.limitScopes.length, 1);
  assert.equal(resolved.limitScopes[0].key, 'agent-agent-a');

  await waitFor(async () => {
    const log = await readAuditLog(root, { log: 'gate' });
    return log.items.find((item) => item.type === 'scope-limit' && item.code === 'SCOPE_LIMIT' && item.field === 'requestsPerMinute');
  });

  const listed = await waitFor(() => {
    const page = handle.listRequests({ scope: 'agent:agent-a' });
    return page.items.length === 2 && page.items[0].usage ? page : null;
  });
  assert.equal(listed.total, 2);
  assert.equal(listed.items[0].status, 200);
  assert.deepEqual(listed.items[0].usage, { input: 1, cached: 0, output: 2, cost: null });
  assert.equal(listed.items[1].status, 429);
  assert.equal(listed.items[1].limited, true);
  assert.equal(listed.items[1].limit.field, 'requestsPerMinute');
  assert.equal(handle.listRequests({ scope: 'agent:agent-a', limit: 1 }).items.length, 1);
  const pageTwo = handle.listRequests({ scope: 'agent:agent-a', cursor: 1 });
  assert.equal(pageTwo.items.length, 1);
  assert.equal(pageTwo.items[0].seq, 2);
  assert.equal(handle.listRequests({ scope: 'agent:unknown' }).total, 0);

  const view = handle.limitsView({ agent: 'agent-a' });
  assert.equal(view.memory, false);
  assert.equal(view.durable, true);
  assert.equal(view.state.schema, 'wings-limits/v2');
  assert.ok(view.state.path.endsWith(path.join('state', 'limits', 'default.json')));
  assert.equal(view.resolved.context.agent, 'agent-a');
  assert.equal(view.resolved.limits.requestsPerMinute, 1);
  assert.equal(view.resolved.scopes[0].key, 'agent-agent-a');
  assert.equal(view.resolved.scopes[0].usage.requests.remaining, 0);
  assert.equal(view.configured.find((entry) => entry.auditId === 'agent-agent-a').limits.requestsPerMinute, 1);
  assert.ok(view.tracked.some((row) => row.key === 'agent-agent-a'));
  assert.ok(view.recent.some((event) => event.field === 'requestsPerMinute'));
  const row = handle.status().events[0];
  assert.equal(row.status, 429);
  assert.equal(row.limited, true);
  assert.equal(row.limit.field, 'requestsPerMinute');
  await handle.dispose();
});

test('runtime releases a request reservation when response observation fails', async (t) => {
  const root = await makeRoot(t);
  let upstream = 0;
  const host = {
    fetch: async () => {
      upstream += 1;
      if (upstream === 1) {
        const locked = new Response('data: held\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
        locked.body.getReader();
        return locked;
      }
      return jsonResponse();
    },
  };
  const handle = attach(host, { root, audit: false, watch: false });
  t.after(() => handle.dispose());
  handle.setScope('agent', 'agent-a', { limits: { maxConcurrentRequests: 1 } });
  await assert.rejects(() => sendChat(host, { 'x-deepseek-harness-agent-id': 'agent-a' }), /locked|read|body/i);
  const next = await sendChat(host, { 'x-deepseek-harness-agent-id': 'agent-a' });
  assert.equal(next.status, 200);
});

test('workspace limits apply across sessions and workspaces stay isolated', async (t) => {
  const root = await makeRoot(t);
  let upstream = 0;
  const host = { fetch: async () => { upstream += 1; return jsonResponse(); } };
  const handle = attach(host, { root, audit: false, watch: false });
  t.after(() => handle.dispose());
  handle.setScope('workspace', 'ws-1', { limits: { requestsPerMinute: 1 } });
  handle.setScope('workspace', 'ws-2', { limits: { requestsPerMinute: 1 } });

  const headers = (session, workspace) => ({
    'x-deepseek-harness-workspace-id': workspace,
    'x-deepseek-harness-session-id': session,
  });
  const first = await sendChat(host, headers('session-1', 'ws-1'));
  assert.equal(first.status, 200);
  const second = await sendChat(host, headers('session-2', 'ws-1'));
  assert.equal(second.status, 429);
  const denied = await second.json();
  assert.equal(denied.error.code, 'SCOPE_LIMIT');
  assert.equal(denied.error.scopeKey, 'workspace-ws-1');
  assert.equal(upstream, 1);
  const other = await sendChat(host, headers('session-3', 'ws-2'));
  assert.equal(other.status, 200);
  assert.equal(upstream, 2);

  const records = handle.listRequests({ scope: 'workspace:ws-1' });
  assert.equal(records.total, 2);
  assert.ok(records.items.every((item) => item.context.workspace === 'ws-1'));
  assert.ok(records.items[0].scope.startsWith('session-'));
});

test('concurrent request slots return when streams end or are cancelled', async (t) => {
  const root = await makeRoot(t);
  const encoder = new TextEncoder();
  let streamCount = 0;
  let lastController = null;
  const host = {
    fetch: async () => {
      streamCount += 1;
      const stream = new ReadableStream({
        start(controller) {
          lastController = controller;
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hello world"}}]}\n\n'));
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  };
  const handle = attach(host, { root, audit: false, watch: false });
  t.after(() => handle.dispose());
  handle.setScope('agent', 'agent-a', { limits: { maxConcurrentRequests: 1 } });
  const body = { model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] };

  const first = await sendChat(host, { 'x-deepseek-harness-agent-id': 'agent-a' }, body);
  assert.equal(first.status, 200);
  const second = await sendChat(host, { 'x-deepseek-harness-agent-id': 'agent-a' }, body);
  assert.equal(second.status, 429);
  assert.equal((await second.json()).error.field, 'maxConcurrentRequests');
  assert.equal(handle.limitsView({ agent: 'agent-a' }).tracked.find((row) => row.key === 'agent-agent-a').activeRequests, 1);

  await first.body.cancel();
  await waitFor(() => !handle.limitsView({ agent: 'agent-a' }).tracked.some((row) => row.key === 'agent-agent-a' && row.activeRequests > 0));
  const third = await sendChat(host, { 'x-deepseek-harness-agent-id': 'agent-a' }, body);
  assert.equal(third.status, 200);
  lastController.close();
  await third.text();
  await waitFor(() => !handle.limitsView({ agent: 'agent-a' }).tracked.some((row) => row.key === 'agent-agent-a' && row.activeRequests > 0));
  assert.equal(streamCount, 2);
});

test('target call windows, byte budgets, zero limits, and policy pack limits are enforced', async (t) => {
  const root = await makeRoot(t);
  let upstream = 0;
  const host = { fetch: async () => { upstream += 1; return jsonResponse(); } };
  const handle = attach(host, { root, audit: false, watch: false });
  t.after(() => handle.dispose());
  handle.setScope('agent', 'targets-a', { limits: { maxTargetCallsPerWindow: 1, windowSeconds: 60 } });
  handle.setScope('agent', 'bytes-a', { limits: { maxBytes: 1 } });
  handle.setScope('agent', 'zero-a', { limits: { maxConcurrentRequests: 0 } });

  assert.equal((await sendChat(host, { 'x-deepseek-harness-agent-id': 'targets-a' })).status, 200);
  const capped = await sendChat(host, { 'x-deepseek-harness-agent-id': 'targets-a' });
  assert.equal(capped.status, 429);
  const cappedBody = await capped.json();
  assert.equal(cappedBody.error.field, 'maxTargetCallsPerWindow');
  assert.equal(upstream, 1);

  const bytes = await sendChat(host, { 'x-deepseek-harness-agent-id': 'bytes-a' });
  assert.equal(bytes.status, 429);
  assert.equal((await bytes.json()).error.field, 'maxBytes');
  assert.equal(upstream, 1);

  const zero = await sendChat(host, { 'x-deepseek-harness-agent-id': 'zero-a' });
  assert.equal(zero.status, 429);
  assert.equal((await zero.json()).error.field, 'maxConcurrentRequests');
  assert.equal(upstream, 1);

  const packRoot = await makeRoot(t, {
    policyPack: { id: 'limited-pack', version: 1, limits: { requestsPerMinute: 1 } },
  });
  let packUpstream = 0;
  const packHost = { fetch: async () => { packUpstream += 1; return jsonResponse(); } };
  const packHandle = attach(packHost, { root: packRoot, audit: false, watch: false });
  t.after(() => packHandle.dispose());
  const packResolved = packHandle.resolveScope({});
  assert.equal(packResolved.limits.requestsPerMinute, 1);
  assert.equal(packResolved.limitScopes[0].key, 'instance-default');
  assert.equal(packHandle.planPolicy({}).limits.requestsPerMinute, 1);
  assert.equal((await sendChat(packHost)).status, 200);
  const packCapped = await sendChat(packHost);
  assert.equal(packCapped.status, 429);
  assert.equal((await packCapped.json()).error.code, 'SCOPE_LIMIT');
  assert.equal(packUpstream, 1);
});

test('panel routes expose limits, request cursors, scope updates, and 429 headers', async (t) => {
  const root = await makeRoot(t);
  const host = { fetch: async () => jsonResponse() };
  const handle = attach(host, { root, audit: false, watch: false });
  const routes = attachRoutes({ get: () => null }, {
    base: { root, audit: false },
    resolveRoot: () => root,
    logger: quietLogger,
    arm: handle.arm,
    liveTransport: handle.live,
    gate: handle.gate,
    transport: handle,
    instanceId: 'default',
  });
  t.after(() => handle.dispose());

  async function call(method, sub, body) {
    const raw = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = {
      method,
      url: `${ROUTE_PREFIX}${sub}`,
      headers: {},
      async *[Symbol.asyncIterator]() { if (raw) yield raw; },
      resume() {},
    };
    const state = { status: 0, body: '', headers: {} };
    const res = {
      set statusCode(value) { state.status = value; },
      get statusCode() { return state.status; },
      setHeader(key, value) { state.headers[String(key).toLowerCase()] = String(value); },
      end(chunk) { if (chunk !== undefined) state.body += String(chunk); },
    };
    await routes.handle(req, res);
    return { status: state.status, headers: state.headers, wire: state.body ? JSON.parse(state.body) : null };
  }

  const saved = await call('POST', '/scopes', { level: 'agent', id: 'agent-a', limits: { requestsPerMinute: 5, maxConcurrentRequests: 2 } });
  assert.equal(saved.status, 200);
  assert.equal(saved.wire.value.entry.patch.limits.requestsPerMinute, 5);
  const config = readWingsConfig(root).config;
  assert.equal(config.scopes.levels.agent['agent-a'].limits.requestsPerMinute, 5);
  const invalid = await call('POST', '/scopes', { level: 'agent', id: 'agent-a', limits: { requestsPerMinute: -1 } });
  assert.equal(invalid.status, 400);

  const limits = await call('GET', '/limits?agent=agent-a');
  assert.equal(limits.status, 200);
  assert.equal(limits.wire.ok, true);
  assert.equal(limits.wire.value.memory, false);
  assert.equal(limits.wire.value.durable, true);
  assert.equal(limits.wire.value.state.schema, 'wings-limits/v2');
  assert.equal(limits.wire.value.stateSchema, 'wings-limits/v2');
  assert.equal(limits.wire.value.statePath, limits.wire.value.state.path);
  assert.equal(limits.wire.value.resolved.context.agent, 'agent-a');
  assert.equal(limits.wire.value.resolved.limits.requestsPerMinute, 5);
  assert.equal(limits.wire.value.resolved.scopes[0].key, 'agent-agent-a');
  assert.equal(limits.wire.value.configured.find((entry) => entry.auditId === 'agent-agent-a').limits.maxConcurrentRequests, 2);

  assert.equal((await sendChat(host, { 'x-deepseek-harness-agent-id': 'agent-a' })).status, 200);
  assert.equal((await sendChat(host, { 'x-deepseek-harness-agent-id': 'agent-a' })).status, 200);
  const firstPage = await call('GET', '/requests?scope=agent:agent-a&limit=1');
  assert.equal(firstPage.status, 200);
  assert.equal(firstPage.wire.value.items.length, 1);
  assert.equal(firstPage.wire.value.hasMore, true);
  assert.equal(firstPage.wire.value.nextCursor, 1);
  const secondPage = await call('GET', '/requests?scope=agent:agent-a&cursor=1&limit=1');
  assert.equal(secondPage.wire.value.items.length, 1);
  assert.equal(secondPage.wire.value.items[0].seq, 2);
  assert.equal(secondPage.wire.value.hasMore, false);

  routes.hub.submitJob = async () => {
    const error = new Error('scope limit exceeded');
    error.code = 'SCOPE_LIMIT';
    error.status = 429;
    error.retryAfter = 3;
    throw error;
  };
  const rejected = await call('POST', '/jobs', { goal: 'limited job' });
  assert.equal(rejected.status, 429);
  assert.equal(rejected.headers['retry-after'], '3');
  assert.equal(rejected.wire.ok, false);
  assert.equal(rejected.wire.error.code, 'SCOPE_LIMIT');
  assert.match(rejected.wire.error.message, /scope limit exceeded/);
});

test('job creation reserves run slots, rejects or queues per denyMode, and audits rejections', async (t) => {
  const root = await tmp('wings-limits-jobs-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const scopeStore = createScopeStore({ instance: 'default' });
  scopeStore.set('agent', 'agent-a', { limits: { maxConcurrentRuns: 1, denyMode: 'reject' } });
  scopeStore.set('agent', 'agent-q', { limits: { maxConcurrentRuns: 1, denyMode: 'queue' } });
  const manager = createLimitManager();
  const auditEvents = [];
  const limitHost = {
    manager,
    resolve: (scope) => scopeStore.resolve(scope, { armed: true, policy: loadPolicy({}), limits: {} }),
    audit: (_scopeState, entry) => auditEvents.push(entry),
  };
  const gates = new Map();
  const runner = async ({ job }) => {
    await gates.get(job.runId).promise;
    return { result: { best: null, history: [], artifacts: [], calls: { target: 0 } } };
  };
  const makeGate = (runId) => {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    gates.set(runId, { promise, resolve });
  };
  const jobManager = createJobManager({ root: () => root, limits: limitHost });

  makeGate('r1');
  const first = await jobManager.submitJob({ goal: 'goal one', runId: 'r1', scope: { agent: 'agent-a' }, runner });
  await waitFor(async () => (await jobManager.getJob(first.id)).status === 'running');
  await assert.rejects(
    () => jobManager.submitJob({ goal: 'goal two', runId: 'r2', scope: { agent: 'agent-a' }, runner }),
    (error) => error.code === 'SCOPE_LIMIT' && error.status === 429 && error.retryAfter >= 1,
  );
  assert.ok(auditEvents.some((entry) => entry.phase === 'job-submit' && entry.field === 'maxConcurrentRuns'));

  makeGate('r3');
  const otherScope = await jobManager.submitJob({ goal: 'goal three', runId: 'r3', scope: { agent: 'agent-b' }, runner });
  await waitFor(async () => (await jobManager.getJob(otherScope.id)).status === 'running');
  gates.get('r1').resolve();
  await waitFor(async () => (await jobManager.getJob(first.id)).status === 'done');
  makeGate('r4');
  const afterRelease = await jobManager.submitJob({ goal: 'goal four', runId: 'r4', scope: { agent: 'agent-a' }, runner });
  assert.equal(afterRelease.status, 'running');
  gates.get('r4').resolve();
  gates.get('r3').resolve();
  await waitFor(async () => (await jobManager.getJob(afterRelease.id)).status === 'done' && (await jobManager.getJob(otherScope.id)).status === 'done');

  makeGate('q1');
  makeGate('q2');
  const queuedFirst = await jobManager.submitJob({ goal: 'queue one', runId: 'q1', scope: { agent: 'agent-q' }, runner });
  const queuedSecond = await jobManager.submitJob({ goal: 'queue two', runId: 'q2', scope: { agent: 'agent-q' }, runner });
  await waitFor(async () => (await jobManager.getJob(queuedFirst.id)).status === 'running');
  assert.equal((await jobManager.getJob(queuedSecond.id)).status, 'queued');
  gates.get('q1').resolve();
  await waitFor(async () => (await jobManager.getJob(queuedSecond.id)).status === 'running');
  gates.get('q2').resolve();
  await waitFor(async () => (await jobManager.getJob(queuedFirst.id)).status === 'done' && (await jobManager.getJob(queuedSecond.id)).status === 'done');

  scopeStore.set('agent', 'blocked', { limits: { maxConcurrentRuns: 0, denyMode: 'reject' } });
  const hubAudits = [];
  const hub = createHub({
    ctx: null,
    base: { mode: 'offline' },
    resolveRoot: () => root,
    logger: quietLogger,
    instanceId: 'default',
    limits: {
      manager,
      resolve: (scope) => scopeStore.resolve(scope, { armed: true, policy: loadPolicy({}), limits: {} }),
      audit: (_scopeState, entry) => hubAudits.push(entry),
    },
  });
  await assert.rejects(
    () => hub.submitJob({ goal: 'blocked goal', scope: { agent: 'blocked' } }),
    (error) => error.code === 'SCOPE_LIMIT' && error.status === 429,
  );
  assert.ok(hubAudits.some((entry) => entry.field === 'maxConcurrentRuns' && entry.phase === 'job-submit'));
});
