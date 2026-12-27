import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { attach } from '../lib/runtime.js';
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
import {
  INSTANCE_SCHEMA,
  heartbeatInstance,
  instancePresencePath,
  listInstancePresence,
  readInstancePresence,
  removeInstancePresence,
  writeInstancePresence,
} from '../lib/state/instances.js';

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
  store.set('workspace', 'ws-1', { armed: true, policy: { strategy: 'off' } });
  store.set('agent', 'agent-1', { armed: true, policy: { preset: 'creative' } });
  store.set('session', 'sess-1', { armed: false, policy: { seed: 7 } });

  const full = store.resolve({ workspace: 'ws-1', agent: 'agent-1', session: 'sess-1' }, {
    armed: true,
    policy: { strategy: 'portable', preset: 'route' },
  });
  assert.equal(full.scope.level, 'session');
  assert.equal(full.scope.id, 'sess-1');
  assert.equal(full.scope.auditId, 'session-sess-1');
  assert.equal(full.armed, false);
  assert.equal('legacyPreset' in full, false);
  assert.equal(full.policy.strategy, 'off');
  assert.equal(full.policy.preset, 'creative');
  assert.equal(full.policy.seed, 7);
  assert.deepEqual(full.applied.map((item) => item.level), ['instance', 'workspace', 'agent', 'session']);

  const agent = store.resolve({ workspace: 'ws-1', agent: 'agent-1' }, {
    armed: false,
    policy: { strategy: 'portable', preset: 'route' },
  });
  assert.equal(agent.scope.level, 'agent');
  assert.equal(agent.scope.auditId, 'agent-agent-1');
  assert.equal(agent.armed, true);
  assert.equal(agent.policy.strategy, 'off');
  assert.equal(agent.policy.preset, 'creative');

  const workspace = store.resolve({ workspace: 'ws-1' }, { armed: false, policy: { preset: 'route' } });
  assert.equal(workspace.scope.level, 'workspace');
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

test('runtime scope overrides armed and policy preset and writes scoped audit logs', async (t) => {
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
  h.setScope('agent', 'agent-quiet', { armed: false, policy: { preset: 'creative' } });
  const resolved = h.resolveScope({ agent: 'agent-quiet' });
  assert.equal(resolved.armed, false);
  assert.equal(resolved.policy.preset, 'creative');

  const send = (extraHeaders = {}) => host.fetch(new Request('https://api.example.test/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...extraHeaders },
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }),
  }));
  await send({ 'x-deepseek-harness-agent-id': 'agent-quiet' });
  assert.equal(seen[0].messages[0].role, 'user');
  assert.doesNotMatch(JSON.stringify(seen[0]), /\[Wings preference\]/);

  await send();
  assert.equal(seen[1].messages[0].role, 'system');
  assert.doesNotMatch(seen[1].messages[0].content, /\[Wings preference\]/);
  const quietRow = h.status().events.find((row) => row.scope === 'agent-agent-quiet');
  assert.ok(quietRow);
  h.setScope('agent', 'agent-audit', { policy: { strategy: 'portable', preset: 'creative' } });
  await send({ 'x-deepseek-harness-agent-id': 'agent-audit' });
  assert.equal(seen[2].messages[0].role, 'system');
  assert.doesNotMatch(seen[2].messages[0].content, /\[Wings preference\]/);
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
  assert.equal(scoped.items[0].mode, 'portable-system');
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


test('durable instance presence tracks createInstance, heartbeat, update, and dispose', async (t) => {
  const rootA = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-presence-a-'));
  const rootB = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-presence-b-'));
  t.after(() => Promise.all([
    fs.rm(rootA, { recursive: true, force: true }),
    fs.rm(rootB, { recursive: true, force: true }),
  ]));
  const registry = createInstanceRegistry();
  const alpha = createInstance({ id: 'alpha', root: rootA, config: { audit: false }, target: { fetch: async () => jsonResponse() }, registry });
  const beta = createInstance({ id: 'beta', root: rootB, config: { audit: false }, target: { fetch: async () => jsonResponse() }, registry });
  t.after(() => {
    if (registry.get('alpha')) alpha.dispose();
    if (registry.get('beta')) beta.dispose();
  });

  const record = readInstancePresence(rootA, 'alpha');
  assert.equal(record.schema, INSTANCE_SCHEMA);
  assert.equal(record.schema, 'wings-instance/v2');
  assert.equal(record.version, 2);
  assert.equal(record.id, 'alpha');
  assert.equal(record.instanceId, 'alpha');
  assert.equal(record.root, path.resolve(rootA));
  assert.equal(record.pid, process.pid);
  assert.equal(record.active, true);
  assert.equal(record.stoppedAt, null);
  for (const field of ['createdAt', 'updatedAt', 'heartbeatAt', 'startedAt']) {
    assert.equal(Number.isFinite(Date.parse(record[field])), true, field);
  }
  assert.deepEqual(listInstancePresence(rootA).map((row) => row.id), ['alpha']);
  assert.deepEqual(listInstancePresence(rootA, { root: rootA }).map((row) => row.id), ['alpha']);
  assert.deepEqual(listInstancePresence(rootA, { root: rootB }), []);
  assert.deepEqual(listInstancePresence(rootB, { root: rootB }).map((row) => row.id), ['beta']);
  assert.equal(Array.isArray(readInstancePresence(rootA)), true);
  assert.equal(readInstancePresence(rootA, 'missing'), null);

  const before = record.heartbeatAt;
  await wait(5);
  const beat = heartbeatInstance(rootA, 'alpha', { note: 'tick' });
  assert.equal(beat.schema, INSTANCE_SCHEMA);
  assert.equal(beat.note, 'tick');
  assert.notEqual(beat.heartbeatAt, before);
  assert.equal(Date.parse(beat.heartbeatAt) >= Date.parse(before), true);
  assert.equal(readInstancePresence(rootA, 'alpha').heartbeatAt, beat.heartbeatAt);
  assert.equal(heartbeatInstance(rootA, 'missing'), null);
  assert.equal(heartbeatInstance(rootA, ''), null);

  registry.update('alpha', { active: false });
  const stopped = readInstancePresence(rootA, 'alpha');
  assert.equal(stopped.active, false);
  assert.equal(typeof stopped.stoppedAt, 'string');
  registry.update('alpha', { active: true });
  const running = readInstancePresence(rootA, 'alpha');
  assert.equal(running.active, true);
  assert.equal(running.stoppedAt, null);

  const paused = heartbeatInstance(rootA, 'alpha', { active: false });
  assert.equal(paused.active, false);
  assert.equal(typeof paused.stoppedAt, 'string');
  const resumed = heartbeatInstance(rootA, 'alpha', { active: true });
  assert.equal(resumed.active, true);
  assert.equal(resumed.stoppedAt, null);

  alpha.dispose();
  assert.equal(readInstancePresence(rootA, 'alpha'), null);
  assert.deepEqual(listInstancePresence(rootA), []);
  assert.equal(readInstancePresence(rootB, 'beta').id, 'beta');
  beta.dispose();
  assert.equal(readInstancePresence(rootB, 'beta'), null);
});

