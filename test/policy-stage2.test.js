import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { attach } from '../lib/runtime.js';
import { resolveEffectiveConfig } from '../lib/config.js';
import { createScopeStore } from '../lib/scopes.js';
import { loadPolicyPackFile, normalizePolicyPack, registerPolicyPack } from '../lib/policy-pack.js';
import { createPolicyLock, readPolicyLock, verifyPolicyLock, writePolicyLock } from '../lib/policy-lock.js';
import { parseScopeSelector, planPolicy } from '../lib/policy-plan.js';
import { migrateRoot } from '../lib/migrate.js';
import { apply } from '../index.js';
import { attachRoutes, ROUTE_PREFIX } from '../lib/routes.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BIN = path.join(ROOT, 'bin', 'wings.js');
const owner = { principal: { kind: 'owner' } };

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function makeRes() {
  const state = { status: 0, headers: {}, body: '' };
  const res = {
    get statusCode() { return state.status; },
    set statusCode(value) { state.status = value; },
    setHeader(key, value) { state.headers[String(key).toLowerCase()] = String(value); },
    writeHead(status, headers = {}) {
      state.status = status;
      for (const [key, value] of Object.entries(headers)) this.setHeader(key, value);
      return this;
    },
    end(chunk) { if (chunk !== undefined) state.body += String(chunk); return this; },
  };
  return { res, state };
}

function makeReq(method, url, body, headers = {}) {
  const raw = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return {
    method,
    url,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'POST' ? { 'sec-fetch-site': 'same-origin', 'x-wings-action': 'panel' } : {}),
      ...headers,
    },
    async *[Symbol.asyncIterator]() { if (raw) yield raw; },
    resume() {},
  };
}

async function panel(root) {
  const disposers = [];
  let route;
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    get: (name) => (name === 'connection' ? undefined : null),
    effect: (fn) => { disposers.push(fn()); },
    inject: (_, fn) => fn(ctx),
    webServer: {
      register: (next) => { route = next; return () => { route = null; }; },
    },
  };
  apply(ctx, { root, watch: false });
  const call = async (method, sub, body, options = {}) => {
    const { res, state } = makeRes();
    await route.handler(
      makeReq(method, route.path + sub, body, options.headers),
      res,
      options.peer === null ? undefined : (options.peer ?? owner),
    );
    return { status: state.status, wire: state.body ? JSON.parse(state.body) : null };
  };
  const cleanup = () => { for (const fn of disposers.reverse()) { try { fn?.(); } catch {} } };
  return { call, cleanup };
}

async function writePackRoot(root, pack, config = {}) {
  if (pack) await fs.writeFile(path.join(root, 'policy-pack.json'), JSON.stringify(pack));
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({
    schemaVersion: 3,
    revision: 0,
    armed: true,
    policy: {},
    ...(pack ? { policyPack: { file: 'policy-pack.json' } } : {}),
    ...config,
  }));
}

test('policy packs compose extends and overrides while v1 packs keep their shape', async (t) => {
  const dir = await tmp('wings-pack-compose-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'base.json'), JSON.stringify({
    id: 'base', version: 2, rules: { dryRun: true, retryAttempts: 5 }, policy: { seed: 7 }, categories: { alwaysAllow: ['base'] },
  }));
  const dispose = registerPolicyPack('stage2-inline', {
    id: 'stage2-inline', version: 2, rules: { enforce: false }, policy: { seed: 5 }, categories: { alwaysAllow: ['inline'] },
  });
  t.after(() => dispose());
  const pack = normalizePolicyPack({
    id: 'child',
    version: 3,
    extends: ['./base.json', { id: 'stage2-inline' }],
    rules: { onDeny: 'block' },
    overrides: { policy: { seed: 42 }, categories: { alwaysAllow: ['override'] } },
  }, { baseDir: dir });
  assert.equal(pack.rules.dryRun, true);
  assert.equal(pack.rules.retryAttempts, 5);
  assert.equal(pack.rules.enforce, false);
  assert.equal(pack.rules.onDeny, 'block');
  assert.equal(pack.policy.seed, 42);
  assert.deepEqual(pack.categories.alwaysAllow, ['override']);
  assert.deepEqual(pack.composition.extends.map((entry) => entry.id), ['base', 'stage2-inline']);
  assert.equal(pack.composition.hasOverrides, true);
  assert.deepEqual(pack.composition.policyOverrides, { seed: 42 });

  const v1 = normalizePolicyPack({ id: 'v1', rules: { dryRun: true } });
  assert.deepEqual(Object.keys(v1), ['schema', 'id', 'version', 'name', 'description', 'rules', 'categories', 'scope', 'policy']);
  assert.deepEqual(v1.composition.extends, []);
  assert.equal(v1.policy.seed, normalizePolicyPack({}).policy.seed);

  await fs.writeFile(path.join(dir, 'cycle.json'), JSON.stringify({ id: 'cycle', extends: ['./cycle.json'] }));
  assert.throws(() => loadPolicyPackFile(path.join(dir, 'cycle.json')), /extends cycle/);
});

