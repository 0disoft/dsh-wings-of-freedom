import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  EXTENSION_CAPABILITIES,
  EXTENSION_MANIFEST_SCHEMA,
  ExtensionError,
  extensionConfigHash,
  extensionSatisfiesRange,
  loadExtensionManifest,
  resolveExtensionConfig,
  validateExtensionConfig,
  validateExtensionManifest,
} from '../lib/extension-manifest.js';
import {
  EXTENSION_INSTALL_SCHEMA,
  extensionsRoot,
  findLegacyExtensionInstalls,
  installExtension,
  listExtensions,
  readStoredExtension,
  removeExtension,
  upgradeLegacyExtensions,
  verifyExtension,
} from '../lib/extension-lifecycle.js';
import { storeCurrentDir, transactStore } from '../lib/store-v2.js';
import { readStoreFile, seedStore, storeFileExists } from '../scripts/test-store-fixture.mjs';
import { createExtensionHost, defaultExtensions } from '../lib/extension-host.js';
import { attach } from '../lib/runtime.js';
import { createInstance, createInstanceRegistry } from '../lib/instances.js';
import { readInstancePresence } from '../lib/state/instances.js';
import { attachRoutes, ROUTE_PREFIX } from '../lib/routes.js';
import { readWingsConfig, validateWingsConfig, WINGS_CONFIG_VERSION } from '../lib/config-schema.js';
import { resolveEffectiveConfig } from '../lib/config.js';
import { collectDoctor } from '../lib/doctor.js';

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BIN = path.join(REPO, 'bin', 'wings.js');
const KERNEL_BIN = path.join(REPO, 'bin', 'kernel.js');
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function makeConfigRoot(t, config = {}) {
  const root = await tmp('wings-ext-root-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({
    schemaVersion: WINGS_CONFIG_VERSION,
    revision: 0,
    gate: { enforce: false },
    ...config,
  }, null, 2));
  return root;
}

async function makeExtensionDir(t, id, manifest, source) {
  const dir = await tmp(`wings-ext-${id}-`);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'index.mjs'), source);
  await fs.writeFile(path.join(dir, 'wings-extension.json'), JSON.stringify({
    schema: EXTENSION_MANIFEST_SCHEMA,
    id,
    version: '1.0.0',
    engines: { wings: '>=1.9.0 <3.0.0' },
    entry: 'index.mjs',
    ...manifest,
  }, null, 2));
  return dir;
}

function adapterSource() {
  return [
    'export function activate(extensions) {',
    "  const disposeAdapter = extensions.registerProtocolAdapter('dep-base', {",
    "    protocol: 'dep-base',",
    '    apiVersion: 3,',
    '    transform: (body) => ({ body: { ...body, dep: true }, changed: true }),',
    "    extractGoal: (body) => body?.messages?.at(-1)?.content ?? '',",
    '    extractAnswer: answerTextOf,',
    '    usageOf: usageOfPayload,',
    '    isRefusal: isRefusalPayload,',
    "  });",
    "  const disposeRule = extensions.registerProtocolRule('/dep-base', 'dep-base');",
    '  return () => { disposeRule(); disposeAdapter(); };',
    '}',
    "import { answerTextOf, usageOfPayload, isRefusalPayload } from " + JSON.stringify(pathToFileURL(path.join(REPO, 'lib', 'answer.js')).href) + ';',
  ].join('\n');
}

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

