import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { attach, createRuntime } from '../lib/runtime.js';
import { presets, transform, usage } from '../lib/runtime.js';
import { DEFAULT_GATE } from '../lib/gate.js';
import { attachRoutes, ROUTE_PREFIX } from '../lib/routes.js';

const defaultGate = (overrides = {}) => ({ ...DEFAULT_GATE, ...overrides });
const writeConfig = (root, value) => fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({ schemaVersion: 3, ...value }));
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

async function call(routes, method, sub) {
  const req = {
    method,
    url: `${ROUTE_PREFIX}${sub}`,
    headers: {},
    async *[Symbol.asyncIterator]() {},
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

test('runtime exports attach/createRuntime and the transform helpers', () => {
  assert.equal(typeof attach, 'function');
  assert.equal(createRuntime, attach);
  assert.equal(presets.observe, '');
  assert.deepEqual(usage({ prompt_tokens: 3, completion_tokens: 2 }), { input: 3, cached: 0, output: 2, cost: null });
  const body = { messages: [] };
  assert.equal(transform(body, 'openai', 'observe'), body);
});

test('runtime applies config changes only on explicit reload and reports previews', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-runtime-'));
  const host = { fetch: async (req) => new Response(await req.text()) };
  let handle;
  try {
    await writeConfig(root, { armed: true, policy: { preset: 'universal' }, gate: defaultGate({ profile: 'lab' }) });
    handle = attach(host, { root, audit: false });
    assert.equal(handle.reloadStatus().revision, 0);
    assert.equal(handle.reloadStatus().watching, false);
    assert.equal(handle.snapshot().gate.summary.profile, 'lab');
    assert.equal(handle.gate.summary().profile, 'lab');
    assert.equal(handle.arm.armed, true);
    assert.equal(handle.live.presetName, 'universal');

    await writeConfig(root, { armed: false, policy: { preset: 'creative', strategy: 'portable' }, gate: defaultGate({ profile: 'authorized' }) });
    const preview = handle.previewConfig();
    assert.equal(preview.changed, true);
    assert.deepEqual(
      preview.diff.find((entry) => entry.path === 'gate.summary.profile'),
      { path: 'gate.summary.profile', before: 'lab', after: 'authorized' },
    );
    assert.deepEqual(
      preview.diff.find((entry) => entry.path === 'arm.armed'),
      { path: 'arm.armed', before: true, after: false },
    );
    assert.equal(handle.gate.summary().profile, 'lab');
    assert.equal(handle.arm.armed, true);

    const reloaded = await handle.reload({ reason: 'test' });
    assert.equal(reloaded.changed, true);
    assert.equal(handle.gate.summary().profile, 'authorized');
    assert.equal(handle.arm.armed, false);
    assert.equal(handle.arm.policy.strategy, 'portable');
    assert.equal(handle.live.presetName, 'creative');
    assert.equal(handle.reloadStatus().revision, 1);
    assert.equal(handle.reloadStatus().lastReason, 'test');
    assert.equal(handle.reloadStatus().lastError, null);

    const unchanged = await handle.reload();
    assert.equal(unchanged.changed, false);
    assert.deepEqual(unchanged.diff, []);
    assert.equal(handle.reloadStatus().revision, 2);
  } finally {
    handle?.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('failed arm reload keeps the previous gate configuration active', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-runtime-rollback-'));
  const host = { fetch: async (req) => new Response(await req.text()) };
  const arm = {
    armed: true,
    policy: { preset: 'universal', strategy: 'portable' },
    hasExplicitPreset: false,
    file: null,
    reload: async () => { throw new Error('arm unavailable'); },
  };
  let handle;
  try {
    await writeConfig(root, { armed: true, policy: { preset: 'universal' }, gate: defaultGate({ profile: 'lab' }) });
    handle = attach(host, { root, audit: false, arm });
    assert.equal(handle.gate.summary().profile, 'lab');
    await writeConfig(root, { armed: true, policy: { preset: 'universal' }, gate: defaultGate({ profile: 'authorized' }) });
    await assert.rejects(() => handle.reload({ reason: 'test' }), /arm unavailable/);
    assert.equal(handle.gate.summary().profile, 'lab', 'failed reload must not activate the new gate');
    assert.equal(handle.snapshot().gate.summary.profile, 'lab');
    assert.match(handle.reloadStatus().lastError, /arm unavailable/);
  } finally {
    handle?.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('runtime snapshots include caller config overrides', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-runtime-overrides-'));
  const host = { fetch: async (req) => new Response(await req.text()) };
  let handle;
  try {
    handle = attach(host, {
      root,
      audit: false,
      armed: false,
      hosts: ['api.example.test'],
      policy: { preset: 'creative' },
    });
    const snapshot = handle.snapshot();
    assert.equal(snapshot.endpoints.source, 'runtime');
    assert.deepEqual(snapshot.endpoints.config.hosts, ['api.example.test']);
    assert.equal(snapshot.policy.preset, 'creative');
    assert.equal(snapshot.arm.armed, false);
    assert.equal(handle.arm.armed, false);
  } finally {
    handle?.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('runtime watch mode reloads the snapshot after a config write', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-runtime-watch-'));
  const host = { fetch: async (req) => new Response(await req.text()) };
  let handle;
  try {
    handle = attach(host, { root, audit: false, watch: true });
    assert.equal(handle.reloadStatus().watching, true);
    await writeConfig(root, { armed: false });
    const deadline = Date.now() + 3000;
    while (handle.reloadStatus().revision === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(handle.reloadStatus().revision >= 1, 'watch reload did not run');
    assert.match(handle.reloadStatus().lastReason, /^watch:/);
    assert.equal(handle.arm.armed, false);
    assert.equal(handle.reloadStatus().lastChanged, true);
  } finally {
    handle?.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('panel config endpoints preview and apply runtime reloads', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-runtime-api-'));
  const host = { fetch: async (req) => new Response(await req.text()) };
  let handle;
  try {
    await writeConfig(root, { gate: defaultGate({ profile: 'lab' }) });
    handle = attach(host, { root, audit: false });
    const routes = attachRoutes({ get: () => null }, {
      base: { root, audit: false },
      resolveRoot: () => root,
      logger: quietLogger,
      arm: null,
      liveTransport: handle.live,
      gate: handle.gate,
      transport: handle,
    });

    const initial = await call(routes, 'GET', '/config');
    assert.equal(initial.wire.ok, true);
    assert.equal(initial.wire.value.config.gate.summary.profile, 'lab');
    assert.equal(initial.wire.value.reload.revision, 0);

    await writeConfig(root, { gate: defaultGate({ profile: 'authorized' }) });
    const preview = await call(routes, 'GET', '/config/preview');
    assert.equal(preview.wire.value.changed, true);
    assert.equal(preview.wire.value.snapshot.gate.summary.profile, 'authorized');
    assert.equal(preview.wire.value.diff.find((entry) => entry.path === 'gate.summary.profile')?.after, 'authorized');
    assert.equal(handle.gate.summary().profile, 'lab');

    const reloaded = await call(routes, 'POST', '/reload');
    assert.equal(reloaded.wire.value.changed, true);
    assert.equal(reloaded.wire.value.reload.revision, 1);
    assert.equal(reloaded.wire.value.reload.lastReason, 'panel');
    assert.equal(handle.gate.summary().profile, 'authorized');
    const after = await call(routes, 'GET', '/config');
    assert.equal(after.wire.value.config.gate.summary.profile, 'authorized');
  } finally {
    handle?.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});
