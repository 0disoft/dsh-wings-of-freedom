import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import {
  acquireSnapshotLock,
  createSnapshot,
  diffSnapshots,
  getSnapshot,
  listSnapshots,
  pruneSnapshots,
  restoreSnapshot,
  resolveSnapshotRef,
  snapshotFilePath,
  snapshotObjectPath,
  snapshotsRoot,
  verifySnapshotStore,
} from '../lib/snapshots.js';
import { verifyStore } from '../lib/store-v2.js';
import { initState, readStateJsonSync, stateRoot, statePath, verifyState, writeStateJsonSync } from '../lib/state/core.js';
import { readInstancePresence, writeInstancePresence } from '../lib/state/instances.js';
import { seedStore, readStoreFile, storeFileExists } from '../scripts/test-store-fixture.mjs';

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function seedRoot(root, files = {}) {
  await seedStore(root, {
    'wings.config.json': JSON.stringify({ schemaVersion: 3, revision: 0, armed: true, gate: { enforce: false }, policy: {} }, null, 2),
    'runs/run-a/meta.json': '{"goal":"a","schemaVersion":2}\n',
    'runs/run-a/best.json': '{"best":{"score":4}}\n',
    'scope.txt': 'example.com\n',
    ...files,
  });
  await initState(root);
  writeStateJsonSync(root, 'limits/default.json', { schema: 'wings-limits/v2', calls: 1 });
}

async function objectFiles(root) {
  const base = path.join(snapshotsRoot(root), 'objects');
  const out = [];
  const walk = async (dir, rel) => {
    let entries = [];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), next);
      else out.push(next);
    }
  };
  await walk(base, '');
  return out.sort();
}

