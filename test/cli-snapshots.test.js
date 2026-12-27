import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { initState, writeStateJsonSync } from '../lib/state/core.js';
import { writeInstancePresence } from '../lib/state/instances.js';
import { snapshotObjectPath, snapshotsRoot } from '../lib/snapshots.js';
import { seedStore, storeFileExists, readStoreFile } from '../scripts/test-store-fixture.mjs';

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

async function seedRoot(root) {
  await seedStore(root, {
    'wings.config.json': JSON.stringify({ schemaVersion: 3, revision: 0, armed: true, gate: { enforce: false }, policy: {} }, null, 2),
    'runs/run-a/meta.json': '{"goal":"a","schemaVersion":2}\n',
    'scope.txt': 'example.com\n',
  });
  await initState(root);
  writeStateJsonSync(root, 'limits/default.json', { schema: 'wings-limits/v2', calls: 1 });
}

test('CLI snapshots create, list, show, diff, restore, verify, and prune', async (t) => {
  const root = await tmp('wings-cli-snap-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedRoot(root);
  const firstCreate = await runCli(['snapshots', 'create', '--root', root, '--label', 'one']);
  assert.equal(firstCreate.code, 0, firstCreate.stderr);
  const first = JSON.parse(firstCreate.stdout);
  assert.equal(first.label, 'one');
  assert.equal(first.parent, null);
  assert.match(first.id, /^snap-/);
  await seedStore(root, { 'runs/run-b/meta.json': '{"goal":"b"}\n' });
  const secondCreate = await runCli(['snapshots', 'create', '--root', root, '--reason', 'cli-test']);
  assert.equal(secondCreate.code, 0, secondCreate.stderr);
  const second = JSON.parse(secondCreate.stdout);
  assert.equal(second.parent, first.id);
  assert.equal(second.reason, 'cli-test');

  const listed = await runCli(['snapshots', 'list', '--root', root]);
  assert.equal(listed.code, 0, listed.stderr);
  const list = JSON.parse(listed.stdout);
  assert.equal(list.count, 2);
  assert.deepEqual(list.snapshots.map((item) => item.id), [second.id, first.id]);
  const limited = await runCli(['snapshots', 'list', '--root', root, '--limit', '1']);
  assert.equal(JSON.parse(limited.stdout).shown, 1);
  const badLimit = await runCli(['snapshots', 'list', '--root', root, '--limit', 'abc']);
  assert.equal(badLimit.code, 2);
  assert.match(badLimit.stderr, /limit/);

  const shown = await runCli(['snapshots', 'show', '--root', root, first.id]);
  assert.equal(shown.code, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout).entries['runs/run-a/meta.json'].bytes > 0, true);
  const diff = await runCli(['snapshots', 'diff', '--root', root, first.id, second.id]);
  assert.equal(diff.code, 0, diff.stderr);
  const diffValue = JSON.parse(diff.stdout);
  assert.deepEqual(diffValue.added.map((item) => item.path), ['runs/run-b/meta.json']);
  assert.equal(diffValue.from.id, first.id);

  const dry = await runCli(['snapshots', 'restore', '--root', root, first.id, '--dry-run']);
  assert.equal(dry.code, 0, dry.stderr);
  const dryValue = JSON.parse(dry.stdout);
  assert.equal(dryValue.requiresOverwrite, true);
  assert.equal(dryValue.changes.summary.removed, 1);
  assert.equal(await storeFileExists(root, 'runs/run-b/meta.json'), true);
  const refused = await runCli(['snapshots', 'restore', '--root', root, first.id]);
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /overwrite/i);
  assert.equal(await storeFileExists(root, 'runs/run-b/meta.json'), true);
  const restored = await runCli(['snapshots', 'restore', '--root', root, first.id, '--overwrite']);
  assert.equal(restored.code, 0, restored.stderr);
  const restoredValue = JSON.parse(restored.stdout);
  assert.equal(restoredValue.verified, true);
  assert.equal(restoredValue.overwrite, true);
  assert.equal(await storeFileExists(root, 'runs/run-b/meta.json'), false);

  const verify = await runCli(['snapshots', 'verify', '--root', root]);
  assert.equal(verify.code, 0, verify.stderr);
  assert.equal(JSON.parse(verify.stdout).ok, true);
  const verifyShallow = await runCli(['snapshots', 'verify', '--root', root, '--shallow']);
  assert.equal(verifyShallow.code, 0, verifyShallow.stderr);
  const store = await runCli(['verify-store', '--root', root]);
  assert.equal(store.code, 0, store.stderr);
  const storeValue = JSON.parse(store.stdout);
  assert.equal(storeValue.ok, true);
  assert.equal(storeValue.snapshots.ok, true);
  assert.equal(storeValue.snapshots.snapshots, 2);

  const pruneDry = await runCli(['snapshots', 'prune', '--root', root, '--keep', '1', '--dry-run']);
  assert.equal(pruneDry.code, 0, pruneDry.stderr);
  const pruneDryValue = JSON.parse(pruneDry.stdout);
  assert.deepEqual(pruneDryValue.removed, [first.id]);
  assert.equal(pruneDryValue.dryRun, true);
  assert.equal(JSON.parse((await runCli(['snapshots', 'list', '--root', root])).stdout).count, 2);
  const pruned = await runCli(['snapshots', 'prune', '--root', root, '--keep', '1']);
  assert.equal(pruned.code, 0, pruned.stderr);
  assert.deepEqual(JSON.parse(pruned.stdout).removed, [first.id]);
  const after = JSON.parse((await runCli(['snapshots', 'list', '--root', root])).stdout);
  assert.equal(after.count, 1);
  assert.equal(after.snapshots[0].id, second.id);

  await seedStore(root, { 'runs/run-c/meta.json': '{"goal":"c"}\n' });
  const thirdCreate = await runCli(['snapshots', 'create', '--root', root, '--no-state']);
  assert.equal(thirdCreate.code, 0, thirdCreate.stderr);
  const third = JSON.parse(thirdCreate.stdout);
  assert.equal(third.includeState, false);
  assert.equal(third.stateCount, 0);
  const combined = await runCli(['prune', '--root', root, '--snapshots', '--keep', '1', '--dry-run']);
  assert.equal(combined.code, 0, combined.stderr);
  const combinedValue = JSON.parse(combined.stdout);
  assert.ok(combinedValue.snapshots);
  assert.equal(combinedValue.snapshots.dryRun, true);
  assert.equal(combinedValue.snapshots.scanned, 2);
  assert.ok(combinedValue.snapshots.removed.includes(second.id));
  assert.equal(combinedValue.runs, undefined, '--snapshots alone does not prune runs');
  assert.equal(combinedValue.profiles, undefined);
  assert.equal(combinedValue.jobs, undefined);

  const help = await runCli(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /snapshots create/);
  assert.match(help.stdout, /snapshots restore/);
  assert.match(help.stdout, /--snapshots/);
});