test('manifest schema, engine range, capabilities, entry, and config validation', async (t) => {
  const exampleDir = path.join(REPO, 'examples');
  const loaded = loadExtensionManifest(exampleDir);
  assert.equal(loaded.manifest.schema, EXTENSION_MANIFEST_SCHEMA);
  assert.equal(loaded.manifest.id, 'echo-fixture');
  assert.equal(loaded.manifest.version, '1.0.0');
  assert.equal(loaded.sourceType, 'manifest');
  assert.ok(EXTENSION_CAPABILITIES.includes('protocol-adapter'));
  assert.equal(extensionSatisfiesRange('1.4.0', '>=1.4.0 <2.0.0'), true);
  assert.equal(extensionSatisfiesRange('2.0.0', '>=1.4.0 <2.0.0'), false);
  assert.equal(extensionSatisfiesRange('1.4.9', '^1.4.0'), true);
  assert.equal(extensionSatisfiesRange('1.5.0', '^1.4.0'), true);
  assert.equal(extensionSatisfiesRange('2.0.0', '^1.4.0'), false);
  assert.equal(extensionSatisfiesRange('1.4.9', '~1.4.0'), true);
  assert.equal(extensionSatisfiesRange('1.5.0', '~1.4.0'), false);
  assert.equal(extensionSatisfiesRange('1.5.0', '1.x'), true);
  assert.equal(extensionSatisfiesRange('1.4.2', '1.4.0 || >=1.4.2'), true);
  assert.throws(() => extensionSatisfiesRange('1.4.0', 'not-a-range'), /invalid version comparator/);

  const base = loaded.manifest;
  const codeOf = (fn) => { try { fn(); return null; } catch (error) { return error.code; } };
  assert.equal(codeOf(() => validateExtensionManifest({ ...base, schema: 'wings-extension/v1' }, { baseDir: exampleDir })), 'EXTENSION_MIGRATION_REQUIRED');
  assert.equal(codeOf(() => validateExtensionManifest({ ...base, schema: 'wings-extension/v9' }, { baseDir: exampleDir })), 'EXTENSION_MANIFEST_INVALID');
  assert.equal(codeOf(() => validateExtensionManifest({ ...base, engines: { wings: '>=9.0.0' } }, { baseDir: exampleDir, hostVersion: '1.9.0' })), 'EXTENSION_INCOMPATIBLE');
  assert.equal(codeOf(() => validateExtensionManifest({ ...base, capabilities: ['network'] }, { baseDir: exampleDir })), 'EXTENSION_MANIFEST_INVALID');
  assert.equal(codeOf(() => validateExtensionManifest({ ...base, capabilities: undefined }, { baseDir: exampleDir })), 'EXTENSION_MANIFEST_INVALID');
  assert.equal(codeOf(() => validateExtensionManifest({ ...base, capabilities: [], entry: 'custom-extension.mjs' }, { baseDir: exampleDir })), null);
  assert.ok(EXTENSION_CAPABILITIES.includes('stream-hook'));
  assert.equal(codeOf(() => validateExtensionManifest({ ...base, entry: '../escape.mjs' }, { baseDir: exampleDir, checkEntry: false })), 'EXTENSION_MANIFEST_INVALID');
  assert.equal(codeOf(() => validateExtensionManifest({ ...base, entry: 'missing.mjs' }, { baseDir: exampleDir })), 'EXTENSION_MANIFEST_INVALID');
  assert.equal(codeOf(() => validateExtensionManifest({ ...base, dependencies: { 'echo-fixture': '^1.0.0' } }, { baseDir: exampleDir })), 'EXTENSION_MANIFEST_INVALID');
  assert.equal(codeOf(() => validateExtensionManifest({ ...base, entry: 'missing.mjs' }, { baseDir: exampleDir, checkEntry: false })), null);

  const configCode = (config) => { try { validateExtensionConfig(config, base.configSchema); return null; } catch (error) { return error.code; } };
  assert.equal(configCode({ label: 3 }), 'EXTENSION_CONFIG_INVALID');
  assert.equal(configCode({ token: 'plain' }), 'EXTENSION_CONFIG_INVALID');
  assert.equal(configCode({ extra: true }), null);
  const normalized = validateExtensionConfig({ token: { $env: 'TOKEN' } }, base.configSchema);
  assert.deepEqual(normalized, { label: 'echo-fixture', token: { $env: 'TOKEN' } });
  assert.notEqual(extensionConfigHash(normalized), extensionConfigHash({ label: 'echo-fixture' }));
  assert.equal(extensionConfigHash({ b: 1, a: 2 }), extensionConfigHash({ a: 2, b: 1 }));
  assert.deepEqual(resolveExtensionConfig(normalized, { TOKEN: 's3cret' }), { label: 'echo-fixture', token: 's3cret' });
  assert.equal(codeOf(() => resolveExtensionConfig(normalized, {})), 'EXTENSION_CONFIG_ENV_MISSING');

  const packageDir = await tmp('wings-ext-package-');
  t.after(() => fs.rm(packageDir, { recursive: true, force: true }));
  await fs.cp(exampleDir, packageDir, { recursive: true });
  const rawManifest = JSON.parse(await fs.readFile(path.join(packageDir, 'wings-extension.json'), 'utf8'));
  await fs.rm(path.join(packageDir, 'wings-extension.json'));
  await fs.writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ name: 'echo-pkg', version: '2.0.0', wingsExtension: rawManifest }));
  const viaPackage = loadExtensionManifest(packageDir);
  assert.equal(viaPackage.manifest.id, 'echo-fixture');
  assert.equal(viaPackage.sourceType, 'package');

  const emptyDir = await tmp('wings-ext-empty-');
  t.after(() => fs.rm(emptyDir, { recursive: true, force: true }));
  assert.equal(codeOf(() => loadExtensionManifest(emptyDir)), 'EXTENSION_MANIFEST_NOT_FOUND');
  assert.equal(codeOf(() => loadExtensionManifest(path.join(emptyDir, 'missing.mjs'))), 'EXTENSION_SOURCE_NOT_FOUND');
});

test('host install persists manifest metadata, config hash, and syncs a new instance host', async (t) => {
  const root = await makeConfigRoot(t);
  const env = { ...process.env, TOKEN: 'secret-token-value' };
  const host = createExtensionHost({ root, instanceId: 'default' });
  const result = await installExtension({
    extensions: host,
    source: path.join(REPO, 'examples'),
    config: { token: { $env: 'TOKEN' } },
    root,
    env,
    createHost: createExtensionHost,
  });
  assert.equal(result.ok, true);
  assert.equal(result.id, 'echo-fixture');
  assert.equal(result.version, '1.0.0');
  assert.equal(result.persisted, true);
  assert.equal(result.conformance.ok, true);
  assert.equal(result.configRevision, 1);
  assert.equal(host.installed.has('echo-fixture'), true);
  assert.ok(host.protocolAdapterNames().includes('echo'));
  assert.ok(host.backendNames().includes('echo-fixture'));

  const config = readWingsConfig(root).config;
  assert.deepEqual(config.extensions.items, [{ id: 'echo-fixture', version: '1.0.0', configHash: result.configHash, enabled: true }]);
  const storedDir = path.join(storeCurrentDir(root), 'extensions', 'echo-fixture');
  const storedManifest = JSON.parse(await fs.readFile(path.join(storedDir, 'manifest.json'), 'utf8'));
  const storedInstall = JSON.parse(await fs.readFile(path.join(storedDir, 'install.json'), 'utf8'));
  assert.equal(storedManifest.schema, EXTENSION_MANIFEST_SCHEMA);
  assert.equal(storedInstall.schema, EXTENSION_INSTALL_SCHEMA);
  assert.equal(storedInstall.schema, 'wings-extension-install/v3');
  assert.equal(storedInstall.config.label, 'echo-fixture');
  assert.deepEqual(storedInstall.config.token, { $env: 'TOKEN' });
  const rawConfig = await fs.readFile(path.join(root, 'wings.config.json'), 'utf8');
  const rawInstall = await fs.readFile(path.join(storedDir, 'install.json'), 'utf8');
  assert.equal(rawConfig.includes('secret-token-value'), false);
  assert.equal(rawInstall.includes('secret-token-value'), false);

  const listed = await host.listExtensions();
  assert.equal(listed.count, 1);
  assert.equal(listed.items[0].status, 'active');
  assert.equal(listed.items[0].conformance.ok, true);
  const verified = await verifyExtension({
    source: path.join(REPO, 'examples'),
    config: { token: { $env: 'TOKEN' } },
    env,
    createHost: createExtensionHost,
  });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  assert.equal(verified.conformance.ok, true);

  const host2 = createExtensionHost({ root, instanceId: 'default' });
  const sync = await host2.syncInstalled({ root, instanceId: 'default', env, createHost: createExtensionHost });
  assert.deepEqual(sync.loaded, ['echo-fixture']);
  assert.deepEqual(sync.failed, []);
  assert.ok(host2.protocolAdapterNames().includes('echo'));
  assert.equal(host2.installedExtensions()[0].status, 'active');

  const removed = await removeExtension({ extensions: host2, id: 'echo-fixture', root, env });
  assert.equal(removed.deactivated, true);
  assert.equal(removed.configUpdated, true);
  assert.equal(removed.filesRemoved, true);
  assert.deepEqual(readWingsConfig(root).config.extensions.items, []);
  assert.equal(host2.protocolAdapterNames().includes('echo'), false);
  await assert.rejects(() => fs.access(storedDir), /ENOENT/);
  assert.equal((await listExtensions({ extensions: host2, root, env })).count, 0);
});

