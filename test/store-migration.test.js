import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import { migrateRoot, migrateStoreV2 } from '../lib/migrate.js';
import { verifyStore, readStoreManifest } from '../lib/store-v2.js';
import { readStoreFile, storeDataPath, seedStore } from '../scripts/test-store-fixture.mjs';
import { createBackup, migrateBackupBundle, readBackup, restoreBackup, writeBackup, BACKUP_FORMAT } from '../lib/backup.js';
import { RUN_SCHEMA_VERSION, RUN_CHECKPOINT_SCHEMA } from '../lib/store.js';
import { PROFILE_SCHEMA_VERSION } from '../lib/profile.js';
import { INDEX_VERSION } from '../lib/index-file.js';
import { JOB_SCHEMA, JOB_SCHEMA_VERSION } from '../lib/jobs.js';
import { EXTENSION_INSTALL_SCHEMA } from '../lib/extension-lifecycle.js';
import { PACK_SCHEMA, PACK_INSTALL_SCHEMA, PACK_LOCK_SCHEMA } from '../lib/packs.js';
import { appendStateLineSync, readStateJsonSync, statePath, writeStateJsonSync } from '../lib/state/core.js';
import { writeInstancePresence } from '../lib/state/instances.js';

const BIN = path.join(import.meta.dirname, '..', 'bin', 'wings.js');
const REPO = path.dirname(path.dirname(BIN));

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

const OLD_HASH = 'a'.repeat(64);

const PACK_V1_MANIFEST = {
  schema: 'wings-pack/v1', id: 'pack-a', version: '1.0.0', name: 'Pack A',
  engines: { node: '>=20', wings: '>=1.4.0 <3.0.0' },
  files: {}, extensions: [], policyPacks: [], corpora: [], evalFixtures: [],
};

async function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, ...rel.split('/'));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
}

async function seedLegacyRoot(root) {
  await writeFiles(root, {
    'arm.json': JSON.stringify({ armed: true, policy: { preset: 'creative' } }),
    'gate.json': JSON.stringify({ enforce: false }),
    'scope.txt': 'example.com\n',
    'prompts/custom.md': '# legacy prompt\n',
    'runs/run-a/meta.json': JSON.stringify({ goal: 'legacy goal', schemaVersion: RUN_SCHEMA_VERSION - 1 }),
    'runs/run-a/checkpoint.json': JSON.stringify({ schema: 'wings-run-checkpoint/v1', generation: 1 }),
    'runs/run-a/best.json': JSON.stringify({ goal: 'legacy goal', best: { score: 4 } }),
    'runs-index.json': JSON.stringify({ version: 1, entries: { 'run-a': { schemaVersion: 1, goal: 'legacy goal', bestScore: 4, finished: true } } }),
    'profiles/p-1.json': JSON.stringify({ id: 'p-1', model: 'm', space: { s: ['v'] } }),
    'profiles-index.json': JSON.stringify({ version: 1, entries: { 'p-1': { schemaVersion: 1, finished: true } } }),
    'jobs/job-a/job.json': JSON.stringify({ schema: 'wings-job/v1', schemaVersion: 1, id: 'job-a', status: 'done' }),
    'extensions/ext-a/manifest.json': JSON.stringify({
      schema: 'wings-extension/v2', id: 'ext-a', version: '1.0.0',
      engines: { wings: '>=1.9.0 <3.0.0' }, capabilities: [], entry: 'index.mjs',
    }),
    'extensions/ext-a/install.json': JSON.stringify({
      schema: 'wings-extension-install/v2', id: 'ext-a', version: '1.0.0',
      configHash: 'abc', entry: 'index.mjs',
    }),
    'packs/pack-a/1.0.0/wings-pack.json': JSON.stringify(PACK_V1_MANIFEST, null, 2),
    'packs/pack-a/1.0.0/pack-install.json': JSON.stringify({
      schema: 'wings-pack-install/v1', id: 'pack-a', version: '1.0.0',
      hash: OLD_HASH, manifestHash: OLD_HASH, files: {},
      components: { extensions: [], policyPacks: [], corpora: [], evalFixtures: [] }, extensions: [],
    }, null, 2),
    'wings-pack-lock.json': JSON.stringify({
      schema: 'wings-pack-lock/v1', lockedAt: '2025-01-01T00:00:00.000Z',
      packs: { 'pack-a': { id: 'pack-a', version: '1.0.0', hash: OLD_HASH, manifestHash: OLD_HASH, dir: 'packs/pack-a/1.0.0' } },
    }, null, 2),
    'live-requests.jsonl': '{"event":"live","seq":1}\n',
    'gate-audit.jsonl': '{"event":"gate","seq":1}\n',
    'scopes/s1/events.jsonl': '{"event":"scope"}\n',
  });
}

