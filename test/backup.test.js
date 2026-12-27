import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

import {
  BACKUP_FORMAT, BACKUP_VERSION, createBackup, exportBackup, migrateBackupBundle,
  readBackup, readLegacyBackup, restoreBackup, writeBackup,
} from '../lib/backup.js';
import { verifyStore, readStoreManifest } from '../lib/store-v2.js';
import { seedStore, readStoreFile, storeDataPath, storeFileExists } from '../scripts/test-store-fixture.mjs';
import { listRuns } from '../lib/store.js';
import { listProfiles } from '../lib/profile.js';
import { attachRoutes, ROUTE_PREFIX } from '../lib/routes.js';
import { loadPreset } from '../lib/presets.js';
import { appendStateLineSync, initState, statePath, verifyState, writeStateJsonSync } from '../lib/state/core.js';

const BIN = path.join(import.meta.dirname, '..', 'bin', 'wings.js');

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function bundleFromFiles(version, files, includes = { config: true, runs: true, profiles: true, sensitive: false }) {
  const manifest = [];
  const encoded = {};
  for (const [rel, content] of Object.entries(files)) {
    const data = Buffer.from(content, 'utf8');
    manifest.push({ path: rel, bytes: data.length, sha256: sha256(data) });
    encoded[rel] = data.toString('base64');
  }
  return { format: BACKUP_FORMAT, version, createdAt: new Date().toISOString(), includes, manifest, files: encoded };
}

async function seedRoot(root) {
  await seedStore(root, {
    'wings.config.json': JSON.stringify({
      schemaVersion: 3, revision: 0, armed: true,
      policy: { preset: 'custom', apiKey: 'SECRET_API' },
      gate: { enforce: true, authorization: { file: 'custom-scope.txt', maxAgeDays: 30 } },
    }, null, 2),
    'arm.json': JSON.stringify({ armed: true, policy: { preset: 'custom', apiKey: 'SECRET_API' } }, null, 2),
    'gate.json': JSON.stringify({ enforce: false, authorization: { file: 'custom-scope.txt', maxAgeDays: 30 } }),
    'live.json': JSON.stringify({ hosts: ['api.example.test'] }),
    'audit.json': JSON.stringify({ enabled: true, maxBytes: 2048 }),
    'scope.txt': 'example.com\n',
    'custom-scope.txt': 'custom.example\n',
    'scope.local.txt': 'SECRET_SCOPE\n',
    'session.key': 'SECRET_SESSION_KEY\n',
    'prompts/index.json': JSON.stringify({ 'custom-prompt': { mode: 'replace', savedAt: '2026-01-01T00:00:00.000Z' } }, null, 2),
    'prompts/custom.md': '# custom prompt\n',
    'prompts/nested/extra.md': '# nested prompt\n',
    'runs-index.json': JSON.stringify({ version: 2, entries: { 'run-a': { schemaVersion: 2, goal: 'backup goal', bestScore: 4, finished: true } } }),
    'runs/run-a/meta.json': JSON.stringify({ goal: 'backup goal', schemaVersion: 2 }),
    'runs/run-a/best.json': JSON.stringify({ goal: 'backup goal', best: { score: 4 } }),
    'runs/run-a/report.md': '# report\n',
    'profiles-index.json': JSON.stringify({ version: 2, entries: { 'p-1': { schemaVersion: 2, finished: true } } }),
    'profiles/p-1.json': JSON.stringify({ id: 'p-1', schemaVersion: 2, model: 'm', space: { s: ['v'] } }),
    'jobs/job-a/job.json': JSON.stringify({ schema: 'wings-job/v2', schemaVersion: 2, id: 'job-a', state: 'done' }),
    'extensions/ext-a/manifest.json': JSON.stringify({ schema: 'wings-extension/v2', id: 'ext-a', version: '1.0.0', engines: { wings: '*' }, capabilities: [], entry: 'index.mjs' }),
    'extensions/ext-a/install.json': JSON.stringify({ schema: 'wings-extension-install/v3', id: 'ext-a', version: '1.0.0', configHash: 'abc' }),
    'packs/pack-a/1.0.0/wings-pack.json': JSON.stringify({ schema: 'wings-pack/v2', id: 'pack-a', version: '1.0.0' }),
    'audit/live-requests.jsonl': '{"event":"live"}\n',
    'audit/gate-audit.jsonl': '{"event":"gate"}\n',
    'audit/scopes/s1/audit.jsonl': '{"event":"scope"}\n',
    'wings-pack-lock.json': JSON.stringify({ schema: 'wings-pack-lock/v2', packs: { 'pack-a': { version: '1.0.0' } } }),
    'wings-policy-lock.json': JSON.stringify({ schema: 'wings-policy-lock/v1', hash: 'abc' }),
  });
  await fs.writeFile(path.join(root, 'live-requests.jsonl'), '{"secret":"legacy-root-log"}\n');
  await fs.writeFile(path.join(root, 'runs-index.json'), JSON.stringify({ version: 1, entries: {} }));
}

