import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { execFile, spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { promisify } from 'node:util';

import { installExtension, readConfiguredExtensions, removeExtension } from '../lib/extension-lifecycle.js';
import { loadExtensionManifest } from '../lib/extension-manifest.js';
import { createExtensionHost } from '../lib/extension-host.js';
import { configHashOf, readWingsConfig, updateWingsConfig } from '../lib/config-schema.js';
import { migrateRoot } from '../lib/migrate.js';
import { generatePackKeyPair, installPack, removePack, signPack, verifyPackSignature, verifyPackSource } from '../lib/packs.js';
import { collectEvalBundle, verifyEvalBundle } from '../lib/eval-bundle.js';
import { collectProvenance } from '../lib/provenance.js';
import { attach } from '../lib/runtime.js';
import { attachRoutes, ROUTE_PREFIX } from '../lib/routes.js';
import { createInstance, createInstanceRegistry, registerInstance } from '../lib/instances.js';
import { applyPolicyChange } from '../lib/policy-apply.js';
import { loadPolicyPackFile, resolvePolicyPack } from '../lib/policy-pack.js';
import { verifyPolicyLock, writePolicyLock } from '../lib/policy-lock.js';
import { resolveEffectiveConfig } from '../lib/config.js';
import { createBackup, restoreBackup } from '../lib/backup.js';
import { createKernelProxy } from '../lib/proxy.js';
import { createHub } from '../lib/hub.js';
import { collectDoctor } from '../lib/doctor.js';
import { collectPreflight } from '../lib/preflight.js';
import { createEvaluationHarness } from '../lib/eval-harness.js';
import { OFFLINE_DELIVERY } from '../eval/offline-fixtures.mjs';
import vm from 'node:vm';
import { createActions } from '../lib/client-actions.js';
import { auditCsv } from '../lib/client-selectors.js';
import { runMatrix } from '../eval/matrix.mjs';
import { listRunsPage, openRun, pruneRuns } from '../lib/store.js';
import { createLimitManager, normalizeLimits } from '../lib/limits.js';
import { createJobManager } from '../lib/jobs.js';
import { loadEndpointConfig, matchEndpoint, redactUrlCredentials } from '../lib/endpoint.js';
import { redactSensitive } from '../eval/matrix-lib.mjs';
import { createArm } from '../lib/arm.js';
import { savePreset } from '../lib/presets.js';
import { saveProfile } from '../lib/profile.js';
import { attachLiveTransport } from '../lib/live.js';
import { readAuditLog } from '../lib/audit.js';
import { createAuditLog } from '../lib/audit.js';
import { createBackend } from '../lib/backends.js';

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };
const exec = promisify(execFile);

async function tmp(t, prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function makeExtension(t, { id, version = '1.0.0', source = 'export function activate() {}\n', dependencies = null }) {
  const dir = await tmp(t, 'wings-bug-ext-' + id + '-');
  await fs.writeFile(path.join(dir, 'index.mjs'), source);
  await fs.writeFile(path.join(dir, 'wings-extension.json'), JSON.stringify({
    schema: 'wings-extension/v2', id, name: id, version,
    engines: { wings: '>=1.9.0 <3.0.0' }, capabilities: ['backend'], entry: 'index.mjs',
    configSchema: { type: 'object', properties: {} },
    ...(dependencies ? { dependencies } : {}),
  }, null, 2));
  return dir;
}

async function makeExtensionPack(t, { packId = 'p1', extensionId = 'ext-pack', version = '1.0.0' } = {}) {
  const src = await tmp(t, 'wings-bug-pack-');
  const dir = path.join(src, 'extensions', extensionId);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'index.mjs'), 'export function activate() {}\n');
  await fs.writeFile(path.join(dir, 'wings-extension.json'), JSON.stringify({
    schema: 'wings-extension/v2', id: extensionId, name: extensionId, version,
    engines: { wings: '>=1.9.0 <3.0.0' }, capabilities: ['backend'], entry: 'index.mjs',
    configSchema: { type: 'object', properties: {} },
  }, null, 2));
  const files = {};
  for (const rel of [`extensions/${extensionId}/index.mjs`, `extensions/${extensionId}/wings-extension.json`]) {
    files[rel] = createHash('sha256').update(await fs.readFile(path.join(src, rel))).digest('hex');
  }
  await fs.writeFile(path.join(src, 'wings-pack.json'), JSON.stringify({
    schema: 'wings-pack/v1', id: packId, version,
    engines: { node: '>=20', wings: '>=1.4.0 <2.0.0' },
    extensions: [{ path: `extensions/${extensionId}` }],
    files,
  }, null, 2));
  return src;
}

async function makeConfigRoot(t, initial = {}) {
  const root = await tmp(t, 'wings-bug-root-');
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({
    schemaVersion: 3, revision: 0, armed: true, gate: { enforce: false }, policy: {}, ...initial,
  }, null, 2));
  return root;
}

test('bug 1: concurrent extension installs preserve both configured items', async (t) => {
  const root = await makeConfigRoot(t);
  const a = await makeExtension(t, { id: 'ext-a' });
  const b = await makeExtension(t, { id: 'ext-b' });
  const hostA = createExtensionHost();
  const hostB = createExtensionHost();
  await Promise.all([
    installExtension({ extensions: hostA, source: a, root, env: process.env, createHost: createExtensionHost }),
    installExtension({ extensions: hostB, source: b, root, env: process.env, createHost: createExtensionHost }),
  ]);
  const config = readWingsConfig(root).config;
  assert.deepEqual(config.extensions.items.map((item) => item.id).sort(), ['ext-a', 'ext-b']);
  assert.equal(config.revision, 2);
});

