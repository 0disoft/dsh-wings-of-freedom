import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fss from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, createPrivateKey, sign as cryptoSign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  PACK_SCHEMA,
  PACK_SCHEMA_V1,
  PACK_MANIFEST_FILE,
  PACK_LOCK_FILE,
  PACK_LOCK_SCHEMA,
  PACK_CONFIG_SCHEMA,
  PACK_INSTALL_SCHEMA,
  PackError,
  packDir,
  packsRoot,
  canonicalJson,
  normalizePackManifest,
  verifyPackFiles,
  generatePackKeyPair,
  signPack,
  verifyPackSignature,
  installPack,
  verifyPack,
  listPacks,
  removePack,
  pinPacks,
  readPackLock,
  verifyPackSource,
  upgradeLegacyPacks,
} from '../lib/packs.js';
import { storeCurrentDir, transactStore, withStoreRead } from '../lib/store-v2.js';
import { collectProvenance } from '../lib/provenance.js';
import { collectEvalBundle, verifyEvalBundle, writeEvalBundle, readEvalBundle } from '../lib/eval-bundle.js';
import { collectDoctor } from '../lib/doctor.js';
import { collectPreflight } from '../lib/preflight.js';
import { attachRoutes, ROUTE_PREFIX } from '../lib/routes.js';
import { readWingsConfig, validateWingsConfig } from '../lib/config-schema.js';
import { resolveEffectiveConfig } from '../lib/config.js';
import { listCorpora, loadCorpus } from '../lib/corpus.js';
import { resolvePolicyPack } from '../lib/policy-pack.js';

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BIN = path.join(REPO, 'bin', 'wings.js');
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

async function tmp(t, prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function extensionModule({ broken = false } = {}) {
  if (broken) return "export function activate() { throw new Error('pack activation failed'); }\n";
  return [
    'export function activate(extensions) {',
    "  return extensions.registerBackend('pack-backend', async () => ({",
    "    id: 'pack-backend', apiVersion: 2, capabilities: { streaming: false, cancellation: false, usage: false }, promptOnly: true, describe: () => 'pack-backend',",
    "    async call() { return { text: 'ok' }; },",
    '  }));',
    '}',
    '',
  ].join('\n');
}

async function makePackSource(t, options = {}) {
  const {
    id = 'pack-one', version = '1.0.0', wingsRange = '>=1.4.0 <3.0.0',
    extension = true, policy = true, corpus = true, evalFixture = true,
    brokenActivation = false, signed = false, tamperFile = false, extensionAtRoot = false,
  } = options;
  const src = await tmp(t, 'wings-pack-src-');
  const files = {};
  const addFile = async (rel, content) => {
    const absolute = path.join(src, rel);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, content);
    files[rel] = sha256(Buffer.from(content));
  };
  const manifest = { schema: PACK_SCHEMA, id, version, name: 'Pack ' + id, engines: { node: '>=20', wings: wingsRange } };
  if (extension) {
    if (extensionAtRoot) {
      await addFile('index.mjs', extensionModule({ broken: brokenActivation }));
      await addFile('wings-extension.json', JSON.stringify({
        schema: 'wings-extension/v2', id: id + '-ext', name: 'Pack extension', version: '1.0.0',
        engines: { wings: '>=1.9.0 <3.0.0' }, capabilities: ['backend'], entry: 'index.mjs',
        configSchema: { type: 'object', properties: { label: { type: 'string', default: 'pack' } } },
      }, null, 2));
      manifest.extensions = [{ path: '.', id: id + '-ext', version: '1.0.0', config: { label: 'pack' } }];
    } else {
      await addFile('extension/index.mjs', extensionModule({ broken: brokenActivation }));
      await addFile('extension/wings-extension.json', JSON.stringify({
        schema: 'wings-extension/v2', id: id + '-ext', name: 'Pack extension', version: '1.0.0',
        engines: { wings: '>=1.9.0 <3.0.0' }, capabilities: ['backend'], entry: 'index.mjs',
        configSchema: { type: 'object', properties: { label: { type: 'string', default: 'pack' } } },
      }, null, 2));
      manifest.extensions = [{ path: 'extension', id: id + '-ext', version: '1.0.0', config: { label: 'pack' } }];
    }
  }
  if (policy) {
    await addFile('policy/pack.json', JSON.stringify({
      schema: 'wings-policy-pack/v1', id: id + '-policy', version: 1, name: 'Pack policy',
      rules: { profile: 'lab' },
    }, null, 2));
    manifest.policyPacks = [{ path: 'policy/pack.json' }];
  }
  if (corpus) {
    await addFile('corpora/goals.json', JSON.stringify({
      schema: 'wings-corpus/v1', id: id + '-goals', version: 1, kind: 'goals',
      items: [{ id: 'g1', goal: 'pack goal' }],
    }, null, 2));
    manifest.corpora = [{ path: 'corpora/goals.json' }];
  }
  if (evalFixture) {
    await addFile('eval/tasks.json', JSON.stringify({ id: id + '-tasks', tasks: [{ id: 't1' }] }, null, 2));
    manifest.evalFixtures = [{ path: 'eval/tasks.json' }];
  }
  manifest.files = files;
  await fs.writeFile(path.join(src, PACK_MANIFEST_FILE), JSON.stringify(manifest, null, 2));
  let keys = null;
  if (signed) {
    keys = generatePackKeyPair();
    await signPack({ packDir: src, privateKey: keys.privateKey, keyId: 'test-key' });
  }
  if (tamperFile) {
    const first = Object.keys(files)[0];
    await fs.appendFile(path.join(src, first), '\n// tampered\n');
  }
  return { src, keys, manifest, files };
}

