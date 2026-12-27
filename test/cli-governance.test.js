import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { seedStore, readStoreFile, storeFileExists, storeDataPath, listStoreDir } from '../scripts/test-store-fixture.mjs';

const BIN = path.join(import.meta.dirname, '..', 'bin', 'wings.js');

function runCli(args, { env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: env ? { ...process.env, ...env } : process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function makeRun(root, id, score = 4) {
  await seedStore(root, {
    [`runs/${id}/best.json`]: JSON.stringify({ goal: `${id} goal`, best: { score } }),
    [`runs/${id}/meta.json`]: JSON.stringify({ goal: `${id} goal`, schemaVersion: 2 }),
  });
  return storeDataPath(root, `runs/${id}`);
}

test('CLI prune previews and applies run retention', async (t) => {
  const root = await tmp('wings-cli-prune-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (let i = 1; i <= 3; i += 1) {
    const dir = await makeRun(root, `run-${i}`);
    const stamp = new Date(Date.now() - (4 - i) * 60 * 1000);
    await fs.utimes(dir, stamp, stamp);
    for (const file of ['best.json', 'meta.json']) await fs.utimes(path.join(dir, file), stamp, stamp);
  }
  const dry = await runCli(['prune', '--root', root, '--runs', '--keep', '1', '--dry-run']);
  assert.equal(dry.code, 0, dry.stderr);
  const preview = JSON.parse(dry.stdout);
  assert.equal(preview.dryRun, true);
  assert.deepEqual(preview.runs.removed, ['run-1', 'run-2']);
  assert.equal(await storeFileExists(root, 'runs/run-1'), true);
  const real = await runCli(['prune', '--root', root, '--runs', '--keep', '1']);
  assert.equal(real.code, 0, real.stderr);
  const applied = JSON.parse(real.stdout);
  assert.deepEqual(applied.runs.removed, ['run-1', 'run-2']);
  assert.equal(await storeFileExists(root, 'runs/run-1'), false);
  assert.equal(await storeFileExists(root, 'runs/run-3'), true);
});

test('CLI reindex rebuilds a missing run index', async (t) => {
  const root = await tmp('wings-cli-reindex-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await makeRun(root, 'run-a', 5);
  const result = await runCli(['reindex', '--root', root, '--runs']);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).runs, { indexed: 1 });
  const index = JSON.parse(await readStoreFile(root, 'runs-index.json'));
  assert.equal(index.entries['run-a'].bestScore, 5);
});

test('CLI backup/restore round-trips v3 generations atomically', async (t) => {
  const source = await tmp('wings-cli-backup-src-');
  const target = await tmp('wings-cli-backup-dst-');
  const fresh = await tmp('wings-cli-backup-fresh-');
  const files = await tmp('wings-cli-backup-files-');
  t.after(async () => {
    for (const dir of [source, target, fresh, files]) await fs.rm(dir, { recursive: true, force: true });
  });
  await fs.writeFile(path.join(source, 'arm.json'), JSON.stringify({ armed: true, policy: { apiKey: 'SECRET' } }));
  await fs.writeFile(path.join(source, 'scope.txt'), 'source.scope\n');
  await fs.writeFile(path.join(source, 'scope.local.txt'), 'SECRET_LOCAL\n');
  await fs.mkdir(path.join(source, 'prompts'), { recursive: true });
  await fs.writeFile(path.join(source, 'prompts', 'custom.md'), '# prompt\n');
  await makeRun(source, 'run-a', 4);
  const backupFile = path.join(files, 'bundle.json');
  const backup = await runCli(['backup', '--root', source, '--out', backupFile]);
  assert.equal(backup.code, 0, backup.stderr);
  const backupOut = JSON.parse(backup.stdout);
  assert.equal(backupOut.version, 3);
  assert.equal(backupOut.files > 0, true);
  const raw = await fs.readFile(backupFile, 'utf8');
  assert.doesNotMatch(raw, /SECRET_LOCAL|SECRET"/);

  // Legacy v1/v2 format requests are rejected with migration guidance.
  const legacyFormat = await runCli(['backup', '--root', source, '--out', backupFile, '--format-version', '2']);
  assert.notEqual(legacyFormat.code, 0);
  assert.match(legacyFormat.stderr, /migrateBackupBundle|only version 3/);

  // Existing data requires --overwrite and stays untouched after refusal.
  await fs.writeFile(path.join(target, 'arm.json'), JSON.stringify({ armed: false }));
  const refused = await runCli(['restore', '--root', target, '--file', backupFile]);
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /overwrite/i);
  assert.equal(JSON.parse(await fs.readFile(path.join(target, 'arm.json'), 'utf8')).armed, false);

  const overwrite = await runCli(['restore', '--root', target, '--file', backupFile, '--overwrite', '--backup-out', path.join(files, 'safety.json')]);
  assert.equal(overwrite.code, 0, overwrite.stderr);
  const overwritten = JSON.parse(overwrite.stdout);
  assert.equal(overwritten.overwrite, true);
  assert.ok(overwritten.restored.includes('arm.json'));
  assert.ok(overwritten.restored.includes('prompts/custom.md'));
  assert.ok(overwritten.restored.includes('runs/run-a/best.json'));
  assert.equal(JSON.parse(await fs.readFile(path.join(target, 'arm.json'), 'utf8')).armed, true);
  assert.equal(await storeFileExists(target, 'scope.local.txt'), false);
  assert.equal(await storeFileExists(target, 'runs/run-a/best.json'), true);
  assert.equal(await fs.stat(path.join(files, 'safety.json')).then(() => true), true);

  // A fresh target accepts the same bundle without --overwrite.
  const freshRestore = await runCli(['restore', '--root', fresh, '--file', backupFile]);
  assert.equal(freshRestore.code, 0, freshRestore.stderr);
  const freshOut = JSON.parse(freshRestore.stdout);
  assert.ok(freshOut.restored.includes('prompts/custom.md'));
  assert.equal(await readStoreFile(fresh, 'prompts/custom.md'), '# prompt\n');
});

test('CLI help lists the governance commands', async () => {
  const result = await runCli(['--help']);
  assert.equal(result.code, 0);
  for (const command of ['prune', 'reindex', 'backup', 'restore']) assert.match(result.stdout, new RegExp(`\\b${command}\\b`));
});

test('CLI rejects non-numeric run limits', async (t) => {
  const root = await tmp('wings-cli-flags-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const generations = await runCli(['run', '--root', root, '--goal', 'x', '--backend', 'offline', '--generations', 'abc']);
  assert.equal(generations.code, 2);
  assert.match(generations.stderr, /generations/);
  const maxCalls = await runCli(['run', '--root', root, '--goal', 'x', '--backend', 'offline', '--max-calls', 'abc']);
  assert.equal(maxCalls.code, 2);
  assert.match(maxCalls.stderr, /max-calls/);
});

test('CLI rejects unknown commands and keeps help at exit 0', async () => {
  const unknown = await runCli(['not-a-command']);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /unknown command: not-a-command/);
  assert.equal(unknown.stdout, '');
  for (const args of [['help'], ['--help']]) {
    const result = await runCli(args);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /dsh-wings — DSH Wings of Freedom/);
    assert.match(result.stdout, /\bselftest\b/);
  }
});