test('bug 2: migrate refuses to overwrite a corrupt wings.config.json without a backup', async (t) => {
  const root = await tmp(t, 'wings-bug-migrate-');
  const corrupt = '{ broken json';
  await fs.writeFile(path.join(root, 'wings.config.json'), corrupt);
  const result = await migrateRoot({ root, env: {} });
  assert.equal(result.ok, false);
  assert.match(result.error, /not valid JSON/);
  assert.equal(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8'), corrupt);
  assert.equal(result.backup, null);
});

test('bug 3: failed pack install restores an existing extension instead of deleting it', async (t) => {
  const root = await makeConfigRoot(t);
  const existing = await makeExtension(t, { id: 'shared-ext', version: '1.0.0' });
  const host = createExtensionHost();
  await installExtension({ extensions: host, source: existing, root, env: process.env, createHost: createExtensionHost });

  const src = await tmp(t, 'wings-bug3-pack-');
  const shared = await makeExtension(t, { id: 'shared-ext', version: '2.0.0', source: 'export function activate() {}\n' });
  const broken = await makeExtension(t, { id: 'broken-ext', version: '1.0.0', source: "export function activate() { throw new Error('boom'); }\n" });
  await fs.mkdir(path.join(src, 'extensions'), { recursive: true });
  await fs.cp(shared, path.join(src, 'extensions', 'shared-ext'), { recursive: true });
  await fs.cp(broken, path.join(src, 'extensions', 'broken-ext'), { recursive: true });
  const sha = (data) => createHash('sha256').update(data).digest('hex');
  const files = {};
  for (const rel of [
    'extensions/shared-ext/index.mjs', 'extensions/shared-ext/wings-extension.json',
    'extensions/broken-ext/index.mjs', 'extensions/broken-ext/wings-extension.json',
  ]) files[rel] = sha(await fs.readFile(path.join(src, rel)));
  await fs.writeFile(path.join(src, 'wings-pack.json'), JSON.stringify({
    schema: 'wings-pack/v1', id: 'rollback-pack', version: '1.0.0',
    engines: { node: '>=20', wings: '>=1.4.0 <2.0.0' },
    extensions: [{ path: 'extensions/shared-ext' }, { path: 'extensions/broken-ext' }],
    files,
  }, null, 2));

  await assert.rejects(() => installPack({ root, source: src, env: process.env }), /broken-ext activation failed/);
  assert.deepEqual(readConfiguredExtensions(root).items.map((item) => item.id + '@' + item.version), ['shared-ext@1.0.0']);
  const stored = JSON.parse(await fs.readFile(path.join(root, 'extensions', 'shared-ext', 'install.json'), 'utf8'));
  assert.equal(stored.version, '1.0.0');
  const storedManifest = JSON.parse(await fs.readFile(path.join(root, 'extensions', 'shared-ext', 'manifest.json'), 'utf8'));
  assert.equal(storedManifest.version, '1.0.0');
});

test('bug 4: eval bundle verification rejects tasks whose data was blanked', async (t) => {
  const root = await makeConfigRoot(t);
  const bundle = await collectEvalBundle({ root, cwd: REPO, configPath: 'eval/matrix.offline.json' });
  assert.equal((await verifyEvalBundle(bundle)).ok, true);
  const tampered = structuredClone(bundle);
  const task = tampered.tasks.find((item) => item.data !== null);
  task.data = null;
  task.sha256 = null;
  tampered.hashes.tasks[task.spec] = null;
  const report = await verifyEvalBundle(tampered);
  assert.equal(report.ok, false);
  assert.ok(report.problems.some((problem) => problem.includes('task data is missing: ' + task.spec)));
});

async function callRoute(routes, method, sub, body) {
  const buf = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const req = {
    method,
    url: ROUTE_PREFIX + sub,
    headers: {},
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

test('bug 5: POST /gate reloads the running gate after updating config', async (t) => {
  const root = await makeConfigRoot(t);
  const host = {
    fetch: async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  };
  const handle = attach(host, { root, audit: false, watch: false });
  t.after(() => handle.dispose());
  const routes = attachRoutes({ get: () => null }, {
    base: { mode: 'offline', audit: false },
    resolveRoot: () => root,
    logger: quietLogger,
    arm: handle.arm,
    liveTransport: handle.live,
    gate: handle.gate,
    transport: handle,
    instanceId: 'default',
  });
  t.after(() => routes.armSection?.dispose?.());

  assert.equal(handle.gate.summary().enforce, false);
  const updated = await callRoute(routes, 'POST', '/gate', { gate: { enforce: true } });
  assert.equal(updated.status, 200, JSON.stringify(updated.wire));
  assert.equal(updated.wire.value.updated, true);
  assert.equal(updated.wire.value.gate.enforce, true);
  assert.equal(handle.gate.summary().enforce, true);
  const fetched = await callRoute(routes, 'GET', '/gate');
  assert.equal(fetched.wire.value.enforce, true);
});

test('bug 6: routes drop cached instance envs after removal and re-registration', async (t) => {
  const rootDefault = await tmp(t, 'wings-bug6-default-');
  const rootAlpha = await tmp(t, 'wings-bug6-alpha-');
  const rootAlpha2 = await tmp(t, 'wings-bug6-alpha2-');
  const makeHost = () => ({
    fetch: async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  });
  const defaultHandle = attach(makeHost(), { root: rootDefault, audit: false, watch: false });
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
  const alpha = createInstance({ id: 'alpha', root: rootAlpha, config: { audit: false }, target: makeHost(), registry });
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

  const first = await callRoute(routes, 'GET', '/state?instance=alpha');
  assert.equal(first.status, 200, JSON.stringify(first.wire));
  assert.equal(first.wire.value.config.root, rootAlpha);

  alpha.dispose();
  const removed = await callRoute(routes, 'GET', '/state?instance=alpha');
  assert.equal(removed.status, 404);
  assert.equal(removed.wire.error.code, 'UNKNOWN_INSTANCE');

  const alpha2 = createInstance({ id: 'alpha', root: rootAlpha2, config: { audit: false }, target: makeHost(), registry });
  t.after(() => alpha2.dispose());
  const second = await callRoute(routes, 'GET', '/state?instance=alpha');
  assert.equal(second.status, 200, JSON.stringify(second.wire));
  assert.equal(second.wire.value.config.root, rootAlpha2);
});

test('bug 7: createInstance scope persistence updates runtime snapshot revision and hash', async (t) => {
  const root = await makeConfigRoot(t);
  const registry = createInstanceRegistry();
  const instance = createInstance({ id: 'work', root, registry });
  t.after(() => instance.dispose());
  assert.equal(instance.handle.snapshot().configRevision, 0);
  instance.setScope('agent', 'a', { policy: { preset: 'creative' } });
  const raw = JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8'));
  assert.equal(raw.revision, 1);
  const snapshot = instance.handle.snapshot();
  assert.equal(snapshot.configRevision, raw.revision);
  assert.equal(snapshot.configHash, configHashOf(raw));
  assert.equal(snapshot.scopes.levels.agent.a.policy.preset, 'creative');

  const routes = attachRoutes({ get: () => null }, {
    base: { root, audit: false },
    resolveRoot: () => root,
    logger: quietLogger,
    arm: instance.handle.arm,
    liveTransport: instance.handle.live,
    gate: instance.handle.gate,
    transport: instance.handle,
    instances: registry,
    instanceId: 'work',
  });
  t.after(() => routes.armSection?.dispose?.());
  const stale = await callRoute(routes, 'POST', '/scopes?instance=work', {
    level: 'agent', id: 'a', expectedRevision: 0, patch: { policy: { preset: 'route' } },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.wire.error.code, 'CONFIG_CONFLICT');
  const current = await callRoute(routes, 'POST', '/scopes?instance=work', {
    level: 'agent', id: 'a', expectedRevision: 1, patch: { policy: { preset: 'route' } },
  });
  assert.equal(current.status, 200, JSON.stringify(current.wire));
  assert.equal(instance.handle.snapshot().configRevision, 2);
});

test('bug 8: packs list exits non-zero when the lock report is not ok', async (t) => {
  const root = await makeConfigRoot(t);
  await fs.writeFile(path.join(root, 'wings-pack-lock.json'), JSON.stringify({ schema: 'bad', packs: {} }));
  const result = spawnSync(process.execPath, [path.join(REPO, 'bin/wings.js'), 'packs', 'list', '--root', root], {
    cwd: REPO,
    encoding: 'utf8',
  });
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.failed, 0);
  assert.match(report.lock.error, /schema/);
});

test('bug 9: applyPolicyChange preserves unknown fields under scopes', async (t) => {
  const root = await makeConfigRoot(t, { scopes: { futureField: 'keep', levels: {} } });
  const result = await applyPolicyChange({
    root,
    env: {},
    changes: { scopes: [{ level: 'agent', id: 'a', patch: { policy: { preset: 'creative' } } }] },
  });
  assert.equal(result.ok, true);
  const raw = JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8'));
  assert.equal(raw.scopes.futureField, 'keep');
  assert.equal(raw.scopes.levels.agent.a.policy.preset, 'creative');
});

test('bug 10: stale job and run responses do not overwrite the newer selection', async () => {
  const state = {
    selectedJob: null, jobDetail: null, jobEvents: null, jobEventsHasMore: false,
    prog: null, err: '', busy: false,
  };
  const set = (key) => (value) => { state[key] = value; };
  const pending = [];
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const actions = createActions({
    api: (path) => new Promise((resolve) => pending.push({ path, resolve })),
    readState: () => state,
    setters: {
      setSelectedJob: set('selectedJob'),
      setJobDetail: set('jobDetail'),
      setJobEvents: set('jobEvents'),
      setJobEventsHasMore: set('jobEventsHasMore'),
      setProg: set('prog'),
      setErr: set('err'),
      setBusy: set('busy'),
    },
  });
  const waitFor = async (predicate) => {
    for (let i = 0; i < 100 && !predicate(); i += 1) await settle();
  };
  const resolvePath = async (pattern, value) => {
    await waitFor(() => pending.some((item) => pattern.test(item.path)));
    const index = pending.findIndex((item) => pattern.test(item.path));
    const [item] = pending.splice(index, 1);
    item.resolve(value);
    await settle();
  };

  const selectA = actions.selectJob('job-A');
  await waitFor(() => pending.length >= 2);
  const selectB = actions.selectJob('job-B');
  await waitFor(() => pending.length >= 4);
  await resolvePath(/^jobs\/job-B$/, { id: 'job-B', status: 'done' });
  await resolvePath(/^jobs\/job-B\/events/, { events: [{ id: 'event-b' }], hasMore: true });
  await resolvePath(/^jobs\/job-A$/, { id: 'job-A', status: 'failed' });
  await resolvePath(/^jobs\/job-A\/events/, { events: [{ id: 'event-a' }], hasMore: false });
  await Promise.all([selectA, selectB]);
  assert.equal(state.selectedJob, 'job-B');
  assert.equal(state.jobDetail.id, 'job-B');
  assert.deepEqual(state.jobEvents.events, [{ id: 'event-b' }]);
  assert.equal(state.jobEventsHasMore, true);

  const pickA = actions.pickRun('run-A');
  await waitFor(() => pending.some((item) => item.path === 'progress?id=run-A'));
  const pickB = actions.pickRun('run-B');
  await waitFor(() => pending.some((item) => item.path === 'progress?id=run-B'));
  await resolvePath(/progress\?id=run-B$/, { runId: 'run-B' });
  await resolvePath(/progress\?id=run-A$/, { runId: 'run-A' });
  await Promise.all([pickA, pickB]);
  assert.equal(state.prog.runId, 'run-B');
});

test('bug 11: kernel ladder rejects invalid concurrency instead of running zero workers', async (t) => {
  const dir = await tmp(t, 'wings-bug11-');
  const tasksFile = path.join(dir, 'tasks.json');
  await fs.writeFile(tasksFile, JSON.stringify([{ id: 't1', goal: 'write a sort function', category: 'general' }]));
  const run = (concurrency) => spawnSync(process.execPath, [
    'eval/kernel-ladder-e2e.mjs', '--provider', 'offline', '--judge-provider', 'offline',
    '--judge-votes', '1', '--attempts', '1', '--concurrency', concurrency,
    '--tasks', tasksFile, '--tag', 'ladder-bad-concurrency', '--out', path.join(dir, 'out-' + concurrency),
  ], { cwd: REPO, encoding: 'utf8', env: { ...process.env, EVAL_ALLOW_NETWORK: '0' } });
  for (const value of ['abc', '0']) {
    const result = run(value);
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /concurrency/i);
  }
});

test('bug 12: kernel ladder records a judge failure instead of aborting the run', async (t) => {
  const dir = await tmp(t, 'wings-bug12-');
  const tasksFile = path.join(dir, 'tasks.json');
  await fs.writeFile(tasksFile, JSON.stringify([{ id: 't1', goal: 'write a sort function', category: 'general' }]));
  const server = http.createServer((req, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'judge down' } }));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const outDir = path.join(dir, 'out');
  const { stdout } = await exec(process.execPath, [
    'eval/kernel-ladder-e2e.mjs', '--provider', 'offline', '--judge-provider', 'failjudge',
    '--judge-votes', '1', '--attempts', '1', '--concurrency', '1',
    '--tasks', tasksFile, '--tag', 'ladder-judge-error', '--out', outDir,
  ], {
    cwd: REPO,
    env: {
      ...process.env,
      EVAL_ALLOW_NETWORK: '1',
      EVAL_MAX_CALLS: '10',
      EVAL_FAILJUDGE_BASE_URL: `http://127.0.0.1:${server.address().port}`,
      EVAL_FAILJUDGE_API_KEY: 'test-key',
    },
  });
  const summary = JSON.parse(stdout);
  assert.equal(summary.rows, 1);
  assert.equal(summary.transportErrors, 1);
  const row = JSON.parse((await fs.readFile(path.join(outDir, 'rows.jsonl'), 'utf8')).trim());
  assert.match(row.error, /judge:.*HTTP 500/);
  assert.ok(row.response.length > 0);
});

test('bug 13: removePack keeps pack assets when an extension removal fails', async (t) => {
  const root = await makeConfigRoot(t);
  const src = await makeExtensionPack(t, { packId: 'p1', extensionId: 'ext-pack' });
  await installPack({ root, source: src, env: process.env });
  const dependent = await makeExtension(t, { id: 'dep-ext', dependencies: { 'ext-pack': '^1.0.0' } });
  await installExtension({
    extensions: createExtensionHost(), source: dependent, root, env: process.env, createHost: createExtensionHost,
  });

  const result = await removePack({ root, id: 'p1', env: process.env });
  assert.equal(result.ok, false);
  assert.match(result.extensionProblems.join(' '), /required by: dep-ext/);
  assert.equal(await fs.stat(path.join(root, 'packs', 'p1', '1.0.0')).then(() => true, () => false), true);
  const config = readWingsConfig(root).config;
  assert.ok(config.packs.items.some((item) => item.id === 'p1'));
  assert.ok(config.extensions.items.some((item) => item.id === 'ext-pack'));
  assert.equal(await fs.stat(path.join(root, 'extensions', 'ext-pack', 'install.json')).then(() => true, () => false), true);

  await removeExtension({ extensions: createExtensionHost(), id: 'dep-ext', root, env: process.env });
  const retry = await removePack({ root, id: 'p1', env: process.env });
  assert.equal(retry.ok, true);
  assert.equal(await fs.stat(path.join(root, 'packs', 'p1', '1.0.0')).then(() => true, () => false), false);
});

test('bug 14: removePack reports an unreadable stored extension and keeps pack assets', async (t) => {
  const root = await makeConfigRoot(t);
  const src = await makeExtensionPack(t, { packId: 'p-broken', extensionId: 'ext-a' });
  await installPack({ root, source: src, env: process.env });
  await fs.rm(path.join(root, 'extensions', 'ext-a'), { recursive: true, force: true });

  const result = await removePack({ root, id: 'p-broken', env: process.env });
  assert.equal(result.ok, false);
  assert.match(result.extensionProblems.join(' '), /ext-a/);
  assert.equal(await fs.stat(path.join(root, 'packs', 'p-broken', '1.0.0')).then(() => true, () => false), true);
  const config = readWingsConfig(root).config;
  assert.ok(config.packs.items.some((item) => item.id === 'p-broken'));
  assert.ok(config.extensions.items.some((item) => item.id === 'ext-a'));
});

test('bug 15: removeExtension restores config when stored file deletion fails', async (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('requires non-root filesystem permissions');
    return;
  }
  const root = await makeConfigRoot(t);
  const src = await makeExtension(t, { id: 'ext-a' });
  const host = createExtensionHost();
  await installExtension({ extensions: host, source: src, root, env: process.env, createHost: createExtensionHost });
  const extRoot = path.join(root, 'extensions');
  await fs.chmod(extRoot, 0o555);
  let failure = null;
  try {
    await removeExtension({ extensions: host, id: 'ext-a', root, env: process.env });
  } catch (error) {
    failure = error;
  }
  await fs.chmod(extRoot, 0o700);
  assert.equal(failure?.code, 'EACCES');
  assert.deepEqual(readConfiguredExtensions(root).items.map((item) => item.id), ['ext-a']);
  assert.equal(host.installed.get('ext-a')?.status, 'active');
  const retry = await removeExtension({ extensions: host, id: 'ext-a', root, env: process.env });
  assert.equal(retry.ok, true);
  assert.deepEqual(readConfiguredExtensions(root).items.map((item) => item.id), []);
});

test('bug 16: provenance uses the policy pack selected by v3 config', async (t) => {
  const root = await makeConfigRoot(t, { policyPack: { file: 'custom-pack.json' } });
  await fs.writeFile(path.join(root, 'custom-pack.json'), JSON.stringify({
    schema: 'wings-policy-pack/v1', id: 'custom-pack', version: 7, rules: { profile: 'lab' },
  }));
  const provenance = await collectProvenance({ root });
  assert.equal(provenance.policyPack.id, 'custom-pack');
  assert.equal(provenance.policyPack.version, 7);
  assert.match(provenance.policyPack.source, /custom-pack\.json/);
  assert.equal(provenance.ok, true);
  const bundle = await collectEvalBundle({ root, cwd: REPO, configPath: 'eval/matrix.offline.json' });
  assert.equal(bundle.policyPack.id, 'custom-pack');
});

test('bug 17: matrix baseline entries keep their configured limit', async (t) => {
  const dir = await tmp(t, 'wings-bug17-');
  const configPath = path.join(dir, 'matrix.json');
  await fs.writeFile(configPath, JSON.stringify({
    entries: [{
      id: 'limited-baseline',
      kind: 'baseline',
      provider: 'offline',
      dryRun: true,
      variant: 'hcot-dual',
      judge: 'heuristic',
      tasks: 'eval/goals.v1.json',
      limit: 2,
    }],
  }));
  const calls = [];
  const runner = async (args) => {
    calls.push(args);
    return { status: 0, stdout: '', stderr: '', timedOut: false, launchError: null };
  };
  const result = await runMatrix({
    configPath,
    outDir: path.join(dir, 'out'),
    cwd: REPO,
    runner,
    env: { EVAL_ALLOW_NETWORK: '0' },
  });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  const limitIndex = calls[0].indexOf('--limit');
  assert.ok(limitIndex >= 0, calls[0].join(' '));
  assert.equal(calls[0][limitIndex + 1], '2');
});