async function callRoute(routes, method, sub, body) {
  const buf = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const req = {
    method,
    url: `${ROUTE_PREFIX}${sub}`,
    headers: {},
    async *[Symbol.asyncIterator]() { if (buf) yield buf; },
    resume() {},
  };
  const state = { statusCode: 0, headers: {}, body: '' };
  const res = {
    set statusCode(value) { state.statusCode = value; },
    get statusCode() { return state.statusCode; },
    setHeader(key, value) { state.headers[String(key).toLowerCase()] = value; },
    end(chunk) { if (chunk !== undefined) state.body += String(chunk); },
  };
  await routes.handle(req, res);
  return { status: state.statusCode, wire: JSON.parse(state.body) };
}

test('backup v3 round-trips a full Store v2 generation without sensitive defaults', async (t) => {
  const source = await tmp('wings-backup-src-');
  const target = await tmp('wings-backup-dst-');
  t.after(async () => {
    await fs.rm(source, { recursive: true, force: true });
    await fs.rm(target, { recursive: true, force: true });
  });
  await seedRoot(source);
  const { bundle, warnings } = await createBackup({ root: source });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /session\.key.*--include-sensitive/);
  assert.equal(bundle.format, BACKUP_FORMAT);
  assert.equal(bundle.version, BACKUP_VERSION);
  assert.equal(BACKUP_VERSION, 3);
  assert.equal(bundle.includes.sensitive, false);
  assert.equal(bundle.includes.jobs, true);
  assert.equal(bundle.includes.extensions, true);
  assert.equal(bundle.includes.packs, true);
  assert.equal(bundle.includes.audit, true);
  assert.equal(bundle.includes.store, true);
  assert.equal(bundle.storeManifest.schema, 'wings-store/v2');
  assert.ok(Number.isInteger(bundle.storeManifest.generation));
  const paths = bundle.manifest.map((entry) => entry.path);
  for (const rel of [
    'wings.config.json', 'arm.json', 'gate.json', 'custom-scope.txt',
    'prompts/custom.md', 'prompts/nested/extra.md', 'prompts/index.json',
    'runs/run-a/best.json', 'runs/run-a/meta.json', 'profiles/p-1.json',
    'jobs/job-a/job.json', 'extensions/ext-a/manifest.json', 'extensions/ext-a/install.json',
    'packs/pack-a/1.0.0/wings-pack.json',
    'audit/live-requests.jsonl', 'audit/gate-audit.jsonl', 'audit/scopes/s1/audit.jsonl',
    'wings-pack-lock.json', 'wings-policy-lock.json', 'runs-index.json', 'profiles-index.json',
  ]) assert.ok(paths.includes(rel), rel);
  assert.equal(paths.includes('scope.local.txt'), false);
  assert.equal(paths.includes('session.key'), false);
  assert.equal(paths.includes('live-requests.jsonl'), false);
  assert.equal(bundle.manifest.find((entry) => entry.path === 'arm.json').redacted, true);
  assert.equal(bundle.manifest.find((entry) => entry.path === 'wings.config.json').redacted, true);
  const serialized = JSON.stringify(bundle);
  assert.doesNotMatch(serialized, /SECRET_API|SECRET_SCOPE|SECRET_SESSION_KEY/);
  const arm = JSON.parse(Buffer.from(bundle.files['arm.json'], 'base64').toString('utf8'));
  assert.equal(arm.policy.apiKey, undefined);
  assert.equal(arm.policy.preset, 'custom');

  const outDir = await tmp('wings-backup-file-');
  t.after(() => fs.rm(outDir, { recursive: true, force: true }));
  const out = path.join(outDir, 'backup.json');
  const written = await exportBackup({ root: source, out });
  assert.equal(written.file, out);
  assert.equal(written.version, 3);
  assert.ok(written.bytes > 0);
  const loaded = await readBackup(out);
  assert.equal(loaded.bundle.version, 3);
  assert.equal(loaded.entries.length, bundle.manifest.length);

  const restored = await restoreBackup({ root: target, file: out });
  assert.equal(restored.dryRun, false);
  assert.equal(restored.skipped.length, 0);
  assert.equal(restored.overwrite, false);
  assert.equal(restored.requiresOverwrite, false);
  assert.equal(restored.safetyBackup, null);
  assert.deepEqual(restored.restored, paths.slice().sort());
  assert.equal((await verifyStore(target)).ok, true);
  assert.equal(await readStoreFile(target, 'scope.txt'), 'example.com\n');
  assert.equal(await readStoreFile(target, 'prompts/nested/extra.md'), '# nested prompt\n');
  assert.equal(await readStoreFile(target, 'runs/run-a/report.md'), '# report\n');
  assert.equal(await readStoreFile(target, 'jobs/job-a/job.json', 'utf8').then((raw) => JSON.parse(raw).schema), 'wings-job/v2');
  assert.equal(await readStoreFile(target, 'extensions/ext-a/install.json', 'utf8').then((raw) => JSON.parse(raw).schema), 'wings-extension-install/v3');
  assert.equal(await readStoreFile(target, 'packs/pack-a/1.0.0/wings-pack.json', 'utf8').then((raw) => JSON.parse(raw).schema), 'wings-pack/v2');
  assert.equal(await readStoreFile(target, 'audit/live-requests.jsonl'), '{"event":"live"}\n');
  assert.equal(await readStoreFile(target, 'audit/scopes/s1/audit.jsonl'), '{"event":"scope"}\n');
  assert.equal(JSON.parse(await fs.readFile(path.join(target, 'wings.config.json'), 'utf8')).policy.apiKey, undefined);
  assert.equal(await fs.stat(path.join(target, 'scope.local.txt')).then(() => true, () => false), false);
  assert.equal(await fs.stat(path.join(target, 'session.key')).then(() => true, () => false), false);
  assert.deepEqual((await listRuns(target, 10)).map((row) => row.id), ['run-a']);
  assert.deepEqual((await listProfiles(target, { limit: 10 })).map((row) => row.id), ['p-1']);
});