async function makeV3PackConfigRoot(root) {
  await writeFiles(root, {
    'wings.config.json': JSON.stringify({
      schemaVersion: 3, revision: 2, armed: true,
      packs: {
        schema: 'wings-pack-config/v1',
        items: [{
          id: 'pack-a', version: '1.0.0', hash: OLD_HASH, manifestHash: OLD_HASH,
          dir: 'packs/pack-a/1.0.0', enabled: true, pinned: true, extensions: [],
        }],
      },
    }, null, 2),
    'packs/pack-a/1.0.0/wings-pack.json': JSON.stringify(PACK_V1_MANIFEST, null, 2),
    'packs/pack-a/1.0.0/pack-install.json': JSON.stringify({
      schema: 'wings-pack-install/v1', id: 'pack-a', version: '1.0.0',
      hash: OLD_HASH, manifestHash: OLD_HASH, files: {},
      components: { extensions: [], policyPacks: [], corpora: [], evalFixtures: [] }, extensions: [],
    }, null, 2),
    'wings-pack-lock.json': JSON.stringify({
      schema: 'wings-pack-lock/v1', lockedAt: '2025-01-01T00:00:00.000Z',
      packs: { 'pack-a': { id: 'pack-a', version: '1.0.0', hash: OLD_HASH, manifestHash: OLD_HASH, dir: 'packs/pack-a/1.0.0' } },
    }, null, 2),
  });
}

function spawnCli(args, env = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: REPO, encoding: 'utf8', env: { ...process.env, ...env },
  });
}

test('migrateRoot --store dry-run previews legacy counts without writing', async (t) => {
  const root = await tmp('wings-migrate-dry-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedLegacyRoot(root);
  const preview = await migrateRoot({ root, env: {}, dryRun: true, store: true, to: 'v3' });
  assert.equal(preview.ok, true);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.already, false);
  assert.equal(preview.store.dryRun, true);
  assert.equal(preview.store.counts.runs, 3);
  assert.equal(preview.store.counts.profiles, 1);
  assert.equal(preview.store.counts.jobs, 1);
  assert.ok(preview.store.counts.extensions >= 2);
  assert.ok(preview.store.counts.packs >= 2);
  assert.ok(preview.store.counts.audit >= 1);
  assert.equal(await fs.stat(path.join(root, 'store')).then(() => true, () => false), false);
  assert.equal(await fs.stat(path.join(root, 'wings.config.json')).then(() => true, () => false), false);
  assert.equal(JSON.parse(await fs.readFile(path.join(root, 'runs', 'run-a', 'meta.json'), 'utf8')).schemaVersion, 1);
  const storePreview = await migrateStoreV2({ root, env: {}, dryRun: true });
  assert.equal(storePreview.ok, true);
  assert.equal(storePreview.dryRun, true);
  assert.equal(storePreview.already, false);
  assert.equal(storePreview.counts.runs, 3);
  assert.equal(await fs.stat(path.join(root, 'store')).then(() => true, () => false), false);
  const invalid = await migrateRoot({ root, env: {}, to: 'v2' });
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /only "v3" is supported/);
  assert.equal(await fs.stat(path.join(root, 'store')).then(() => true, () => false), false);
});