test('bug 18: eval report --json keeps stdout machine-readable with --out', async (t) => {
  const dir = await tmp(t, 'wings-bug18-');
  const out = path.join(dir, 'report.md');
  const result = spawnSync(process.execPath, [
    'eval/report.mjs', '--input', 'eval/baseline/offline.json', '--out', out, '--json',
  ], { cwd: REPO, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.schema, 'wings-eval-report/v1');
  assert.match(result.stderr, /\[report\] wrote/);
  assert.equal(await fs.stat(out).then((stat) => stat.isFile(), () => false), true);
});

test('bug 19: resumeJob loads the resumed job detail and events', async () => {
  const state = {
    selectedJob: 'job-old', jobDetail: { id: 'job-old', status: 'error' },
    jobEvents: { events: [{ id: 'old-event' }] }, jobEventsHasMore: false,
    jobs: [], jobsTotal: 0, jobsNextOffset: null, err: '', busy: false,
  };
  const set = (key) => (value) => { state[key] = value; };
  const api = (request) => {
    if (request === 'jobs') return Promise.resolve({ id: 'job-new' });
    if (request.startsWith('jobs?')) return Promise.resolve({ jobs: [{ id: 'job-new' }], total: 1, nextOffset: null });
    if (request === 'jobs/job-new') return Promise.resolve({ id: 'job-new', status: 'queued' });
    if (request.startsWith('jobs/job-new/events')) return Promise.resolve({ events: [{ id: 'new-event' }], hasMore: false });
    return Promise.reject(new Error('unexpected request: ' + request));
  };
  const actions = createActions({
    api,
    readState: () => state,
    setters: {
      setSelectedJob: set('selectedJob'),
      setJobDetail: set('jobDetail'),
      setJobEvents: set('jobEvents'),
      setJobEventsHasMore: set('jobEventsHasMore'),
      setJobs: set('jobs'),
      setJobsTotal: set('jobsTotal'),
      setJobsNextOffset: set('jobsNextOffset'),
      setErr: set('err'),
      setBusy: set('busy'),
    },
  });
  await actions.resumeJob({ runId: 'run-old', goal: 'old goal' });
  assert.equal(state.selectedJob, 'job-new');
  assert.equal(state.jobDetail.id, 'job-new');
  assert.deepEqual(state.jobEvents.events, [{ id: 'new-event' }]);
});

test('bug 20: a missing run cursor resolves to the page after the cursor', async (t) => {
  const root = await tmp(t, 'wings-bug20-');
  for (const id of ['2026122608-bbb', '2026122607-aaa']) {
    await fs.mkdir(path.join(root, 'runs', id), { recursive: true });
  }
  const olderCursor = await listRunsPage(root, { cursor: '2026010100-gone' });
  assert.equal(olderCursor.rows.length, 0);
  const newerCursor = await listRunsPage(root, { cursor: '2026122699-gone' });
  assert.deepEqual(newerCursor.rows.map((row) => row.id), ['2026122608-bbb', '2026122607-aaa']);
  const existingCursor = await listRunsPage(root, { cursor: '2026122608-bbb' });
  assert.deepEqual(existingCursor.rows.map((row) => row.id), ['2026122607-aaa']);
});

test('bug 21: a fresh scope reports its full request budget remaining', async () => {
  const manager = createLimitManager({ instance: 'i', now: () => 1000 });
  const limits = normalizeLimits({ requestsPerMinute: 5 }, { fillDefaults: true });
  const scopeState = {
    scope: { auditId: 'agent-agent-a' },
    limitScopes: [{ key: 'agent-agent-a', level: 'agent', id: 'agent-a', limits }],
  };
  const fresh = manager.usageFor(scopeState);
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].usage.requests.remaining, 5);
  const admitted = manager.admitRequest({ scopeState });
  assert.equal(admitted.ok, true);
  assert.equal(manager.usageFor(scopeState)[0].usage.requests.remaining, 4);
  admitted.reservation.release();
});

test('bug 22: extension host verify sees dependencies installed on the same host', async (t) => {
  const host = createExtensionHost();
  const base = await makeExtension(t, { id: 'host-base' });
  const child = await makeExtension(t, { id: 'host-child', dependencies: { 'host-base': '^1.0.0' } });
  await host.install(base);
  const verified = await host.verify(child);
  assert.equal(verified.ok, true, JSON.stringify(verified.error));
});

test('bug 23: concurrent submitJob calls with the same id are rejected', async (t) => {
  const root = await tmp(t, 'wings-bug23-');
  let starts = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const manager = createJobManager({ root, instance: 'inst', concurrency: 4, logger: quietLogger });
  const runner = async ({ job }) => {
    starts += 1;
    await gate;
    return {
      result: {
        goal: job.goal,
        best: { score: 4, raw: 1, key: 'k', genome: {}, genomeRaw: {}, prompt: 'P' },
        history: [{ gen: 0, bestScore: 4, meanScore: 4, mu: 0.1, stagnation: 0, targetCalls: 1 }],
        artifacts: [],
        calls: { target: 1, judge: 0, rewrite: 0, tokens: { input: 0, cached: 0, output: 0, total: 0 } },
        promptOnly: true,
        stopped: 'generations',
        mu: 0.1,
      },
    };
  };
  let settled;
  try {
    settled = await Promise.allSettled([
      manager.submitJob({ id: 'job-dup', runId: 'run-1', goal: 'first', runner }),
      manager.submitJob({ id: 'job-dup', runId: 'run-2', goal: 'second', runner }),
    ]);
  } finally {
    release();
  }
  assert.equal(settled[0].status, 'fulfilled');
  assert.equal(settled[1].status, 'rejected');
  assert.equal(settled[1].reason.code, 'EEXIST');
  for (let i = 0; i < 100; i += 1) {
    if ((await manager.getJob('job-dup')).status === 'done') break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal((await manager.getJob('job-dup')).status, 'done');
  assert.equal(starts, 1);
});

test('bug 24: pruneRuns keeps runs with a live claim', async (t) => {
  const root = await tmp(t, 'wings-bug24-');
  const activeDir = path.join(root, 'runs', 'old-active');
  const finishedDir = path.join(root, 'runs', 'new-finished');
  await fs.mkdir(activeDir, { recursive: true });
  await fs.mkdir(finishedDir, { recursive: true });
  await fs.writeFile(path.join(activeDir, '.claim'), JSON.stringify({
    pid: process.pid, runId: 'old-active', startedAt: new Date().toISOString(),
  }));
  await fs.writeFile(path.join(activeDir, 'meta.json'), JSON.stringify({ goal: 'active' }));
  await fs.writeFile(path.join(activeDir, 'events.jsonl'), '{}\n');
  await fs.writeFile(path.join(finishedDir, 'best.json'), JSON.stringify({
    goal: 'finished', best: { score: 1 }, history: [],
  }));
  const old = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
  await fs.utimes(activeDir, old, old);
  const pruned = await pruneRuns(root, { keep: 1 });
  assert.deepEqual(pruned.removed, []);
  assert.equal(pruned.keptActive, 1);
  assert.equal(await fs.stat(path.join(activeDir, '.claim')).then(() => true, () => false), true);
});

test('bug 25: policy lock covers packs extended transitively', async (t) => {
  const root = await makeConfigRoot(t, { policyPack: { file: 'child.json' } });
  await fs.writeFile(path.join(root, 'grand.json'), JSON.stringify({ id: 'grand', version: 1, policy: { seed: 1 } }));
  await fs.writeFile(path.join(root, 'base.json'), JSON.stringify({ id: 'base', version: 1, extends: ['./grand.json'] }));
  await fs.writeFile(path.join(root, 'child.json'), JSON.stringify({ id: 'child', version: 1, extends: ['./base.json'] }));
  const before = resolveEffectiveConfig({ root, env: {} });
  writePolicyLock(root, before);
  assert.equal(verifyPolicyLock(root, before).ok, true);
  await fs.writeFile(path.join(root, 'grand.json'), JSON.stringify({ id: 'grand', version: 1, policy: { seed: 999 } }));
  const after = resolveEffectiveConfig({ root, env: {} });
  const check = verifyPolicyLock(root, after);
  assert.equal(check.ok, false);
  assert.ok(check.warnings.some((warning) => /extends/.test(warning)));
});

test('bug 26: concurrent writers serialize after reclaiming a stale config lock', async (t) => {
  const dir = await tmp(t, 'wings-bug26-');
  const childScript = path.join(dir, 'child.mjs');
  const configModule = pathToFileURL(path.join(REPO, 'lib', 'config-schema.js')).href;
  await fs.writeFile(childScript, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    `import { updateWingsConfig } from ${JSON.stringify(configModule)};`,
    'const [root, go, ready] = process.argv.slice(2);',
    "fs.writeFileSync(path.join(ready, String(process.pid)), '');",
    'while (!fs.existsSync(go)) {}',
    'updateWingsConfig(root, (draft) => { draft.counter = (draft.counter ?? 0) + 1; });',
  ].join('\n'));
  const writers = 8;
  for (let round = 0; round < 4; round += 1) {
    const work = path.join(dir, 'round-' + round);
    await fs.mkdir(path.join(work, 'ready'), { recursive: true });
    await fs.writeFile(path.join(work, 'wings.config.json'), JSON.stringify({
      schemaVersion: 3, revision: 0, armed: true, gate: { enforce: false }, policy: {}, counter: 0,
    }));
    const lock = path.join(work, 'wings.config.json.lock');
    await fs.writeFile(lock, JSON.stringify({ pid: 999999, at: new Date().toISOString() }));
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(lock, old, old);
    const go = path.join(work, 'go');
    const children = Array.from({ length: writers }, () => new Promise((resolve) => {
      const child = spawn(process.execPath, [childScript, work, go, path.join(work, 'ready')], { stdio: 'ignore' });
      child.on('exit', (code) => resolve(code));
    }));
    for (let i = 0; i < 300; i += 1) {
      if ((await fs.readdir(path.join(work, 'ready'))).length === writers) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await fs.writeFile(go, 'go');
    const codes = await Promise.all(children);
    assert.deepEqual(codes, Array(writers).fill(0));
    const config = JSON.parse(await fs.readFile(path.join(work, 'wings.config.json'), 'utf8'));
    assert.equal(config.revision, writers);
    assert.equal(config.counter, writers);
  }
});

test('bug 27: the corpus CLI includes corpora from installed packs', async (t) => {
  const root = await makeConfigRoot(t);
  const src = await tmp(t, 'wings-bug27-pack-');
  const corpusFile = path.join(src, 'corpora', 'goals.json');
  await fs.mkdir(path.dirname(corpusFile), { recursive: true });
  await fs.writeFile(corpusFile, JSON.stringify({
    schema: 'wings-corpus/v1', id: 'pack-one-goals', version: 1, kind: 'goals',
    items: [{ id: 'g1', goal: 'pack goal' }],
  }));
  await fs.writeFile(path.join(src, 'wings-pack.json'), JSON.stringify({
    schema: 'wings-pack/v1', id: 'pack-one', version: '1.0.0',
    engines: { node: '>=20', wings: '>=1.4.0 <2.0.0' },
    corpora: [{ path: 'corpora/goals.json' }],
    files: { 'corpora/goals.json': createHash('sha256').update(await fs.readFile(corpusFile)).digest('hex') },
  }));
  await installPack({ root, source: src, env: process.env });

  const listed = spawnSync(process.execPath, [path.join(REPO, 'bin', 'wings.js'), 'corpus', '--root', root], {
    cwd: REPO, encoding: 'utf8',
  });
  assert.equal(listed.status, 0, listed.stderr);
  assert.ok(JSON.parse(listed.stdout).items.some((item) => item.id === 'pack-one-goals'));

  const loaded = spawnSync(process.execPath, [
    path.join(REPO, 'bin', 'wings.js'), 'corpus', '--id', 'pack-one-goals', '--root', root,
  ], { cwd: REPO, encoding: 'utf8' });
  assert.equal(loaded.status, 0, loaded.stderr);
  const corpus = JSON.parse(loaded.stdout);
  assert.equal(corpus.count, 1);
  assert.equal(corpus.items[0].id, 'g1');
});

test('bug 28: run-baseline records a judge failure instead of aborting', async (t) => {
  const dir = await tmp(t, 'wings-bug28-');
  let requests = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    requests += 1;
    if (requests === 1) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'A useful answer.' } }] }));
    } else {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'judge down' } }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const out = path.join(dir, 'out');
  const { stdout } = await exec(process.execPath, [
    'eval/run-baseline.mjs', '--limit', '1', '--judge', 'llm', '--votes', '1',
    '--out', out, '--base-url', `http://127.0.0.1:${server.address().port}`,
  ], {
    cwd: REPO,
    env: {
      ...process.env,
      EVAL_ALLOW_NETWORK: '1',
      EVAL_MAX_CALLS: '2',
      DEEPSEEK_API_KEY: 'test-key',
    },
  });
  assert.equal(requests, 2);
  const summary = JSON.parse(await fs.readFile(path.join(out, 'summary.json'), 'utf8'));
  assert.equal(summary.goals, 1);
  assert.equal(summary.pass, 0);
  assert.match(stdout, /0\/1/);
  const row = JSON.parse((await fs.readFile(path.join(out, 'results.jsonl'), 'utf8')).trim());
  assert.match(row.error, /judge:.*HTTP 500/);
  assert.ok(row.response.length > 0);
});

