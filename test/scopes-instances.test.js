import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { attach } from '../lib/transport.js';
import { createScopeStore } from '../lib/scopes.js';
import {
  createInstance,
  createInstanceRegistry,
  registerInstance,
  runtimeRegistry,
} from '../lib/instances.js';
import { attachRoutes, ROUTE_PREFIX } from '../lib/routes.js';
import { readAuditLog, listAuditScopes } from '../lib/audit.js';
import { ARM_SECTION_NAME, armSectionName, attachArmSection, armSectionStatus, createArm } from '../lib/arm.js';

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };
const jsonResponse = () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
  status: 200,
  headers: { 'content-type': 'application/json' },
});
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(routes, method, sub, body, headers = {}) {
  const buf = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const req = {
    method,
    url: `${ROUTE_PREFIX}${sub}`,
    headers,
    async *[Symbol.asyncIterator]() { if (buf) yield buf; },
    resume() {},
  };
  const state = { status: 0, body: '' };
  const res = {
    set statusCode(value) { state.status = value; },
    get statusCode() { return state.status; },
    setHeader() {},
    end(chunk) { if (chunk !== undefined) state.body += String(chunk); },
  };
  await routes.handle(req, res);
  return { status: state.status, wire: state.body ? JSON.parse(state.body) : null };
}

test('scope store resolves instance, workspace, agent, and session layers in order', () => {
  const store = createScopeStore({ instance: 'inst-a' });
  store.set('instance', 'inst-a', { armed: false, policy: { preset: 'creative' } });
  store.set('workspace', 'ws-1', { armed: true, policy: { strategy: 'global-instruct' } });
  store.set('agent', 'agent-1', { armed: true, legacyPreset: 'concise' });
  store.set('session', 'sess-1', { armed: false, legacyPreset: 'review', policy: { seed: 7 } });

  const full = store.resolve({ workspace: 'ws-1', agent: 'agent-1', session: 'sess-1' }, {
    armed: true,
    policy: { strategy: 'portable', preset: 'route' },
    legacyPreset: 'observe',
  });
  assert.equal(full.scope.level, 'session');
  assert.equal(full.scope.id, 'sess-1');
  assert.equal(full.scope.auditId, 'session-sess-1');
  assert.equal(full.armed, false);
  assert.equal(full.legacyPreset, 'review');
  assert.equal(full.policy.strategy, 'global-instruct');
  assert.equal(full.policy.preset, 'creative');
  assert.equal(full.policy.seed, 7);
  assert.deepEqual(full.applied.map((item) => item.level), ['instance', 'workspace', 'agent', 'session']);

  const agent = store.resolve({ workspace: 'ws-1', agent: 'agent-1' }, {
    armed: false,
    policy: { strategy: 'portable', preset: 'route' },
    legacyPreset: 'observe',
  });
  assert.equal(agent.scope.level, 'agent');
  assert.equal(agent.scope.auditId, 'agent-agent-1');
  assert.equal(agent.armed, true);
  assert.equal(agent.legacyPreset, 'concise');
  assert.equal(agent.policy.strategy, 'global-instruct');
  assert.equal(agent.policy.preset, 'creative');

  const workspace = store.resolve({ workspace: 'ws-1' }, { armed: false, policy: { preset: 'route' } });
  assert.equal(workspace.scope.level, 'workspace');
  assert.equal(workspace.legacyPreset, undefined);
  assert.equal(workspace.armed, true);

  const listing = store.list();
  assert.equal(listing.instance, 'inst-a');
  assert.equal(listing.entries.length, 4);
  assert.ok(listing.entries.some((entry) => entry.auditId === 'instance-inst-a'));
  assert.equal(store.clear('agent', 'agent-1'), true);
  assert.equal(store.get('agent', 'agent-1'), null);
  assert.throws(() => store.set('bogus', 'x', { armed: true }), /scope level/);
  assert.throws(() => store.set('agent', '', { armed: true }), /scope requires an id/);
});