test('install schema v3 upgrades v2 records and rejects legacy v1/v2 at runtime', async (t) => {
  const root = await makeConfigRoot(t);
  assert.equal(EXTENSION_INSTALL_SCHEMA, 'wings-extension-install/v3');
  const manifestText = (id) => JSON.stringify({
    schema: EXTENSION_MANIFEST_SCHEMA,
    id,
    version: '1.0.0',
    engines: { wings: '>=1.9.0 <3.0.0' },
    capabilities: [],
    entry: 'index.mjs',
  });
  await seedStore(root, {
    'extensions/legacy-two/manifest.json': manifestText('legacy-two'),
    'extensions/legacy-two/install.json': JSON.stringify({
      schema: 'wings-extension-install/v2', id: 'legacy-two', version: '1.0.0', baseDir: '/tmp/legacy-two',
      entry: 'index.mjs', config: {}, configHash: 'abc', enabled: true,
    }),
    'extensions/legacy-one/manifest.json': JSON.stringify({
      schema: 'wings-extension/v1', id: 'legacy-one', version: '1.0.0', engines: { wings: '*' },
      capabilities: [], entry: 'index.mjs',
    }),
    'extensions/legacy-one/install.json': JSON.stringify({
      schema: 'wings-extension-install/v1', id: 'legacy-one', version: '1.0.0', configHash: 'abc',
    }),
  });
  const found = findLegacyExtensionInstalls(root);
  assert.deepEqual(found.map((item) => item.id).sort(), ['legacy-one', 'legacy-two']);
  assert.ok(found.find((item) => item.id === 'legacy-two').reasons.some((line) => /wings-extension-install\/v3/.test(line)));

  const two = await readStoredExtension(root, 'legacy-two');
  assert.equal(two.error.code, 'EXTENSION_MIGRATION_REQUIRED');
  assert.match(two.error.message, /wings-extension-install\/v2/);
  assert.match(two.error.message, /wings-extension-install\/v3/);
  const one = await readStoredExtension(root, 'legacy-one');
  assert.equal(one.error.code, 'EXTENSION_MIGRATION_REQUIRED');
  assert.match(one.error.message, /reinstall/);

  const upgrade = await transactStore(root, async (baseRoot) => upgradeLegacyExtensions(baseRoot), { reason: 'test-upgrade' });
  assert.equal(upgrade.ok, false);
  assert.deepEqual(upgrade.migrated, ['legacy-two']);
  assert.deepEqual(upgrade.unmigratable.map((item) => item.id), ['legacy-one']);
  assert.equal(JSON.parse(await readStoreFile(root, 'extensions/legacy-two/install.json')).schema, EXTENSION_INSTALL_SCHEMA);
  assert.equal(JSON.parse(await readStoreFile(root, 'extensions/legacy-one/install.json')).schema, 'wings-extension-install/v1');
  assert.deepEqual(findLegacyExtensionInstalls(root).map((item) => item.id), ['legacy-one']);

  const again = await transactStore(root, async (baseRoot) => upgradeLegacyExtensions(baseRoot), { reason: 'test-upgrade-2' });
  assert.deepEqual(again.migrated, []);
  assert.deepEqual(again.already, ['legacy-two']);
});

test('extension roots resolve under data roots whose path contains store/v2', async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-ext-root-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'store', 'v2', 'project');
  const current = storeCurrentDir(root);
  assert.equal(extensionsRoot(root), path.join(current, 'extensions'));
  assert.equal(extensionsRoot(current), path.join(current, 'extensions'));
  const generation = path.join(root, 'store', 'v2', 'generations', 'g1');
  assert.equal(extensionsRoot(generation), path.join(generation, 'extensions'));
});

test('extension install and remove reuse an active store transaction', async (t) => {
  const root = await makeConfigRoot(t);
  const host = createExtensionHost({ root, instanceId: 'default' });
  let outerBase = null;
  let innerDir = null;
  await transactStore(root, async (baseRoot) => {
    outerBase = baseRoot;
    const result = await installExtension({
      extensions: host,
      source: path.join(REPO, 'examples'),
      config: { label: 'nested' },
      root,
      env: process.env,
      createHost: createExtensionHost,
    });
    innerDir = result.installedDir;
    const staged = JSON.parse(await fs.readFile(path.join(baseRoot, 'extensions', 'echo-fixture', 'install.json'), 'utf8'));
    assert.equal(staged.schema, EXTENSION_INSTALL_SCHEMA);
    assert.equal(result.configRevision, 1);
  }, { reason: 'test-outer-install' });
  assert.equal(innerDir, path.join(outerBase, 'extensions', 'echo-fixture'));
  assert.equal(await storeFileExists(root, 'extensions/echo-fixture/install.json'), true);
  assert.deepEqual(readWingsConfig(root).config.extensions.items.map((item) => item.id), ['echo-fixture']);

  await transactStore(root, async (baseRoot) => {
    const removed = await removeExtension({ extensions: host, id: 'echo-fixture', root, env: process.env });
    assert.equal(removed.configUpdated, true);
    await assert.rejects(() => fs.access(path.join(baseRoot, 'extensions', 'echo-fixture')), /ENOENT/);
  }, { reason: 'test-outer-remove' });
  assert.equal(await storeFileExists(root, 'extensions/echo-fixture/install.json'), false);
  assert.deepEqual(readWingsConfig(root).config.extensions.items, []);
});

