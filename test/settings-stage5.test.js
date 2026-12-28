import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { attach } from '../lib/runtime.js';
import { attachRoutes, ROUTE_PREFIX } from '../lib/routes.js';
import { configHashOf, defaultWingsConfig, readWingsConfig, writeWingsConfig } from '../lib/config-schema.js';
import {
  applySettingsIntent,
  readSettingsStateForTests,
  setAutoEnabled,
  setAutoException,
  settingsStatus,
} from '../lib/settings-apply.js';

async function makeRoot(config = null) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wings-stage5-'));
  await fsp.mkdir(path.join(root, 'prompts'), { recursive: true });
  writeWingsConfig(root, config ?? {
    ...defaultWingsConfig(),
    policy: { strategy: 'portable', goal: 'auto', seed: 1, ticketMode: 'none' },
  });
  return root;
}

function bearer(root) {
  const found = readWingsConfig(root);
  return {
    revision: Number.isInteger(found.config?.revision) ? found.config.revision : 0,
    hash: found.config ? configHashOf(found.config) : null,
  };
}

async function routeCall(root, method, sub, body) {
  const handle = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: false });
  const routes = attachRoutes({ get: () => null }, {
    base: { root, audit: false },
    resolveRoot: () => root,
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    arm: handle.arm,
    liveTransport: handle.live,
    gate: handle.gate,
    transport: handle,
    instanceId: 'default',
  });
  try {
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
    return { status: state.status, headers: state.headers, body: state.body, wire: (state.headers['content-type'] || '').includes('json') && state.body ? JSON.parse(state.body) : null };
  } finally {
    routes.armSection?.dispose?.();
    handle.dispose();
  }
}

test('auto-apply defaults on, turns off cleanly, and keeps manual arm and preset controls usable', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const initial = await routeCall(root, 'GET', '/settings/status');
  assert.equal(initial.status, 200, initial.body);
  assert.equal(initial.wire.value.enabled, true);

  const disabled = await routeCall(root, 'POST', '/settings/auto', { enabled: false });
  assert.equal(disabled.status, 200, disabled.body);
  assert.equal(disabled.wire.value.enabled, false);
  assert.equal(settingsStatus(root).enabled, false);

  const base = bearer(root);
  const rejected = await routeCall(root, 'POST', '/settings/apply', { kind: 'policy', patch: { strategy: 'off' }, base });
  assert.equal(rejected.status, 409, rejected.body);
  assert.equal(rejected.wire.error.code, 'AUTO_DISABLED');

  const armed = await routeCall(root, 'POST', '/arm', { on: false });
  assert.equal(armed.status, 200, armed.body);
  assert.equal(armed.wire.value.armed, false);
  assert.equal(readWingsConfig(root).config.armed, false);
  assert.ok(readSettingsStateForTests(root).state.history.some((item) => item.kind === 'arm' && item.authority === 'manual'));

  const selected = await routeCall(root, 'POST', '/presets', { action: 'select', name: 'creative' });
  assert.equal(selected.status, 200, selected.body);
  assert.equal(readWingsConfig(root).config.policy.preset, 'creative');

  const policy = await routeCall(root, 'POST', '/policy', { policy: { strategy: 'off' } });
  assert.equal(policy.status, 200, policy.body);
  assert.equal(readWingsConfig(root).config.policy.strategy, 'off');

  const exception = await routeCall(root, 'POST', '/settings/exceptions', { path: 'policy.seed', source: 'auto' });
  assert.equal(exception.status, 200, exception.body);
  assert.equal(exception.wire.value.exceptions.some((item) => item.path === 'policy.seed'), false);

  const enabled = await routeCall(root, 'POST', '/settings/auto', { enabled: true });
  assert.equal(enabled.status, 200, enabled.body);
  assert.equal(enabled.wire.value.enabled, true);
  const restored = bearer(root);
  const applied = await routeCall(root, 'POST', '/settings/apply', { kind: 'policy', patch: { strategy: 'portable' }, base: restored });
  assert.equal(applied.status, 200, applied.body);
  assert.equal(readWingsConfig(root).config.policy.strategy, 'portable');
});

