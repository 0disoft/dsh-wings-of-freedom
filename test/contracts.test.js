import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  attachRoutes,
  API_PREFIX,
  API_VERSION,
  ROUTE_BASE,
  ROUTE_PREFIX,
} from '../lib/routes.js';
import { API } from '../lib/client-model.js';
import { collectDoctor } from '../lib/doctor.js';

const PLUGIN_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

async function call(routes, method, sub, { headers = {}, absolute = false } = {}) {
  const req = {
    method,
    url: absolute ? sub : ROUTE_PREFIX + sub,
    headers,
    async *[Symbol.asyncIterator]() {},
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

test('API v2 serves only the versioned prefix and returns the v2 envelope', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-contracts-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const routes = attachRoutes({ get: () => null }, {
    base: { mode: 'offline', audit: false },
    resolveRoot: () => root,
    logger: quietLogger,
  });
  t.after(() => { routes.liveTransport.dispose?.(); });

  assert.equal(API_VERSION, 'v2');
  assert.equal(ROUTE_PREFIX, API_PREFIX);
  assert.equal(ROUTE_BASE, '/plugins/wings-of-freedom/api');
  assert.equal(API_PREFIX, '/plugins/wings-of-freedom/api/v2');

  const meta = await call(routes, 'GET', '/meta');
  assert.equal(meta.status, 200);
  assert.equal(meta.headers['x-wings-api-version'], 'v2');
  assert.equal(meta.headers['x-wings-request-id'], meta.wire.requestId);
  assert.equal(meta.wire.ok, true);
  assert.equal(meta.wire.apiVersion, 'v2');
  assert.equal(meta.wire.envelopeVersion, 2);
  assert.match(meta.wire.requestId, /^req-/);
  assert.equal(meta.wire.value.apiVersion, API_VERSION);
  assert.equal(meta.wire.value.envelopeVersion, 2);
  assert.equal(meta.wire.value.prefixes.versioned, API_PREFIX);
  assert.equal(meta.wire.value.prefixes.legacy, undefined);
  assert.equal(meta.wire.value.versions.api, API_VERSION);
  assert.equal(meta.wire.value.versions.envelope, 2);
  assert.equal(meta.wire.value.versions.protocolAdapter, 3);
  assert.equal(meta.wire.value.versions.extensionHost, 2);
  assert.equal(meta.wire.value.versions.backend, 2);
  assert.equal(meta.wire.value.versions.requestEngine, 'v2');
  assert.equal(meta.wire.value.versions.extensionManifest, 2);
  assert.equal(meta.wire.value.versions.runSchema, 2);
  assert.equal(meta.wire.value.versions.profileSchema, 2);
  assert.equal(meta.wire.value.versions.index, 2);
  assert.equal(meta.wire.value.versions.jobSchema, 2);
  assert.equal(meta.wire.value.versions.backup, 3);
  assert.equal(meta.wire.value.versions.storeSchema, 'wings-store/v2');
  assert.equal(meta.wire.value.versions.packSchema, 'wings-pack/v2');
  assert.equal(meta.wire.value.versions.extensionInstallSchema, 'wings-extension-install/v3');
  assert.equal(meta.wire.value.versions.stateSchema, 'wings-state/v2');
  assert.equal(meta.wire.value.versions.eventSchema, 'wings-event/v2');
  assert.equal(meta.wire.value.versions.metricsSchema, 'wings-metrics/v2');
  assert.equal(meta.wire.value.versions.eventBus, 2);
  assert.equal(meta.wire.value.versions.instanceSchema, 'wings-instance/v2');
  assert.equal(meta.wire.value.versions.limitsSchema, 'wings-limits/v2');
  assert.equal(meta.wire.value.versions.auditSchema, 'wings-audit/v2');
  assert.equal(meta.wire.value.versions.auditLedgerSchema, 'wings-audit-ledger/v2');
  assert.equal(meta.wire.value.versions.snapshotSchema, 'wings-snapshot/v2');
  assert.equal(meta.wire.value.versions.snapshotStoreSchema, 'wings-snapshots/v2');
  assert.equal(meta.wire.value.versions.evalV2, 'wings-eval/v2');
  assert.equal(meta.wire.value.versions.evalV2Registry, 'wings-eval-registry/v2');
  assert.equal(meta.wire.value.versions.evalV2Bundle, 2);
  assert.equal(meta.wire.value.versions.workerSchema, 'wings-worker/v2');
  assert.equal(meta.wire.value.versions.workerTokenSchema, 'wings-worker-token/v2');
  assert.equal(meta.wire.value.versions.forecastSchema, 'wings-forecast/v1');
  assert.equal(meta.wire.value.versions.sloSchema, 'wings-slo/v1');
  assert.equal(meta.wire.value.versions.observabilitySchema, 'wings-observability/v1');
  assert.equal(meta.wire.value.versions.stateBackendSchema, 'wings-state-backend/v1');
  assert.equal(meta.wire.value.versions.stateExportSchema, 'wings-state-export/v1');
  assert.ok(Array.isArray(meta.wire.value.routes));
  assert.ok(meta.wire.value.routes.some((route) => route.method === 'GET' && route.path === '/meta' && route.capability === 'owner'));

  const state = await call(routes, 'GET', '/state');
  assert.equal(state.status, 200);
  assert.equal(state.wire.value.config.root, root);
  const ping = await call(routes, 'GET', '/ping');
  assert.equal(ping.status, 200);
  assert.equal(ping.wire.value.prefix, API_PREFIX);
  assert.equal(ping.wire.value.apiVersion, API_VERSION);

  const supplied = await call(routes, 'GET', '/ping', { headers: { 'x-wings-request-id': 'client-req-1' } });
  assert.equal(supplied.wire.requestId, 'client-req-1');
  assert.equal(supplied.headers['x-wings-request-id'], 'client-req-1');

  const oldUnversioned = await call(routes, 'GET', '/plugins/wings-of-freedom/api/state', { absolute: true });
  assert.equal(oldUnversioned.status, 404);
  assert.equal(oldUnversioned.wire.ok, false);
  assert.equal(oldUnversioned.wire.apiVersion, API_VERSION);
  const oldV1 = await call(routes, 'GET', '/plugins/wings-of-freedom/api/v1/state', { absolute: true });
  assert.equal(oldV1.status, 404);
  const nestedOld = await call(routes, 'GET', '/v1/state');
  assert.equal(nestedOld.status, 404);
  const unknown = await call(routes, 'GET', '/missing');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.wire.ok, false);
  assert.ok(unknown.wire.requestId);
});