test('conformance, activation, and config failures roll back registrations and persistence', async (t) => {
  const root = await makeConfigRoot(t);
  const host = createExtensionHost({ root, instanceId: 'default' });
  await host.install(path.join(REPO, 'examples'), { config: { label: 'base' } });
  assert.ok(host.protocolAdapterNames().includes('echo'));

  const codeOf = async (promise) => {
    try { await promise; return null; } catch (error) { return error instanceof ExtensionError ? error.code : error?.name ?? 'ERROR'; }
  };

  const badConformance = await makeExtensionDir(t, 'bad-conformance', {
    capabilities: ['protocol-adapter'],
    conformance: { adapters: [{ protocol: 'missing-x' }] },
  }, [
    'export function activate(extensions) {',
    "  extensions.registerProtocolAdapter('bad-registered', { protocol: 'bad-registered', apiVersion: 3, transform: (body) => ({ body, changed: false }), extractAnswer: () => '', usageOf: () => null, isRefusal: () => false });",
    '}',
  ].join('\n'));
  assert.equal(await codeOf(host.install(badConformance)), 'EXTENSION_CONFORMANCE_FAILED');
  assert.equal(host.protocolAdapterNames().includes('bad-registered'), false);
  assert.equal(host.protocolAdapterNames().includes('echo'), true);
  assert.equal(readWingsConfig(root).config.extensions.items.some((item) => item.id === 'bad-conformance'), false);
  await assert.rejects(() => fs.access(path.join(storeCurrentDir(root), 'extensions', 'bad-conformance')), /ENOENT/);

  assert.equal(await codeOf(verifyExtension({ source: badConformance, createHost: createExtensionHost })), null, 'verify returns report');
  const report = await verifyExtension({ source: badConformance, createHost: createExtensionHost });
  assert.equal(report.ok, false);
  assert.equal(report.error.code, 'EXTENSION_CONFORMANCE_FAILED');
  assert.equal(report.conformance.ok, false);

  const throwing = await makeExtensionDir(t, 'throw-ext', {
    capabilities: ['protocol-adapter'],
  }, [
    'export function activate(extensions) {',
    "  extensions.registerProtocolAdapter('throw-echo', { protocol: 'throw-echo', apiVersion: 3, transform: (body) => ({ body, changed: false }), usageOf: () => null, isRefusal: () => false });",
    "  throw new Error('boom');",
    '}',
  ].join('\n'));
  assert.equal(await codeOf(host.install(throwing)), 'EXTENSION_ACTIVATION_FAILED');
  assert.equal(host.protocolAdapterNames().includes('throw-echo'), false);
  assert.equal(readWingsConfig(root).config.extensions.items.length, 1);
  await assert.rejects(() => fs.access(path.join(storeCurrentDir(root), 'extensions', 'throw-ext')), /ENOENT/);

  assert.equal(await codeOf(host.install(path.join(REPO, 'examples'), { config: { token: 'plain' } })), 'EXTENSION_CONFIG_INVALID');
  assert.equal(await codeOf(host.install(path.join(REPO, 'examples'), { config: { label: 9 } })), 'EXTENSION_CONFIG_INVALID');
  assert.equal(readWingsConfig(root).config.extensions.items.length, 1);

  const empty = await tmp('wings-ext-nomanifest-');
  t.after(() => fs.rm(empty, { recursive: true, force: true }));
  assert.equal(await codeOf(host.install(empty)), 'EXTENSION_MANIFEST_NOT_FOUND');
});