function configRoot(t, content = { schemaVersion: 3, revision: 3, armed: false, gate: { enforce: false } }) {
  return tmp(t, 'wings-pack-root-').then(async (root) => {
    await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify(content, null, 2));
    return root;
  });
}

async function call(routes, method, sub) {
  const req = {
    method,
    url: ROUTE_PREFIX + sub,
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

function runCli(args) {
  const result = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', cwd: REPO });
  let data = null;
  try { data = JSON.parse(result.stdout); } catch { /* non-JSON output */ }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, data };
}

test('pack manifest validation rejects invalid fields, engine mismatches, traversal, and tampered files', async (t) => {
  assert.throws(() => normalizePackManifest(null), (error) => error instanceof PackError && error.code === 'PACK_MANIFEST_INVALID');
  assert.throws(() => normalizePackManifest({ schema: PACK_SCHEMA_V1, id: 'a', version: '1.0.0' }), /schema/);
  assert.equal(normalizePackManifest({ schema: PACK_SCHEMA, id: 'a', version: '1.0.0' }, { env: {} }).schema, PACK_SCHEMA);
  assert.throws(() => normalizePackManifest({ schema: PACK_SCHEMA, id: '../escape', version: '1.0.0' }), /id/);
  assert.throws(() => normalizePackManifest({ schema: PACK_SCHEMA, id: 'a', version: '../1' }), /version/);
  assert.throws(() => normalizePackManifest({ schema: PACK_SCHEMA, id: 'a', version: '1.0.0', files: { '../x': 'a'.repeat(64) } }), (error) => error.code === 'PACK_PATH_INVALID');
  assert.throws(() => normalizePackManifest({ schema: PACK_SCHEMA, id: 'a', version: '1.0.0', files: { 'a.txt': 'not-a-hash' } }), /sha256/);
  const normalized = normalizePackManifest({
    schema: PACK_SCHEMA, id: 'a', version: '1.0.0', files: { 'b.txt': 'B'.repeat(64), 'a.txt': 'A'.repeat(64) },
    engines: '>=1.4.0 <3.0.0',
  }, { env: {}, pluginVersion: '1.8.0' });
  assert.deepEqual(Object.keys(normalized.files), ['a.txt', 'b.txt']);
  assert.equal(normalized.files['a.txt'], 'a'.repeat(64));
  assert.deepEqual(normalized.engines, { wings: '>=1.4.0 <3.0.0' });

  const mismatch = await makePackSource(t, { id: 'engine-pack', wingsRange: '>=9.0.0' });
  await assert.rejects(() => verifyPackSource(mismatch.src, { env: {}, pluginVersion: '1.8.0' }), (error) => error.code === 'PACK_ENGINE_MISMATCH');

  const tampered = await makePackSource(t, { id: 'tamper-pack', tamperFile: true, policy: false, corpus: false, evalFixture: false });
  const report = await verifyPackSource(tampered.src);
  assert.equal(report.ok, false);
  assert.ok(report.problems.some((problem) => problem.includes('hash mismatch')));
  await fs.writeFile(path.join(tampered.src, PACK_MANIFEST_FILE), JSON.stringify({
    ...JSON.parse(await fs.readFile(path.join(tampered.src, PACK_MANIFEST_FILE), 'utf8')),
    files: { ...tampered.manifest.files, 'extra.txt': '0'.repeat(64) },
  }, null, 2));
  const bad = await verifyPackSource(tampered.src);
  assert.equal(bad.ok, false);
  assert.ok(bad.problems.some((problem) => problem.includes('missing file: extra.txt')));

  const srcDir = await tmp(t, 'wings-pack-files-');
  await fs.mkdir(path.join(srcDir, 'nested'), { recursive: true });
  await fs.writeFile(path.join(srcDir, 'nested', 'a.txt'), 'hello');
  const hash = sha256('hello');
  const good = await verifyPackFiles(srcDir, { files: { 'nested/a.txt': hash } });
  assert.equal(good.ok, true);
  const wrong = await verifyPackFiles(srcDir, { files: { 'nested/a.txt': 'f'.repeat(64) } });
  assert.equal(wrong.ok, false);
  assert.ok(wrong.problems[0].includes('hash mismatch'));
});

test('install, list, verify, pin, and remove a pack with extension, policy, corpus, and eval metadata', async (t) => {
  const root = await configRoot(t);
  const pack = await makePackSource(t, { id: 'full-pack' });
  const installed = await installPack({ root, source: pack.src, env: process.env });
  assert.equal(installed.ok, true);
  assert.equal(installed.id, 'full-pack');
  assert.equal(installed.version, '1.0.0');
  assert.equal(installed.lock.pinned, true);
  assert.equal(installed.extensions[0].id, 'full-pack-ext');
  assert.equal(installed.extensions[0].installed, true);
  assert.deepEqual(installed.components.extensions.map((item) => item.id), ['full-pack-ext']);
  assert.deepEqual(installed.components.policyPacks.map((item) => item.id), ['full-pack-policy']);
  assert.deepEqual(installed.components.corpora.map((item) => item.id), ['full-pack-goals']);
  assert.deepEqual(installed.components.evalFixtures.map((item) => item.id), ['full-pack-tasks']);
  const target = packDir(root, 'full-pack', '1.0.0');
  assert.equal(fss.existsSync(path.join(target, PACK_MANIFEST_FILE)), true);
  assert.equal(fss.existsSync(path.join(target, 'pack-install.json')), true);

  const config = JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8'));
  assert.equal(config.packs.schema, PACK_CONFIG_SCHEMA);
  assert.equal(config.packs.items.length, 1);
  assert.equal(config.packs.items[0].id, 'full-pack');
  assert.equal(config.packs.items[0].pinned, true);
  assert.equal(config.packs.items[0].hash, installed.hash);
  assert.ok(config.packs.items[0].components.extensions.includes('full-pack-ext'));
  assert.ok(config.extensions.items.some((item) => item.id === 'full-pack-ext' && item.enabled === true));
  const lock = readPackLock(root);
  assert.equal(lock.lock.schema, PACK_LOCK_SCHEMA);
  assert.equal(lock.lock.packs['full-pack'].version, '1.0.0');
  assert.equal(lock.lock.packs['full-pack'].hash, installed.hash);
  assert.equal(fss.existsSync(path.join(storeCurrentDir(root), 'extensions', 'full-pack-ext', 'install.json')), true);

  const listed = await listPacks({ root });
  assert.equal(listed.ok, true);
  assert.equal(listed.count, 1);
  assert.equal(listed.items[0].status, 'installed');
  assert.equal(listed.items[0].pinned, true);
  assert.equal(listed.items[0].configured, true);

  const snapshot = resolveEffectiveConfig({ root, env: {}, defaultRoot: false });
  assert.equal(snapshot.packs.items.length, 1);
  assert.equal(snapshot.packs.items[0].id, 'full-pack');
  const doctor = await collectDoctor({ root, env: { ...process.env }, armStatus: { registered: null } });
  const packsCheck = doctor.checks.find((check) => check.id === 'packs');
  assert.equal(packsCheck.level, 'ok');
  assert.equal(doctor.packs.count, 1);
  assert.equal(doctor.provenance.schema, 'wings-provenance/v1');
  assert.equal(doctor.provenance.packs.items[0].hash, installed.hash);
  assert.ok(doctor.provenance.extensions.some((item) => item.id === 'full-pack-ext' && item.configHash));
  const preflight = await collectPreflight({ root, env: {} });
  assert.equal(preflight.checks.find((check) => check.id === 'packs').level, 'ok');
  assert.equal(preflight.packs.count, 1);

  assert.ok(listCorpora({ root }).some((item) => item.id === 'full-pack-goals' && item.source === 'pack'));
  const corpus = await loadCorpus('full-pack-goals', { root });
  assert.equal(corpus.source, 'pack');
  assert.equal(corpus.count, 1);
  const resolved = resolvePolicyPack({ pack: 'full-pack-policy', root });
  assert.equal(resolved.pack.id, 'full-pack-policy');
  assert.match(resolved.source, /^pack:full-pack@1\.0\.0$/);

  const verified = await verifyPack({ root, id: 'full-pack' });
  assert.equal(verified.ok, true);
  assert.equal(verified.checked, 1);
  const pinned = await pinPacks({ root, id: 'full-pack' });
  assert.equal(pinned.ok, true);
  assert.deepEqual(pinned.pinned, ['full-pack']);

  const routes = attachRoutes({ get: () => null }, { base: { mode: 'offline', audit: false }, resolveRoot: () => root, logger: quietLogger });
  const api = await call(routes, 'GET', '/packs');
  assert.equal(api.status, 200);
  assert.equal(api.wire.ok, true);
  assert.equal(api.wire.value.schema, 'wings-packs/v1');
  assert.equal(api.wire.value.count, 1);
  assert.equal(api.wire.value.items[0].id, 'full-pack');
  assert.equal(api.wire.value.packs.length, 1);
  const one = await call(routes, 'GET', '/packs/full-pack');
  assert.equal(one.status, 200);
  assert.equal(one.wire.value.id, 'full-pack');
  const missing = await call(routes, 'GET', '/packs/nope');
  assert.equal(missing.status, 404);
  const evalSummary = await call(routes, 'GET', '/eval/summary');
  assert.equal(evalSummary.status, 200);
  assert.equal(evalSummary.wire.value.provenance.schema, 'wings-provenance/v1');
  assert.equal(evalSummary.wire.value.provenance.packs.count, 1);

  const removed = await removePack({ root, id: 'full-pack' });
  assert.equal(removed.ok, true);
  assert.deepEqual(removed.removedVersions, ['1.0.0']);
  assert.deepEqual(removed.removedExtensions, ['full-pack-ext']);
  assert.equal(removed.configUpdated, true);
  assert.equal(removed.lockUpdated, true);
  const after = await listPacks({ root });
  assert.equal(after.count, 0);
  assert.equal(fss.existsSync(target), false);
  assert.equal(fss.existsSync(path.join(storeCurrentDir(root), 'extensions', 'full-pack-ext')), false);
  const afterConfig = JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8'));
  assert.equal(afterConfig.packs.items.length, 0);
  assert.equal(afterConfig.extensions.items.filter((item) => item.id === 'full-pack-ext').length, 0);
  assert.equal(readPackLock(root).lock.packs['full-pack'], undefined);
});

test('extension at pack root installs and removePack --keep-files preserves the store', async (t) => {
  const root = await configRoot(t);
  const pack = await makePackSource(t, { id: 'root-ext-pack', extensionAtRoot: true, policy: false, corpus: false, evalFixture: false });
  const installed = await installPack({ root, source: pack.src, env: process.env, pin: false });
  assert.equal(installed.ok, true);
  assert.equal(installed.extensions[0].id, 'root-ext-pack-ext');
  assert.equal(installed.lock, null);
  assert.equal(readPackLock(root).present, false);
  const kept = await removePack({ root, id: 'root-ext-pack', keepFiles: true });
  assert.equal(kept.ok, true);
  assert.deepEqual(kept.removedVersions, ['1.0.0']);
  assert.deepEqual(kept.removedFiles, []);
  assert.equal(fss.existsSync(packDir(root, 'root-ext-pack', '1.0.0')), true);
  const storeOnly = await listPacks({ root });
  assert.equal(storeOnly.count, 1);
  assert.equal(storeOnly.items[0].configured, false);
  assert.equal(storeOnly.items[0].status, 'store-only');
});

test('Ed25519 signing verifies detached and inline signatures and detects tampering', async (t) => {
  const root = await configRoot(t);
  const pack = await makePackSource(t, { id: 'signed-pack', signed: true });
  const verified = await verifyPackSource(pack.src, { publicKey: pack.keys.publicKey, requireSignature: true });
  assert.equal(verified.ok, true);
  assert.equal(verified.signature.status, 'ok');
  assert.equal(verified.signature.keyId, 'test-key');
  assert.equal(verified.signature.embeddedKey, false);
  assert.equal(fss.existsSync(path.join(pack.src, 'wings-pack.sig.json')), true);

  const manifestRaw = JSON.parse(await fs.readFile(path.join(pack.src, PACK_MANIFEST_FILE), 'utf8'));
  assert.equal(manifestRaw.signature.algorithm, 'ed25519');
  const inlineOnly = await verifyPackSignature({ manifest: manifestRaw, publicKey: pack.keys.publicKey, requireSignature: true });
  assert.equal(inlineOnly.ok, true);
  const wrongKey = await verifyPackSignature({ manifest: manifestRaw, publicKey: generatePackKeyPair().publicKey });
  assert.equal(wrongKey.ok, false);
  const noSignature = await verifyPackSource((await makePackSource(t, { id: 'unsigned-pack', extension: false, policy: false, corpus: false, evalFixture: false })).src, { requireSignature: true });
  assert.equal(noSignature.ok, false);
  assert.ok(noSignature.problems.some((problem) => problem.includes('signature is required')));

  await assert.rejects(() => installPack({ root, source: pack.src, publicKey: generatePackKeyPair().publicKey, requireSignature: true, env: process.env }), (error) => error.code === 'PACK_VERIFY_FAILED');
  const installed = await installPack({ root, source: pack.src, publicKey: pack.keys.publicKey, requireSignature: true, env: process.env });
  assert.equal(installed.ok, true);
  assert.equal(installed.signature.status, 'ok');
  assert.equal(installed.lock.pinned, true);
  const target = packDir(root, 'signed-pack', '1.0.0');
  const stored = await readPackLock(root);
  assert.equal(stored.lock.packs['signed-pack'].signature.status, 'ok');

  await fs.appendFile(path.join(target, 'extension', 'index.mjs'), '\n// tamper\n');
  const afterTamper = await listPacks({ root, publicKey: pack.keys.publicKey, requireSignature: true });
  assert.equal(afterTamper.ok, false);
  assert.equal(afterTamper.items[0].ok, false);
  assert.ok(afterTamper.items[0].problems.some((problem) => problem.includes('hash mismatch')));
  await assert.rejects(() => pinPacks({ root, id: 'signed-pack', publicKey: pack.keys.publicKey, requireSignature: true }), (error) => error.code === 'PACK_VERIFY_FAILED');
});

test('local git specs install offline and remote git specs are rejected without network access', async (t) => {
  const root = await configRoot(t);
  const pack = await makePackSource(t, { id: 'git-pack', extension: false, policy: false, corpus: false, evalFixture: false });
  const repo = await tmp(t, 'wings-pack-git-repo-');
  await fs.cp(pack.src, repo, { recursive: true });
  const git = (args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  assert.equal(git(['init', '--quiet']).status, 0);
  git(['config', 'user.email', 'test@example.invalid']);
  git(['config', 'user.name', 'Wings Test']);
  assert.equal(git(['add', '.']).status, 0);
  assert.equal(git(['commit', '--quiet', '-m', 'pack v1']).status, 0);
  assert.equal(git(['tag', 'v1']).status, 0);
  const installed = await installPack({ root, source: 'git+' + repo + '#v1', env: process.env });
  assert.equal(installed.ok, true);
  assert.equal(installed.sourceType, 'git');
  assert.equal(installed.id, 'git-pack');
  const fileUrlSource = 'git+' + pathToFileURL(repo).href + '#v1';
  const verified = await verifyPack({ source: fileUrlSource, env: process.env });
  assert.equal(verified.ok, true);
  assert.equal(verified.items[0].sourceType, 'git');

  await assert.rejects(
    () => verifyPack({ source: 'git+https://example.invalid/wings-pack.git#v1', env: process.env }),
    (error) => error instanceof PackError && error.code === 'PACK_NETWORK_UNSUPPORTED',
  );
  await assert.rejects(() => installPack({ root, source: pack.src + '/missing', env: process.env }), (error) => error.code === 'PACK_SOURCE_MISSING');
});

test('failed pack activation rolls back the store, config, extensions, and lock', async (t) => {
  const root = await configRoot(t, { schemaVersion: 3, revision: 7, armed: false, gate: { enforce: false }, marker: 'keep' });
  const before = await fs.readFile(path.join(root, 'wings.config.json'), 'utf8');
  const pack = await makePackSource(t, { id: 'broken-pack', brokenActivation: true, policy: false, corpus: false, evalFixture: false });
  await assert.rejects(() => installPack({ root, source: pack.src, env: process.env }), /pack activation failed/);
  assert.equal(fss.existsSync(path.join(storeCurrentDir(root), 'packs', 'broken-pack')), false);
  assert.equal(fss.existsSync(path.join(storeCurrentDir(root), 'extensions', 'broken-pack-ext')), false);
  assert.equal(fss.existsSync(path.join(storeCurrentDir(root), PACK_LOCK_FILE)), false);
  assert.equal(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8'), before);
  const listed = await listPacks({ root });
  assert.equal(listed.count, 0);

  const fresh = await tmp(t, 'wings-pack-fresh-');
  await assert.rejects(() => installPack({ root: fresh, source: pack.src, env: process.env }), /pack activation failed/);
  assert.equal(fss.existsSync(path.join(fresh, 'wings.config.json')), false);
  assert.equal(fss.existsSync(packsRoot(fresh)), false);
});

+test('pack install inside an outer store transaction reuses the active transaction and commits atomically', async (t) => {
  const root = await configRoot(t);
  const pack = await makePackSource(t, { id: 'nested-pack', policy: false, corpus: false, evalFixture: false });
  const beforeConfig = await fs.readFile(path.join(root, 'wings.config.json'), 'utf8');
  let inside = null;
  await transactStore(root, async () => {
    const installed = await installPack({ root, source: pack.src, env: process.env });
    assert.equal(installed.ok, true);
    assert.equal(installed.dir, path.join(storeCurrentDir(root), 'packs', 'nested-pack', '1.0.0'));
    assert.equal(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8'), beforeConfig);
    await withStoreRead(root, async (base) => {
      assert.match(base, /store[\\/]v2[\\/]generations[\\/]/);
      assert.equal(fss.existsSync(path.join(base, 'packs', 'nested-pack', '1.0.0', PACK_MANIFEST_FILE)), true);
    });
    inside = await listPacks({ root });
    assert.equal(inside.count, 1);
    assert.equal(inside.items[0].status, 'installed');
    assert.equal(inside.items[0].ok, true);
  });
  assert.equal(inside.count, 1);
  const listed = await listPacks({ root });
  assert.equal(listed.count, 1);
  assert.equal(listed.items[0].ok, true);
  const config = readWingsConfig(root).config;
  assert.equal(config.packs.schema, PACK_CONFIG_SCHEMA);
  assert.ok(config.packs.items.some((item) => item.id === 'nested-pack'));
  assert.ok(config.extensions.items.some((item) => item.id === 'nested-pack-ext'));
});

test('legacy v1 stored packs upgrade to v2 while preserving signatures and files', async (t) => {
  const root = await configRoot(t);
  const pack = await makePackSource(t, { id: 'legacy-pack', extension: false, policy: false, corpus: false, evalFixture: false });
  const keys = generatePackKeyPair();
  const unsignedV1 = {
    ...pack.manifest, schema: PACK_SCHEMA_V1,
    extensions: [], policyPacks: [], corpora: [], evalFixtures: [],
  };
  const unsignedV2 = { ...unsignedV1, schema: PACK_SCHEMA };
  const oldHash = sha256(canonicalJson(unsignedV1));
  const newHash = sha256(canonicalJson(unsignedV2));
  const signatureValue = cryptoSign(null, Buffer.from(canonicalJson(unsignedV1), 'utf8'), createPrivateKey(keys.privateKey)).toString('base64');
  const storedV1 = {
    ...unsignedV1,
    signature: {
      schema: 'wings-pack-signature/v1', algorithm: 'ed25519', keyId: 'legacy-key',
      publicKey: keys.publicKey, signature: signatureValue, signedAt: '2025-01-01T00:00:00.000Z',
    },
  };
  const signatureSummary = { present: true, ok: true, status: 'ok', algorithm: 'ed25519', keyId: 'legacy-key', embeddedKey: true, publicKeySha256: sha256(keys.publicKey), payloadSha256: oldHash };
  const emptyComponents = { extensions: [], policyPacks: [], corpora: [], evalFixtures: [] };
  await transactStore(root, async (baseRoot) => {
    const dir = path.join(baseRoot, 'packs', 'legacy-pack', '1.0.0');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, PACK_MANIFEST_FILE), JSON.stringify(storedV1, null, 2));
    await fs.writeFile(path.join(dir, 'pack-install.json'), JSON.stringify({
      schema: 'wings-pack-install/v1', id: 'legacy-pack', version: '1.0.0', hash: oldHash, manifestHash: oldHash,
      files: {}, components: emptyComponents, extensions: [], signature: signatureSummary,
    }, null, 2));
    await fs.writeFile(path.join(baseRoot, 'wings.config.json'), JSON.stringify({
      schemaVersion: 3, revision: 4, armed: true,
      packs: {
        schema: 'wings-pack-config/v1',
        items: [{
          id: 'legacy-pack', version: '1.0.0', hash: oldHash, manifestHash: oldHash,
          dir: 'packs/legacy-pack/1.0.0', enabled: true, pinned: true, extensions: [], components: emptyComponents, signature: signatureSummary,
        }],
      },
    }, null, 2));
    await fs.writeFile(path.join(baseRoot, PACK_LOCK_FILE), JSON.stringify({
      schema: 'wings-pack-lock/v1', lockedAt: '2025-01-01T00:00:00.000Z',
      packs: { 'legacy-pack': { id: 'legacy-pack', version: '1.0.0', hash: oldHash, manifestHash: oldHash, files: {}, components: emptyComponents, signature: signatureSummary, dir: 'packs/legacy-pack/1.0.0', pinnedAt: '2025-01-01T00:00:00.000Z' } },
    }, null, 2));
    const upgraded = await upgradeLegacyPacks(baseRoot);
    assert.equal(upgraded.ok, true, upgraded.problems.join('; '));
    assert.equal(upgraded.upgraded, 1);
    assert.equal(upgraded.config.upgraded, true);
    assert.equal(upgraded.lock.upgraded, true);
  });
  const storedDir = packDir(root, 'legacy-pack', '1.0.0');
  const rawV2 = JSON.parse(await fs.readFile(path.join(storedDir, PACK_MANIFEST_FILE), 'utf8'));
  assert.equal(rawV2.schema, PACK_SCHEMA);
  assert.deepEqual(rawV2.signature, storedV1.signature);
  assert.deepEqual(rawV2.files, {});
  const meta = JSON.parse(await fs.readFile(path.join(storedDir, 'pack-install.json'), 'utf8'));
  assert.equal(meta.schema, PACK_INSTALL_SCHEMA);
  assert.equal(meta.hash, newHash);
  const config = JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8'));
  assert.equal(config.packs.schema, PACK_CONFIG_SCHEMA);
  assert.equal(config.packs.items[0].hash, newHash);
  const lock = readPackLock(root);
  assert.equal(lock.lock.schema, PACK_LOCK_SCHEMA);
  assert.equal(lock.lock.packs['legacy-pack'].hash, newHash);
  const listed = await listPacks({ root, publicKey: keys.publicKey, requireSignature: true });
  assert.equal(listed.ok, true, JSON.stringify(listed.items[0]?.problems));
  assert.equal(listed.items[0].signature.status, 'ok');
  assert.equal(listed.items[0].signature.payloadSha256, oldHash);
  assert.equal(listed.items[0].meta.schema, PACK_INSTALL_SCHEMA);
  const again = await transactStore(root, async (baseRoot) => upgradeLegacyPacks(baseRoot));
  assert.equal(again.upgraded, 0);
  const legacySource = await tmp(t, 'wings-pack-v1-src-');
  await fs.writeFile(path.join(legacySource, PACK_MANIFEST_FILE), JSON.stringify(unsignedV1, null, 2));
  await assert.rejects(() => verifyPackSource(legacySource), (error) => error instanceof PackError && error.code === 'PACK_MANIFEST_INVALID');
});

test('eval bundle captures config, tasks, corpora, extensions, and packs with verifiable hashes', async (t) => {
  const root = await configRoot(t);
  const pack = await makePackSource(t, { id: 'bundle-pack' });
  const installed = await installPack({ root, source: pack.src, env: process.env });
  assert.equal(installed.ok, true);
  const bundle = await collectEvalBundle({ root, cwd: REPO, configPath: 'eval/matrix.offline.json' });
  assert.equal(bundle.schema, 'wings-eval-bundle/v1');
  assert.equal(bundle.ok, true);
  assert.equal(bundle.config.data.name, 'wings-offline-matrix');
  assert.match(bundle.config.sha256, /^[a-f0-9]{64}$/);
  assert.ok(bundle.tasks.some((task) => task.spec === 'eval/goals.v1.json' && task.count > 0 && task.data));
  assert.ok(bundle.corpora.some((corpus) => corpus.id === 'goals-v1' && corpus.sha256));
  assert.ok(bundle.corpora.some((corpus) => corpus.id === 'bundle-pack-goals' && corpus.source === 'pack'));
  assert.ok(bundle.extensions.some((extension) => extension.id === 'bundle-pack-ext' && extension.configHash));
  assert.equal(bundle.packs.count, 1);
  assert.equal(bundle.provenance.schema, 'wings-provenance/v1');
  assert.equal(bundle.hashes.config, bundle.config.sha256);
  assert.equal(bundle.hashes.tasks['eval/goals.v1.json'], bundle.tasks.find((task) => task.spec === 'eval/goals.v1.json').sha256);
  assert.equal(bundle.hashes.corpora['goals-v1'], bundle.corpora.find((corpus) => corpus.id === 'goals-v1').sha256);
  assert.equal(bundle.hashes.extensions['bundle-pack-ext'], bundle.extensions.find((extension) => extension.id === 'bundle-pack-ext').configHash);
  assert.equal(bundle.hashes.packs['bundle-pack@1.0.0'], installed.hash);

  const verified = await verifyEvalBundle(bundle);
  assert.equal(verified.ok, true);
  assert.equal(verified.checked.tasks, bundle.tasks.length);
  assert.ok(verified.checked.corpora > 0);
  const file = path.join(root, 'bundle.json');
  await writeEvalBundle(file, bundle);
  const loaded = await readEvalBundle(file);
  assert.equal((await verifyEvalBundle(loaded)).ok, true);

  const tamperedTask = structuredClone(bundle);
  tamperedTask.tasks[0].data = { changed: true };
  const taskCheck = await verifyEvalBundle(tamperedTask);
  assert.equal(taskCheck.ok, false);
  assert.ok(taskCheck.problems.some((problem) => problem.includes('task hash mismatch')));
  const tamperedConfig = structuredClone(bundle);
  tamperedConfig.config.data.name = 'other';
  const configCheck = await verifyEvalBundle(tamperedConfig);
  assert.equal(configCheck.ok, false);
  const tamperedPacks = structuredClone(bundle);
  tamperedPacks.packs.items[0].hash = '0'.repeat(64);
  assert.equal((await verifyEvalBundle(tamperedPacks)).ok, false);

  const provenance = await collectProvenance({ root });
  assert.equal(provenance.ok, true);
  assert.equal(provenance.packs.items[0].pinned, true);
});

test('config v3 validates the packs section and CLI exposes pack and eval-bundle commands', async (t) => {
  const warnings = [];
  assert.equal(validateWingsConfig({
    schemaVersion: 3, revision: 0,
    packs: { schema: PACK_CONFIG_SCHEMA, items: [{ id: 'a', version: '1.0.0', hash: 'f'.repeat(64), enabled: true, pinned: true }] },
  }, warnings), true);
  assert.deepEqual(warnings, []);
  const legacyWarnings = [];
  assert.equal(validateWingsConfig({ schemaVersion: 3, revision: 0, packs: { schema: 'wings-pack-config/v1', items: [] } }, legacyWarnings), false);
  assert.ok(legacyWarnings.some((warning) => warning.includes('packs.schema')));
  const badWarnings = [];
  validateWingsConfig({ schemaVersion: 3, packs: { items: [{ id: '', version: '1', enabled: 'yes' }, 'bad'] } }, badWarnings);
  assert.ok(badWarnings.some((warning) => warning.includes('packs.items[0].id')));
  assert.ok(badWarnings.some((warning) => warning.includes('packs.items[0].enabled')));
  assert.ok(badWarnings.some((warning) => warning.includes('packs.items[1] must be an object')));
  const arrayWarnings = [];
  assert.equal(validateWingsConfig({ schemaVersion: 3, revision: 0, packs: [{ id: 'a', version: '1.0.0' }] }, arrayWarnings), true);
  assert.deepEqual(arrayWarnings, []);

  const root = await configRoot(t);
  const pack = await makePackSource(t, { id: 'cli-pack', signed: true });
  const pubFile = path.join(root, 'pack.pub.pem');
  await fs.writeFile(pubFile, pack.keys.publicKey);
  const install = runCli(['packs', 'install', pack.src, '--root', root, '--public-key', pubFile, '--require-signature']);
  assert.equal(install.status, 0, install.stderr);
  assert.equal(install.data.ok, true);
  assert.equal(install.data.id, 'cli-pack');
  assert.equal(install.data.signature.status, 'ok');
  const list = runCli(['packs', 'list', '--root', root]);
  assert.equal(list.status, 0, list.stderr);
  assert.equal(list.data.count, 1);
  assert.equal(list.data.items[0].id, 'cli-pack');
  const verify = runCli(['packs', 'verify', '--root', root, '--public-key', pubFile, '--require-signature']);
  assert.equal(verify.status, 0, verify.stderr);
  assert.equal(verify.data.ok, true);
  const wrongPub = path.join(root, 'wrong.pub.pem');
  await fs.writeFile(wrongPub, generatePackKeyPair().publicKey);
  const verifyBad = runCli(['packs', 'verify', '--root', root, '--require-signature', '--public-key', wrongPub]);
  assert.equal(verifyBad.status, 1);
  assert.equal(verifyBad.data.ok, false);
  const pin = runCli(['packs', 'pin', '--root', root, 'cli-pack', '--public-key', pubFile]);
  assert.equal(pin.status, 0, pin.stderr);
  assert.deepEqual(pin.data.pinned, ['cli-pack']);

  const bundleOut = path.join(root, 'cli-bundle.json');
  const bundle = runCli(['eval-bundle', '--root', root, '--out', bundleOut]);
  assert.equal(bundle.status, 0, bundle.stderr);
  assert.equal(bundle.data.schema, 'wings-eval-bundle/v1');
  assert.equal(fss.existsSync(bundleOut), true);
  const bundleVerify = runCli(['eval-bundle', '--verify', bundleOut]);
  assert.equal(bundleVerify.status, 0, bundleVerify.stderr);
  assert.equal(bundleVerify.data.ok, true);
  const scriptVerify = spawnSync(process.execPath, ['eval/export-bundle.mjs', '--verify', bundleOut, '--json'], { cwd: REPO, encoding: 'utf8' });
  assert.equal(scriptVerify.status, 0, scriptVerify.stderr);
  assert.equal(JSON.parse(scriptVerify.stdout).ok, true);

  const keys = runCli(['packs', 'keygen', '--out', path.join(root, 'keys')]);
  assert.equal(keys.status, 0, keys.stderr);
  assert.equal(fss.existsSync(path.join(root, 'keys.public.pem')), true);
  assert.equal(fss.existsSync(path.join(root, 'keys.private.pem')), true);

  const remove = runCli(['packs', 'remove', 'cli-pack', '--root', root]);
  assert.equal(remove.status, 0, remove.stderr);
  assert.equal(remove.data.ok, true);
  const after = runCli(['packs', 'list', '--root', root]);
  assert.equal(after.data.count, 0);
});