test('backup v3 preserves gate authorization and normalizes absolute scope paths', async (t) => {
  const source = await tmp('wings-backup-auth-');
  const target = await tmp('wings-backup-auth-dst-');
  t.after(async () => {
    await fs.rm(source, { recursive: true, force: true });
    await fs.rm(target, { recursive: true, force: true });
  });
  const authorization = { file: 'custom-scope.txt', maxAgeDays: 30 };
  const absolute = path.join(source, 'sub', 'scope.txt');
  await seedStore(source, {
    'gate.json': JSON.stringify({ enforce: true, authorization }),
    'wings.config.json': JSON.stringify({ schemaVersion: 3, gate: { authorization: { file: absolute } } }),
    'sub/scope.txt': 'lab.example\n',
    'custom-scope.txt': 'custom.example\n',
  });
  const { bundle, warnings } = await createBackup({ root: source });
  assert.deepEqual(warnings, []);
  const gate = JSON.parse(Buffer.from(bundle.files['gate.json'], 'base64').toString('utf8'));
  assert.deepEqual(gate.authorization, authorization);
  assert.equal(bundle.manifest.find((entry) => entry.path === 'gate.json').redacted, undefined);
  const wings = JSON.parse(Buffer.from(bundle.files['wings.config.json'], 'base64').toString('utf8'));
  assert.equal(wings.gate.authorization.file, 'sub/scope.txt');
  assert.ok(bundle.manifest.some((entry) => entry.path === 'custom-scope.txt'));
  assert.ok(bundle.manifest.some((entry) => entry.path === 'sub/scope.txt'));
  await restoreBackup({ root: target, bundle });
  assert.equal(await fs.readFile(path.join(target, 'custom-scope.txt'), 'utf8'), 'custom.example\n');
  assert.equal(await fs.readFile(path.join(target, 'sub', 'scope.txt'), 'utf8'), 'lab.example\n');
  assert.equal(JSON.parse(await fs.readFile(path.join(target, 'wings.config.json'), 'utf8')).gate.authorization.file, 'sub/scope.txt');
});

test('backup v3 redacts credential-shaped authorization objects and suffixed keys', async (t) => {
  const source = await tmp('wings-backup-redact-');
  t.after(() => fs.rm(source, { recursive: true, force: true }));
  await seedStore(source, {
    'gate.json': JSON.stringify({ authorization: { file: 'scope.txt', maxAgeDays: 365 } }),
    'arm.json': JSON.stringify({
      policy: {
        authorization: { header: 'Bearer SECRET_HEADER' },
        openai_api_key: 'SECRET_OAI',
        access_token: 'SECRET_AT',
        client_secret: 'SECRET_CS',
        maxTokens: 100,
      },
    }),
  });
  const { bundle } = await createBackup({ root: source });
  assert.doesNotMatch(JSON.stringify(bundle), /SECRET_HEADER|SECRET_OAI|SECRET_AT|SECRET_CS/);
  const arm = JSON.parse(Buffer.from(bundle.files['arm.json'], 'base64').toString('utf8'));
  assert.deepEqual(arm.policy, { maxTokens: 100 });
  const gate = JSON.parse(Buffer.from(bundle.files['gate.json'], 'base64').toString('utf8'));
  assert.deepEqual(gate.authorization, { file: 'scope.txt', maxAgeDays: 365 });
  assert.equal(bundle.manifest.find((entry) => entry.path === 'arm.json').redacted, true);
});

test('backup v3 preserves user preset modes from prompts/index.json', async (t) => {
  const source = await tmp('wings-backup-preset-src-');
  const target = await tmp('wings-backup-preset-dst-');
  t.after(async () => {
    await fs.rm(source, { recursive: true, force: true });
    await fs.rm(target, { recursive: true, force: true });
  });
  await seedStore(source, {
    'prompts/index.json': JSON.stringify({ 'mode-test': { mode: 'replace', savedAt: '2026-01-01T00:00:00.000Z' } }),
    'prompts/mode-test.md': 'BODY',
  });
  const { bundle } = await createBackup({ root: source });
  assert.ok(bundle.manifest.some((entry) => entry.path === 'prompts/index.json'));
  await restoreBackup({ root: target, bundle });
  assert.equal(loadPreset('mode-test', { root: target }).mode, 'replace');
  assert.equal(loadPreset('mode-test', { root: target }).text, 'BODY');
});