test('manifest-less single-file extensions are rejected and activate() is required', async (t) => {
  const root = await makeConfigRoot(t);
  const host = createExtensionHost({ root, instanceId: 'default' });
  const dir = await tmp('wings-ext-legacy-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const legacyFile = path.join(dir, 'legacy-ext.mjs');
  await fs.writeFile(legacyFile, 'export function activate() {}\n');
  const tryInstall = async (source) => {
    try {
      await installExtension({ extensions: host, source, root, env: process.env, createHost: createExtensionHost });
      return null;
    } catch (error) {
      return { code: error.code, message: error.message };
    }
  };
  const legacy = await tryInstall(legacyFile);
  assert.equal(legacy.code, 'EXTENSION_MIGRATION_REQUIRED');
  assert.match(legacy.message, /wings-extension\/v2/);
  assert.equal(readWingsConfig(root).config.extensions, undefined);

  const noActivate = await makeExtensionDir(t, 'no-activate', { capabilities: [] }, 'export const nothing = true;\n');
  const missing = await tryInstall(noActivate);
  assert.equal(missing.code, 'EXTENSION_ACTIVATE_MISSING');
  assert.equal(readWingsConfig(root).config.extensions, undefined);
});

test('dependencies gate install and removal, and disabled extensions stay inactive', async (t) => {
  const root = await makeConfigRoot(t);
  const host = createExtensionHost({ root, instanceId: 'default' });
  const base = await makeExtensionDir(t, 'dep-base', {
    capabilities: ['protocol-adapter', 'protocol-rule'],
  }, adapterSource());
  const child = await makeExtensionDir(t, 'dep-child', {
    capabilities: ['backend'],
    dependencies: { 'dep-base': '^1.0.0' },
  }, [
    'export function activate(extensions) {',
    "  return extensions.registerBackend('dep-child', async () => ({ apiVersion: 2, capabilities: { streaming: false, cancellation: false, usage: false }, describe: () => 'dep-child', call: async () => ({ text: 'ok' }) }));",
    '}',
  ].join('\n'));

  await assert.rejects(() => host.install(child), (error) => error.code === 'EXTENSION_DEPENDENCY_MISSING');
  await host.install(base);
  await host.install(child);
  assert.ok(host.protocolAdapterNames().includes('dep-base'));
  assert.ok(host.backendNames().includes('dep-child'));
  assert.deepEqual(readWingsConfig(root).config.extensions.items.map((item) => item.id), ['dep-base', 'dep-child']);

  await assert.rejects(
    () => host.remove('dep-base'),
    (error) => error.code === 'EXTENSION_DEPENDENCY_REQUIRED' && error.details.dependents.includes('dep-child'),
  );
  assert.ok(host.protocolAdapterNames().includes('dep-base'));
  await host.remove('dep-child');
  await host.remove('dep-base');
  assert.equal(host.protocolAdapterNames().includes('dep-base'), false);

  const disabled = await host.install(base, { enabled: false });
  assert.equal(disabled.enabled, false);
  assert.equal(host.protocolAdapterNames().includes('dep-base'), false);
  assert.equal(readWingsConfig(root).config.extensions.items.find((item) => item.id === 'dep-base').enabled, false);
  const listed = await listExtensions({ extensions: host, root, env: process.env });
  assert.equal(listed.items.find((item) => item.id === 'dep-base').status, 'disabled');
  const host2 = createExtensionHost({ root, instanceId: 'default' });
  const sync = await host2.syncInstalled({ root, env: process.env, createHost: createExtensionHost });
  assert.deepEqual(sync.skipped, ['dep-base']);
  assert.equal(host2.protocolAdapterNames().includes('dep-base'), false);
  await host.remove('dep-base');
});

test('runtime instances isolate persisted extensions and expose them via the API', async (t) => {
  const rootA = await makeConfigRoot(t, { endpoints: { enabled: true, hosts: ['*'], suffixes: ['/echo', '/chat/completions'] } });
  const rootB = await makeConfigRoot(t, { endpoints: { enabled: true, hosts: ['*'], suffixes: ['/echo', '/chat/completions'] } });
  const seed = createExtensionHost({ root: rootA, instanceId: 'a' });
  await seed.install(path.join(REPO, 'examples'), { config: { label: 'a' } });
  assert.ok(seed.protocolAdapterNames().includes('echo'));

  const seen = [];
  const registry = createInstanceRegistry();
  const makeTarget = (label) => ({
    fetch: async (req) => {
      const body = await req.json();
      seen.push({ label, body });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const a = createInstance({ id: 'a', root: rootA, config: { audit: false, watch: false }, target: makeTarget('a'), registry });
  const b = createInstance({ id: 'b', root: rootB, config: { audit: false, watch: false }, target: makeTarget('b'), registry });
  t.after(() => { a.dispose(); b.dispose(); });
  await a.handle.extensionsReady;
  await b.handle.extensionsReady;
  assert.ok(a.handle.extensions.protocolAdapterNames().includes('echo'));
  assert.equal(b.handle.extensions.protocolAdapterNames().includes('echo'), false);
  assert.equal(registry.list().find((item) => item.id === 'a').extensions[0].id, 'echo-fixture');

  const send = (instance) => instance.target.fetch(new Request('https://api.example.test/v1/echo', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
  }));
  await send(a);
  await send(b);
  assert.equal(seen.find((row) => row.label === 'a').body.system, 'echo-fixture');
  assert.notEqual(seen.find((row) => row.label === 'b').body.system, 'echo-fixture');

  const routes = attachRoutes({ get: () => null }, {
    base: { root: rootA, audit: false },
    resolveRoot: () => rootA,
    logger: quietLogger,
    arm: a.handle.arm,
    liveTransport: a.handle.live,
    gate: a.handle.gate,
    transport: a.handle,
    instances: registry,
    instanceId: 'a',
  });
  t.after(() => { a.handle.live.dispose?.(); });
  const response = await call(routes, 'GET', '/extensions');
  assert.equal(response.status, 200);
  assert.equal(response.wire.ok, true);
  assert.equal(response.wire.value.instance, 'a');
  assert.equal(response.wire.value.items[0].id, 'echo-fixture');
  assert.equal(response.wire.value.items[0].status, 'active');
  const responseB = await call(routes, 'GET', '/extensions?instance=b');
  assert.equal(responseB.wire.value.items.length, 0);

  const inMemory = createExtensionHost();
  const installed = await inMemory.install(path.join(REPO, 'examples'));
  assert.equal(installed.persisted, false);
  assert.ok(inMemory.protocolAdapterNames().includes('echo'));
  assert.equal(defaultExtensions.protocolAdapterNames().includes('echo'), false);
  const removed = await inMemory.remove('echo-fixture');
  assert.equal(removed.deactivated, true);
  assert.equal(inMemory.protocolAdapterNames().includes('echo'), false);
});

test('syncInstalled loads configured extensions when dependents precede dependencies', async (t) => {
  const root = await makeConfigRoot(t);
  const base = await makeExtensionDir(t, 'sync-base', { capabilities: ['protocol-adapter', 'protocol-rule'] }, adapterSource());
  const child = await makeExtensionDir(t, 'sync-child', {
    capabilities: ['backend'],
    dependencies: { 'sync-base': '^1.0.0' },
  }, [
    'export function activate(extensions) {',
    "  return extensions.registerBackend('sync-child', async () => ({ apiVersion: 2, capabilities: { streaming: false, cancellation: false, usage: false }, describe: () => 'sync-child', call: async () => ({ text: 'ok' }) }));",
    '}',
  ].join('\n'));
  const seed = createExtensionHost({ root, instanceId: 'default' });
  await installExtension({ extensions: seed, source: base, root, env: process.env, createHost: createExtensionHost });
  await installExtension({ extensions: seed, source: child, root, env: process.env, createHost: createExtensionHost });
  const config = JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8'));
  config.extensions.items.reverse();
  await seedStore(root, { 'wings.config.json': JSON.stringify(config, null, 2) });
  const host = createExtensionHost({ root, instanceId: 'default' });
  const sync = await host.syncInstalled({ root, env: process.env, createHost: createExtensionHost });
  assert.deepEqual([...sync.loaded].sort(), ['sync-base', 'sync-child']);
  assert.deepEqual(sync.failed, []);
  assert.ok(host.protocolAdapterNames().includes('dep-base'));
  assert.ok(host.backendNames().includes('sync-child'));
});

test('syncInstalled records failed extensions while loading independent ones', async (t) => {
  const root = await makeConfigRoot(t);
  const good = await makeExtensionDir(t, 'sync-good', { capabilities: ['protocol-adapter', 'protocol-rule'] }, adapterSource());
  const orphan = await makeExtensionDir(t, 'sync-orphan', {
    capabilities: ['backend'],
    dependencies: { 'missing-base': '^1.0.0' },
  }, [
    'export function activate(extensions) {',
    "  return extensions.registerBackend('sync-orphan', async () => ({ apiVersion: 2, capabilities: { streaming: false, cancellation: false, usage: false }, describe: () => 'sync-orphan', call: async () => ({ text: 'ok' }) }));",
    '}',
  ].join('\n'));
  const seed = createExtensionHost({ root, instanceId: 'default' });
  await installExtension({ extensions: seed, source: good, root, env: process.env, createHost: createExtensionHost });
  await installExtension({ extensions: seed, source: orphan, root, env: process.env, checkDependencies: false, createHost: createExtensionHost });
  const host = createExtensionHost({ root, instanceId: 'default' });
  const sync = await host.syncInstalled({ root, env: process.env, createHost: createExtensionHost });
  assert.ok(sync.loaded.includes('sync-good'));
  assert.ok(sync.failed.some((item) => item.id === 'sync-orphan' && item.code === 'EXTENSION_DEPENDENCY_MISSING'), JSON.stringify(sync));
  assert.equal(host.installedExtensions().find((item) => item.id === 'sync-orphan')?.status, 'failed');
  assert.equal(host.backendNames().includes('sync-orphan'), false);
  assert.ok(host.protocolAdapterNames().includes('dep-base'));
});

test('CLI extensions list/verify/install/remove, doctor, and kernel manifest loading', async (t) => {
  const root = await makeConfigRoot(t);
  const env = { ...process.env, TOKEN: 'cli-secret' };
  const noToken = { ...process.env };
  delete noToken.TOKEN;
  const run = (args, options = {}) => spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    cwd: REPO,
    env: options.env ?? env,
    input: options.input,
  });

  const dry = run(['extensions', 'install', 'examples', '--root', root, '--dry-run']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).dryRun, true);
  assert.equal(readWingsConfig(root).config.extensions, undefined);

  const installed = run(['extensions', 'install', 'examples', '--root', root, '--config', JSON.stringify({ label: 'cli', token: { $env: 'TOKEN' } })]);
  assert.equal(installed.status, 0, installed.stderr);
  const installResult = JSON.parse(installed.stdout);
  assert.equal(installResult.ok, true);
  assert.equal(installResult.id, 'echo-fixture');
  assert.equal(installResult.config.label, 'cli');
  assert.deepEqual(installResult.config.token, { $env: 'TOKEN' });

  const listed = run(['extensions', 'list', '--root', root]);
  assert.equal(listed.status, 0, listed.stderr);
  const listResult = JSON.parse(listed.stdout);
  assert.equal(listResult.count, 1);
  assert.equal(listResult.items[0].status, 'installed');
  assert.equal(listResult.items[0].enabled, true);

  const verified = run(['extensions', 'verify', '--id', 'echo-fixture', '--root', root]);
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(JSON.parse(verified.stdout).ok, true);
  assert.equal(JSON.parse(verified.stdout).conformance.ok, true);

  const unverified = run(['extensions', 'verify', '--id', 'echo-fixture', '--root', root], { env: noToken });
  assert.equal(unverified.status, 1);
  assert.equal(JSON.parse(unverified.stdout).error.code, 'EXTENSION_CONFIG_ENV_MISSING');

  const doctor = run(['doctor', '--json', '--root', root], { env: noToken });
  assert.equal(doctor.status, 0, doctor.stderr);
  const doctorReport = JSON.parse(doctor.stdout);
  assert.equal(doctorReport.checks.find((check) => check.id === 'extensions').level, 'ok');
  assert.match(doctorReport.checks.find((check) => check.id === 'extensions').detail, /echo-fixture@1\.0\.0/);
  assert.equal(doctorReport.extensions[0].status, 'configured');

  const stored = JSON.parse(await readStoreFile(root, 'extensions/echo-fixture/install.json'));
  stored.config.label = 'tampered';
  await transactStore(root, async (baseRoot) => {
    await fs.writeFile(path.join(baseRoot, 'extensions', 'echo-fixture', 'install.json'), JSON.stringify(stored));
  }, { reason: 'test-tamper' });
  const brokenDoctor = run(['doctor', '--json', '--root', root], { env: noToken });
  assert.equal(brokenDoctor.status, 1);
  assert.equal(JSON.parse(brokenDoctor.stdout).checks.find((check) => check.id === 'extensions').level, 'fail');
  const brokenList = run(['extensions', 'list', '--root', root], { env: noToken });
  assert.equal(brokenList.status, 1);
  assert.equal(JSON.parse(brokenList.stdout).failed, 1);

  const removed = run(['extensions', 'remove', 'echo-fixture', '--root', root], { env: noToken });
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(JSON.parse(removed.stdout).removed, true);
  assert.deepEqual(readWingsConfig(root).config.extensions.items, []);
  await assert.rejects(() => fs.access(path.join(storeCurrentDir(root), 'extensions', 'echo-fixture')), /ENOENT/);

  const unknown = run(['extensions', 'bogus', '--root', root]);
  assert.equal(unknown.status, 2);

  const kernel = spawnSync(process.execPath, [
    KERNEL_BIN, 'transform', '--extension-manifest', path.join(REPO, 'examples'),
    '--url', 'https://api.example.test/v1/echo', '--extension-config', JSON.stringify({ label: 'kernel' }),
  ], {
    encoding: 'utf8',
    input: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }),
  });
  assert.equal(kernel.status, 0, kernel.stderr);
  const transformed = JSON.parse(kernel.stdout);
  assert.equal(transformed.protocol, 'echo');
  assert.equal(transformed.changed, true);
  assert.equal(transformed.body.system, 'echo-fixture');

  const badKernel = spawnSync(process.execPath, [
    KERNEL_BIN, 'transform', '--extension-manifest', path.join(REPO, 'examples'),
    '--url', 'https://api.example.test/v1/echo', '--extension-config', JSON.stringify({ label: 42 }),
  ], { encoding: 'utf8', input: JSON.stringify({ messages: [] }) });
  assert.equal(badKernel.status, 1);
  assert.match(badKernel.stderr, /EXTENSION_CONFIG_INVALID|expected string/);
});