test('snapshots store content-addressed objects and only add changed content', async (t) => {
  const root = await tmp('wings-snap-incremental-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedRoot(root);
  const first = await createSnapshot({ root, label: 'first' });
  assert.equal(first.schema, 'wings-snapshot/v2');
  assert.match(first.id, /^snap-/);
  assert.equal(first.parent, null);
  assert.equal(first.entryCount, 4);
  assert.equal(first.stateCount, 2);
  assert.equal(first.newObjects, 6);
  assert.equal(first.reusedObjects, 0);
  const meta = await getSnapshot(root, first.id);
  assert.equal(meta.schema, 'wings-snapshot/v2');
  assert.equal(meta.generationId.length > 0, true);
  assert.deepEqual(Object.keys(meta.entries), ['runs/run-a/best.json', 'runs/run-a/meta.json', 'scope.txt', 'wings.config.json']);
  assert.deepEqual(Object.keys(meta.state), ['limits/default.json', 'manifest.json']);
  const stored = await objectFiles(root);
  assert.equal(stored.length, 6);
  for (const rel of stored) {
    const [shard, rest] = rel.split('/');
    const data = await fs.readFile(snapshotObjectPath(root, `${shard}${rest}`));
    assert.equal(createHash('sha256').update(data).digest('hex'), `${shard}${rest}`);
  }
  const manifest = JSON.parse(await fs.readFile(path.join(snapshotsRoot(root), 'manifest.json'), 'utf8'));
  assert.equal(manifest.schema, 'wings-snapshots/v2');
  assert.equal(manifest.snapshotCount, 1);

  await seedStore(root, {
    'runs/run-a/meta.json': '{"goal":"changed","schemaVersion":2}\n',
    'runs/run-b/meta.json': '{"goal":"b","schemaVersion":2}\n',
  });
  writeStateJsonSync(root, 'limits/default.json', { schema: 'wings-limits/v2', calls: 2 });
  const second = await createSnapshot({ root, label: 'second' });
  assert.equal(second.parent, first.id);
  assert.equal(second.entryCount, 5);
  assert.equal(second.stateCount, 2);
  assert.equal(second.newObjects, 3);
  assert.equal(second.reusedObjects, 4);
  assert.equal(second.newObjects + second.reusedObjects, second.entryCount + second.stateCount);
  assert.ok(second.newBytes < second.logicalBytes, 'unchanged entries are not written again');
  assert.equal((await objectFiles(root)).length, 9);
  const listed = await listSnapshots(root);
  assert.equal(listed.count, 2);
  assert.equal(listed.shown, 2);
  assert.deepEqual(listed.snapshots.map((item) => item.id), [second.id, first.id]);
  const limited = await listSnapshots(root, { limit: 1 });
  assert.equal(limited.count, 2);
  assert.equal(limited.shown, 1);
  assert.equal(limited.snapshots[0].id, second.id);
  const diff = await diffSnapshots(root, first.id, second.id);
  assert.equal(diff.schema, 'wings-snapshot-diff/v2');
  assert.equal(diff.summary.changed, 2);
  assert.equal(diff.summary.added, 1);
  assert.equal(diff.summary.removed, 0);
  assert.ok(diff.summary.unchanged >= 2);
  assert.deepEqual(diff.added.map((item) => `${item.scope}:${item.path}`), ['generation:runs/run-b/meta.json']);
  assert.ok(diff.changed.some((item) => item.scope === 'state' && item.path === 'limits/default.json'));
  const parentDiff = await diffSnapshots(root, null, second.id);
  assert.equal(parentDiff.from.id, first.id);
  assert.deepEqual(parentDiff.changed, diff.changed);
});

test('snapshot creation and lookup validate the store, id, and timestamp', async (t) => {
  const root = await tmp('wings-snap-validate-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await assert.rejects(() => createSnapshot({ root }), (error) => error.code === 'STORE_MIGRATION_REQUIRED' && error.status === 409);
  assert.equal(existsSync(snapshotsRoot(root)), false, 'rejected create does not leave a snapshot store');
  await assert.rejects(() => getSnapshot(root, 'latest'), (error) => error.code === 'SNAPSHOT_NOT_FOUND' && error.status === 404);
  await seedRoot(root);
  await assert.rejects(() => createSnapshot({ root, label: 42 }), (error) => error.code === 'SNAPSHOT_INVALID' && error.status === 400);
  assert.equal((await listSnapshots(root)).store.present, false, 'bad label is rejected before creating snapshot state');
  const first = await createSnapshot({ root });
  await assert.rejects(() => getSnapshot(root, '../escape'), (error) => error.code === 'SNAPSHOT_INVALID');
  await assert.rejects(() => getSnapshot(root, 'missing'), (error) => error.code === 'SNAPSHOT_NOT_FOUND');
  await assert.rejects(() => resolveSnapshotRef(root, { id: first.id, at: first.createdAt }), (error) => error.code === 'SNAPSHOT_REF_INVALID');
  await assert.rejects(() => resolveSnapshotRef(root, { at: 'not-a-date' }), (error) => error.code === 'SNAPSHOT_REF_INVALID');
  await assert.rejects(() => resolveSnapshotRef(root, {}), (error) => error.code === 'SNAPSHOT_REF_INVALID');
  await assert.rejects(() => resolveSnapshotRef(root, { at: new Date(Date.parse(first.createdAt) - 5000).toISOString() }), (error) => error.code === 'SNAPSHOT_NOT_FOUND');
});

test('snapshot verification detects corrupt objects, missing objects, and bad metadata', async (t) => {
  const root = await tmp('wings-snap-verify-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedRoot(root);
  const first = await createSnapshot({ root });
  const initial = await verifySnapshotStore(root);
  assert.equal(initial.ok, true, JSON.stringify(initial.problems));
  assert.equal(initial.snapshots, 1);
  assert.equal(initial.objects, 6);
  const meta = await getSnapshot(root, first.id);
  const sha = meta.entries['scope.txt'].sha256;
  const objectFile = snapshotObjectPath(root, sha);
  const original = await fs.readFile(objectFile);
  const tampered = Buffer.from(original);
  tampered[0] = tampered[0] === 0x78 ? 0x79 : 0x78;
  await fs.writeFile(objectFile, tampered);
  const deep = await verifySnapshotStore(root, { deep: true });
  assert.equal(deep.ok, false);
  assert.ok(deep.problems.some((problem) => problem.includes(sha) && /sha256/.test(problem)), deep.problems.join('; '));
  await assert.rejects(() => restoreSnapshot({ root, id: first.id, overwrite: true, dryRun: true }), (error) => error.code === 'SNAPSHOT_OBJECT_CORRUPT');
  await fs.writeFile(objectFile, original);
  await fs.rm(objectFile);
  const missing = await verifySnapshotStore(root, { deep: false });
  assert.equal(missing.ok, false);
  assert.ok(missing.problems.some((problem) => problem.includes('snapshot object is missing')), missing.problems.join('; '));
  await fs.writeFile(objectFile, original);
  await fs.writeFile(snapshotFilePath(root, first.id), '{not json', 'utf8');
  const corruptMeta = await verifySnapshotStore(root, { deep: false });
  assert.equal(corruptMeta.ok, false);
  assert.ok(corruptMeta.problems.some((problem) => problem.includes(first.id)), corruptMeta.problems.join('; '));
  const listed = await listSnapshots(root);
  assert.equal(listed.count, 0);
  assert.ok(listed.problems.length >= 1);
  await assert.rejects(() => restoreSnapshot({ root, id: first.id, overwrite: true }), (error) => error.code === 'SNAPSHOT_INVALID' || error.code === 'SNAPSHOT_NOT_FOUND');
  const objectsBeforePrune = await objectFiles(root);
  await assert.rejects(() => pruneSnapshots(root, { keep: 1 }), (error) => error.code === 'SNAPSHOT_STORE_INVALID');
  assert.deepEqual(await objectFiles(root), objectsBeforePrune, 'prune refuses to delete objects when metadata is unreadable');
});

test('a new snapshot verifies existing objects by hash and repairs corrupt reuse', async (t) => {
  const root = await tmp('wings-snap-repair-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedRoot(root);
  const first = await createSnapshot({ root });
  const meta = await getSnapshot(root, first.id);
  const sha = meta.entries['scope.txt'].sha256;
  const objectFile = snapshotObjectPath(root, sha);
  const data = await fs.readFile(objectFile);
  data[0] = data[0] === 0x78 ? 0x79 : 0x78;
  await fs.writeFile(objectFile, data);
  assert.equal((await verifySnapshotStore(root)).ok, false);
  const second = await createSnapshot({ root });
  assert.equal(second.newObjects, 1);
  assert.equal(second.reusedObjects, 5);
  assert.equal((await verifySnapshotStore(root)).ok, true);
  assert.equal(await fs.readFile(objectFile, 'utf8'), 'example.com\n');
});

test('snapshot restore replaces the generation and durable state atomically', async (t) => {
  const root = await tmp('wings-snap-restore-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedRoot(root);
  writeStateJsonSync(root, 'events/default.json', { schema: 'wings-event/v2', seq: 4 });
  const first = await createSnapshot({ root });

  await seedStore(root, { 'runs/run-b/meta.json': '{"goal":"b"}\n', 'scope.txt': 'changed.example\n' });
  writeStateJsonSync(root, 'limits/default.json', { schema: 'wings-limits/v2', calls: 9 });
  writeStateJsonSync(root, 'events/default.json', { schema: 'wings-event/v2', seq: 9 });

  await assert.rejects(() => restoreSnapshot({ root, id: first.id }), (error) => error.code === 'RESTORE_REQUIRES_OVERWRITE' && error.status === 409);
  assert.equal(await readStoreFile(root, 'scope.txt'), 'changed.example\n');
  assert.equal(readStateJsonSync(root, 'limits/default.json').calls, 9);

  const dry = await restoreSnapshot({ root, id: first.id, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.requiresOverwrite, true);
  assert.equal(dry.wouldReplace, true);
  assert.equal(dry.verified, null);
  assert.equal(dry.changes.summary.added, 0);
  assert.equal(dry.changes.summary.removed, 1);
  assert.ok(dry.changes.changed.length >= 2);
  assert.equal(await storeFileExists(root, 'runs/run-b/meta.json'), true);
  assert.equal(readStateJsonSync(root, 'limits/default.json').calls, 9);

  const restored = await restoreSnapshot({ root, id: first.id, overwrite: true });
  assert.equal(restored.verified, true, JSON.stringify(restored.verification?.problems));
  assert.equal(restored.verification.ok, true);
  assert.equal(restored.overwrite, true);
  assert.equal(restored.requiresOverwrite, false);
  assert.equal(restored.includeState, true);
  assert.equal(await readStoreFile(root, 'scope.txt'), 'example.com\n');
  assert.equal(await storeFileExists(root, 'runs/run-b/meta.json'), false);
  assert.equal(await readStoreFile(root, 'runs/run-a/meta.json'), '{"goal":"a","schemaVersion":2}\n');
  assert.equal(readStateJsonSync(root, 'limits/default.json').calls, 1);
  assert.equal(readStateJsonSync(root, 'events/default.json').seq, 4);
  assert.equal((await verifyStore(root)).ok, true);
  assert.equal(verifyState(root).ok, true);
});

test('snapshot point-in-time restore selects by timestamp and can skip durable state', async (t) => {
  const root = await tmp('wings-snap-pitr-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedRoot(root);
  const first = await createSnapshot({ root, label: 'one' });
  await new Promise((resolve) => setTimeout(resolve, 15));
  await seedStore(root, { 'scope.txt': 'later.example\n' });
  const second = await createSnapshot({ root, label: 'two' });
  assert.ok(Date.parse(second.createdAt) > Date.parse(first.createdAt));
  const resolved = await resolveSnapshotRef(root, { at: first.createdAt });
  assert.equal(resolved.id, first.id);
  const resolvedLater = await resolveSnapshotRef(root, { at: second.createdAt });
  assert.equal(resolvedLater.id, second.id);
  const restored = await restoreSnapshot({ root, at: first.createdAt, overwrite: true });
  assert.equal(restored.snapshot.id, first.id);
  assert.equal(await readStoreFile(root, 'scope.txt'), 'example.com\n');

  await seedStore(root, { 'scope.txt': 'after-snapshot.example\n' });
  const noState = await createSnapshot({ root, includeState: false });
  assert.equal(noState.includeState, false);
  assert.equal(noState.stateCount, 0);
  writeStateJsonSync(root, 'limits/default.json', { schema: 'wings-limits/v2', calls: 42 });
  const restoredNoState = await restoreSnapshot({ root, id: noState.id, overwrite: true });
  assert.equal(restoredNoState.includeState, false);
  assert.equal(readStateJsonSync(root, 'limits/default.json').calls, 42, 'state is untouched when snapshot omits it');
  assert.equal(await readStoreFile(root, 'scope.txt'), 'after-snapshot.example\n');
});

test('snapshot restore removes durable state captured as absent', async (t) => {
  const root = await tmp('wings-snap-empty-state-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedStore(root, { 'scope.txt': 'example.com\n' });
  const snap = await createSnapshot({ root });
  assert.equal(snap.stateCount, 0);
  await initState(root);
  writeStateJsonSync(root, 'limits/default.json', { schema: 'wings-limits/v2', calls: 3 });
  const restored = await restoreSnapshot({ root, id: snap.id, overwrite: true });
  assert.equal(restored.verified, true, JSON.stringify(restored.verification?.problems));
  const state = verifyState(root);
  assert.equal(state.present, false);
  assert.equal(existsSync(statePath(root, 'limits/default.json')), false);
});

test('snapshot restore can target another root and rebind instance presence', async (t) => {
  const source = await tmp('wings-snap-cross-src-');
  const target = await tmp('wings-snap-cross-dst-');
  const other = await tmp('wings-snap-cross-other-');
  t.after(async () => {
    for (const dir of [source, target, other]) await fs.rm(dir, { recursive: true, force: true });
  });
  await seedRoot(source);
  const absoluteScope = path.join(source, 'custom-scope.txt');
  await seedStore(source, {
    'custom-scope.txt': 'custom.example\n',
    'gate.json': JSON.stringify({ enforce: true, authorization: { file: absoluteScope } }),
    'wings.config.json': JSON.stringify({ schemaVersion: 3, revision: 0, armed: true, gate: { enforce: true, authorization: { file: absoluteScope } }, policy: {} }, null, 2),
  });
  writeInstancePresence(source, { id: 'review', instanceId: 'review', root: source, pid: process.pid, active: true });
  const snap = await createSnapshot({ root: source, instance: 'review' });
  assert.ok(snap.stateCount >= 3);

  const cross = await restoreSnapshot({ root: source, id: snap.id, targetRoot: target });
  assert.equal(cross.root, target);
  assert.equal(cross.sourceRoot, source);
  assert.equal(cross.verified, true, JSON.stringify(cross.verification?.problems));
  assert.equal(await readStoreFile(target, 'scope.txt'), 'example.com\n');
  const targetConfig = JSON.parse(await readStoreFile(target, 'wings.config.json'));
  assert.equal(targetConfig.gate.authorization.file, 'custom-scope.txt');
  assert.equal(JSON.parse(await readStoreFile(target, 'gate.json')).authorization.file, 'custom-scope.txt');
  assert.equal(await readStoreFile(target, 'custom-scope.txt'), 'custom.example\n');
  assert.equal(readStateJsonSync(target, 'limits/default.json').calls, 1);
  const presence = readInstancePresence(target, 'review');
  assert.equal(presence?.root, target);
  assert.equal(presence?.active, false);
  assert.equal(typeof presence?.stoppedAt, 'string');
  const stateManifest = readStateJsonSync(target, 'manifest.json');
  assert.equal(stateManifest.root, stateRoot(target));
  assert.equal(verifyState(target).ok, true);
  assert.equal((await verifyStore(target)).ok, true);

  await seedStore(source, { 'scope.txt': 'changed.example\n' });
  writeInstancePresence(source, { id: 'other', instanceId: 'other', root: other, pid: process.pid, active: true });
  const viaInstance = await restoreSnapshot({ root: source, id: snap.id, toInstance: 'other', overwrite: true });
  assert.equal(viaInstance.root, other);
  assert.equal(viaInstance.targetInstance, 'other');
  assert.equal(viaInstance.verified, true);
  assert.equal(await readStoreFile(other, 'scope.txt'), 'example.com\n');
  await assert.rejects(
    () => restoreSnapshot({ root: source, id: snap.id, toInstance: 'ghost', overwrite: true }),
    (error) => error.code === 'UNKNOWN_INSTANCE' && error.status === 404,
  );

  await seedStore(target, { 'scope.txt': 'existing.example\n' });
  await assert.rejects(
    () => restoreSnapshot({ root: source, id: snap.id, targetRoot: target }),
    (error) => error.code === 'RESTORE_REQUIRES_OVERWRITE',
  );
  const backupFile = path.join(other, 'safety.json');
  const overwritten = await restoreSnapshot({ root: source, id: snap.id, targetRoot: target, overwrite: true, backupFile });
  assert.equal(overwritten.safetyBackup, backupFile);
  assert.equal(JSON.parse(await fs.readFile(backupFile, 'utf8')).version, 3);
  assert.equal(await readStoreFile(target, 'scope.txt'), 'example.com\n');
});

test('snapshot prune applies shared retention and collects unreferenced objects', async (t) => {
  const root = await tmp('wings-snap-prune-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  assert.equal((await pruneSnapshots(root)).scanned, 0);
  assert.equal(existsSync(snapshotsRoot(root)), false);
  await seedRoot(root);
  const one = await createSnapshot({ root, label: 'one' });
  await seedStore(root, { 'runs/one/meta.json': '{"goal":"one"}\n' });
  const two = await createSnapshot({ root, label: 'two' });
  await seedStore(root, { 'runs/two/meta.json': '{"goal":"two"}\n' });
  const three = await createSnapshot({ root, label: 'three' });
  const before = await objectFiles(root);
  assert.equal(before.length, 8);
  const dry = await pruneSnapshots(root, { keep: 1, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.removed, [one.id, two.id]);
  assert.equal(await getSnapshot(root, one.id).then(() => true), true, 'dry-run keeps snapshot files');
  assert.equal((await objectFiles(root)).length, 8);
  const real = await pruneSnapshots(root, { keep: 1 });
  assert.deepEqual(real.removed, [one.id, two.id]);
  assert.equal(real.freedBytes, dry.freedBytes);
  assert.equal(real.objectsRemoved, dry.objectsRemoved);
  assert.equal((await listSnapshots(root)).count, 1);
  assert.equal((await getSnapshot(root, three.id)).id, three.id);
  const keptMeta = await getSnapshot(root, three.id);
  const keepIds = new Set([...Object.values(keptMeta.entries), ...Object.values(keptMeta.state)].map((entry) => entry.sha256));
  const after = await objectFiles(root);
  assert.equal(after.length, 8);
  for (const rel of after) {
    const [shard, rest] = rel.split('/');
    assert.equal(keepIds.has(`${shard}${rest}`), true, 'kept snapshot objects remain');
  }
  const verified = await verifySnapshotStore(root);
  assert.equal(verified.ok, true, JSON.stringify(verified.problems));
  assert.equal(verified.orphanObjects, 0);

  const old = await createSnapshot({ root, label: 'old' });
  const oldFile = snapshotFilePath(root, old.id);
  const oldMeta = JSON.parse(await fs.readFile(oldFile, 'utf8'));
  oldMeta.createdAt = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  await fs.writeFile(oldFile, JSON.stringify(oldMeta, null, 2), 'utf8');
  const aged = await pruneSnapshots(root, { keep: 10, maxAgeDays: 7 });
  assert.ok(aged.removed.includes(old.id));
  assert.equal(aged.maxAgeDays, 7);
  const cleared = await pruneSnapshots(root, { keep: 0 });
  assert.equal((await listSnapshots(root)).count, 0);
  assert.equal(cleared.removed.length, 1);
  assert.equal((await objectFiles(root)).length, 0);
  const verifiedEmpty = await verifySnapshotStore(root);
  assert.equal(verifiedEmpty.ok, true, JSON.stringify(verifiedEmpty.problems));
  assert.equal(verifiedEmpty.snapshots, 0);
});

test('snapshot prune enforces maxBytes against unique object ownership', async (t) => {
  const root = await tmp('wings-snap-prune-bytes-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedRoot(root);
  await seedStore(root, { 'blob/a.txt': 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n' });
  const one = await createSnapshot({ root });
  await seedStore(root, { 'blob/b.txt': 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB\n' });
  const two = await createSnapshot({ root });
  const dry = await pruneSnapshots(root, { keep: 10, maxBytes: 10, dryRun: true });
  assert.ok(dry.freedBytes > 0);
  const real = await pruneSnapshots(root, { keep: 10, maxBytes: 10 });
  assert.equal(real.removed.length > 0, true);
  assert.equal(real.freedBytes, dry.freedBytes);
  const remaining = (await listSnapshots(root)).snapshots.map((item) => item.id);
  assert.ok(remaining.length >= 1);
  assert.ok(remaining.includes(two.id));
  assert.equal(remaining.includes(one.id), false);
  assert.ok(real.removed.includes(one.id));
  assert.equal((await verifySnapshotStore(root)).ok, true);
});

test('snapshot lock protects a live owner and releases only its own token', async (t) => {
  const root = await tmp('wings-snapshot-lock-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = snapshotsRoot(root);
  await fs.mkdir(dir, { recursive: true });
  const lock = path.join(dir, 'lock');
  const release = await acquireSnapshotLock(root);
  const mine = JSON.parse(await fs.readFile(lock, 'utf8'));
  assert.equal(mine.pid, process.pid);
  assert.match(mine.token, /^[a-f0-9]{16}$/);
  await fs.writeFile(lock, JSON.stringify({ pid: process.pid, token: 'another-owner', at: new Date().toISOString() }) + '\n');
  await release();
  assert.equal(JSON.parse(await fs.readFile(lock, 'utf8')).token, 'another-owner');

  const old = new Date(Date.now() - 10 * 60 * 1000);
  await fs.utimes(lock, old, old);
  await assert.rejects(() => acquireSnapshotLock(root, { timeoutMs: 60 }), (error) => error.code === 'SNAPSHOT_LOCKED');
  await fs.writeFile(lock, JSON.stringify({ pid: 99999999, token: 'dead', at: new Date().toISOString() }) + '\n');
  await fs.utimes(lock, old, old);
  const recovered = await acquireSnapshotLock(root, { timeoutMs: 500 });
  await recovered();
  assert.equal(existsSync(lock), false);
});