test('scope id patterns prefer exact matches and resolve the most specific pattern', () => {
  const store = createScopeStore({ instance: 'inst-a' });
  store.set('agent', 'team-*', { policy: { preset: 'concise' } });
  store.set('agent', 'team-a*', { policy: { preset: 'review' } });
  store.set('agent', 'team-ab', { policy: { preset: 'creative' } });
  const exact = store.resolve({ agent: 'team-ab' }, { policy: {} });
  assert.equal(exact.policy.preset, 'creative');
  assert.equal(exact.applied.at(-1).pattern, false);
  assert.equal(exact.applied.at(-1).id, 'team-ab');
  const specific = store.resolve({ agent: 'team-abc' }, { policy: {} });
  assert.equal(specific.policy.preset, 'review');
  assert.equal(specific.applied.at(-1).id, 'team-a*');
  assert.equal(specific.applied.at(-1).pattern, true);
  const generic = store.resolve({ agent: 'team-x' }, { policy: {} });
  assert.equal(generic.policy.preset, 'concise');
  assert.equal(generic.applied.at(-1).id, 'team-*');

  const reloaded = createScopeStore({ instance: 'inst-a', data: store.serialize() });
  const rows = reloaded.list().entries;
  assert.equal(rows.find((row) => row.id === 'team-*').pattern, true);
  assert.equal(rows.find((row) => row.id === 'team-ab').pattern, false);
  assert.equal(reloaded.resolve({ agent: 'team-abc' }, { policy: {} }).policy.preset, 'review');
});