test('CLI snapshots restore supports --at, --to-instance, and --target-root', async (t) => {
  const source = await tmp('wings-cli-snap-pitr-src-');
  const target = await tmp('wings-cli-snap-pitr-target-');
  const target2 = await tmp('wings-cli-snap-pitr-target2-');
  t.after(async () => {
    for (const dir of [source, target, target2]) await fs.rm(dir, { recursive: true, force: true });
  });
  await seedRoot(source);
  const firstCreate = await runCli(['snapshots', 'create', '--root', source]);
  const first = JSON.parse(firstCreate.stdout);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await seedStore(source, { 'scope.txt': 'later.example\n' });
  const secondCreate = await runCli(['snapshots', 'create', '--root', source]);
  const second = JSON.parse(secondCreate.stdout);
  assert.ok(Date.parse(second.createdAt) > Date.parse(first.createdAt));

  const at = await runCli(['snapshots', 'restore', '--root', source, '--at', first.createdAt, '--overwrite']);
  assert.equal(at.code, 0, at.stderr);
  const atValue = JSON.parse(at.stdout);
  assert.equal(atValue.snapshot.id, first.id);
  assert.equal(await readStoreFile(source, 'scope.txt'), 'example.com\n');

  writeInstancePresence(source, { id: 'other', instanceId: 'other', root: target, pid: process.pid, active: true });
  const viaInstance = await runCli(['snapshots', 'restore', '--root', source, first.id, '--to-instance', 'other']);
  assert.equal(viaInstance.code, 0, viaInstance.stderr);
  const viaInstanceValue = JSON.parse(viaInstance.stdout);
  assert.equal(viaInstanceValue.root, target);
  assert.equal(viaInstanceValue.targetInstance, 'other');
  assert.equal(await storeFileExists(target, 'scope.txt'), true);
  assert.equal(await readStoreFile(target, 'scope.txt'), 'example.com\n');

  const unknown = await runCli(['snapshots', 'restore', '--root', source, first.id, '--to-instance', 'ghost']);
  assert.notEqual(unknown.code, 0);
  assert.match(unknown.stderr, /not registered/);
  const viaTarget = await runCli(['snapshots', 'restore', '--root', source, first.id, '--target-root', target2]);
  assert.equal(viaTarget.code, 0, viaTarget.stderr);
  assert.equal(JSON.parse(viaTarget.stdout).root, target2);
  assert.equal(await readStoreFile(target2, 'scope.txt'), 'example.com\n');

  const conflict = await runCli(['snapshots', 'restore', '--root', source, first.id, '--at', first.createdAt]);
  assert.equal(conflict.code, 2);
  assert.match(conflict.stderr, /not both/);
  const missing = await runCli(['snapshots', 'restore', '--root', source]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /missing snapshot id/);
  const badSub = await runCli(['snapshots', 'frobnicate', '--root', source]);
  assert.equal(badSub.code, 2);
  assert.match(badSub.stderr, /subcommand/);
});

test('CLI snapshots create reports missing store and verify-store reports corrupt objects', async (t) => {
  const empty = await tmp('wings-cli-snap-empty-');
  t.after(() => fs.rm(empty, { recursive: true, force: true }));
  const missing = await runCli(['snapshots', 'create', '--root', empty]);
  assert.notEqual(missing.code, 0);
  assert.match(missing.stderr, /Store v2 is not initialized/);

  const root = await tmp('wings-cli-snap-corrupt-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedRoot(root);
  const created = JSON.parse((await runCli(['snapshots', 'create', '--root', root])).stdout);
  const shown = JSON.parse((await runCli(['snapshots', 'show', '--root', root, created.id])).stdout);
  const sha = shown.entries['scope.txt'].sha256;
  const objectFile = snapshotObjectPath(root, sha);
  const data = await fs.readFile(objectFile);
  data[0] = data[0] === 0x78 ? 0x79 : 0x78;
  await fs.writeFile(objectFile, data);
  const verify = await runCli(['snapshots', 'verify', '--root', root]);
  assert.equal(verify.code, 1);
  assert.equal(JSON.parse(verify.stdout).ok, false);
  const store = await runCli(['verify-store', '--root', root]);
  assert.equal(store.code, 1);
  assert.equal(JSON.parse(store.stdout).snapshots.ok, false);
  const dry = await runCli(['snapshots', 'restore', '--root', root, created.id, '--overwrite', '--dry-run']);
  assert.notEqual(dry.code, 0);
  assert.match(dry.stderr, /sha256/);
  assert.equal(await fs.stat(snapshotsRoot(root)).then(() => true), true);
});