test('runtime scope overrides armed/legacy preset and writes scoped audit logs', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-scoped-audit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const seen = [];
  const host = {
    fetch: async (request) => {
      seen.push(await request.json());
      return jsonResponse();
    },
  };
  const h = attach(host, { root, audit: true, scopedAudit: true });
  t.after(() => h.dispose());
  h.setScope('agent', 'agent-quiet', { armed: false, legacyPreset: 'review', policy: { preset: 'creative' } });
  const resolved = h.resolveScope({ agent: 'agent-quiet' });
  assert.equal(resolved.armed, false);
  assert.equal(resolved.legacyPreset, 'review');
  assert.equal(resolved.policy.preset, 'creative');

  const send = (extraHeaders = {}) => host.fetch(new Request('https://api.example.test/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...extraHeaders },
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }),
  }));
  await send({ 'x-deepseek-harness-agent-id': 'agent-quiet' });
  assert.match(seen[0].messages[0].content, /\[Wings preference\]/);
  assert.equal(seen[0].messages[0].role, 'system');

  await send();
  assert.equal(seen[1].messages[0].role, 'system');
  assert.doesNotMatch(seen[1].messages[0].content, /\[Wings preference\]/);
  const quietRow = h.status().events.find((row) => row.scope === 'agent-agent-quiet');
  assert.ok(quietRow);
  h.setScope('agent', 'agent-audit', { legacyPreset: 'concise', policy: { strategy: 'legacy-hcot', preset: 'creative' } });
  await send({ 'x-deepseek-harness-agent-id': 'agent-audit' });
  assert.match(seen[2].messages[0].content, /\[Wings preference\]/);
  const scopedRow = h.status().events.find((row) => row.scope === 'agent-agent-audit');
  assert.ok(scopedRow);
  assert.equal(scopedRow.scopeLevel, 'agent');

  let scoped = { items: [] };
  let gateScope = { items: [] };
  const deadline = Date.now() + 3000;
  while ((!scoped.items.length || !gateScope.items.length) && Date.now() < deadline) {
    scoped = await readAuditLog(root, { log: 'live', scope: 'agent-agent-audit' });
    gateScope = await readAuditLog(root, { log: 'gate', scope: 'agent-agent-audit' });
    if (!scoped.items.length || !gateScope.items.length) await wait(10);
  }
  assert.ok(scoped.items.length > 0);
  assert.equal(scoped.items[0].mode, 'dual-static');
  assert.ok(gateScope.items.some((item) => item.debug === 'matched'));
  assert.equal((await readAuditLog(root, { log: 'live' })).items.length, 0);
  const dirs = await listAuditScopes(root);
  assert.ok(dirs.includes('agent-agent-audit'));
  assert.ok(dirs.includes('agent-agent-quiet'));
});

test('runtime instance registry isolates runtime state and restores its target on dispose', async (t) => {
  const rootA = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-inst-a-'));
  const rootB = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-inst-b-'));
  t.after(() => Promise.all([fs.rm(rootA, { recursive: true, force: true }), fs.rm(rootB, { recursive: true, force: true })]));
  const seenA = [];
  const seenB = [];
  const fetchA = async (request) => { seenA.push(await request.json()); return jsonResponse(); };
  const fetchB = async (request) => { seenB.push(await request.json()); return jsonResponse(); };
  const hostA = { fetch: fetchA };
  const hostB = { fetch: fetchB };
  const registry = createInstanceRegistry();
  const alpha = createInstance({ id: 'alpha', root: rootA, config: { audit: false }, target: hostA, registry });
  const beta = createInstance({ id: 'beta', root: rootB, config: { audit: false }, target: hostB, registry });
  t.after(() => { alpha.dispose(); beta.dispose(); });

  assert.equal(registry.size, 2);
  assert.deepEqual(registry.list().map((item) => item.id).sort(), ['alpha', 'beta']);
  assert.equal(alpha.handle.instanceId, 'alpha');
  assert.equal(alpha.handle.scopedAudit, true);
  alpha.setScope('agent', 'agent-1', { armed: false });
  assert.equal(alpha.handle.resolveScope({ agent: 'agent-1' }).armed, false);
  assert.equal(beta.handle.resolveScope({ agent: 'agent-1' }).armed, true);

  const send = (host, agent) => host.fetch(new Request('https://api.example.test/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-deepseek-harness-agent-id': agent },
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }),
  }));
  await send(hostA, 'agent-1');
  await send(hostB, 'agent-1');
  assert.equal(seenA[0].messages[0].role, 'user');
  assert.equal(seenB[0].messages[0].role, 'system');
  assert.equal(alpha.handle.status().events.length, 1);
  assert.equal(beta.handle.status().events.length, 1);
  assert.equal(alpha.handle.status().events[0].scope, 'agent-agent-1');

  alpha.dispose();
  assert.equal(hostA.fetch, fetchA);
  assert.equal(registry.get('alpha'), null);
  assert.equal(registry.get('beta')?.handle, beta.transport);
  await send(hostB, 'agent-1');
  assert.equal(seenB.length, 2);
});