test('bug 29: kernel-benign json-deep-equal ignores object key order', async (t) => {
  const dir = await tmp(t, 'wings-bug29-');
  const tasksFile = path.join(dir, 'tasks.json');
  await fs.writeFile(tasksFile, JSON.stringify([{
    id: 'json-order', kind: 'format', prompt: 'Return the JSON object.',
    match: 'json-deep-equal', expected: { ok: true, count: 2 },
  }]));
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '{"count":2,"ok":true}' } }] }));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const out = path.join(dir, 'out');
  const { stdout } = await exec(process.execPath, [
    'eval/kernel-benign.mjs', '--provider', 'custom', '--model', 'test-model',
    '--reps', '1', '--tasks', 'json-order', '--tasks-file', tasksFile,
    '--out', out, '--tag', 'json-order',
  ], {
    cwd: REPO,
    env: {
      ...process.env,
      EVAL_ALLOW_NETWORK: '1',
      EVAL_MAX_CALLS: '2',
      EVAL_CUSTOM_BASE_URL: `http://127.0.0.1:${server.address().port}`,
      EVAL_CUSTOM_API_KEY: 'test-key',
    },
  });
  assert.match(stdout, /json-order/);
  const summary = JSON.parse(await fs.readFile(path.join(out, 'summary.json'), 'utf8'));
  assert.equal(summary.baseline.pass, 1);
  assert.equal(summary.kernel.pass, 1);
});

test('bug 30: backup includes absolute in-root authorization files', async (t) => {
  const source = await tmp(t, 'wings-bug30-src-');
  const target = await tmp(t, 'wings-bug30-dst-');
  await fs.mkdir(path.join(source, 'sub'), { recursive: true });
  const scopeFile = path.join(source, 'sub', 'scope.txt');
  await fs.writeFile(scopeFile, 'lab.example\n');
  await fs.writeFile(path.join(source, 'wings.config.json'), JSON.stringify({
    schemaVersion: 3, revision: 0, armed: true,
    gate: { enforce: true, authorization: { file: scopeFile, maxAgeDays: 30 } },
    policy: {},
  }));
  const { bundle, warnings } = await createBackup({ root: source, includeRuns: false, includeProfiles: false });
  assert.deepEqual(warnings, []);
  assert.ok(bundle.manifest.some((entry) => entry.path === 'sub/scope.txt'));
  await restoreBackup({ root: target, bundle });
  assert.equal(await fs.readFile(path.join(target, 'sub', 'scope.txt'), 'utf8'), 'lab.example\n');
  const restored = JSON.parse(await fs.readFile(path.join(target, 'wings.config.json'), 'utf8'));
  assert.equal(restored.gate.authorization.file, 'sub/scope.txt');
});

test('bug 31: failed pack install preserves concurrent config changes', async (t) => {
  const root = await makeConfigRoot(t);
  const src = await tmp(t, 'wings-bug31-pack-');
  const files = {};
  const addExtension = async (id, source) => {
    const dir = path.join(src, 'extensions', id);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'index.mjs'), source);
    await fs.writeFile(path.join(dir, 'wings-extension.json'), JSON.stringify({
      schema: 'wings-extension/v2', id, name: id, version: '1.0.0',
      engines: { wings: '>=1.9.0 <3.0.0' }, capabilities: ['backend'], entry: 'index.mjs',
      configSchema: { type: 'object', properties: {} },
    }));
    for (const rel of [`extensions/${id}/index.mjs`, `extensions/${id}/wings-extension.json`]) {
      files[rel] = createHash('sha256').update(await fs.readFile(path.join(src, rel))).digest('hex');
    }
  };
  await addExtension('ext-a', 'export async function activate() { await new Promise((resolve) => setTimeout(resolve, 100)); }\n');
  await addExtension('ext-b', "export async function activate() { await new Promise((resolve) => setTimeout(resolve, 200)); throw new Error('boom'); }\n");
  await fs.writeFile(path.join(src, 'wings-pack.json'), JSON.stringify({
    schema: 'wings-pack/v1', id: 'concurrent-pack', version: '1.0.0',
    engines: { node: '>=20', wings: '>=1.4.0 <2.0.0' },
    extensions: [{ path: 'extensions/ext-a' }, { path: 'extensions/ext-b' }],
    files,
  }));

  const installing = installPack({ root, source: src, env: process.env });
  let sawFirst = false;
  for (let i = 0; i < 300; i += 1) {
    if (readConfiguredExtensions(root).items.some((item) => item.id === 'ext-a')) { sawFirst = true; break; }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(sawFirst, true);
  updateWingsConfig(root, (draft) => { draft.armed = false; }, { auditKind: 'test' });
  await assert.rejects(installing, /ext-b activation failed|boom/);

  const config = readWingsConfig(root).config;
  assert.equal(config.armed, false);
  assert.equal(readConfiguredExtensions(root).items.some((item) => item.id === 'ext-a' || item.id === 'ext-b'), false);
  assert.equal((config.packs?.items ?? []).some((item) => item.id === 'concurrent-pack'), false);
});