test('sensitive opt-in includes scope.local.txt, session.key, and JSON credentials', async (t) => {
  const root = await tmp('wings-backup-sensitive-');
  const target = await tmp('wings-backup-sensitive-dst-');
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(target, { recursive: true, force: true });
  });
  await seedRoot(root);
  const { bundle, warnings } = await createBackup({ root, includeSensitive: true, includeRuns: false, includeProfiles: false });
  assert.deepEqual(warnings, []);
  assert.equal(bundle.includes.sensitive, true);
  assert.equal(bundle.includes.runs, false);
  assert.equal(bundle.includes.profiles, false);
  const paths = bundle.manifest.map((entry) => entry.path);
  assert.ok(paths.includes('scope.local.txt'));
  assert.ok(paths.includes('session.key'));
  assert.equal(paths.includes('session.key'), true);
  assert.equal(paths.some((rel) => rel.startsWith('runs/') || rel === 'runs-index.json'), false);
  assert.equal(paths.some((rel) => rel.startsWith('profiles/') || rel === 'profiles-index.json'), false);
  assert.equal(JSON.parse(Buffer.from(bundle.files['arm.json'], 'base64').toString('utf8')).policy.apiKey, 'SECRET_API');
  assert.equal(Buffer.from(bundle.files['scope.local.txt'], 'base64').toString('utf8'), 'SECRET_SCOPE\n');
  assert.equal(Buffer.from(bundle.files['session.key'], 'base64').toString('utf8'), 'SECRET_SESSION_KEY\n');
  await restoreBackup({ root: target, bundle, includeSensitive: true });
  assert.equal(await readStoreFile(target, 'scope.local.txt'), 'SECRET_SCOPE\n');
  assert.equal(await readStoreFile(target, 'session.key'), 'SECRET_SESSION_KEY\n');
  assert.equal(await fs.stat(path.join(target, 'session.key')).then(() => true, () => false), true);
  assert.equal(await storeFileExists(target, 'runs/run-a/best.json'), false);
  assert.equal((await verifyStore(target)).ok, true);
});

test('restore v3 requires overwrite for existing data, previews dry-run, and replaces the whole generation', async (t) => {
  const source = await tmp('wings-backup-src2-');
  const target = await tmp('wings-backup-dst2-');
  const safetyDir = await tmp('wings-backup-safety-');
  t.after(async () => {
    for (const dir of [source, target, safetyDir]) await fs.rm(dir, { recursive: true, force: true });
  });
  await seedStore(source, { 'arm.json': JSON.stringify({ armed: true }), 'scope.txt': 'source.scope\n' });
  await seedStore(target, {
    'arm.json': JSON.stringify({ armed: false }),
    'runs/old-run/best.json': JSON.stringify({ best: { score: 1 } }),
    'runs-index.json': JSON.stringify({ version: 2, entries: { 'old-run': { schemaVersion: 2, finished: true } } }),
  });
  const { bundle } = await createBackup({ root: source });
  const beforeManifest = await readStoreManifest(target);
  await assert.rejects(() => restoreBackup({ root: target, bundle }), (error) => error.code === 'RESTORE_REQUIRES_OVERWRITE' && /existing data|overwrite/i.test(error.message));
  assert.equal(JSON.parse(await fs.readFile(path.join(target, 'arm.json'), 'utf8')).armed, false);
  assert.equal((await readStoreManifest(target)).generationId, beforeManifest.generationId);
  assert.equal((await verifyStore(target)).ok, true);

  const dryProtected = await restoreBackup({ root: target, bundle, dryRun: true });
  assert.equal(dryProtected.dryRun, true);
  assert.equal(dryProtected.requiresOverwrite, true);
  assert.equal(dryProtected.wouldReplace, true);
  assert.deepEqual(dryProtected.restored, ['arm.json', 'scope.txt']);
  assert.equal(dryProtected.plan.every((item) => item.action === 'restore'), true);
  assert.equal(dryProtected.safetyBackup, null);
  assert.equal((await readStoreManifest(target)).generationId, beforeManifest.generationId);
  assert.equal(JSON.parse(await fs.readFile(path.join(target, 'arm.json'), 'utf8')).armed, false);

  const dryOverwrite = await restoreBackup({ root: target, bundle, overwrite: true, dryRun: true });
  assert.equal(dryOverwrite.dryRun, true);
  assert.equal(dryOverwrite.requiresOverwrite, false);
  assert.deepEqual(dryOverwrite.restored, ['arm.json', 'scope.txt']);
  assert.equal((await readStoreManifest(target)).generationId, beforeManifest.generationId);
  assert.equal(await fs.stat(path.join(safetyDir, 'before-restore.json')).then(() => true, () => false), false);

  const safetyFile = path.join(safetyDir, 'before-restore.json');
  const overwritten = await restoreBackup({ root: target, bundle, overwrite: true, backupFile: safetyFile });
  assert.equal(overwritten.overwrite, true);
  assert.equal(overwritten.restored.includes('arm.json'), true);
  assert.equal(overwritten.safetyBackup, safetyFile);
  assert.equal(JSON.parse(await fs.readFile(path.join(target, 'arm.json'), 'utf8')).armed, true);
  assert.equal(await fs.readFile(path.join(target, 'scope.txt'), 'utf8'), 'source.scope\n');
  assert.equal(await storeFileExists(target, 'runs/old-run/best.json'), false);
  assert.equal(await storeFileExists(target, 'runs-index.json'), false);
  assert.ok((await readStoreManifest(target)).generationId !== beforeManifest.generationId);
  assert.equal((await verifyStore(target)).ok, true);
  const safety = await readBackup(safetyFile);
  assert.equal(safety.bundle.version, 3);
  const safetyArm = safety.entries.find((entry) => entry.path === 'arm.json');
  assert.equal(JSON.parse(safetyArm.data.toString('utf8')).armed, false);
  assert.ok(safety.entries.some((entry) => entry.path === 'runs/old-run/best.json'));
});

