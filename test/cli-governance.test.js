import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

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
  const dir = path.join(root, 'runs', id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'best.json'), JSON.stringify({ goal: `${id} goal`, best: { score } }));
  await fs.writeFile(path.join(dir, 'meta.json'), JSON.stringify({ goal: `${id} goal`, schemaVersion: 1 }));
  return dir;
}

test('CLI prune previews and applies run retention', async (t) => {
  const root = await tmp('wings-cli-prune-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (let i = 1; i <= 3; i += 1) {
    const dir = await makeRun(root, `run-${i}`);
    const stamp = new Date(Date.now() - (4 - i) * 60 * 1000);
    await fs.utimes(dir, stamp, stamp);
  }
  const dry = await runCli(['prune', '--root', root, '--runs', '--keep', '1', '--dry-run']);
  assert.equal(dry.code, 0, dry.stderr);
  const preview = JSON.parse(dry.stdout);
  assert.equal(preview.dryRun, true);
  assert.deepEqual(preview.runs.removed, ['run-1', 'run-2']);
  assert.equal(await fs.stat(path.join(root, 'runs', 'run-1')).then(() => true), true);
  const real = await runCli(['prune', '--root', root, '--runs', '--keep', '1']);
  assert.equal(real.code, 0, real.stderr);
  const applied = JSON.parse(real.stdout);
  assert.deepEqual(applied.runs.removed, ['run-1', 'run-2']);
  assert.equal(await fs.stat(path.join(root, 'runs', 'run-1')).then(() => true, () => false), false);
  assert.equal(await fs.stat(path.join(root, 'runs', 'run-3')).then(() => true), true);
});

test('CLI reindex rebuilds a missing run index', async (t) => {
  const root = await tmp('wings-cli-reindex-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await makeRun(root, 'run-a', 5);
  const result = await runCli(['reindex', '--root', root, '--runs']);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).runs, { indexed: 1 });
  const index = JSON.parse(await fs.readFile(path.join(root, 'runs-index.json'), 'utf8'));
  assert.equal(index.entries['run-a'].bestScore, 5);
});

test('CLI backup/restore round-trips safely and reports skips', async (t) => {
  const source = await tmp('wings-cli-backup-src-');
  const target = await tmp('wings-cli-backup-dst-');
  const files = await tmp('wings-cli-backup-files-');
  t.after(async () => {
    for (const dir of [source, target, files]) await fs.rm(dir, { recursive: true, force: true });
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
  assert.equal(backupOut.files > 0, true);
  const raw = await fs.readFile(backupFile, 'utf8');
  assert.doesNotMatch(raw, /SECRET_LOCAL|SECRET"/);

  await fs.writeFile(path.join(target, 'arm.json'), JSON.stringify({ armed: false }));
  const restore = await runCli(['restore', '--root', target, '--file', backupFile]);
  assert.equal(restore.code, 0, restore.stderr);
  const restored = JSON.parse(restore.stdout);
  assert.deepEqual(restored.skipped, ['arm.json']);
  assert.ok(restored.restored.includes('prompts/custom.md'));
  assert.ok(restored.restored.includes('runs/run-a/best.json'));
  assert.equal(JSON.parse(await fs.readFile(path.join(target, 'arm.json'), 'utf8')).armed, false);
  assert.equal(await fs.stat(path.join(target, 'scope.local.txt')).then(() => true, () => false), false);
  assert.equal(await fs.stat(path.join(target, 'runs-index.json')).then(() => true), true);

  const overwrite = await runCli(['restore', '--root', target, '--file', backupFile, '--overwrite', '--backup-out', path.join(files, 'safety.json')]);
  assert.equal(overwrite.code, 0, overwrite.stderr);
  const overwritten = JSON.parse(overwrite.stdout);
  assert.ok(overwritten.restored.includes('arm.json'));
  assert.equal(JSON.parse(await fs.readFile(path.join(target, 'arm.json'), 'utf8')).armed, true);
  assert.equal(await fs.stat(path.join(files, 'safety.json')).then(() => true), true);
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