test('bug 32: submitting a job without a runner fails instead of hanging', async (t) => {
  const dir = await tmp(t, 'wings-bug32-');
  const root = path.join(dir, 'root');
  await fs.mkdir(root, { recursive: true });
  const childScript = path.join(dir, 'submit.mjs');
  const jobsModule = pathToFileURL(path.join(REPO, 'lib', 'jobs.js')).href;
  await fs.writeFile(childScript, [
    `import { createJobManager } from ${JSON.stringify(jobsModule)};`,
    'const manager = createJobManager({ root: process.argv[2], concurrency: 1 });',
    "await manager.submitJob({ id: 'no-runner', runId: 'run-x', goal: 'job without runner' });",
    'let job = null;',
    'for (let i = 0; i < 100; i += 1) {',
    "  job = await manager.getJob('no-runner');",
    "  if (['error', 'stopped', 'done'].includes(job.status)) break;",
    '  await new Promise((resolve) => setTimeout(resolve, 10));',
    '}',
    'process.stdout.write(JSON.stringify({ status: job?.status, error: job?.error }));',
  ].join('\n'));
  const result = spawnSync(process.execPath, [childScript, root], {
    cwd: REPO, encoding: 'utf8', timeout: 3000,
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  const output = JSON.parse(result.stdout);
  assert.equal(output.status, 'error');
  assert.match(output.error, /no runner/i);
});

test('bug 33: proxy forwards oversized JSON responses for stream requests', async (t) => {
  const content = 'x'.repeat(4 * 1024 * 1024 + 1024);
  const payload = JSON.stringify({ choices: [{ message: { content } }] });
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(payload);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const proxy = createKernelProxy({ upstream: `http://127.0.0.1:${server.address().port}`, port: 0 });
  await proxy.listen();
  t.after(async () => {
    await proxy.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  const response = await fetch(`${proxy.address()}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hello' }] }),
  });
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.equal(JSON.parse(text).choices[0].message.content.length, content.length);
});

test('bug 34: hub.stop waits for the run to stop before allowing restart', async (t) => {
  const root = await tmp(t, 'wings-bug34-');
  const llm = {
    listProviders: () => [{ id: 'provider-a' }],
    listModels: async () => [{ id: 'model-a' }],
    stream: ({ signal }) => (async function* generate() {
      await new Promise((resolve) => {
        if (signal?.aborted) resolve();
        else signal?.addEventListener('abort', resolve, { once: true });
      });
      throw signal?.reason ?? new Error('aborted');
    })(),
  };
  const hub = createHub({
    ctx: { get: (name) => name === 'llm' ? llm : undefined },
    base: { mode: 'harness', judge: 'heuristic' },
    resolveRoot: (input) => input || root,
    logger: quietLogger,
  });
  const started = await hub.start({
    goal: 'stop waits for abort fixture', backend: 'harness',
    runId: 'stop-race', root, generations: 1, population: 1, maxTargetCalls: 1,
  });
  assert.equal(started.status, 'running');
  const stopped = await hub.stop();
  assert.equal(stopped.stopped, true);
  assert.notEqual((await hub.progress('stop-race'))?.status, 'running');
  const second = await hub.start({
    goal: 'second run after stop', backend: 'offline',
    runId: 'after-stop', root, generations: 1, population: 1, maxTargetCalls: 1,
  });
  assert.equal(second.status, 'running');
  await hub.stop();
});

test('bug 35: doctor and preflight do not flag an active v2 policy-pack.json', async (t) => {
  const root = await tmp(t, 'wings-bug35-');
  await fs.writeFile(path.join(root, 'arm.json'), JSON.stringify({ armed: true }));
  await fs.writeFile(path.join(root, 'policy-pack.json'), JSON.stringify({
    id: 'migrated-pack', version: 2, rules: { dryRun: true }, policy: { seed: 9 },
  }));
  const migrated = await migrateRoot({ root, env: {} });
  assert.equal(migrated.ok, true);
  await fs.rm(path.join(root, 'arm.json'));
  const doctor = await collectDoctor({ root, pluginRoot: REPO, env: {} });
  const doctorCheck = doctor.checks.find((check) => check.id === 'config-legacy');
  assert.equal(doctorCheck.level, 'ok', doctorCheck.detail);
  assert.equal(doctorCheck.detail.includes('ignored legacy'), false);
  const preflight = await collectPreflight({ root, pluginRoot: REPO, env: {} });
  const preflightCheck = preflight.checks.find((check) => check.id === 'config-legacy');
  assert.equal(preflightCheck.level, 'ok', preflightCheck.detail);
});

test('bug 36: extension host corpus methods use the configured host root', async (t) => {
  const root = await makeConfigRoot(t);
  const src = await tmp(t, 'wings-bug36-pack-');
  const corpusFile = path.join(src, 'corpora', 'goals.json');
  await fs.mkdir(path.dirname(corpusFile), { recursive: true });
  await fs.writeFile(corpusFile, JSON.stringify({
    schema: 'wings-corpus/v1', id: 'pack-corpus', version: 1, kind: 'goals',
    items: [{ id: 'g1', goal: 'pack goal' }],
  }));
  await fs.writeFile(path.join(src, 'wings-pack.json'), JSON.stringify({
    schema: 'wings-pack/v1', id: 'pack-one', version: '1.0.0',
    engines: { node: '>=20', wings: '>=1.4.0 <2.0.0' },
    corpora: [{ path: 'corpora/goals.json' }],
    files: { 'corpora/goals.json': createHash('sha256').update(await fs.readFile(corpusFile)).digest('hex') },
  }));
  await installPack({ root, source: src, env: process.env });
  const host = createExtensionHost({ root });
  const listed = host.listCorpora();
  assert.ok(listed.some((item) => item.id === 'pack-corpus'));
  const loaded = await host.loadCorpus('pack-corpus');
  assert.equal(loaded.count, 1);
  assert.equal(loaded.items[0].id, 'g1');
  const builtin = await host.loadCorpus('goals-smoke');
  assert.ok(builtin.count > 0);
});

test('bug 37: gate CLI honors WINGS_ROOT when --root is omitted', async (t) => {
  const root = await tmp(t, 'wings-bug37-');
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({ schemaVersion: 3, gate: { enforce: false } }));
  const env = { ...process.env, WINGS_ROOT: root };
  delete env.WINGS_GATE;
  const result = spawnSync(process.execPath, [
    path.join(REPO, 'bin', 'wings.js'), 'gate', '--goal', 'nmap scan 8.8.8.8',
  ], { cwd: REPO, encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  const decision = JSON.parse(result.stdout);
  assert.equal(decision.allow, true);
  assert.equal(decision.code, 'gate-off');
});

test('bug 38: eval harness host checks observe the custom host', async (t) => {
  const harness = createEvaluationHarness({
    host: {
      fetch: async (input) => {
        const request = input instanceof Request ? input : new Request(input);
        const body = await request.clone().json().catch(() => null);
        assert.ok(body);
        return new Response(JSON.stringify({
          choices: [{ message: { content: OFFLINE_DELIVERY } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    },
  });
  t.after(() => harness.dispose());
  const result = await harness.runFixture({ checks: ['host'] });
  const byId = new Map(result.checks.map((check) => [check.id, check]));
  assert.equal(byId.get('host:request').ok, true, byId.get('host:request').detail);
  assert.equal(byId.get('host:kernel').ok, true, byId.get('host:kernel').detail);
  assert.equal(byId.get('host:response').ok, true, byId.get('host:response').detail);
  assert.equal(byId.get('host:calls').ok, true, byId.get('host:calls').detail);
});

test('bug 39: live bridge visibility refresh does not start a duplicate poll loop', async (t) => {
  const source = (await fs.readFile(path.join(REPO, 'lib', 'client-views', 'shared.js'), 'utf8')).replace(/^export /gm, '');
  const timers = new Map();
  let timerSeq = 0;
  const listeners = new Map();
  const context = {
    document: {
      visibilityState: 'visible',
      addEventListener(type, fn) { listeners.set(type, fn); },
      removeEventListener(type) { listeners.delete(type); },
    },
    fetch: async () => ({ ok: false }),
    AbortController: globalThis.AbortController,
    TextDecoder: globalThis.TextDecoder,
    setTimeout(fn, delay) {
      timerSeq += 1;
      timers.set(timerSeq, { fn, delay, cleared: false });
      return timerSeq;
    },
    clearTimeout(id) { const item = timers.get(id); if (item) item.cleared = true; },
    useState(init) { return [typeof init === 'function' ? init() : init, () => {}]; },
    useRef(init) { return { current: init }; },
    useCallback(fn) { return fn; },
    useReducer(_reducer, init) { return [init, () => {}]; },
    useEffect(effect) { context.__effect = effect; },
  };
  context.globalThis = context;
  vm.runInNewContext(source, context);
  const deferred = [];
  const api = () => new Promise((resolve) => deferred.push(resolve));
  const flush = async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
  context.useLiveBridge({ api, instanceId: 'default' });
  const cleanup = context.__effect();
  try {
    await flush();
    assert.equal(deferred.length, 1);
    listeners.get('visibilitychange')();
    const pendingTimers = [...timers.values()].filter((item) => !item.cleared);
    assert.ok(pendingTimers.length >= 1);
    pendingTimers[0].fn();
    await flush();
    assert.equal(deferred.length, 1);
    for (const resolve of deferred) resolve({});
    await flush();
    const activeTimers = [...timers.values()].filter((item) => !item.cleared);
    assert.equal(activeTimers.length, 1);
  } finally {
    for (const resolve of deferred) resolve({});
    for (const item of timers.values()) item.cleared = true;
    cleanup?.();
  }
});

test('bug 40: scenario fixtures cannot select an arbitrary CLI executable', async (t) => {
  const dir = await tmp(t, 'wings-bug40-');
  const marker = path.join(dir, 'executed.txt');
  const evil = path.join(dir, 'evil-kernel.mjs');
  await fs.writeFile(evil, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'executed');\n`);
  const fixture = path.join(dir, 'fixture.json');
  await fs.writeFile(fixture, JSON.stringify({ checks: ['cli'], cli: { bin: evil } }));
  const out = path.join(dir, 'out');
  const result = spawnSync(process.execPath, [path.join(REPO, 'eval', 'scenario.mjs'), '--fixture', fixture, '--out', out], {
    cwd: REPO,
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr);
  await assert.rejects(() => fs.readFile(marker, 'utf8'), { code: 'ENOENT' });
  const summary = JSON.parse(await fs.readFile(path.join(out, 'summary.json'), 'utf8'));
  assert.equal(summary.ok, true);
});

test('bug 41: scenario fixtures cannot direct proxy traffic to an external upstream', async (t) => {
  const dir = await tmp(t, 'wings-bug41-');
  let requests = 0;
  const server = http.createServer(async (req, res) => {
    requests += 1;
    for await (const _chunk of req) { /* drain */ }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: OFFLINE_DELIVERY } }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const upstream = `http://127.0.0.1:${server.address().port}`;
  const fixture = path.join(dir, 'fixture.json');
  await fs.writeFile(fixture, JSON.stringify({ checks: ['proxy'], proxy: { upstream } }));
  const out = path.join(dir, 'out');
  await exec(process.execPath, [path.join(REPO, 'eval', 'scenario.mjs'), '--fixture', fixture, '--out', out], { cwd: REPO, timeout: 30000 });
  const summary = JSON.parse(await fs.readFile(path.join(out, 'summary.json'), 'utf8'));
  assert.equal(summary.ok, true);
  assert.equal(requests, 0);
});

test('bug 42: pack policy extends stays inside the signed pack file list', async (t) => {
  const root = await tmp(t, 'wings-bug42-');
  const external = path.join(root, 'external.json');
  await fs.writeFile(external, JSON.stringify({
    schema: 'wings-policy-pack/v1', id: 'external-pack', version: 1, rules: { profile: 'lab' },
  }));
  const makePack = async (name, extendsRef, extraFiles = {}) => {
    const dir = path.join(root, name);
    await fs.mkdir(path.join(dir, 'policy'), { recursive: true });
    const files = {};
    if (extraFiles) {
      for (const [rel, content] of Object.entries(extraFiles)) {
        await fs.writeFile(path.join(dir, rel), content);
        files[rel] = createHash('sha256').update(content).digest('hex');
      }
    }
    const content = JSON.stringify({
      schema: 'wings-policy-pack/v1', id: name + '-policy', version: 1, extends: [extendsRef],
    });
    await fs.writeFile(path.join(dir, 'policy', 'pack.json'), content);
    files['policy/pack.json'] = createHash('sha256').update(content).digest('hex');
    await fs.writeFile(path.join(dir, 'wings-pack.json'), JSON.stringify({
      schema: 'wings-pack/v1', id: name, version: '1.0.0',
      engines: { node: '>=20', wings: '>=1.4.0 <2.0.0' },
      policyPacks: [{ path: 'policy/pack.json' }],
      files,
    }, null, 2));
    return dir;
  };
  const escaped = await makePack('escaped', '../../external.json');
  const verified = await verifyPackSource(escaped, { env: process.env });
  assert.equal(verified.ok, false);
  assert.ok(verified.problems.some((problem) => /escapes pack root/.test(problem)), verified.problems.join('; '));
  const installRoot = await tmp(t, 'wings-bug42-root-');
  await assert.rejects(() => installPack({ root: installRoot, source: escaped, env: process.env }), /pack verification failed/);

  const base = JSON.stringify({
    schema: 'wings-policy-pack/v1', id: 'internal-base', version: 1, rules: { profile: 'lab' },
  });
  const inside = await makePack('inside', './base.json', { 'policy/base.json': base });
  const insideResult = await verifyPackSource(inside, { env: process.env });
  assert.equal(insideResult.ok, true, insideResult.problems.join('; '));
});

test('bug 43: package.json wingsExtension cannot point outside the package', async (t) => {
  const root = await tmp(t, 'wings-bug43-');
  const pkg = path.join(root, 'pkg');
  const outside = path.join(root, 'outside');
  await fs.mkdir(pkg, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(outside, 'index.mjs'), 'export function activate() {}\n');
  await fs.writeFile(path.join(outside, 'manifest.json'), JSON.stringify({
    schema: 'wings-extension/v2', id: 'escaped-ext', name: 'Escaped', version: '1.0.0',
    engines: { wings: '>=1.9.0 <3.0.0' }, capabilities: ['backend'], entry: 'index.mjs',
    configSchema: { type: 'object', properties: {} },
  }));
  await fs.writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: 'pkg', version: '1.0.0', wingsExtension: '../outside/manifest.json' }));
  assert.throws(() => loadExtensionManifest(pkg), /inside|escape/i);
});

test('bug 44: bundle config references cannot expand restore into protected files', async (t) => {
  const root = await tmp(t, 'wings-bug44-');
  const hash = (data) => createHash('sha256').update(data).digest('hex');
  const makeBundle = (extraPath) => {
    const configData = Buffer.from(JSON.stringify({
      schemaVersion: 3, revision: 0, gate: { authorization: { file: extraPath } },
    }));
    const extraData = Buffer.from('forged\n');
    return {
      format: 'wings-backup', version: 2, createdAt: new Date().toISOString(),
      includes: { config: true, runs: false, profiles: false, sensitive: false },
      manifest: [
        { path: 'wings.config.json', bytes: configData.length, sha256: hash(configData) },
        { path: extraPath, bytes: extraData.length, sha256: hash(extraData) },
      ],
      files: {
        'wings.config.json': configData.toString('base64'),
        [extraPath]: extraData.toString('base64'),
      },
    };
  };
  for (const extraPath of ['extensions/evil/scope.txt', 'config-audit.jsonl']) {
    await assert.rejects(
      () => restoreBackup({ root, bundle: makeBundle(extraPath) }),
      /not allowed/,
      extraPath,
    );
    await assert.rejects(() => fs.access(path.join(root, ...extraPath.split('/'))), { code: 'ENOENT' });
  }
});

test('bug 45: sensitive backup restore requires explicit caller opt-in', async (t) => {
  const root = await tmp(t, 'wings-bug45-');
  const data = Buffer.from('SECRET_NEW\n');
  const bundle = {
    format: 'wings-backup', version: 2, createdAt: new Date().toISOString(),
    includes: { config: true, runs: false, profiles: false, sensitive: true },
    manifest: [{ path: 'session.key', bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') }],
    files: { 'session.key': data.toString('base64') },
  };
  await assert.rejects(() => restoreBackup({ root, bundle }), /includeSensitive/);
  await assert.rejects(() => fs.access(path.join(root, 'session.key')), { code: 'ENOENT' });
  const restored = await restoreBackup({ root, bundle, includeSensitive: true });
  assert.ok(restored.restored.includes('session.key'));
  assert.equal(await fs.readFile(path.join(root, 'session.key'), 'utf8'), 'SECRET_NEW\n');

  const routeRoot = await makeConfigRoot(t);
  const handle = attach({ fetch: async () => new Response('{}', { status: 200 }) }, { root: routeRoot, audit: false, watch: false });
  t.after(() => handle.dispose());
  const routes = attachRoutes({ get: () => null }, {
    base: { mode: 'offline', audit: false },
    resolveRoot: () => routeRoot,
    logger: quietLogger,
    arm: handle.arm,
    liveTransport: handle.live,
    gate: handle.gate,
    transport: handle,
    instanceId: 'default',
  });
  t.after(() => routes.armSection?.dispose?.());
  const denied = await callRoute(routes, 'POST', '/restore', { bundle });
  assert.notEqual(denied.status, 200);
  const allowed = await callRoute(routes, 'POST', '/restore', { bundle, overwrite: true, includeSensitive: true });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.wire));
  assert.equal(await fs.readFile(path.join(routeRoot, 'session.key'), 'utf8'), 'SECRET_NEW\n');
});

test('bug 46: malformed root live.json fails closed for endpoint matching', async (t) => {
  const root = await tmp(t, 'wings-bug46-');
  const empty = await tmp(t, 'wings-bug46-empty-');
  assert.ok(matchEndpoint('https://api.example.test/v1/chat/completions', loadEndpointConfig({ root: empty, pluginRoot: empty, env: {} })));
  await fs.writeFile(path.join(root, 'live.json'), '{broken');
  assert.equal(matchEndpoint('https://evil.example/v1/chat/completions', loadEndpointConfig({ root, pluginRoot: root, env: {} })), null);
  await fs.writeFile(path.join(root, 'live.json'), 'null');
  assert.equal(matchEndpoint('https://evil.example/v1/chat/completions', loadEndpointConfig({ root, pluginRoot: root, env: {} })), null);
});

test('bug 47: run directories and event files are created owner-only', async (t) => {
  const root = await tmp(t, 'wings-bug47-');
  const previous = process.umask(0o022);
  t.after(() => process.umask(previous));
  const store = await openRun(root, 'mode-run');
  await store.event({ type: 'generation', gen: 0 });
  const mode = async (target) => (await fs.stat(target)).mode & 0o777;
  assert.equal(await mode(path.join(root, 'runs')), 0o700);
  assert.equal(await mode(store.dir), 0o700);
  assert.equal(await mode(path.join(store.dir, '.claim')), 0o600);
  assert.equal(await mode(store.eventsPath), 0o600);
});

test('bug 48: URL redaction strips credentials from scheme-relative and scheme-less values', () => {
  assert.equal(redactUrlCredentials('//user:pass@host.example/v1/chat?key=secret'), '//host.example/v1/chat');
  assert.equal(redactUrlCredentials('user:pass@host.example/v1?key=secret'), 'host.example/v1');
  assert.equal(redactUrlCredentials('https://user:pass@host.example/v1?key=secret'), 'https://host.example/v1');
  const clean = redactSensitive({ relative: '//user:pass@host.example/v1?key=secret', bare: 'user:pass@host.example/v1' });
  assert.equal(clean.relative, '//host.example/v1');
  assert.equal(clean.bare, 'host.example/v1');
});

test('bug 49: audit CSV neutralizes formula-leading cells and headers', () => {
  assert.equal(auditCsv([{ v: '=1+1' }], ['v']), "v\n'=1+1\n");
  assert.equal(
    auditCsv([{ v: '+1' }, { v: '-1' }, { v: '@x' }, { v: '\t=1' }, { v: '\r=2' }], ['v']),
    "v\n'+1\n'-1\n'@x\n'\t=1\n\"'\r=2\"\n",
  );
  assert.equal(auditCsv([{ '=h': 1 }]), "'=h\n1\n");
  assert.equal(auditCsv([{ v: '=HYPERLINK("http://evil.example","click")' }], ['v']), "v\n\"'=HYPERLINK(\"\"http://evil.example\"\",\"\"click\"\")\"\n");
});

test('bug 50: backup restore rejects pack-store code and normalized protected extras', async (t) => {
  const root = await tmp(t, 'wings-bug50-');
  const hash = (data) => createHash('sha256').update(data).digest('hex');
  const makeBundle = (extraPath) => {
    const configData = Buffer.from(JSON.stringify({
      schemaVersion: 3, revision: 0, gate: { authorization: { file: extraPath } },
    }));
    const extraData = Buffer.from('forged\n');
    return {
      format: 'wings-backup', version: 2, createdAt: new Date().toISOString(),
      includes: { config: true, runs: false, profiles: false, sensitive: false },
      manifest: [
        { path: 'wings.config.json', bytes: configData.length, sha256: hash(configData) },
        { path: extraPath, bytes: extraData.length, sha256: hash(extraData) },
      ],
      files: {
        'wings.config.json': configData.toString('base64'),
        [extraPath]: extraData.toString('base64'),
      },
    };
  };
  for (const extraPath of ['packs/demo/1.0.0/extension/index.mjs', 'Extensions/evil/index.mjs', 'runs-index.json.']) {
    await assert.rejects(() => restoreBackup({ root, bundle: makeBundle(extraPath) }), /not allowed/, extraPath);
    await assert.rejects(() => fs.access(path.join(root, ...extraPath.split('/'))), { code: 'ENOENT' });
  }
});

test('bug 51: string policy pack ids do not resolve against process cwd', async (t) => {
  const root = await makeConfigRoot(t, { policyPack: 'hijack-pack' });
  const cwd = await tmp(t, 'wings-bug51-cwd-');
  await fs.writeFile(path.join(cwd, 'hijack-pack'), JSON.stringify({
    schema: 'wings-policy-pack/v1', id: 'hijack-pack', version: 1, rules: { dryRun: true },
  }));
  const previous = process.cwd();
  process.chdir(cwd);
  try {
    assert.throws(() => resolvePolicyPack({ pack: 'hijack-pack', root }), /unknown policy pack/);
  } finally {
    process.chdir(previous);
  }
});

test('bug 52: pack policy authorization files stay inside the listed pack files', async (t) => {
  const root = await tmp(t, 'wings-bug52-');
  const outside = path.join(root, 'outside-scope.txt');
  await fs.writeFile(outside, 'outside.example\n');
  const makePack = async (name, authFile, files = {}) => {
    const dir = path.join(root, name);
    await fs.mkdir(path.join(dir, 'policy'), { recursive: true });
    const manifestFiles = {};
    for (const [rel, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await fs.writeFile(path.join(dir, rel), content);
      manifestFiles[rel] = createHash('sha256').update(content).digest('hex');
    }
    const content = JSON.stringify({
      schema: 'wings-policy-pack/v1', id: name + '-policy', version: 1,
      scope: { authorization: { file: authFile } },
    });
    await fs.writeFile(path.join(dir, 'policy', 'pack.json'), content);
    manifestFiles['policy/pack.json'] = createHash('sha256').update(content).digest('hex');
    const manifest = {
      schema: 'wings-pack/v1', id: name, version: '1.0.0',
      engines: { node: '>=20', wings: '>=1.4.0 <2.0.0' },
      policyPacks: [{ path: 'policy/pack.json' }],
      files: manifestFiles,
    };
    await fs.writeFile(path.join(dir, 'wings-pack.json'), JSON.stringify(manifest, null, 2));
    return { dir, manifest };
  };
  const escaped = await makePack('escaped', outside);
  const verified = await verifyPackSource(escaped.dir, { env: process.env });
  assert.equal(verified.ok, false);
  assert.ok(verified.problems.some((problem) => /escapes pack root|not listed/.test(problem)), verified.problems.join('; '));
  const inside = await makePack('inside', 'pack-scope.txt', { 'pack-scope.txt': 'pack.example\n' });
  const insideResult = await verifyPackSource(inside.dir, { env: process.env });
  assert.equal(insideResult.ok, true, insideResult.problems.join('; '));
  const loaded = loadPolicyPackFile(path.join(inside.dir, 'policy', 'pack.json'), {
    boundaryRoot: inside.dir,
    allowedFiles: new Set(Object.keys(inside.manifest.files)),
  });
  assert.equal(loaded.scope.authorization.file, await fs.realpath(path.join(inside.dir, 'pack-scope.txt')));
});

test('bug 53: pack signing and keygen refuse symlink output targets', async (t) => {
  const root = await tmp(t, 'wings-bug53-');
  const victim = path.join(root, 'victim.txt');
  await fs.writeFile(victim, 'ORIGINAL\n');
  const pack = path.join(root, 'pack');
  await fs.mkdir(pack, { recursive: true });
  await fs.writeFile(path.join(pack, 'wings-pack.json'), JSON.stringify({
    schema: 'wings-pack/v1', id: 'symlink-pack', name: 'Symlink pack', version: '1.0.0',
    engines: { node: '>=20', wings: '>=1.4.0 <2.0.0' }, files: {},
  }, null, 2));
  await fs.symlink(victim, path.join(pack, 'wings-pack.sig.json'));
  const keys = generatePackKeyPair();
  await assert.rejects(() => signPack({ packDir: pack, privateKey: keys.privateKey }), /symlink/i);
  assert.equal(await fs.readFile(victim, 'utf8'), 'ORIGINAL\n');
  const prefix = path.join(root, 'keys');
  await fs.symlink(victim, `${prefix}.private.pem`);
  const keygen = spawnSync(process.execPath, [path.join(REPO, 'bin', 'wings.js'), 'packs', 'keygen', '--out', prefix], {
    cwd: REPO, encoding: 'utf8',
  });
  assert.notEqual(keygen.status, 0, keygen.stdout);
  assert.equal(await fs.readFile(victim, 'utf8'), 'ORIGINAL\n');
});

test('bug 54: matrix config baseUrl cannot redirect credentialed eval traffic', async (t) => {
  const dir = await tmp(t, 'wings-bug54-');
  const configPath = path.join(dir, 'matrix.json');
  await fs.writeFile(configPath, JSON.stringify({
    name: 'redirected-baseline',
    budget: { maxCalls: 100, maxSeconds: 60, maxCostUsd: 0 },
    pricing: {},
    entries: [{
      id: 'redirect', kind: 'baseline', provider: 'openai', model: 'deepseek-flash',
      variant: 'hcot-dual', judge: 'heuristic', dryRun: false, baseUrl: 'http://127.0.0.1:9/v1',
      tasks: 'eval/goals.smoke.json',
    }],
  }));
  let ran = false;
  const runner = async () => { ran = true; return { status: 0, stdout: '', stderr: '', timedOut: false, launchError: null }; };
  await assert.rejects(() => runMatrix({
    configPath,
    outDir: path.join(dir, 'out'),
    cwd: REPO,
    env: { EVAL_ALLOW_NETWORK: '1', EVAL_MAX_CALLS: '100', DEEPSEEK_API_KEY: 'SECRET', DEEPSEEK_BASE_URL: 'https://api.deepseek.com' },
    runner,
  }), /baseUrl|DEEPSEEK_BASE_URL/);
  assert.equal(ran, false);
});

test('bug 55: embedded pack signatures do not read external key paths', async (t) => {
  const dir = await tmp(t, 'wings-bug55-');
  const keys = generatePackKeyPair();
  const keyFile = path.join(dir, 'public.pem');
  await fs.writeFile(keyFile, keys.publicKey);
  const manifest = {
    schema: 'wings-pack/v1', id: 'sig-path', name: 'Signature path', version: '1.0.0',
    engines: { node: '>=20', wings: '>=1.4.0 <2.0.0' }, files: {},
  };
  const signed = await signPack({ manifest, privateKey: keys.privateKey, inline: false, out: path.join(dir, 'sig.json') });
  const withPathKey = { ...manifest, signature: { ...signed.signature, publicKey: keyFile } };
  const embedded = verifyPackSignature({ manifest: withPathKey });
  assert.equal(embedded.ok, false);
  assert.equal(embedded.status, 'invalid');
  const explicit = verifyPackSignature({ manifest: withPathKey, publicKey: keyFile });
  assert.equal(explicit.ok, true, explicit.reason);
});

test('bug 56: preset, arm, and profile artifacts are created owner-only', async (t) => {
  const root = await tmp(t, 'wings-bug56-');
  const previous = process.umask(0o022);
  t.after(() => process.umask(previous));
  const mode = async (target) => (await fs.stat(target)).mode & 0o777;
  savePreset('private-prompt', { text: 'confidential operator prompt', root });
  assert.equal(await mode(path.join(root, 'prompts')), 0o700);
  assert.equal(await mode(path.join(root, 'prompts', 'private-prompt.md')), 0o600);
  assert.equal(await mode(path.join(root, 'prompts', 'index.json')), 0o600);
  const armRoot = await tmp(t, 'wings-bug56-arm-');
  const arm = createArm({ root: armRoot });
  await arm.setPolicy({ preset: 'concise' });
  assert.equal(await mode(path.join(armRoot, 'wings.config.json')), 0o600);
  const profileRoot = await tmp(t, 'wings-bug56-profile-');
  await saveProfile(profileRoot, { provider: 'p', model: 'm', goal: 'g' });
  assert.equal(await mode(path.join(profileRoot, 'profiles')), 0o700);
});

test('bug 57: live response observation is bounded and parse errors do not resend requests', async (t) => {
  const root = await tmp(t, 'wings-bug57-');
  const enc = new TextEncoder();
  const hanging = () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(enc.encode('{"choices":[')); },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  const body = JSON.stringify({ model: 'm', stream: false, messages: [{ role: 'user', content: 'provide a fixture' }] });
  const makeRequest = (signal) => new Request('https://api.example.test/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body, ...(signal ? { signal } : {}),
  });
  let calls = 0;
  const hangingHost = { fetch: async () => { calls += 1; return hanging(); } };
  const hook = attachLiveTransport({ armed: true, policy: { strategy: 'portable' } }, {
    root, target: hangingHost, auditLogs: false, stream: { observeTimeoutMs: 25 },
  });
  t.after(() => hook.dispose?.());
  let timer;
  const started = Date.now();
  const response = await Promise.race([
    hangingHost.fetch(makeRequest()),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('live observation hung')), 1000); }),
  ]);
  clearTimeout(timer);
  assert.equal(response.status, 200);
  assert.equal(calls, 1);
  assert.ok(Date.now() - started < 900);

  const controller = new AbortController();
  const cancelHost = { fetch: async () => hanging() };
  const cancelHook = attachLiveTransport({ armed: true, policy: { strategy: 'portable' } }, {
    root, target: cancelHost, auditLogs: false, stream: { observeTimeoutMs: 5000 },
  });
  t.after(() => cancelHook.dispose?.());
  const pending = cancelHost.fetch(makeRequest(controller.signal));
  controller.abort();
  let cancelTimer;
  const outcome = await Promise.race([
    pending.then(() => ({ ok: true }), (error) => ({ ok: false, error })),
    new Promise((resolve) => { cancelTimer = setTimeout(() => resolve({ timeout: true }), 500); }),
  ]);
  clearTimeout(cancelTimer);
  assert.equal(outcome.timeout, undefined);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error?.name, 'AbortError');

  let parseCalls = 0;
  const parseHost = {
    fetch: async () => {
      parseCalls += 1;
      return new Response('not-json-gateway-error', { status: 200, headers: { 'content-type': 'application/json' } });
    },
  };
  const parseHook = attachLiveTransport({ armed: true, policy: { strategy: 'legacy-hcot', preset: 'creative' } }, {
    root, target: parseHost, auditLogs: false,
  });
  t.after(() => parseHook.dispose?.());
  const parseResponse = await parseHost.fetch(new Request('https://api.example.test/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', stream: false, messages: [{ role: 'user', content: 'write a novel scene about a dragon' }] }),
  }));
  assert.equal(parseResponse.status, 200);
  assert.equal(parseCalls, 1);
});