test('instance presence helpers validate records, repair corrupt files, and support unsafe ids', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-presence-helpers-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  assert.throws(() => writeInstancePresence(root, {}), /requires an id/);
  assert.throws(() => writeInstancePresence(root, { id: '   ' }), /requires an id/);
  assert.equal(removeInstancePresence(root, 'absent'), false);
  assert.equal(heartbeatInstance(root, 'absent'), null);

  const written = writeInstancePresence(root, {
    id: 'gamma',
    instanceId: 'gamma-1',
    root,
    pid: 4242,
    active: true,
    createdAt: '2025-01-01T00:00:00.000Z',
    startedAt: '2025-01-01T00:00:01.000Z',
  });
  assert.equal(written.schema, 'wings-instance/v2');
  assert.equal(written.instanceId, 'gamma-1');
  assert.equal(written.pid, 4242);
  assert.equal(written.createdAt, '2025-01-01T00:00:00.000Z');
  assert.equal(written.startedAt, '2025-01-01T00:00:01.000Z');
  assert.equal(written.stoppedAt, null);
  assert.deepEqual(readInstancePresence(root, 'gamma'), written);
  assert.equal(removeInstancePresence(root, 'gamma'), true);
  assert.equal(readInstancePresence(root, 'gamma'), null);
  assert.equal(removeInstancePresence(root, 'gamma'), false);

  const corruptFile = instancePresencePath(root, 'broken');
  await fs.mkdir(path.dirname(corruptFile), { recursive: true });
  await fs.writeFile(corruptFile, '{broken');
  assert.equal(readInstancePresence(root, 'broken'), null);
  assert.deepEqual(listInstancePresence(root), []);
  assert.equal(heartbeatInstance(root, 'broken'), null);
  const repaired = writeInstancePresence(root, { id: 'broken', root });
  assert.equal(readInstancePresence(root, 'broken').schema, INSTANCE_SCHEMA);
  assert.equal(repaired.id, 'broken');

  const unsafeId = 'team/a b';
  writeInstancePresence(root, { id: unsafeId, root });
  assert.equal(readInstancePresence(root, unsafeId).id, unsafeId);
  assert.ok(listInstancePresence(root).some((row) => row.id === unsafeId));
  assert.equal(path.basename(instancePresencePath(root, unsafeId)).startsWith('x-'), true);
  assert.equal(removeInstancePresence(root, unsafeId), true);
});

test('registerInstance and registry lifecycle keep presence consistent with memory entries', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-presence-registry-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const registry = createInstanceRegistry();
  let disposed = 0;
  const handle = { instanceId: 'default', dispose() { disposed += 1; } };
  registerInstance('default', { handle, root, active: true }, { registry });
  const record = readInstancePresence(root, 'default');
  assert.equal(record.instanceId, 'default');
  assert.equal(record.root, path.resolve(root));
  assert.equal(registry.list().find((item) => item.id === 'default').active, true);

  await wait(5);
  registry.update('default', { hub: { ok: true } });
  const updated = readInstancePresence(root, 'default');
  assert.equal(Date.parse(updated.heartbeatAt) >= Date.parse(record.heartbeatAt), true);
  assert.equal(updated.createdAt, record.createdAt);
  assert.equal(updated.startedAt, record.startedAt);
  assert.equal(registry.get('default').hub.ok, true);

  assert.equal(registry.remove('default', { other: true }), false);
  assert.equal(readInstancePresence(root, 'default').id, 'default');
  assert.equal(registry.dispose('default'), true);
  assert.equal(disposed, 1);
  assert.equal(readInstancePresence(root, 'default'), null);

  registerInstance('again', { handle: { dispose() { disposed += 1; } }, root }, { registry });
  assert.equal(readInstancePresence(root, 'again').id, 'again');
  registry.clear();
  assert.equal(readInstancePresence(root, 'again'), null);
  assert.equal(disposed, 2);
  assert.equal(registry.size, 0);

  const memory = createInstanceRegistry();
  const memHandle = { dispose() {} };
  memory.register('mem', { handle: memHandle });
  assert.equal(memory.get('mem').handle, memHandle);
  assert.equal(memory.update('mem', { tag: 'x' }).tag, 'x');
  assert.equal(memory.remove('mem'), true);
  assert.equal(memory.get('mem'), null);
  assert.equal(memory.remove('mem'), false);
  assert.equal(memory.dispose('mem'), false);
});
