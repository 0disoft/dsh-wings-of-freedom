import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachRoutes, API_PREFIX, API_VERSION, ROUTE_PREFIX } from '../lib/routes.js';
import { API } from '../lib/client-model.js';
import { collectDoctor } from '../lib/doctor.js';

const PLUGIN_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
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

test('versioned API aliases legacy routes and advertises contract versions', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-contracts-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const routes = attachRoutes({ get: () => null }, {
    base: { mode: 'offline', audit: false },
    resolveRoot: () => root,
    logger: quietLogger,
  });
  t.after(() => { routes.liveTransport.dispose?.(); });

  const meta = await call(routes, 'GET', '/v1/meta');
  assert.equal(meta.status, 200);
  assert.equal(meta.wire.ok, true);
  assert.equal(meta.wire.value.apiVersion, API_VERSION);
  assert.equal(meta.wire.value.prefixes.versioned, API_PREFIX);
  assert.equal(meta.wire.value.prefixes.legacy, ROUTE_PREFIX);
  assert.equal(meta.wire.value.versions.api, API_VERSION);
  assert.equal(typeof meta.wire.value.versions.runSchema, 'number');
  assert.equal(typeof meta.wire.value.versions.protocolAdapter, 'number');

  const legacyMeta = await call(routes, 'GET', '/meta');
  assert.deepEqual(legacyMeta.wire.value, meta.wire.value);
  const state = await call(routes, 'GET', '/v1/state');
  assert.equal(state.status, 200);
  assert.equal(state.wire.value.config.root, root);
  const ping = await call(routes, 'GET', '/v1');
  assert.equal(ping.wire.value.prefix, ROUTE_PREFIX);
  assert.equal(ping.wire.value.apiVersion, API_VERSION);
  const unknown = await call(routes, 'GET', '/v2/state');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.wire.ok, false);
});

test('explicit package subpaths expose the documented public surfaces', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['./host'], './index.js');
  assert.equal(pkg.exports['./extensions'], './lib/extensions.js');
  assert.equal(pkg.exports['./proxy'], './lib/proxy.js');
  assert.equal(pkg.exports['./research'], './lib/research.js');
  assert.equal(pkg.exports['./lib/*'], './lib/*');

  const extensions = await import('@0disoft/dsh-wings-of-freedom/extensions');
  for (const name of ['createExtensionHost', 'withExtensions', 'checkProtocolAdapter', 'installExtension']) {
    assert.equal(typeof extensions[name], 'function', name);
  }
  for (const name of ['registerProtocolAdapter', 'registerProtocolRule', 'registerBackend', 'registerPolicyPack', 'defaultExtensions']) {
    assert.equal(extensions[name], undefined, name + ' must not be part of the public extension surface');
  }
  const research = await import('@0disoft/dsh-wings-of-freedom/research');
  for (const name of ['prepareCandidate', 'evolve', 'buildPrompt', 'taxonomyTable']) {
    assert.equal(typeof research[name], 'function', name);
  }
  assert.equal(research.registerCorpus, undefined);
  const proxy = await import('@0disoft/dsh-wings-of-freedom/proxy');
  assert.equal(typeof proxy.createKernelProxy, 'function');
  const host = await import('@0disoft/dsh-wings-of-freedom/host');
  assert.equal(host.name, 'wings-of-freedom');
  assert.equal(API, `${ROUTE_PREFIX}/${API_VERSION}`);
});

test('doctor reports API, extension, and data contract versions', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-contract-doctor-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const report = await collectDoctor({ root, pluginRoot: PLUGIN_ROOT, env: {} });
  assert.equal(report.contracts.apiVersion, API_VERSION);
  assert.equal(report.contracts.versions.protocolAdapter, 2);
  assert.equal(report.contracts.versions.extensionHost, 1);
  assert.equal(report.contracts.versions.runSchema, 1);
  assert.equal(report.contracts.versions.backup, 2);
  assert.equal(report.contracts.versions.jobSchema, 1);
});