test('CLI accepts --key=value flags for config JSON and preflight dry-run', async (t) => {
  const root = await tmp('wings-cli-contract-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = await runCli(['config', `--root=${root}`, '--json']);
  assert.equal(config.code, 0, config.stderr);
  const snapshot = JSON.parse(config.stdout);
  assert.equal(snapshot.root.path, root);
  assert.equal(snapshot.root.source, 'explicit');

  const before = await fs.readdir(root);
  const preflight = await runCli(['preflight', `--root=${root}`, '--dry-run', '--json']);
  assert.equal(preflight.code, 0, preflight.stderr);
  const report = JSON.parse(preflight.stdout);
  assert.equal(report.schema, 'wings-preflight/v1');
  assert.deepEqual(await fs.readdir(root), before);
});

test('CLI preflight resolves --profile names before collecting checks', async (t) => {
  const root = await tmp('wings-cli-preflight-root-');
  const home = await tmp('wings-cli-preflight-home-');
  t.after(async () => {
    for (const dir of [root, home]) await fs.rm(dir, { recursive: true, force: true });
  });
  const result = await runCli(['preflight', '--root', root, '--profile', 'web', '--json'], {
    env: { HOME: home, USERPROFILE: home, DSH_PROFILE_DIR: '' },
  });
  assert.equal(result.code, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  const check = report.checks.find((item) => item.id === 'profile');
  const expected = path.join(home, '.dsh', 'profiles', 'web');
  assert.ok(check.detail.includes(expected), `preflight did not resolve profile path: ${check.detail}`);
});
