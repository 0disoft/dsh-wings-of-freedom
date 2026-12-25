import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import { installExtension, readConfiguredExtensions } from '../lib/extension-lifecycle.js';
import { createExtensionHost } from '../lib/extension-host.js';
import { readWingsConfig } from '../lib/config-v2.js';
import { migrateRoot } from '../lib/migrate.js';
import { installPack } from '../lib/packs.js';
import { collectEvalBundle, verifyEvalBundle } from '../lib/eval-bundle.js';
import { attach } from '../lib/transport.js';
import { attachRoutes, ROUTE_PREFIX } from '../lib/routes.js';

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

async function tmp(t, prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function makeExtension(t, { id, version = '1.0.0', source = 'export function activate() {}\n' }) {
  const dir = await tmp(t, 'wings-bug-ext-' + id + '-');
  await fs.writeFile(path.join(dir, 'index.mjs'), source);
  await fs.writeFile(path.join(dir, 'wings-extension.json'), JSON.stringify({
    schema: 'wings-extension/v1', id, name: id, version,
    engines: { wings: '>=1.4.0 <2.0.0' }, capabilities: ['backend'], entry: 'index.mjs',
    configSchema: { type: 'object', properties: {} },
  }, null, 2));
  return dir;
}

async function makeConfigRoot(t, initial = {}) {
  const root = await tmp(t, 'wings-bug-root-');
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({
    schemaVersion: 2, revision: 0, armed: true, gate: { enforce: false }, policy: {}, ...initial,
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