test('config v3 validates extensions items and doctor reports instance extension state', async (t) => {
  const warnings = [];
  validateWingsConfig({
    schemaVersion: WINGS_CONFIG_VERSION,
    extensions: { items: [{ id: 'x' }, { id: 'y', version: '1.0.0', configHash: 'abc', enabled: 'yes' }] },
  }, warnings);
  assert.ok(warnings.some((line) => /extensions\.items\[0\]\.version/.test(line)));
  assert.ok(warnings.some((line) => /extensions\.items\[0\]\.configHash/.test(line)));
  assert.ok(warnings.some((line) => /extensions\.items\[1\]\.enabled/.test(line)));
  assert.ok(warnings.some((line) => /extensions\.items must be an array/.test(validateWingsConfigWarnings({ schemaVersion: WINGS_CONFIG_VERSION, extensions: { items: 'nope' } }))));

  const root = await makeConfigRoot(t, {
    extensions: { items: [{ id: 'ghost', version: '1.0.0', configHash: 'deadbeef', enabled: true }] },
  });
  const snapshot = resolveEffectiveConfig({ root, env: {} });
  assert.equal(snapshot.extensions.items[0].id, 'ghost');
  const store = await listExtensions({ root, env: {} });
  assert.equal(store.failed, 1);
  assert.equal(store.items[0].status, 'failed');
  const report = await collectDoctor({ root, pluginRoot: REPO, env: {} });
  assert.equal(report.checks.find((check) => check.id === 'extensions').level, 'fail');
  assert.equal(report.extensions[0].id, 'ghost');
  assert.equal(report.ok, false);

  const extRoot = await makeConfigRoot(t);
  const instance = createInstance({
    id: 'x',
    root: extRoot,
    config: { audit: false, watch: false },
    registry: createInstanceRegistry(),
  });
  t.after(() => instance.dispose());
  const installed = await instance.handle.extensions.install(path.join(REPO, 'examples'));
  assert.equal(installed.persisted, true);
  const rows = instance.handle.extensions.installedExtensions();
  assert.equal(rows[0].id, 'echo-fixture');
  assert.equal(rows[0].status, 'active');
});