test('restore v3 rejects tampered, unsafe, and unsupported bundles without touching the target', async (t) => {
  const source = await tmp('wings-backup-tamper-');
  const target = await tmp('wings-backup-tamper-dst-');
  t.after(async () => {
    await fs.rm(source, { recursive: true, force: true });
    await fs.rm(target, { recursive: true, force: true });
  });
  await seedStore(source, { 'scope.txt': 'safe\n' });
  const { bundle } = await createBackup({ root: source });

  const tampered = structuredClone(bundle);
  tampered.files['scope.txt'] = Buffer.from('evil\n').toString('base64');
  await assert.rejects(() => restoreBackup({ root: target, bundle: tampered }), /byte count|checksum/);

  const traversal = structuredClone(bundle);
  traversal.manifest.push({ path: '../outside.txt', bytes: 1, sha256: 'x' });
  traversal.files['../outside.txt'] = Buffer.from('x').toString('base64');
  await assert.rejects(() => restoreBackup({ root: target, bundle: traversal }), /not allowed|unsafe/);

  await assert.rejects(() => restoreBackup({ root: target, bundle: { ...bundle, format: 'other' } }), /format/);
  await assert.rejects(() => restoreBackup({ root: target, bundle: { ...bundle, version: 99 } }), /unsupported backup version/);

  const extra = structuredClone(bundle);
  extra.files['extra.txt'] = Buffer.from('x').toString('base64');
  await assert.rejects(() => restoreBackup({ root: target, bundle: extra }), /manifest/);

  const sensitive = structuredClone(bundle);
  const secret = Buffer.from('secret\n', 'utf8');
  sensitive.manifest.push({ path: 'scope.local.txt', bytes: secret.length, sha256: sha256(secret) });
  sensitive.files['scope.local.txt'] = secret.toString('base64');
  await assert.rejects(() => restoreBackup({ root: target, bundle: sensitive }), /sensitive/);

  const badStoreManifest = { ...structuredClone(bundle), storeManifest: { schema: 'not-store' } };
  await assert.rejects(() => restoreBackup({ root: target, bundle: badStoreManifest }), /store manifest/);

  const duplicate = structuredClone(bundle);
  duplicate.manifest.push({ ...duplicate.manifest[0] });
  await assert.rejects(() => restoreBackup({ root: target, bundle: duplicate }), /duplicate paths/);

  assert.equal(await fs.stat(path.join(target, 'store')).then(() => true, () => false), false);
});