test('user-owned auto exceptions block system changes and can be released or restored', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  let status = settingsStatus(root);
  assert.ok(status.exceptions.some((item) => item.path === 'policy.seed'));

  const initial = bearer(root);
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'policy', intent: { patch: { seed: 5 } }, expectedRevision: initial.revision, expectedConfigHash: initial.hash, auto: true, origin: 'auto', reload: async () => ({}) }),
    (error) => error.code === 'USER_SETTING_PRESERVED',
  );
  assert.equal(readWingsConfig(root).config.policy.seed, 1);

  const released = setAutoException(root, { path: 'policy.seed', source: 'auto' });
  assert.equal(released.exceptions.some((item) => item.path === 'policy.seed'), false);
  assert.equal(readSettingsStateForTests(root).state.provenance.entries['policy.seed'].source, 'auto');
  const audit = fs.readFileSync(path.join(root, 'config-audit.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(audit.some((event) => event.event === 'settings-exception' && event.path === 'policy.seed' && event.source === 'auto'));
  const base = bearer(root);
  const applied = await applySettingsIntent({ root, kind: 'policy', intent: { patch: { seed: 5 } }, expectedRevision: base.revision, expectedConfigHash: base.hash, auto: true, origin: 'auto', reload: async () => ({}) });
  assert.equal(applied.ok, true);
  assert.equal(readWingsConfig(root).config.policy.seed, 5);

  setAutoException(root, { path: 'policy.seed', source: 'user' });
  const pinned = bearer(root);
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'policy', intent: { patch: { seed: 6 } }, expectedRevision: pinned.revision, expectedConfigHash: pinned.hash, auto: true, origin: 'auto', reload: async () => ({}) }),
    (error) => error.code === 'USER_SETTING_PRESERVED',
  );
  assert.equal(readWingsConfig(root).config.policy.seed, 5);

  assert.throws(() => setAutoException(root, { path: 'policy.unknown', source: 'auto' }), (error) => error.code === 'CONFIG_INVALID');
  assert.throws(() => setAutoException(root, { path: 'policy.seed', source: 'other' }), (error) => error.code === 'CONFIG_INVALID');
});

test('auto toggle metadata is stored without changing config revision', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const before = bearer(root);
  setAutoEnabled(root, false);
  assert.equal(bearer(root).revision, before.revision);
  assert.equal(bearer(root).hash, before.hash);
  assert.equal(readWingsConfig(root).config.policy.seed, 1);
});

test('raw config editing validates JSON, catches stale revisions, and records a manual transaction', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const initial = await routeCall(root, 'GET', '/config/raw');
  assert.equal(initial.status, 200, initial.body);
  assert.equal(initial.wire.value.revision, 0);
  const parsed = JSON.parse(initial.wire.value.text);
  const base = { revision: initial.wire.value.revision, hash: initial.wire.value.hash };

  const invalid = await routeCall(root, 'POST', '/config/raw', { text: '{not json', base });
  assert.equal(invalid.status, 400, invalid.body);
  assert.equal(invalid.wire.error.code, 'CONFIG_INVALID');
  assert.equal(readWingsConfig(root).config.revision, 0);

  const stale = await routeCall(root, 'POST', '/config/raw', { text: JSON.stringify(parsed), base: { revision: 99, hash: 'stale' } });
  assert.equal(stale.status, 409, stale.body);
  assert.equal(stale.wire.error.code, 'CONFIG_CONFLICT');

  parsed.policy.seed = 7;
  const text = JSON.stringify(parsed, null, 2) + '\n';
  const saved = await routeCall(root, 'POST', '/config/raw', { text, base });
  assert.equal(saved.status, 200, saved.body);
  assert.equal(readWingsConfig(root).config.revision, 1);
  assert.equal(readWingsConfig(root).config.policy.seed, 7);
  assert.equal(saved.wire.value.raw.revision, 1);
  assert.equal(JSON.parse(saved.wire.value.raw.text).policy.seed, 7);
  const history = readSettingsStateForTests(root).state.history.filter((item) => item.status === 'committed').at(-1);
  assert.equal(history.kind, 'raw');
  assert.equal(history.authority, 'manual');
  const provenance = readSettingsStateForTests(root).state.provenance.entries;
  assert.equal(provenance['policy.seed'].source, 'user');

  const second = await routeCall(root, 'POST', '/config/raw', { text, base });
  assert.equal(second.status, 409, second.body);
  assert.equal(second.wire.error.code, 'CONFIG_CONFLICT');
});