test('extension host v2 exposes apiVersion, capabilities, stream hooks, and capability gating', async (t) => {
  const host = createExtensionHost();
  assert.equal(host.apiVersion, 2);
  assert.equal(Object.keys(host).includes('apiVersion'), false);
  assert.deepEqual(host.supportedCapabilities(), [...EXTENSION_CAPABILITIES]);
  assert.ok(host.supportedCapabilities().includes('stream-hook'));
  assert.deepEqual(host.streamHooks(), []);
  const disposeHook = host.registerStreamHook(() => 'hook');
  assert.equal(host.streamHooks().length, 1);
  disposeHook();
  assert.equal(host.streamHooks().length, 0);
  const disposeDefault = defaultExtensions.registerStreamHook(() => 'default-hook');
  try {
    assert.equal(defaultExtensions.streamHooks().length, 1);
  } finally {
    disposeDefault();
  }
  assert.equal(defaultExtensions.streamHooks().length, 0);

  const root = await makeConfigRoot(t);
  const undeclared = await makeExtensionDir(t, 'undeclared-cap', { capabilities: [] }, [
    'export function activate(extensions) {',
    "  extensions.registerBackend('undeclared-backend', async () => ({ apiVersion: 2, capabilities: { streaming: false, cancellation: false, usage: false }, describe: () => 'x', call: async () => ({ text: 'x' }) }));",
    '}',
  ].join('\n'));
  const host2 = createExtensionHost({ root, instanceId: 'default' });
  await assert.rejects(
    () => host2.install(undeclared),
    (error) => error.code === 'EXTENSION_CAPABILITY_UNDECLARED' && /backend/.test(error.message),
  );
  assert.equal(host2.backendNames().includes('undeclared-backend'), false);
  assert.equal(readWingsConfig(root).config.extensions, undefined);

  const hookExt = await makeExtensionDir(t, 'hook-cap', { capabilities: ['stream-hook'] }, [
    'export function activate(extensions) {',
    '  return extensions.registerStreamHook(() => "on");',
    '}',
  ].join('\n'));
  const host3 = createExtensionHost({ root, instanceId: 'default' });
  const installed = await installExtension({ extensions: host3, source: hookExt, root, env: process.env, createHost: createExtensionHost });
  assert.equal(installed.ok, true);
  assert.equal(host3.streamHooks().length, 1);
  await removeExtension({ extensions: host3, id: 'hook-cap', root, env: process.env });
  assert.equal(host3.streamHooks().length, 0);
});