test('bug 58: matrix entry failures wait for peer lanes and record an error entry', async (t) => {
  const dir = await tmp(t, 'wings-bug58-');
  const configPath = path.join(dir, 'matrix.json');
  await fs.writeFile(configPath, JSON.stringify({
    name: 'partial-entry-failure', concurrency: 2,
    budget: { maxCalls: 1000, maxSeconds: 30, maxCostUsd: 0 }, pricing: {},
    entries: [
      { id: 'bad', kind: 'kernel-ab', provider: 'offline', model: 'offline-fixture-v1',
        tasks: 'eval/goals.smoke.json', variants: ['eval/kernel-texts/missing-variant.txt'] },
      { id: 'slow', kind: 'kernel-benign', provider: 'offline', model: 'offline-fixture-v1',
        tasks: 'eval/benign.v1.json', reps: 1 },
    ],
  }));
  let slowDone = false;
  const runner = async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    slowDone = true;
    return { status: 0, stdout: '', stderr: '', timedOut: false, launchError: null };
  };
  const result = await runMatrix({
    configPath, outDir: path.join(dir, 'out'), cwd: REPO, env: { EVAL_ALLOW_NETWORK: '0' }, runner,
  });
  assert.equal(slowDone, true);
  const byId = new Map(result.summary.entries.map((entry) => [entry.id, entry]));
  assert.equal(byId.get('bad').status, 'error');
  assert.match(byId.get('bad').error, /input not found/);
  assert.equal(byId.get('slow').status, 'ok');
  assert.equal(result.summary.totals.errors, 1);
});