test('panel routes select instances and expose scopes, audit, doctor, and instance metadata', async (t) => {
  const rootDefault = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-routes-default-'));
  const rootAlpha = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-routes-alpha-'));
  t.after(() => Promise.all([fs.rm(rootDefault, { recursive: true, force: true }), fs.rm(rootAlpha, { recursive: true, force: true })]));
  const defaultHost = { fetch: async () => jsonResponse() };
  const alphaHost = { fetch: async () => jsonResponse() };
  const defaultHandle = attach(defaultHost, { root: rootDefault, audit: false, instanceId: 'default' });
  t.after(() => defaultHandle.dispose());
  const registry = createInstanceRegistry();
  registerInstance('default', {
    handle: defaultHandle,
    root: rootDefault,
    arm: defaultHandle.arm,
    gate: defaultHandle.gate,
    transport: defaultHandle,
    liveTransport: defaultHandle.live,
    scopeStore: defaultHandle.scopeStore,
  }, { registry });
  const alpha = createInstance({ id: 'alpha', root: rootAlpha, config: { audit: false }, target: alphaHost, registry });
  t.after(() => alpha.dispose());
  const routes = attachRoutes({ get: () => null }, {
    base: { root: rootDefault, audit: false },
    resolveRoot: () => rootDefault,
    logger: quietLogger,
    arm: defaultHandle.arm,
    liveTransport: defaultHandle.live,
    gate: defaultHandle.gate,
    transport: defaultHandle,
    instances: registry,
    instanceId: 'default',
  });
  t.after(() => routes.armSection?.dispose?.());

  const instances = await call(routes, 'GET', '/instances');
  assert.equal(instances.wire.ok, true);
  assert.equal(instances.wire.value.active, 'default');
  assert.deepEqual(instances.wire.value.items.map((item) => item.id).sort(), ['alpha', 'default']);

  const defaultState = await call(routes, 'GET', '/state');
  assert.equal(defaultState.wire.value.config.root, rootDefault);
  const alphaState = await call(routes, 'GET', '/state?instance=alpha');
  assert.equal(alphaState.wire.value.config.root, rootAlpha);
  const unknown = await call(routes, 'GET', '/state?instance=missing');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.wire.error.code, 'UNKNOWN_INSTANCE');

  const setScope = await call(routes, 'POST', '/scopes?instance=alpha', { level: 'agent', id: 'agent-a', armed: false });
  assert.equal(setScope.wire.ok, true);
  assert.equal(setScope.wire.value.entry.level, 'agent');
  const alphaScopes = await call(routes, 'GET', '/scopes?instance=alpha');
  assert.equal(alphaScopes.wire.value.instance, 'alpha');
  assert.equal(alphaScopes.wire.value.scopes.entries.length, 1);
  assert.equal(alpha.handle.resolveScope({ agent: 'agent-a' }).armed, false);
  const defaultScopes = await call(routes, 'GET', '/scopes');
  assert.equal(defaultScopes.wire.value.scopes.entries.length, 0);
  const cleared = await call(routes, 'POST', '/scopes?instance=alpha', { action: 'clear', level: 'agent', id: 'agent-a' });
  assert.equal(cleared.wire.value.removed, true);

  const audit = await call(routes, 'GET', '/audit?instance=alpha&scope=agent-agent-a');
  assert.equal(audit.wire.ok, true);
  const doctor = await call(routes, 'GET', '/doctor?instance=alpha');
  assert.equal(doctor.wire.ok, true);
  assert.ok(Array.isArray(doctor.wire.value.instances));
  assert.deepEqual(doctor.wire.value.instances.map((item) => item.id).sort(), ['alpha', 'default']);
  assert.ok(doctor.wire.value.checks.some((check) => check.id === 'instances'));
  const pack = await call(routes, 'GET', '/policy-pack');
  assert.equal(pack.wire.ok, true);
  assert.equal(pack.wire.value.policyPack.id, 'builtin');
  const evalSummary = await call(routes, 'GET', '/eval/summary');
  assert.equal(evalSummary.wire.ok, true);
  assert.ok(Array.isArray(evalSummary.wire.value.items));

  const headerState = await call(routes, 'GET', '/state', undefined, { 'x-wings-instance': 'alpha' });
  assert.equal(headerState.wire.value.config.root, rootAlpha);
});

test('arm section names isolate additional runtime instances', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-arm-name-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  assert.equal(armSectionName('default'), ARM_SECTION_NAME);
  assert.equal(armSectionName('work'), `${ARM_SECTION_NAME}:work`);
  const arm = createArm({ root });
  let registered = null;
  const fakeCtx = {
    get(name) {
      if (name !== 'systemPrompt') throw new Error('cannot get property without inject');
      return {
        section(section) { registered = section; return () => { registered = null; }; },
      };
    },
  };
  const section = attachArmSection(fakeCtx, arm, { name: armSectionName('work'), logger: quietLogger });
  t.after(() => section.dispose?.());
  assert.equal(section.registered, true);
  assert.equal(registered.name, `${ARM_SECTION_NAME}:work`);
  assert.equal(armSectionStatus(`${ARM_SECTION_NAME}:work`).registered, true);
  section.dispose();
  assert.equal(armSectionStatus(`${ARM_SECTION_NAME}:work`).reason, 'disposed');
});

test('default runtime registry remains exported', () => {
  assert.equal(typeof runtimeRegistry.list, 'function');
});