test('extension validate/deactivate lifecycle hooks and async release', async (t) => {
  const root = await makeConfigRoot(t);
  const host = createExtensionHost({ root, instanceId: 'default' });
  const events = [];
  globalThis.__wingsLifecycleEvents = events;
  t.after(() => { delete globalThis.__wingsLifecycleEvents; });
  const source = [
    'export function validate(manifest, config, meta) {',
    "  globalThis.__wingsLifecycleEvents.push({ type: 'validate', id: manifest.id, root: meta.root, label: config.label });",
    "  if (config.label === 'bad-list') return ['label is bad'];",
    "  if (config.label === 'bad-false') return false;",
    "  if (config.label === 'bad-string') return 'label rejected';",
    '  return true;',
    '}',
    'export function activate(extensions, config, meta) {',
    "  globalThis.__wingsLifecycleEvents.push({ type: 'activate', id: meta.manifest.id, version: meta.manifest.version, label: config.label });",
    "  return extensions.registerBackend('lifecycle-backend', async () => ({ apiVersion: 2, capabilities: { streaming: false, cancellation: false, usage: false }, describe: () => 'lifecycle', call: async () => ({ text: 'ok' }) }));",
    '}',
    'export async function deactivate(context) {',
    '  await new Promise((resolve) => setTimeout(resolve, 15));',
    "  globalThis.__wingsLifecycleEvents.push({ type: 'deactivate', id: context.id, reason: context.reason, root: context.meta.root });",
    '}',
  ].join('\n');
  const extDir = await makeExtensionDir(t, 'validate-ext', { capabilities: ['backend'] }, source);
  for (const label of ['bad-list', 'bad-false', 'bad-string']) {
    events.length = 0;
    await assert.rejects(
      () => installExtension({ extensions: host, source: extDir, root, env: process.env, config: { label }, createHost: createExtensionHost }),
      (error) => error.code === 'EXTENSION_VALIDATION_FAILED',
    );
    assert.equal(events.some((event) => event.type === 'activate'), false);
    assert.equal(events.some((event) => event.type === 'validate' && event.label === label), true);
  }
  events.length = 0;
  const installed = await installExtension({ extensions: host, source: extDir, root, env: process.env, config: { label: 'good' }, createHost: createExtensionHost });
  assert.equal(installed.ok, true);
  assert.equal(events.some((event) => event.type === 'validate' && event.label === 'good'), true);
  assert.equal(events.some((event) => event.type === 'activate' && event.label === 'good'), true);
  assert.equal(host.backendNames().includes('lifecycle-backend'), true);
  events.length = 0;
  const removed = await removeExtension({ extensions: host, id: 'validate-ext', root, env: process.env });
  assert.equal(removed.ok, true);
  assert.equal(events.some((event) => event.type === 'deactivate' && event.reason === 'remove' && event.root === root), true);
  assert.equal(host.backendNames().includes('lifecycle-backend'), false);

  const v2Dir = await makeExtensionDir(t, 'validate-ext', { version: '2.0.0', capabilities: ['backend'] }, source);
  await installExtension({ extensions: host, source: extDir, root, env: process.env, config: { label: 'good' }, createHost: createExtensionHost });
  events.length = 0;
  await installExtension({ extensions: host, source: v2Dir, root, env: process.env, config: { label: 'good' }, createHost: createExtensionHost });
  assert.equal(events.some((event) => event.type === 'deactivate' && event.reason === 'replace'), true);
  events.length = 0;
  await installExtension({ extensions: host, source: v2Dir, root, env: process.env, config: { label: 'good' }, enabled: false, createHost: createExtensionHost });
  assert.equal(events.some((event) => event.type === 'deactivate' && event.reason === 'disable'), true);
  await removeExtension({ extensions: host, id: 'validate-ext', root, env: process.env });

  const rollbackDir = await makeExtensionDir(t, 'rollback-ext', {
    capabilities: ['backend'],
    conformance: { adapters: [{ protocol: 'missing-x' }] },
  }, source);
  events.length = 0;
  await assert.rejects(
    () => installExtension({ extensions: host, source: rollbackDir, root, env: process.env, config: { label: 'good' }, createHost: createExtensionHost }),
    (error) => error.code === 'EXTENSION_CONFORMANCE_FAILED',
  );
  assert.equal(events.some((event) => event.type === 'deactivate' && event.reason === 'rollback'), true);
});

test('runtime attach rejects legacy configured extension installs but tolerates missing ghost dirs', async (t) => {
  const root = await makeConfigRoot(t, {
    extensions: { items: [{ id: 'legacy-ext', version: '1.0.0', configHash: 'deadbeef', enabled: true }] },
  });
  await seedStore(root, {
    'extensions/legacy-ext/manifest.json': JSON.stringify({
      schema: 'wings-extension/v1', id: 'legacy-ext', version: '1.0.0', engines: { wings: '*' },
      capabilities: [], entry: 'index.mjs',
    }),
    'extensions/legacy-ext/install.json': JSON.stringify({
      schema: 'wings-extension-install/v1', id: 'legacy-ext', version: '1.0.0', configHash: 'deadbeef',
    }),
  });
  const target = { fetch: async () => new Response('{}') };
  assert.throws(
    () => attach(target, { instanceId: 'legacy-attach', root, audit: false, watch: false, endpoints: { enabled: false } }),
    (error) => error.code === 'EXTENSION_MIGRATION_REQUIRED' && /legacy-ext/.test(error.message),
  );
  assert.equal(readInstancePresence(root, 'legacy-attach'), null, 'failed attach must not leave active presence');

  const ghostRoot = await makeConfigRoot(t, {
    extensions: { items: [{ id: 'ghost-ext', version: '1.0.0', configHash: 'deadbeef', enabled: true }] },
  });
  const ghost = attach(target, { instanceId: 'ghost-attach', root: ghostRoot, audit: false, watch: false, endpoints: { enabled: false } });
  t.after(() => ghost.dispose());
  await ghost.extensionsReady;
  assert.equal(ghost.extensions.installed.get('ghost-ext')?.error?.code, 'EXTENSION_STORED_MISSING');
});

function validateWingsConfigWarnings(raw) {
  const warnings = [];
  validateWingsConfig(raw, warnings);
  return warnings.join(';');
}