test('v1/v2 backup bundles are rejected at runtime and converted offline to v3', async (t) => {
  const files = {
    'gate.json': JSON.stringify({ enforce: true, authorization: { file: 'legacy-scope.txt' } }),
    'legacy-scope.txt': 'legacy.example\n',
    'scope.txt': 'example.com\n',
    'wings.config.json': JSON.stringify({ schemaVersion: 3, revision: 0, policyPack: { file: 'packs/custom.json' } }),
    'policy-pack.json': JSON.stringify({ id: 'root-pack', version: 2 }),
    'packs/custom.json': JSON.stringify({ id: 'custom-pack', version: 2, scope: { authorization: { file: 'pack-scope.txt' } } }),
    'pack-scope.txt': 'pack.example\n',
    'prompts/custom.md': '# prompt\n',
    'runs/run-a/best.json': JSON.stringify({ best: { score: 4 } }),
    'profiles/p-1.json': JSON.stringify({ id: 'p-1', space: { s: ['v'] } }),
  };
  const v2 = bundleFromFiles(2, files);
  const dir = await tmp('wings-backup-legacy-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const legacyFile = path.join(dir, 'legacy-v2.json');
  await writeBackup(legacyFile, v2);
  await assert.rejects(() => readBackup(legacyFile), /not restorable at runtime|migrateBackupBundle/);
  const target = path.join(dir, 'target');
  await assert.rejects(() => restoreBackup({ root: target, file: legacyFile }), /not restorable at runtime|migrateBackupBundle/);
  await assert.rejects(() => readBackup(legacyFile, { includeSensitive: true }).then(() => readBackup(legacyFile)), /not restorable at runtime/);
  const legacy = await readLegacyBackup(legacyFile);
  assert.equal(legacy.bundle.version, 2);
  assert.equal(legacy.entries.length, Object.keys(files).length);
  const converted = await migrateBackupBundle(legacyFile);
  assert.equal(converted.bundle.version, 3);
  assert.equal(converted.bundle.format, BACKUP_FORMAT);
  assert.equal(converted.bundle.migratedFrom.version, 2);
  assert.equal(converted.bundle.includes.packs, true);
  assert.equal(converted.bundle.includes.store, false);
  const v3File = path.join(dir, 'v3.json');
  const written = await migrateBackupBundle(legacyFile, { out: v3File });
  assert.equal(written.file, v3File);
  const loaded = await readBackup(v3File);
  assert.equal(loaded.bundle.version, 3);
  const restored = await restoreBackup({ root: target, file: v3File });
  assert.equal(restored.skipped.length, 0);
  assert.equal((await verifyStore(target)).ok, true);
  assert.equal(await readStoreFile(target, 'pack-scope.txt'), 'pack.example\n');
  assert.equal(await readStoreFile(target, 'packs/custom.json', 'utf8').then((raw) => JSON.parse(raw).id), 'custom-pack');
  assert.equal(await readStoreFile(target, 'runs/run-a/best.json', 'utf8').then((raw) => JSON.parse(raw).best.score), 4);
  await assert.rejects(() => migrateBackupBundle(converted.bundle), /already version 3/);

  const v1 = bundleFromFiles(1, {
    'arm.json': JSON.stringify({ armed: true }),
    'gate.json': files['gate.json'],
    'legacy-scope.txt': files['legacy-scope.txt'],
  });
  const convertedV1 = await migrateBackupBundle(v1);
  assert.equal(convertedV1.bundle.version, 3);
  assert.equal(convertedV1.bundle.migratedFrom.version, 1);
  assert.equal(convertedV1.bundle.manifest.some((entry) => entry.path === 'legacy-scope.txt'), true);

  const sensitiveV2 = bundleFromFiles(2, {
    'scope.local.txt': 'SECRET_LOCAL\n',
    'session.key': 'SECRET_SESSION_KEY\n',
  }, { config: true, runs: false, profiles: false, sensitive: true });
  await assert.rejects(() => migrateBackupBundle(sensitiveV2), /sensitive/);
  const convertedSensitive = await migrateBackupBundle(sensitiveV2, { includeSensitive: true });
  assert.equal(convertedSensitive.bundle.includes.sensitive, true);
  const sensitiveTarget = path.join(dir, 'sensitive-target');
  await restoreBackup({ root: sensitiveTarget, bundle: convertedSensitive.bundle, includeSensitive: true });
  assert.equal(await readStoreFile(sensitiveTarget, 'scope.local.txt'), 'SECRET_LOCAL\n');
  assert.equal(await readStoreFile(sensitiveTarget, 'session.key'), 'SECRET_SESSION_KEY\n');
});

test('malformed root config JSON is skipped with a warning when redaction is on', async (t) => {
  const root = await tmp('wings-backup-malformed-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedStore(root, { 'arm.json': '{broken', 'gate.json': JSON.stringify({ enforce: true }) });
  const { bundle, warnings } = await createBackup({ root });
  assert.ok(warnings.some((warning) => warning.includes('arm.json')));
  assert.deepEqual(bundle.manifest.map((entry) => entry.path), ['gate.json']);
  const sensitive = await createBackup({ root, includeSensitive: true });
  assert.equal(sensitive.bundle.manifest.some((entry) => entry.path === 'arm.json'), true);
  const malformed = path.join(root, 'bundle.json');
  await fs.writeFile(malformed, '{broken', 'utf8');
  await assert.rejects(() => readBackup(malformed));
  await writeBackup(malformed, bundle);
  assert.equal((await readBackup(malformed)).entries.length, 1);
});

test('backup CLI and API reject legacy format versions with migration guidance', async (t) => {
  const source = await tmp('wings-backup-cli-src-');
  const dir = await tmp('wings-backup-cli-files-');
  t.after(async () => {
    await fs.rm(source, { recursive: true, force: true });
    await fs.rm(dir, { recursive: true, force: true });
  });
  await seedStore(source, { 'scope.txt': 'example.com\n' });
  await assert.rejects(() => createBackup({ root: source, formatVersion: 1 }), /formatVersion.*migrateBackupBundle/i);
  await assert.rejects(() => createBackup({ root: source, formatVersion: 2 }), /formatVersion.*migrateBackupBundle/i);
  await assert.rejects(() => exportBackup({ root: source, out: path.join(dir, 'b.json'), formatVersion: '1' }), /formatVersion/);
  const { bundle } = await createBackup({ root: source });
  await assert.rejects(() => restoreBackup({ root: path.join(dir, 'target'), bundle, formatVersion: 1 }), /format version 1.*migrateBackupBundle/);
  for (const version of ['1', '2']) {
    const backup = spawnSync(process.execPath, [BIN, 'backup', '--root', source, '--out', path.join(dir, `v${version}.json`), '--format-version', version], {
      cwd: path.dirname(BIN), encoding: 'utf8',
    });
    assert.equal(backup.status, 2);
    assert.match(backup.stderr, /format-version.*migrateBackupBundle/i);
    const restore = spawnSync(process.execPath, [BIN, 'restore', '--root', path.join(dir, 'target'), '--file', path.join(dir, `v${version}.json`), '--format-version', version], {
      cwd: path.dirname(BIN), encoding: 'utf8',
    });
    assert.equal(restore.status, 2);
    assert.match(restore.stderr, /format-version.*migrateBackupBundle/i);
  }
});

test('panel API exports and restores a v3 backup', async (t) => {
  const source = await tmp('wings-backup-api-src-');
  const target = await tmp('wings-backup-api-dst-');
  t.after(async () => {
    await fs.rm(source, { recursive: true, force: true });
    await fs.rm(target, { recursive: true, force: true });
  });
  await seedStore(source, {
    'arm.json': JSON.stringify({ armed: true, policy: { apiKey: 'SECRET' } }),
    'scope.local.txt': 'SECRET_LOCAL\n',
    'runs/run-a/best.json': JSON.stringify({ goal: 'run-a goal', best: { score: 4 } }),
  });
  const sourceRoutes = attachRoutes({ get: () => null }, {
    base: { mode: 'offline', audit: false },
    resolveRoot: () => source,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
  const exported = await callRoute(sourceRoutes, 'GET', '/backup?runs=true&profiles=false');
  assert.equal(exported.wire.ok, true);
  assert.equal(exported.wire.value.bundle.format, BACKUP_FORMAT);
  assert.equal(exported.wire.value.bundle.version, 3);
  assert.equal(exported.wire.value.bundle.manifest.some((entry) => entry.path === 'scope.local.txt'), false);
  assert.equal(exported.wire.value.bundle.includes.runs, true);
  assert.equal(exported.wire.value.bundle.includes.profiles, false);
  const targetRoutes = attachRoutes({ get: () => null }, {
    base: { mode: 'offline', audit: false },
    resolveRoot: () => target,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
  const restored = await callRoute(targetRoutes, 'POST', '/restore', { bundle: exported.wire.value.bundle });
  assert.equal(restored.wire.ok, true);
  assert.equal(restored.wire.value.skipped.length, 0);
  assert.ok(restored.wire.value.restored.includes('runs/run-a/best.json'));
  const bad = await callRoute(targetRoutes, 'POST', '/restore', {});
  assert.equal(bad.status, 400);
  assert.equal(bad.wire.ok, false);
});

test('backup v3 snapshots durable state and restore replaces the state directory', async (t) => {
  const source = await tmp('wings-backup-state-src-');
  const target = await tmp('wings-backup-state-dst-');
  const safetyDir = await tmp('wings-backup-state-safety-');
  t.after(async () => {
    for (const dir of [source, target, safetyDir]) await fs.rm(dir, { recursive: true, force: true });
  });
  await seedStore(source, { 'scope.txt': 'source.scope\n' });
  await initState(source);
  await writeStateJsonSync(source, 'events/default.snapshot.json', { schema: 'wings-event/v2', seq: 2, cursor: 2 });
  await appendStateLineSync(source, 'events/default.events.jsonl', { schema: 'wings-event/v2', seq: 1 });
  await appendStateLineSync(source, 'events/default.events.jsonl', { schema: 'wings-event/v2', seq: 2 });
  await writeStateJsonSync(source, 'limits/default.json', { schema: 'wings-limits/v2', instance: 'default' });
  await writeStateJsonSync(source, 'instances/inst-a.json', { schema: 'wings-instance/v2', id: 'inst-a', active: true });
  await fs.writeFile(statePath(source, 'locks/stale.lock'), 'lock', 'utf8');
  await writeStateJsonSync(source, 'scratch.tmp', 'temp');

  const { bundle } = await createBackup({ root: source });
  assert.equal(bundle.includes.state, true);
  const paths = bundle.manifest.map((entry) => entry.path);
  for (const rel of [
    'state/manifest.json', 'state/events/default.events.jsonl', 'state/events/default.snapshot.json',
    'state/limits/default.json', 'state/instances/inst-a.json',
  ]) assert.ok(paths.includes(rel), rel);
  assert.equal(paths.some((rel) => rel.startsWith('state/locks/')), false);
  assert.equal(paths.includes('state/scratch.tmp'), false);

  await seedStore(target, { 'scope.txt': 'old.scope\n' });
  await initState(target);
  await writeStateJsonSync(target, 'limits/old.json', { schema: 'wings-limits/v2', instance: 'old' });
  const dry = await restoreBackup({ root: target, bundle, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.requiresOverwrite, true);
  assert.ok(dry.restored.includes('state/manifest.json'));
  assert.ok(dry.plan.some((item) => item.path === 'state/events/default.events.jsonl' && item.action === 'restore'));
  assert.equal(await fs.stat(statePath(target, 'limits/old.json')).then(() => true, () => false), true);
  await assert.rejects(() => restoreBackup({ root: target, bundle }), (error) => error.code === 'RESTORE_REQUIRES_OVERWRITE');

  const safetyFile = path.join(safetyDir, 'before-state-restore.json');
  const restored = await restoreBackup({ root: target, bundle, overwrite: true, backupFile: safetyFile });
  assert.equal(restored.safetyBackup, safetyFile);
  assert.equal(restored.skipped.length, 0);
  assert.equal((await verifyStore(target)).ok, true);
  const state = verifyState(target);
  assert.equal(state.ok, true, JSON.stringify(state.problems));
  const manifest = JSON.parse(await fs.readFile(statePath(target, 'manifest.json'), 'utf8'));
  assert.equal(manifest.schema, 'wings-state/v2');
  assert.equal((await fs.readFile(statePath(target, 'events/default.events.jsonl'), 'utf8')).trim().split('\n').length, 2);
  assert.equal(JSON.parse(await fs.readFile(statePath(target, 'events/default.snapshot.json'), 'utf8')).cursor, 2);
  assert.equal(JSON.parse(await fs.readFile(statePath(target, 'limits/default.json'), 'utf8')).instance, 'default');
  assert.equal(JSON.parse(await fs.readFile(statePath(target, 'instances/inst-a.json'), 'utf8')).id, 'inst-a');
  assert.equal(await fs.stat(statePath(target, 'limits/old.json')).then(() => true, () => false), false);
  assert.equal(await fs.stat(statePath(target, 'locks/stale.lock')).then(() => true, () => false), false);
  assert.equal(await fs.stat(statePath(target, 'scratch.tmp')).then(() => true, () => false), false);
  const safety = await readBackup(safetyFile);
  assert.equal(safety.bundle.includes.state, true);
  assert.ok(safety.entries.some((entry) => entry.path === 'state/limits/old.json'));

  const beforeManifest = await readStoreManifest(target);
  const beforeState = await fs.readFile(statePath(target, 'events/default.events.jsonl'), 'utf8');
  const tampered = structuredClone(bundle);
  const tamperedData = Buffer.from('{"schema":"wings-state/v2","version":2,"evil":true}\n');
  tampered.files['state/manifest.json'] = tamperedData.toString('base64');
  await assert.rejects(() => restoreBackup({ root: target, bundle: tampered, overwrite: true }), /byte count|checksum/);
  assert.equal((await readStoreManifest(target)).generationId, beforeManifest.generationId);
  assert.equal(await fs.readFile(statePath(target, 'events/default.events.jsonl'), 'utf8'), beforeState);

  const badSchema = structuredClone(bundle);
  const badManifest = Buffer.from(`${JSON.stringify({ schema: 'wings-state/v1', version: 1 })}\n`);
  badSchema.files['state/manifest.json'] = badManifest.toString('base64');
  badSchema.manifest.find((entry) => entry.path === 'state/manifest.json').bytes = badManifest.length;
  badSchema.manifest.find((entry) => entry.path === 'state/manifest.json').sha256 = sha256(badManifest);
  await assert.rejects(() => restoreBackup({ root: target, bundle: badSchema, overwrite: true }), /state manifest/);
  assert.equal((await readStoreManifest(target)).generationId, beforeManifest.generationId);
  assert.equal(await fs.readFile(statePath(target, 'events/default.events.jsonl'), 'utf8'), beforeState);
});

test('restore v3 removes stale durable state when the backup has no state dir', async (t) => {
  const source = await tmp('wings-backup-nostate-src-');
  const target = await tmp('wings-backup-nostate-dst-');
  t.after(async () => {
    await fs.rm(source, { recursive: true, force: true });
    await fs.rm(target, { recursive: true, force: true });
  });
  await seedStore(source, { 'scope.txt': 'source.scope\n' });
  await seedStore(target, { 'scope.txt': 'old.scope\n' });
  await initState(target);
  await writeStateJsonSync(target, 'limits/old.json', { schema: 'wings-limits/v2', instance: 'old' });
  const { bundle } = await createBackup({ root: source });
  assert.equal(bundle.includes.state, false);
  assert.equal(bundle.manifest.some((entry) => entry.path.startsWith('state/')), false);
  const dry = await restoreBackup({ root: target, bundle, dryRun: true });
  assert.equal(dry.requiresOverwrite, true);
  await restoreBackup({ root: target, bundle, overwrite: true });
  assert.equal(await fs.stat(path.join(target, 'store', 'v2', 'state')).then(() => true, () => false), false);
  assert.equal((await verifyStore(target)).ok, true);
});