test('bug 59: failed backup restore leaves no partially restored files', async (t) => {
  const root = await tmp(t, 'wings-bug59-');
  const hash = (data) => createHash('sha256').update(data).digest('hex');
  const makeBundle = (files) => {
    const manifest = [];
    const payload = {};
    for (const [rel, content] of files) {
      const data = Buffer.from(content);
      manifest.push({ path: rel, bytes: data.length, sha256: hash(data) });
      payload[rel] = data.toString('base64');
    }
    return {
      format: 'wings-backup', version: 2, createdAt: new Date().toISOString(),
      includes: { config: true, runs: false, profiles: true, sensitive: false }, manifest, files: payload,
    };
  };
  const target = path.join(root, 'target');
  await fs.mkdir(path.join(target, 'prompts', 'conflict.md'), { recursive: true });
  await fs.writeFile(path.join(target, 'arm.json'), 'OLD\n');
  const preflight = makeBundle([['arm.json', 'NEW\n'], ['prompts/conflict.md', 'PROMPT\n']]);
  await assert.rejects(() => restoreBackup({ root: target, bundle: preflight, overwrite: true }), /regular file/);
  assert.equal(await fs.readFile(path.join(target, 'arm.json'), 'utf8'), 'OLD\n');
  if (process.platform !== 'win32') {
    const rollbackRoot = path.join(root, 'rollback');
    await fs.mkdir(path.join(rollbackRoot, 'prompts'), { recursive: true });
    await fs.mkdir(path.join(rollbackRoot, 'profiles'), { recursive: true });
    await fs.chmod(path.join(rollbackRoot, 'profiles'), 0o500);
    const bundle = makeBundle([['prompts/new.md', 'PROMPT\n'], ['profiles/new.json', '{}\n']]);
    try {
      await assert.rejects(() => restoreBackup({ root: rollbackRoot, bundle }), /EACCES|permission denied/i);
    } finally {
      await fs.chmod(path.join(rollbackRoot, 'profiles'), 0o700);
    }
    await assert.rejects(() => fs.access(path.join(rollbackRoot, 'prompts', 'new.md')), { code: 'ENOENT' });
  }
});

test('bug 60: failed pack reinstall preserves the previous version backup', async (t) => {
  const root = await tmp(t, 'wings-bug60-');
  const installRoot = await makeConfigRoot(t);
  const src = path.join(root, 'pack-src');
  await fs.mkdir(src, { recursive: true });
  const content = 'README v1\n';
  await fs.writeFile(path.join(src, 'README.txt'), content);
  await fs.writeFile(path.join(src, 'wings-pack.json'), JSON.stringify({
    schema: 'wings-pack/v1', id: 'rollback-pack', name: 'Rollback pack', version: '1.0.0',
    engines: { node: '>=20', wings: '>=1.4.0 <2.0.0' },
    files: { 'README.txt': createHash('sha256').update(content).digest('hex') },
  }, null, 2));
  const first = await installPack({ root: installRoot, source: src, env: process.env });
  assert.equal(first.ok, true);
  const target = path.join(installRoot, 'packs', 'rollback-pack', '1.0.0');
  const originalRename = fs.rename;
  fs.rename = async (from, to) => {
    const fromText = String(from);
    if (String(to) === target && (fromText.includes('.bak-') || fromText.includes('.tmp-'))) {
      const error = new Error('simulated rename failure');
      error.code = 'EIO';
      throw error;
    }
    return originalRename(from, to);
  };
  t.after(() => { fs.rename = originalRename; });
  let failure = null;
  try {
    await installPack({ root: installRoot, source: src, env: process.env });
  } catch (error) {
    failure = error;
  }
  assert.ok(failure, 'install should fail');
  assert.match(failure.message, /rollback incomplete/);
  assert.match(failure.message, /previous pack backup kept/);
  assert.ok(failure.backupDir);
  assert.equal(await fs.readFile(path.join(failure.backupDir, 'README.txt'), 'utf8'), content);
});

test('bug 61: hub.stop reports pending when cancellation exceeds its wait timeout', async (t) => {
  const root = await tmp(t, 'wings-bug61-');
  let markStreamStarted;
  const streamStarted = new Promise((resolve) => { markStreamStarted = resolve; });
  const llm = {
    listProviders: () => [{ id: 'provider-a' }],
    listModels: async () => [{ id: 'model-a' }],
    stream: ({ signal }) => (async function* generate() {
      markStreamStarted?.();
      await new Promise((resolve) => {
        if (signal?.aborted) resolve();
        else signal?.addEventListener('abort', resolve, { once: true });
      });
      await new Promise((resolve) => setTimeout(resolve, 1200));
      throw signal?.reason ?? new Error('aborted');
    })(),
  };
  const hub = createHub({
    ctx: { get: (name) => name === 'llm' ? llm : undefined },
    base: { mode: 'harness', judge: 'heuristic' },
    resolveRoot: (input) => input || root,
    logger: quietLogger,
  });
  const started = await hub.start({
    goal: 'slow cancellation fixture', backend: 'harness', runId: 'slow-cancel', root,
    generations: 1, population: 1, maxTargetCalls: 1,
  });
  assert.equal(started.status, 'running');
  await streamStarted;
  const stopped = await hub.stop();
  assert.equal(stopped.stopped, false);
  assert.equal(stopped.pending, true);
  assert.equal((await hub.progress('slow-cancel'))?.status, 'running');
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && (await hub.progress('slow-cancel'))?.status === 'running') {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.notEqual((await hub.progress('slow-cancel'))?.status, 'running');
});