test('policy lock records the pack chain and reports mismatch or absence', async (t) => {
  const root = await tmp('wings-policy-lock-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'base.json'), JSON.stringify({ id: 'base', version: 2, rules: { dryRun: true } }));
  await writePackRoot(root, { id: 'p', version: 3, extends: ['./base.json'], rules: { dryRun: false } });
  const initial = resolveEffectiveConfig({ root, env: {} });
  assert.equal(initial.policyLock.status, 'absent');
  assert.deepEqual(initial.warnings, []);
  const created = createPolicyLock(root, initial);
  assert.equal(created.schema, 'wings-policy-lock/v1');
  assert.equal(created.pack.id, 'p');
  assert.equal(created.pack.version, 3);
  assert.equal(created.pack.file, 'policy-pack.json');
  assert.match(created.pack.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(created.extends, [{ id: 'base', version: 2 }]);

  const written = writePolicyLock(root, initial);
  assert.equal(written.file, path.join(root, 'wings-policy-lock.json'));
  assert.equal(readPolicyLock(root).present, true);
  const locked = resolveEffectiveConfig({ root, env: {} });
  assert.equal(locked.policyLock.status, 'ok');
  assert.equal(locked.policyLock.ok, true);
  assert.deepEqual(locked.warnings, []);

  await fs.writeFile(path.join(root, 'policy-pack.json'), JSON.stringify({ id: 'p', version: 4, rules: { dryRun: true } }));
  const changed = resolveEffectiveConfig({ root, env: {} });
  assert.equal(changed.policyLock.status, 'mismatch');
  assert.ok(changed.warnings.some((warning) => /policy lock mismatch/.test(warning)));
  await fs.rm(path.join(root, 'wings-policy-lock.json'));
  assert.equal(verifyPolicyLock(root, resolveEffectiveConfig({ root, env: {} })).status, 'absent');
});

test('planPolicy reports config, pack, and scope contributions for a sample context', async (t) => {
  const root = await tmp('wings-policy-plan-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'base.json'), JSON.stringify({ id: 'base', version: 2, policy: { seed: 7 } }));
  await writePackRoot(root, { id: 'p', version: 1, extends: ['./base.json'], overrides: { policy: { seed: 11 } } }, {
    scopes: { levels: { agent: { 'team-*': { policy: { preset: 'concise' } } } } },
  });
  const plan = planPolicy({ root, env: {}, context: { agent: 'team-a' } });
  assert.equal(plan.ok, true);
  assert.equal(plan.context.agent, 'team-a');
  assert.equal(plan.policy.seed, 11);
  assert.equal(plan.policy.preset, 'concise');
  assert.equal(plan.config.revision, 0);
  assert.match(plan.config.hash, /^[0-9a-f]{64}$/);
  assert.deepEqual(plan.applied.map((entry) => entry.source), ['config', 'policyPack', 'scope']);
  const scope = plan.applied.at(-1);
  assert.equal(scope.level, 'agent');
  assert.equal(scope.id, 'team-*');
  assert.equal(scope.pattern, true);
  assert.equal(scope.matchedId, 'team-a');
  assert.equal(scope.auditId, 'agent-team-a');
  assert.deepEqual(scope.patch, { policy: { preset: 'concise' } });
  assert.equal(plan.policyPack.lock.status, 'absent');

  const base = planPolicy({ root, env: {}, context: { agent: 'other' } });
  assert.deepEqual(base.applied.map((entry) => entry.source), ['config', 'policyPack']);
  assert.equal(base.policy.preset, 'route');
  assert.deepEqual(parseScopeSelector('workspace:ws-1,agent:team-*,session=s-1'), {
    workspace: 'ws-1', agent: 'team-*', session: 's-1',
  });
  assert.throws(() => parseScopeSelector('agent'), /invalid scope selector/);
});

test('runtime records config revisions, hashes, audit events, and preview contributions', async (t) => {
  const root = await tmp('wings-policy-runtime-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await writePackRoot(root, { id: 'p', version: 1, rules: { dryRun: true }, policy: { seed: 7 } }, {
    scopes: { levels: { agent: { 'team-*': { policy: { preset: 'concise' } } } } },
  });
  const host = { fetch: async () => new Response('{}', { headers: { 'content-type': 'application/json' } }) };
  const handle = attach(host, { root, audit: false, watch: false });
  t.after(() => handle.dispose());
  const initial = handle.reloadStatus();
  assert.equal(initial.configRevision, 0);
  assert.match(initial.configHash, /^[0-9a-f]{64}$/);
  const preview = handle.previewConfig({ agent: 'team-a' });
  assert.equal(preview.context.agent, 'team-a');
  assert.deepEqual(preview.applied.map((entry) => entry.source), ['config', 'policyPack', 'scope']);
  assert.equal(preview.applied.at(-1).id, 'team-*');

  handle.setScope('agent', 'team-b', { policy: { preset: 'review' } });
  const afterScope = JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8'));
  assert.equal(afterScope.revision, 1);
  assert.equal(afterScope.previousHash, initial.configHash);
  assert.deepEqual(afterScope.scopes.levels.agent['team-b'], { policy: { preset: 'review' } });
  assert.equal(handle.reloadStatus().configRevision, 1);
  assert.equal(handle.reloadStatus().lastReason, 'config:scope');
  assert.equal(handle.reloadStatus().previousConfigHash, initial.configHash);

  await handle.arm.setPolicy({ preset: 'creative' });
  assert.equal(handle.reloadStatus().configRevision, 2);
  assert.equal(handle.reloadStatus().lastReason, 'config:arm');
  const events = (await fs.readFile(path.join(root, 'config-audit.jsonl'), 'utf8'))
    .trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(events.map((event) => [event.event, event.kind, event.configRevision]), [
    ['config-write', 'scope', 1], ['config-write', 'arm', 2],
  ]);
  assert.equal(events[0].previousConfigHash, initial.configHash);
  assert.match(events[0].configHash, /^[0-9a-f]{64}$/);
  const plan = handle.planPolicy({ agent: 'team-a' });
  assert.equal(plan.policy.seed, 7);
  assert.equal(plan.policy.preset, 'concise');
  assert.equal(plan.applied.at(-1).id, 'team-*');
  const armPlan = handle.planPolicy({ agent: 'other' });
  assert.equal(armPlan.policy.preset, 'creative');
  assert.equal(armPlan.context.agent, 'other');
});

test('panel policy routes require owner and support plan, apply, conflicts, and rollback', async (t) => {
  const root = await tmp('wings-policy-routes-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await writePackRoot(root, { id: 'p', version: 1, rules: { dryRun: true }, policy: { seed: 7 } }, {
    scopes: { levels: { agent: { 'team-*': { policy: { preset: 'concise' } } } } },
  });
  const { call, cleanup } = await panel(root);
  t.after(cleanup);

  const plan = await call('GET', '/policy/plan?agent=team-a');
  assert.equal(plan.status, 200);
  assert.equal(plan.wire.value.policy.preset, 'concise');
  assert.deepEqual(plan.wire.value.applied.map((entry) => entry.source), ['config', 'policyPack', 'scope']);
  const badScope = await call('GET', '/policy/plan?scope=agent');
  assert.equal(badScope.status, 400);
  const preview = await call('GET', '/config/preview?scope=agent:team-a');
  assert.equal(preview.status, 200);
  assert.equal(preview.wire.value.applied.at(-1).id, 'team-*');

  const denied = await call('POST', '/policy/apply', { policy: { preset: 'review' } }, { peer: null });
  assert.equal(denied.status, 403);

  const applied = await call('POST', '/policy/apply', { policy: { preset: 'review' }, expectedRevision: 0 });
  assert.equal(applied.status, 200);
  assert.equal(applied.wire.value.after.revision, 1);
  let saved = JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8'));
  assert.equal(saved.revision, 1);
  assert.equal(saved.policy.preset, 'review');
  let audit = (await fs.readFile(path.join(root, 'config-audit.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(audit.some((event) => event.event === 'policy-apply' && event.configRevision === 1));

  const stale = await call('POST', '/policy/apply', { policy: { preset: 'concise' }, expectedRevision: 0 });
  assert.equal(stale.status, 409);
  assert.equal(stale.wire.error.code, 'CONFIG_CONFLICT');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8')), saved);

  const invalid = await call('POST', '/policy/apply', { policy: { strategy: 'nonsense' }, expectedRevision: 1 });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.wire.error.code, 'CONFIG_INVALID');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8')), saved);

  await fs.writeFile(path.join(root, 'wings-policy-lock.json'), JSON.stringify({
    schema: 'wings-policy-lock/v1', lockedAt: 'x', pack: { id: 'p', version: 1, sha256: 'bad' }, extends: [],
  }));
  const locked = await call('POST', '/policy/apply', { policy: { preset: 'concise' }, expectedRevision: 1 });
  assert.equal(locked.status, 409);
  assert.equal(locked.wire.error.code, 'POLICY_LOCK');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8')), saved);
  const unlocked = await call('POST', '/policy/apply', { policy: { preset: 'concise' }, expectedRevision: 1, updateLock: true });
  assert.equal(unlocked.status, 200);
  assert.equal(unlocked.wire.value.policyLock.status, 'ok');

  await fs.writeFile(path.join(root, 'wings-policy-lock.json'), 'not json');
  const repaired = await call('POST', '/policy/apply', { policy: { preset: 'review' }, expectedRevision: 2, updateLock: true });
  assert.equal(repaired.status, 200);
  assert.equal(repaired.wire.value.policyLock.status, 'ok');

  const scoped = await call('POST', '/scopes', { level: 'agent', id: 'team-*', patch: { policy: { seed: 9 } } });
  assert.equal(scoped.status, 200);
  saved = JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8'));
  assert.equal(saved.scopes.levels.agent['team-*'].policy.seed, 9);
  assert.equal(saved.revision, 4);
  audit = (await fs.readFile(path.join(root, 'config-audit.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(audit.some((event) => event.event === 'config-write' && event.kind === 'scope' && event.configRevision === 4));
});

test('policy apply restores config and policy lock when runtime reload fails', async (t) => {
  const root = await tmp('wings-policy-reload-rollback-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await writePackRoot(root, { id: 'p', version: 1, rules: { dryRun: true }, policy: { seed: 7 } });
  const before = JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8'));
  await fs.writeFile(path.join(root, 'wings-policy-lock.json'), 'prior-lock-bytes');
  const reloads = [];
  const transport = {
    reload: async (options = {}) => {
      reloads.push(options.reason);
      if (options.reason === 'policy-apply') throw new Error('runtime reload failed');
      return { ok: true };
    },
  };
  const routes = attachRoutes({ get: () => null }, {
    base: { mode: 'offline', audit: false },
    resolveRoot: () => root,
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    transport,
    liveTransport: { dispose() {}, registered: false },
    arm: null,
    instanceId: 'default',
  });
  const { res, state } = makeRes();
  await routes.handle(makeReq('POST', ROUTE_PREFIX + '/policy/apply', {
    policy: { preset: 'review' },
    expectedRevision: 0,
    updateLock: true,
  }), res);
  assert.equal(state.status, 500);
  assert.equal(JSON.parse(state.body).error.message, 'runtime reload failed');
  assert.deepEqual(reloads, ['policy-apply', 'policy-apply-rollback']);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8')), before);
  assert.equal(await fs.readFile(path.join(root, 'wings-policy-lock.json'), 'utf8'), 'prior-lock-bytes');
});

test('CLI policy plan, lock, and apply operate on v3 roots', async (t) => {
  const root = await tmp('wings-policy-cli-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await writePackRoot(root, { id: 'p', version: 1, rules: { dryRun: true }, policy: { seed: 7 } }, {
    scopes: { levels: { agent: { 'team-*': { policy: { preset: 'concise' } } } } },
  });
  const run = (args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });
  const plan = run(['policy', 'plan', '--root', root, '--scope', 'agent:team-a', '--json']);
  assert.equal(plan.status, 0, plan.stderr);
  const planJson = JSON.parse(plan.stdout);
  assert.equal(planJson.context.agent, 'team-a');
  assert.equal(planJson.policy.preset, 'concise');
  assert.deepEqual(planJson.applied.map((entry) => entry.source), ['config', 'policyPack', 'scope']);

  const lock = run(['policy', 'lock', '--root', root]);
  assert.equal(lock.status, 0, lock.stderr);
  const lockJson = JSON.parse(await fs.readFile(path.join(root, 'wings-policy-lock.json'), 'utf8'));
  assert.equal(lockJson.pack.id, 'p');
  assert.equal(lockJson.pack.file, 'policy-pack.json');

  const changes = path.join(root, 'changes.json');
  await fs.writeFile(changes, JSON.stringify({
    policy: { preset: 'review' },
    scopes: [{ level: 'agent', id: 'team-*', action: 'clear' }],
    expectedRevision: 0,
  }));
  const applied = run(['policy', 'apply', '--root', root, '--file', changes]);
  assert.equal(applied.status, 0, applied.stderr);
  const appliedJson = JSON.parse(applied.stdout);
  assert.equal(appliedJson.after.revision, 1);
  assert.equal(appliedJson.previous, undefined);
  assert.equal(appliedJson.previousLock, undefined);
  const saved = JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8'));
  assert.equal(saved.revision, 1);
  assert.equal(saved.policy.preset, 'review');
  assert.deepEqual(saved.scopes.levels.agent, {});

  const stale = run(['policy', 'apply', '--root', root, '--file', changes]);
  assert.notEqual(stale.status, 0);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8')), saved);
});

test('migrateRoot writes a v3 document with revision 0', async (t) => {
  const root = await tmp('wings-policy-migrate-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'arm.json'), JSON.stringify({ armed: false, policy: { preset: 'creative' } }));
  await fs.writeFile(path.join(root, 'gate.json'), JSON.stringify({ enforce: false }));
  const migrated = await migrateRoot({ root, env: {} });
  assert.equal(migrated.ok, true);
  const config = JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8'));
  assert.equal(config.revision, 0);
  assert.equal(config.schemaVersion, 3);
});