test('migrateRoot --store imports and upgrades legacy runs, profiles, jobs, extensions, packs, and audit', async (t) => {
  const root = await tmp('wings-migrate-full-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedLegacyRoot(root);
  const result = await migrateRoot({ root, env: {}, store: true, to: 'v3' });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.already, false);
  assert.equal(result.source, 'legacy');
  assert.equal(result.store.ok, true);
  assert.ok(result.backup && result.backup.endsWith('wings-pre-2.0.0-backup.json'));
  assert.equal(result.snapshot.configVersion, 3);

  const backup = await readBackup(result.backup);
  assert.equal(backup.bundle.version, 3);
  const backupPaths = backup.entries.map((entry) => entry.path);
  for (const rel of [
    'audit/live-requests.jsonl', 'audit/gate-audit.jsonl', 'audit/scopes/s1/events.jsonl',
    'jobs/job-a/job.json', 'extensions/ext-a/install.json',
    'packs/pack-a/1.0.0/wings-pack.json', 'runs/run-a/meta.json', 'profiles/p-1.json',
  ]) assert.ok(backupPaths.includes(rel), rel);
  const preRun = JSON.parse(backup.entries.find((entry) => entry.path === 'runs/run-a/meta.json').data.toString('utf8'));
  assert.equal(preRun.schemaVersion, RUN_SCHEMA_VERSION - 1);

  const verification = await verifyStore(root);
  assert.equal(verification.ok, true, verification.problems.join('; '));
  const meta = JSON.parse(await readStoreFile(root, 'runs/run-a/meta.json'));
  assert.equal(meta.schemaVersion, RUN_SCHEMA_VERSION);
  const checkpoint = JSON.parse(await readStoreFile(root, 'runs/run-a/checkpoint.json'));
  assert.equal(checkpoint.schema, RUN_CHECKPOINT_SCHEMA);
  const runIndex = JSON.parse(await readStoreFile(root, 'runs-index.json'));
  assert.equal(runIndex.version, INDEX_VERSION);
  assert.equal(runIndex.entries['run-a'].schemaVersion, RUN_SCHEMA_VERSION);
  const profile = JSON.parse(await readStoreFile(root, 'profiles/p-1.json'));
  assert.equal(profile.schemaVersion, PROFILE_SCHEMA_VERSION);
  const profileIndex = JSON.parse(await readStoreFile(root, 'profiles-index.json'));
  assert.equal(profileIndex.version, INDEX_VERSION);
  assert.equal(profileIndex.entries['p-1'].schemaVersion, PROFILE_SCHEMA_VERSION);
  const job = JSON.parse(await readStoreFile(root, 'jobs/job-a/job.json'));
  assert.equal(job.schema, JOB_SCHEMA);
  assert.equal(job.schemaVersion, JOB_SCHEMA_VERSION);
  const install = JSON.parse(await readStoreFile(root, 'extensions/ext-a/install.json'));
  assert.equal(install.schema, EXTENSION_INSTALL_SCHEMA);
  const pack = JSON.parse(await readStoreFile(root, 'packs/pack-a/1.0.0/wings-pack.json'));
  assert.equal(pack.schema, PACK_SCHEMA);
  const packMeta = JSON.parse(await readStoreFile(root, 'packs/pack-a/1.0.0/pack-install.json'));
  assert.equal(packMeta.schema, PACK_INSTALL_SCHEMA);
  assert.match(packMeta.hash, /^[0-9a-f]{64}$/);
  const lock = JSON.parse(await readStoreFile(root, 'wings-pack-lock.json'));
  assert.equal(lock.schema, PACK_LOCK_SCHEMA);
  assert.equal(lock.packs['pack-a'].hash, packMeta.hash);
  assert.equal(await readStoreFile(root, 'audit/live-requests.jsonl'), '{"event":"live","seq":1}\n');
  assert.equal(await readStoreFile(root, 'audit/gate-audit.jsonl'), '{"event":"gate","seq":1}\n');
  assert.equal(await readStoreFile(root, 'audit/scopes/s1/events.jsonl'), '{"event":"scope"}\n');
  assert.equal(JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8')).schemaVersion, 3);
  assert.equal(JSON.parse(await fs.readFile(path.join(root, 'runs', 'run-a', 'meta.json'), 'utf8')).schemaVersion, 1);

  const later = await createBackup({ root });
  const paths = later.bundle.manifest.map((entry) => entry.path);
  for (const rel of ['jobs/job-a/job.json', 'audit/live-requests.jsonl', 'extensions/ext-a/install.json', 'packs/pack-a/1.0.0/wings-pack.json']) {
    assert.ok(paths.includes(rel), rel);
  }
});

test('migrateRoot --store is idempotent and verify-store validates the generation', async (t) => {
  const root = await tmp('wings-migrate-idem-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedLegacyRoot(root);
  const first = await migrateRoot({ root, env: {}, store: true, to: 'v3' });
  assert.equal(first.ok, true, first.error);
  const manifest = await readStoreManifest(root);
  const second = await migrateRoot({ root, env: {}, store: true, to: 'v3' });
  assert.equal(second.ok, true, second.error);
  assert.equal(second.already, true);
  assert.equal(second.store.already, true);
  assert.equal(second.backup, undefined);
  assert.equal((await readStoreManifest(root)).generationId, manifest.generationId);
  assert.equal((await verifyStore(root)).ok, true);
  const wrapperAgain = await migrateStoreV2({ root, env: {} });
  assert.equal(wrapperAgain.ok, true);
  assert.equal(wrapperAgain.already, true);
  assert.equal((await readStoreManifest(root)).generationId, manifest.generationId);

  const verify = spawnCli(['verify-store', '--root', root]);
  assert.equal(verify.status, 0, verify.stderr);
  const verified = JSON.parse(verify.stdout);
  assert.equal(verified.ok, true);
  assert.equal(verified.generationId, manifest.generationId);
  assert.ok(verified.entries > 0);

  await fs.writeFile(storeDataPath(root, 'runs/run-a/meta.json'), '{"schemaVersion":2,"tampered":true}\n', 'utf8');
  const broken = spawnCli(['verify-store', '--root', root]);
  assert.equal(broken.status, 1);
  const report = JSON.parse(broken.stdout);
  assert.equal(report.ok, false);
  assert.ok(report.problems.some((problem) => /runs\/run-a\/meta\.json.*(mismatch|byte count)/.test(problem)), report.problems.join('; '));
  const envReport = spawnCli(['verify-store'], { WINGS_ROOT: root });
  assert.equal(envReport.status, 1);
  assert.equal(JSON.parse(envReport.stdout).ok, false);

  const emptyRoot = await tmp('wings-verify-empty-');
  t.after(() => fs.rm(emptyRoot, { recursive: true, force: true }));
  const missing = spawnCli(['verify-store', '--root', emptyRoot]);
  assert.equal(missing.status, 1);
  assert.match(JSON.parse(missing.stdout).problems.join('; '), /manifest is missing/);
});

test('CLI migrate --to v3 --store runs the full migration and verify-store succeeds', async (t) => {
  const root = await tmp('wings-migrate-cli-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedLegacyRoot(root);
  const migrated = spawnCli(['migrate', '--root', root, '--to', 'v3', '--store']);
  assert.equal(migrated.status, 0, migrated.stderr);
  const result = JSON.parse(migrated.stdout);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.store.ok, true);
  assert.equal(result.source, 'legacy');
  const verify = spawnCli(['verify-store', '--root', root]);
  assert.equal(verify.status, 0, verify.stderr);
  assert.equal(JSON.parse(verify.stdout).ok, true);
  const bad = spawnCli(['migrate', '--root', root, '--to', 'v2', '--store']);
  assert.equal(bad.status, 1);
  assert.match(JSON.parse(bad.stdout).error, /only "v3" is supported/);
});

test('migrateRoot --store upgrades packs v1 config/lock on an existing v3 root', async (t) => {
  const root = await tmp('wings-migrate-packs-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await makeV3PackConfigRoot(root);
  const result = await migrateRoot({ root, env: {}, store: true, to: 'v3' });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.source, 'v3');
  assert.ok(result.backup.endsWith('wings-pre-migration-backup.json'));
  const config = JSON.parse(await readStoreFile(root, 'wings.config.json'));
  assert.equal(config.packs.schema, 'wings-pack-config/v2');
  assert.equal(config.packs.items[0].hash !== OLD_HASH, true);
  const rootConfig = JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8'));
  assert.equal(rootConfig.packs.schema, 'wings-pack-config/v2');
  const pack = JSON.parse(await readStoreFile(root, 'packs/pack-a/1.0.0/wings-pack.json'));
  assert.equal(pack.schema, PACK_SCHEMA);
  const lock = JSON.parse(await readStoreFile(root, 'wings-pack-lock.json'));
  assert.equal(lock.schema, PACK_LOCK_SCHEMA);
  assert.equal((await verifyStore(root)).ok, true);
  const again = await migrateRoot({ root, env: {}, store: true, to: 'v3' });
  assert.equal(again.ok, true, again.error);
  assert.equal(again.already, true);
});

test('backup v3 includes migrated domains and restore replaces a generation atomically', async (t) => {
  const source = await tmp('wings-migrate-backup-src-');
  const target = await tmp('wings-migrate-backup-dst-');
  t.after(async () => {
    await fs.rm(source, { recursive: true, force: true });
    await fs.rm(target, { recursive: true, force: true });
  });
  await seedLegacyRoot(source);
  const migrated = await migrateRoot({ root: source, env: {}, store: true, to: 'v3' });
  assert.equal(migrated.ok, true, migrated.error);
  const { bundle } = await createBackup({ root: source });
  const paths = bundle.manifest.map((entry) => entry.path);
  for (const rel of ['jobs/job-a/job.json', 'audit/live-requests.jsonl', 'extensions/ext-a/install.json', 'packs/pack-a/1.0.0/wings-pack.json']) {
    assert.ok(paths.includes(rel), rel);
  }
  const dry = await restoreBackup({ root: target, bundle, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.requiresOverwrite, false);
  assert.equal(await fs.stat(path.join(target, 'store')).then(() => true, () => false), false);
  const restored = await restoreBackup({ root: target, bundle });
  assert.equal(restored.skipped.length, 0);
  assert.equal((await verifyStore(target)).ok, true);
  assert.equal(JSON.parse(await readStoreFile(target, 'jobs/job-a/job.json')).schema, JOB_SCHEMA);
  assert.equal(await readStoreFile(target, 'audit/live-requests.jsonl'), '{"event":"live","seq":1}\n');
  assert.equal(JSON.parse(await readStoreFile(target, 'packs/pack-a/1.0.0/wings-pack.json')).schema, PACK_SCHEMA);
  const targetManifest = await readStoreManifest(target);
  const tampered = structuredClone(bundle);
  tampered.files['runs/run-a/meta.json'] = Buffer.from('{"schemaVersion":2,"evil":true}\n', 'utf8').toString('base64');
  await assert.rejects(() => restoreBackup({ root: target, bundle: tampered, overwrite: true }), /byte count|checksum/);
  assert.equal((await readStoreManifest(target)).generationId, targetManifest.generationId);
  assert.equal((await verifyStore(target)).ok, true);
});

test('legacy v2 backup bundles convert offline to v3 and restore into Store v2', async (t) => {
  const dir = await tmp('wings-migrate-legacy-backup-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const files = {
    'gate.json': JSON.stringify({ enforce: true, authorization: { file: 'legacy-scope.txt' } }),
    'legacy-scope.txt': 'legacy.example\n',
    'scope.txt': 'example.com\n',
    'wings.config.json': JSON.stringify({ schemaVersion: 3, revision: 0 }),
    'runs/run-a/meta.json': JSON.stringify({ goal: 'legacy backup goal', schemaVersion: 2 }),
    'profiles/p-1.json': JSON.stringify({ id: 'p-1', schemaVersion: 2, space: { s: ['v'] } }),
  };
  const manifest = [];
  const encoded = {};
  for (const [rel, content] of Object.entries(files)) {
    const data = Buffer.from(content, 'utf8');
    manifest.push({ path: rel, bytes: data.length, sha256: sha256(data) });
    encoded[rel] = data.toString('base64');
  }
  const legacy = { format: BACKUP_FORMAT, version: 2, createdAt: new Date().toISOString(), includes: { config: true, runs: true, profiles: true, sensitive: false }, manifest, files: encoded };
  const legacyFile = path.join(dir, 'legacy-v2.json');
  await writeBackup(legacyFile, legacy);
  await assert.rejects(() => readBackup(legacyFile), /not restorable at runtime|migrateBackupBundle/);
  const converted = await migrateBackupBundle(legacyFile);
  assert.equal(converted.bundle.version, 3);
  assert.equal(converted.bundle.migratedFrom.version, 2);
  assert.equal(converted.bundle.includes.store, false);
  const v3File = path.join(dir, 'converted-v3.json');
  await writeBackup(v3File, converted.bundle);
  const target = path.join(dir, 'target');
  const restored = await restoreBackup({ root: target, file: v3File });
  assert.equal(restored.skipped.length, 0);
  assert.equal((await verifyStore(target)).ok, true);
  assert.equal(await readStoreFile(target, 'legacy-scope.txt'), 'legacy.example\n');
  assert.equal(JSON.parse(await readStoreFile(target, 'runs/run-a/meta.json')).goal, 'legacy backup goal');
});

test('migrateRoot --state imports legacy audit into the v2 ledger and initializes state manifest', async (t) => {
  const root = await tmp('wings-migrate-state-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedLegacyRoot(root);
  const fullPreview = await migrateRoot({ root, env: {}, dryRun: true, store: true, state: true, to: 'v3' });
  assert.equal(fullPreview.ok, true);
  assert.equal(fullPreview.dryRun, true);
  assert.equal(fullPreview.already, false);
  assert.equal(fullPreview.store.dryRun, true);
  assert.equal(fullPreview.state.pending, true);
  assert.equal(fullPreview.state.manifest, null);
  assert.equal(await fs.stat(path.join(root, 'store')).then(() => true, () => false), false);
  const storeOnly = await migrateRoot({ root, env: {}, store: true, to: 'v3' });
  assert.equal(storeOnly.ok, true, storeOnly.error);
  assert.equal(storeOnly.state, undefined);
  assert.equal(await readStoreFile(root, 'audit/live-requests.jsonl'), '{"event":"live","seq":1}\n');
  assert.equal(await fs.stat(statePath(root, 'manifest.json')).then(() => true, () => false), false);
  const beforeManifest = await readStoreManifest(root);

  const preview = await migrateRoot({ root, env: {}, state: true, dryRun: true });
  assert.equal(preview.ok, true);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.already, false);
  assert.equal(preview.state.requested, true);
  assert.equal(preview.state.already, false);
  assert.equal(preview.state.pending, true);
  assert.equal(preview.state.auditPending, true);
  assert.equal(preview.state.manifest, null);
  assert.equal(preview.state.audit.dryRun, true);
  assert.equal(preview.state.audit.migrated, 0);
  const planned = preview.state.audit.logs.reduce((sum, log) => sum + (log.planned ?? 0), 0);
  assert.equal(planned, 3);
  assert.equal((await readStoreManifest(root)).generationId, beforeManifest.generationId);
  assert.equal(await fs.stat(statePath(root, 'manifest.json')).then(() => true, () => false), false);
  assert.equal(await readStoreFile(root, 'audit/live-requests.jsonl'), '{"event":"live","seq":1}\n');

  const result = await migrateRoot({ root, env: {}, state: true });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.already, false);
  assert.equal(result.state.requested, true);
  assert.equal(result.state.ok, true);
  assert.equal(result.state.changed, true);
  assert.equal(result.state.initialized, true);
  assert.equal(result.state.manifest.schema, 'wings-state/v2');
  assert.equal(result.state.manifest.version, 2);
  assert.equal(result.state.missingDirs.length, 0);
  assert.equal(result.state.audit.migrated, 3);
  assert.equal(result.state.audit.legacyRows, 3);
  assert.equal(result.state.audit.badRows, 0);
  const manifestFile = statePath(root, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
  assert.equal(manifest.schema, 'wings-state/v2');
  assert.equal(manifest.version, 2);
  assert.equal(manifest.root, path.join(root, 'store', 'v2', 'state'));
  for (const dir of ['events', 'instances', 'jobs', 'limits', 'locks', 'metrics']) {
    assert.equal(await fs.stat(path.join(root, 'store', 'v2', 'state', dir)).then((stat) => stat.isDirectory(), () => false), true, dir);
  }
  for (const rel of ['audit/live-requests.jsonl', 'audit/gate-audit.jsonl', 'audit/scopes/s1/events.jsonl']) {
    const rows = (await readStoreFile(root, rel)).trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(rows.length, 1, rel);
    assert.equal(rows[0].schema, 'wings-audit/v2', rel);
    assert.equal(rows[0].legacy, true, rel);
    assert.equal(rows[0].seq, 1, rel);
    assert.match(rows[0].recordHash, /^[0-9a-f]{64}$/, rel);
  }
  const liveHead = JSON.parse(await readStoreFile(root, 'audit/ledger/live-requests.jsonl.head.json'));
  assert.equal(liveHead.kind, 'audit-ledger-head');
  assert.equal(liveHead.seq, 1);
  assert.match(liveHead.headHash, /^[0-9a-f]{64}$/);
  const scopeHead = JSON.parse(await readStoreFile(root, 'audit/ledger/scopes/s1/events.jsonl.head.json'));
  assert.equal(scopeHead.scope, 's1');
  assert.match(scopeHead.headHash, /^[0-9a-f]{64}$/);
  assert.equal((await verifyStore(root)).ok, true);
  const backup = await createBackup({ root });
  assert.equal(backup.bundle.includes.state, true);
  assert.ok(backup.bundle.manifest.some((entry) => entry.path === 'state/manifest.json'));

  const afterManifest = await readStoreManifest(root);
  const again = await migrateRoot({ root, env: {}, state: true });
  assert.equal(again.ok, true, again.error);
  assert.equal(again.already, true);
  assert.equal(again.state.already, true);
  assert.equal(again.state.changed, false);
  assert.equal(again.state.initialized, false);
  assert.equal(again.state.pending, false);
  assert.equal(again.state.audit.migrated, 0);
  assert.equal(JSON.parse(await fs.readFile(manifestFile, 'utf8')).createdAt, manifest.createdAt);
  assert.equal((await readStoreManifest(root)).generationId, afterManifest.generationId);
  const previewAgain = await migrateRoot({ root, env: {}, state: true, dryRun: true });
  assert.equal(previewAgain.ok, true);
  assert.equal(previewAgain.already, true);
  assert.equal(previewAgain.state.already, true);
  assert.equal(previewAgain.state.pending, false);
});

test('CLI migrate --to v3 --store --state and export --legacy summarize durable state', async (t) => {
  const root = await tmp('wings-migrate-state-cli-');
  const outDir = await tmp('wings-legacy-export-');
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outDir, { recursive: true, force: true });
  });
  await seedLegacyRoot(root);
  const migrated = spawnCli(['migrate', '--root', root, '--to', 'v3', '--store', '--state']);
  assert.equal(migrated.status, 0, migrated.stderr);
  const result = JSON.parse(migrated.stdout);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.state.ok, true);
  assert.equal(result.state.manifest.schema, 'wings-state/v2');
  assert.equal(result.state.audit.migrated, 3);
  assert.equal(readStateJsonSync(root, 'manifest.json').schema, 'wings-state/v2');
  assert.equal(JSON.parse((await readStoreFile(root, 'audit/live-requests.jsonl')).trim()).schema, 'wings-audit/v2');

  await appendStateLineSync(root, 'events/default.events.jsonl', { schema: 'wings-event/v2', seq: 1, cursor: 1, type: 'one', at: '2026-01-01T00:00:00.000Z' });
  await appendStateLineSync(root, 'events/default.events.jsonl', { schema: 'wings-event/v2', seq: 2, cursor: 2, type: 'two', at: '2026-01-01T00:00:01.000Z' });
  await writeStateJsonSync(root, 'events/default.snapshot.json', { schema: 'wings-event/v2', seq: 2, cursor: 2, metrics: {} });
  await writeStateJsonSync(root, 'events/default.seq', 2);
  await writeStateJsonSync(root, 'limits/default.json', {
    schema: 'wings-limits/v2', version: 2, instance: 'default',
    states: { 'scope:a': { activeRequests: [{ id: 'r1' }], runs: [{ token: 't1' }], bucket: null, window: null } },
    recent: [],
  });
  writeInstancePresence(root, { id: 'inst-a', instanceId: 'inst-a', pid: process.pid, active: true, root });

  const exported = spawnCli(['export', '--legacy', '--root', root]);
  assert.equal(exported.status, 0, exported.stderr);
  const payload = JSON.parse(exported.stdout);
  assert.equal(payload.schema, 'wings-legacy-export/v1');
  assert.equal(payload.root, root);
  assert.equal(payload.state.manifest.schema, 'wings-state/v2');
  assert.ok(payload.state.files.some((file) => file.path === 'manifest.json'));
  const eventsLog = payload.events.files.find((file) => file.path === 'events/default.events.jsonl');
  assert.equal(eventsLog.lines, 2);
  assert.equal(eventsLog.valid, 2);
  assert.equal(eventsLog.seq, 2);
  assert.equal(eventsLog.cursor, 2);
  assert.equal(eventsLog.schema, 'wings-event/v2');
  const eventsSnapshot = payload.events.files.find((file) => file.path === 'events/default.snapshot.json');
  assert.equal(eventsSnapshot.seq, 2);
  assert.equal(eventsSnapshot.cursor, 2);
  const eventsSeq = payload.events.files.find((file) => file.path === 'events/default.seq');
  assert.equal(eventsSeq.kind, 'seq');
  assert.equal(eventsSeq.seq, 2);
  assert.equal(payload.events.cursors.default.seq, 2);
  assert.equal(payload.events.cursors.default.cursor, 2);
  const limitsFile = payload.limits.files.find((file) => file.path === 'limits/default.json');
  assert.equal(limitsFile.schema, 'wings-limits/v2');
  assert.equal(limitsFile.instance, 'default');
  assert.equal(limitsFile.states, 1);
  assert.equal(limitsFile.activeRequests, 1);
  assert.equal(limitsFile.runs, 1);
  assert.equal(payload.instances.schema, 'wings-instance/v2');
  assert.equal(payload.instances.count, 1);
  assert.equal(payload.instances.active, 1);
  assert.equal(payload.instances.records[0].id, 'inst-a');
  const auditLive = payload.audit.files.find((file) => file.path === 'audit/live-requests.jsonl');
  assert.equal(auditLive.kind, 'jsonl');
  assert.equal(auditLive.lines, 1);
  assert.equal(auditLive.valid, 1);
  assert.ok(payload.audit.files.some((file) => file.path === 'audit/ledger/live-requests.jsonl.head.json' && file.ledger === true));
  assert.ok(payload.audit.legacyRootFiles.includes('live-requests.jsonl'));
  assert.ok(payload.audit.legacyRootFiles.includes('scopes/s1/events.jsonl'));

  const outFile = path.join(outDir, 'legacy-state.json');
  const written = spawnCli(['export', '--legacy', '--root', root, '--out', outFile]);
  assert.equal(written.status, 0, written.stderr);
  const summary = JSON.parse(written.stdout);
  assert.equal(summary.wrote, outFile);
  assert.ok(summary.bytes > 0);
  assert.equal(JSON.parse(await fs.readFile(outFile, 'utf8')).schema, 'wings-legacy-export/v1');

  const missing = spawnCli(['export', '--root', root]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /missing --run/);
  const mixed = spawnCli(['export', '--root', root, '--legacy', '--run', 'run-a']);
  assert.notEqual(mixed.status, 0);
  assert.match(mixed.stderr, /--legacy cannot be combined with --run/);
});