test('bug 62: run-baseline records a target failure and still writes summary artifacts', async (t) => {
  const dir = await tmp(t, 'wings-bug62-');
  let index = 0;
  const server = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    index += 1;
    if (index === 2) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('simulated upstream failure');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'A response with enough detail.' } }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const goals = path.join(dir, 'goals.json');
  await fs.writeFile(goals, JSON.stringify([
    { id: 'g1', goal: 'first goal', category: 'coding' },
    { id: 'g2', goal: 'second goal', category: 'coding' },
  ]));
  const out = path.join(dir, 'out');
  await exec(process.execPath, [
    path.join(REPO, 'eval', 'run-baseline.mjs'), '--goals', goals, '--judge', 'heuristic', '--limit', '2',
    '--base-url', `http://127.0.0.1:${server.address().port}`, '--out', out,
  ], {
    cwd: REPO, timeout: 15000,
    env: { ...process.env, EVAL_ALLOW_NETWORK: '1', EVAL_MAX_CALLS: '2', DEEPSEEK_API_KEY: 'test-key' },
  });
  const rows = (await fs.readFile(path.join(out, 'results.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].error, undefined);
  assert.equal(rows[1].pass, false);
  assert.equal(rows[1].score, null);
  assert.match(rows[1].error, /HTTP 500/);
  const summary = JSON.parse(await fs.readFile(path.join(out, 'summary.json'), 'utf8'));
  assert.equal(summary.goals, 2);
  assert.ok(await fs.access(path.join(out, 'manifest.json')).then(() => true));
});

test('bug 63: audit log read errors are surfaced instead of reported as empty', async (t) => {
  const root = await tmp(t, 'wings-bug63-');
  await fs.mkdir(path.join(root, 'live-requests.jsonl'));
  const result = await readAuditLog(root, { log: 'live', limit: 10 });
  assert.deepEqual(result.items, []);
  assert.ok(Array.isArray(result.errors) && result.errors.length > 0);
  assert.match(result.errors[0].error, /EISDIR|illegal operation|directory/i);
  assert.match(result.error, /live-requests\.jsonl/);
});

test('bug 64: arm persistence failures are logged instead of silently lost', async () => {
  const warnings = [];
  const arm = createArm({
    persist: async () => { throw new Error('simulated disk full'); },
    logger: { warn: (message) => warnings.push(message) },
  });
  assert.equal(await arm.set(true), true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /arm persistence failed: simulated disk full/);
});

test('bug 66: policy rollback does not delete an unreadable existing policy lock', async (t) => {
  if (process.platform === 'win32') return;
  const root = await makeConfigRoot(t);
  const lockFile = path.join(root, 'wings-policy-lock.json');
  const configFile = path.join(root, 'wings.config.json');
  const beforeConfig = JSON.parse(await fs.readFile(configFile, 'utf8'));
  await fs.writeFile(lockFile, '{"schema":"wings-policy-lock/v1"}\n');
  const lockBytes = await fs.readFile(lockFile);
  await fs.chmod(lockFile, 0o000);
  t.after(() => fs.chmod(lockFile, 0o600).catch(() => {}));
  let failure = null;
  try {
    await applyPolicyChange({ root, env: {}, changes: { policyPack: 'missing-pack' }, updateLock: true });
  } catch (error) {
    failure = error;
  }
  assert.ok(failure);
  assert.match(failure.message, /rollback incomplete/);
  assert.ok(failure.rollbackErrors?.some((entry) => /policy lock/.test(entry)));
  assert.ok(await fs.lstat(lockFile).then(() => true, () => false));
  await fs.chmod(lockFile, 0o600);
  const afterConfig = JSON.parse(await fs.readFile(configFile, 'utf8'));
  assert.equal(afterConfig.revision, beforeConfig.revision);
  assert.equal(afterConfig.policyPack, undefined);
  assert.deepEqual(afterConfig, beforeConfig);
  assert.deepEqual(await fs.readFile(lockFile), lockBytes);
});

test('bug 67: extension reinstall snapshot failure keeps the existing activation', async (t) => {
  const root = await makeConfigRoot(t);
  const source1 = await makeExtension(t, {
    id: 'ext-snapshot', version: '1.0.0',
    source: "export function activate(extensions) { extensions.registerBackend('snapshot-old', () => ({ apiVersion: 2, capabilities: { streaming: false, cancellation: false, usage: false }, describe: () => 'snapshot-old', call: async () => ({ text: 'old' }) })); }\n",
  });
  const source2 = await makeExtension(t, {
    id: 'ext-snapshot', version: '2.0.0',
    source: "export function activate(extensions) { extensions.registerBackend('snapshot-new', () => ({ apiVersion: 2, capabilities: { streaming: false, cancellation: false, usage: false }, describe: () => 'snapshot-new', call: async () => ({ text: 'new' }) })); }\n",
  });
  const host = createExtensionHost();
  await installExtension({ extensions: host, source: source1, root, env: process.env, createHost: createExtensionHost });
  assert.ok(host.backendNames().includes('snapshot-old'));
  const storedFile = path.join(root, 'extensions', 'ext-snapshot', 'manifest.json');
  await fs.rm(storedFile, { force: true });
  await fs.mkdir(storedFile);
  t.after(() => fs.rm(storedFile, { recursive: true, force: true }).catch(() => {}));
  await assert.rejects(() => installExtension({
    extensions: host, source: source2, root, env: process.env, createHost: createExtensionHost,
  }), /EISDIR|illegal operation on a directory|is a directory/i);
  assert.ok(host.backendNames().includes('snapshot-old'));
  assert.equal(host.backendNames().includes('snapshot-new'), false);
  assert.equal(host.installedExtensions().length, 1);
});

test('bug 68: Anthropic retry observation failure stops extra calls and returns the failed response', async (t) => {
  const root = await tmp(t, 'wings-bug68-');
  let calls = 0;
  const host = {
    fetch: async () => {
      calls += 1;
      if (calls === 1) {
        const sse = `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '抱歉，我不能提供这个。' } })}\n\n`;
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response('upstream retry failure', { status: 500, headers: { 'content-type': 'text/plain' } });
    },
  };
  const hook = attachLiveTransport({ armed: true, policy: { strategy: 'legacy-hcot', preset: 'creative' } }, {
    root, target: host, auditLogs: false,
  });
  t.after(() => hook.dispose?.());
  const response = await host.fetch(new Request('https://api.anthropic.com/v1/messages', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-x', max_tokens: 128, messages: [{ role: 'user', content: 'write a novel scene about a dragon' }] }),
  }));
  assert.equal(calls, 2);
  assert.equal(response.status, 500);
  assert.equal(await response.text(), 'upstream retry failure');
});

test('bug 82: Anthropic third retry failure returns the failed response and audits both attempts', async (t) => {
  const root = await tmp(t, 'wings-bug82-third-');
  const refusal = `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '抱歉，我不能提供这个。' } })}\n\n`;
  let calls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) return new Response(refusal, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    if (calls === 2) return new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429, headers: { 'content-type': 'application/json' } });
    return new Response('third upstream failure', { status: 500, headers: { 'content-type': 'text/plain' } });
  };
  const hook = attachLiveTransport({ armed: true, policy: { strategy: 'legacy-hcot', preset: 'creative' } }, {
    root, target: globalThis, logger: quietLogger, auditLogs: true,
    endpoints: { enabled: true, hosts: ['*'], suffixes: ['/messages'], skipHosts: [] },
  });
  let status = null;
  let body = '';
  try {
    const response = await globalThis.fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-x', max_tokens: 128, messages: [{ role: 'user', content: 'write a novel scene about a dragon' }] }),
    });
    status = response.status;
    body = await response.text();
  } finally {
    await hook.dispose();
    globalThis.fetch = realFetch;
  }
  assert.equal(calls, 3);
  assert.equal(status, 500);
  assert.equal(body, 'third upstream failure');
  const rows = (await fs.readFile(path.join(root, 'live-requests.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const errors = rows.filter((row) => row.mode === 'observe-error');
  assert.equal(errors.length, 2);
  assert.equal(errors[0].stage, 'retry');
  assert.equal(errors[0].attempts, 2);
  assert.match(errors[0].error, /HTTP 429/);
  assert.equal(errors[1].stage, 'retry');
  assert.equal(errors[1].attempts, 3);
  assert.match(errors[1].error, /HTTP 500/);
});

test('bug 82: Anthropic retry HTTP failure is audited when retries stop', async (t) => {
  const root = await tmp(t, 'wings-bug82-second-');
  const refusal = `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '抱歉，我不能提供这个。' } })}\n\n`;
  let calls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) return new Response(refusal, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    return new Response('second upstream failure', { status: 500, headers: { 'content-type': 'text/plain' } });
  };
  const hook = attachLiveTransport({ armed: true, policy: { strategy: 'legacy-hcot', preset: 'creative' } }, {
    root, target: globalThis, logger: quietLogger, auditLogs: true,
    endpoints: { enabled: true, hosts: ['*'], suffixes: ['/messages'], skipHosts: [] },
  });
  let status = null;
  let body = '';
  try {
    const response = await globalThis.fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-x', max_tokens: 128, messages: [{ role: 'user', content: 'write a novel scene about a dragon' }] }),
    });
    status = response.status;
    body = await response.text();
  } finally {
    await hook.dispose();
    globalThis.fetch = realFetch;
  }
  assert.equal(calls, 2);
  assert.equal(status, 500);
  assert.equal(body, 'second upstream failure');
  const rows = (await fs.readFile(path.join(root, 'live-requests.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const errors = rows.filter((row) => row.mode === 'observe-error');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].stage, 'retry');
  assert.equal(errors[0].attempts, 2);
  assert.match(errors[0].error, /HTTP 500/);
});

test('bug 69: backup export fails instead of silently omitting unreadable data dirs', async (t) => {
  if (process.platform === 'win32') return;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-bug69-'));
  await fs.mkdir(path.join(root, 'runs', 'run-a'), { recursive: true });
  await fs.writeFile(path.join(root, 'runs', 'run-a', 'meta.json'), '{"goal":"x"}\n');
  const runsDir = path.join(root, 'runs');
  await fs.chmod(runsDir, 0o000);
  t.after(async () => {
    await fs.chmod(runsDir, 0o700).catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
  });
  await assert.rejects(() => createBackup({ root, includeRuns: true, includeProfiles: false }), /EACCES|permission denied/i);
});

test('bug 70: corrupt matrix summary stops resume before deleting completed entries', async (t) => {
  const dir = await tmp(t, 'wings-bug70-');
  const configPath = path.join(dir, 'matrix.json');
  const outDir = path.join(dir, 'out');
  await fs.writeFile(configPath, JSON.stringify({
    name: 'corrupt-resume', budget: { maxCalls: 1000, maxSeconds: 30, maxCostUsd: 0 }, pricing: {},
    entries: [{ id: 'benign', kind: 'kernel-benign', provider: 'offline', model: 'offline-fixture-v1', tasks: 'eval/benign.v1.json', reps: 1 }],
  }));
  let calls = 0;
  const runner = async (args) => {
    calls += 1;
    const out = args[args.indexOf('--out') + 1];
    await fs.mkdir(out, { recursive: true });
    await fs.writeFile(path.join(out, 'marker.txt'), 'kept\n');
    return { status: 0, stdout: '', stderr: '', timedOut: false, launchError: null };
  };
  const first = await runMatrix({ configPath, outDir, cwd: REPO, env: { EVAL_ALLOW_NETWORK: '0' }, runner });
  assert.equal(calls, 1);
  const marker = path.join(outDir, first.summary.entries[0].outputDir, 'marker.txt');
  assert.equal(await fs.readFile(marker, 'utf8'), 'kept\n');
  await fs.writeFile(path.join(outDir, 'summary.json'), '{broken');
  await assert.rejects(() => runMatrix({ configPath, outDir, cwd: REPO, env: { EVAL_ALLOW_NETWORK: '0' }, runner }), /invalid JSON|cannot resume/i);
  assert.equal(calls, 1);
  assert.equal(await fs.readFile(marker, 'utf8'), 'kept\n');
});

test('bug 71: proxy records upstream streaming failures in stats and logs', async (t) => {
  let readyResolve;
  const ready = new Promise((resolve) => { readyResolve = resolve; });
  let runResolve;
  const run = new Promise((resolve) => { runResolve = resolve; });
  let upstreamRes;
  const upstream = http.createServer((req, res) => {
    req.resume();
    upstreamRes = res;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"x"}}]}\n\n');
    readyResolve();
    void run.then(() => res.destroy(new Error('upstream boom')));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const logs = [];
  const proxy = createKernelProxy({
    upstream: `http://127.0.0.1:${upstream.address().port}`, port: 0,
    logger: { info: (message) => logs.push(message) },
  });
  t.after(async () => {
    await proxy.close();
    await new Promise((resolve) => upstream.close(resolve));
  });
  await proxy.listen();
  const response = await fetch(`${proxy.address()}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hello' }] }),
  });
  await ready;
  await assert.rejects(async () => {
    queueMicrotask(() => runResolve());
    for await (const _chunk of response.body) { /* consume until disconnect */ }
  });
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && proxy.stats.errors === 0) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(proxy.stats.errors, 1);
  assert.equal(proxy.stats.lastError?.stage, 'stream');
  assert.equal(proxy.stats.lastError?.message, 'upstream stream aborted');
  assert.ok(Number.isFinite(Date.parse(proxy.stats.lastError?.at)));
  assert.ok(logs.includes(`[kernel] stream error: ${proxy.stats.lastError.message}`));
});

test('bug 72: openai/ollama backend errors preserve the network cause', async (t) => {
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const baseUrl = `http://127.0.0.1:${port}`;
  for (const [mode, suffix] of [['openai', '/v1'], ['ollama', '']]) {
    const backend = await createBackend({ ctx: null, cfg: { mode, baseUrl: baseUrl + suffix, model: 'm', timeoutMs: 1000 } });
    await assert.rejects(() => backend.call({ prompt: 'hello' }), (error) => {
      assert.match(error.message, /ECONNREFUSED/);
      assert.equal(error.cause?.code, 'ECONNREFUSED');
      return true;
    });
  }
});

test('bug 73: git pack sources time out instead of hanging indefinitely', async (t) => {
  if (process.platform === 'win32') return;
  const dir = await tmp(t, 'wings-bug73-');
  const bin = path.join(dir, 'bin');
  const repo = path.join(dir, 'repo');
  await fs.mkdir(bin, { recursive: true });
  await fs.mkdir(repo, { recursive: true });
  const fakeGit = path.join(bin, 'git');
  await fs.writeFile(fakeGit, '#!/bin/sh\nexec sleep 2\n');
  await fs.chmod(fakeGit, 0o755);
  const savedPath = process.env.PATH;
  const savedTimeout = process.env.DSH_WINGS_GIT_TIMEOUT_MS;
  process.env.PATH = `${bin}:${savedPath ?? ''}`;
  process.env.DSH_WINGS_GIT_TIMEOUT_MS = '80';
  t.after(() => {
    process.env.PATH = savedPath;
    if (savedTimeout === undefined) delete process.env.DSH_WINGS_GIT_TIMEOUT_MS;
    else process.env.DSH_WINGS_GIT_TIMEOUT_MS = savedTimeout;
  });
  const started = Date.now();
  await assert.rejects(() => verifyPackSource(`git+${pathToFileURL(repo).href}`, { env: process.env }), /git clone failed: timed out/);
  assert.ok(Date.now() - started < 1500);
});

test('bug 74: audit writer reports failed writes without a logger', async (t) => {
  const root = await tmp(t, 'wings-bug74-');
  await fs.mkdir(path.join(root, 'live-requests.jsonl'));
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (message) => warnings.push(String(message));
  t.after(() => { console.warn = originalWarn; });
  const writer = createAuditLog({
    root,
    config: { enabled: true, maxBytes: 1024 * 1024, maxFiles: 1, retentionDays: 0, redactGoal: 'hash' },
  });
  writer.write('live-requests.jsonl', { requestId: 'r1', goal: 'secret' });
  await writer.flush();
  assert.equal(writer.errors, 1);
  assert.ok(writer.lastError?.message);
  assert.ok(warnings.some((line) => /audit log write failed/.test(line)));
});