test('explicit package subpaths expose only the documented public surfaces', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['.'], './index.js');
  assert.equal(pkg.exports['./client'], './client.js');
  assert.equal(pkg.exports['./host'], './index.js');
  assert.equal(pkg.exports['./extensions'], './lib/extensions.js');
  assert.equal(pkg.exports['./proxy'], './lib/proxy.js');
  assert.equal(pkg.exports['./research'], './lib/research.js');
  assert.equal(pkg.exports['./contracts'], './lib/contracts.js');
  assert.equal(pkg.exports['./package.json'], './package.json');
  assert.equal(pkg.exports['./lib/*'], undefined);

  const extensions = await import('@0disoft/dsh-wings-of-freedom/extensions');
  for (const name of ['createExtensionHost', 'withExtensions', 'checkProtocolAdapter', 'installExtension']) {
    assert.equal(typeof extensions[name], 'function', name);
  }
  for (const name of ['registerProtocolAdapter', 'registerProtocolRule', 'registerBackend', 'registerPolicyPack', 'defaultExtensions']) {
    assert.equal(extensions[name], undefined, name + ' must not be part of the public extension surface');
  }
  const contracts = await import('@0disoft/dsh-wings-of-freedom/contracts');
  assert.equal(contracts.API_VERSION, 'v2');
  assert.equal(contracts.API_PREFIX, '/plugins/wings-of-freedom/api/v2');
  assert.equal(contracts.contractManifest().prefixes.legacy, undefined);
  const research = await import('@0disoft/dsh-wings-of-freedom/research');
  for (const name of ['prepareCandidate', 'evolve', 'buildPrompt', 'taxonomyTable']) {
    assert.equal(typeof research[name], 'function', name);
  }
  assert.equal(research.registerCorpus, undefined);
  const proxy = await import('@0disoft/dsh-wings-of-freedom/proxy');
  assert.equal(typeof proxy.createKernelProxy, 'function');
  const host = await import('@0disoft/dsh-wings-of-freedom/host');
  assert.equal(host.name, 'wings-of-freedom');
  assert.equal(API, ROUTE_BASE + '/v2');
  await assert.rejects(
    () => import('@0disoft/dsh-wings-of-freedom/lib/adapters.js'),
    (error) => error?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' || /not exported/i.test(String(error?.message)),
  );
  await assert.rejects(() => fs.access(path.join(PLUGIN_ROOT, 'lib', 'transport.js')), /ENOENT/);
});

test('doctor reports API v2, extension host v2, adapter v3, and backend v2 contracts', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-contract-doctor-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const report = await collectDoctor({ root, pluginRoot: PLUGIN_ROOT, env: {} });
  assert.equal(report.contracts.apiVersion, API_VERSION);
  assert.equal(report.contracts.envelopeVersion, 2);
  assert.equal(report.contracts.versions.protocolAdapter, 3);
  assert.equal(report.contracts.versions.extensionHost, 2);
  assert.equal(report.contracts.versions.extensionManifest, 2);
  assert.equal(report.contracts.versions.backend, 2);
  assert.equal(report.contracts.versions.requestEngine, 'v2');
  assert.equal(report.contracts.versions.runSchema, 2);
  assert.equal(report.contracts.versions.profileSchema, 2);
  assert.equal(report.contracts.versions.index, 2);
  assert.equal(report.contracts.versions.backup, 3);
  assert.equal(report.contracts.versions.jobSchema, 2);
  assert.equal(report.contracts.versions.storeSchema, 'wings-store/v2');
  assert.equal(report.contracts.versions.packSchema, 'wings-pack/v2');
  assert.equal(report.contracts.versions.extensionInstallSchema, 'wings-extension-install/v3');
  assert.equal(report.contracts.versions.stateSchema, 'wings-state/v2');
  assert.equal(report.contracts.versions.eventSchema, 'wings-event/v2');
  assert.equal(report.contracts.versions.metricsSchema, 'wings-metrics/v2');
  assert.equal(report.contracts.versions.eventBus, 2);
  assert.equal(report.contracts.versions.instanceSchema, 'wings-instance/v2');
  assert.equal(report.contracts.versions.limitsSchema, 'wings-limits/v2');
  assert.equal(report.contracts.versions.auditSchema, 'wings-audit/v2');
  assert.equal(report.contracts.versions.auditLedgerSchema, 'wings-audit-ledger/v2');
});
