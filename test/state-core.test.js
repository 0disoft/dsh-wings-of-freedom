import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import {
  STATE_DIRS,
  STATE_MANIFEST_PATH,
  STATE_SCHEMA,
  STATE_VERSION,
  appendStateLineSync,
  ensureStateDir,
  initState,
  isObject,
  listStateFilesSync,
  pidAlive,
  readStateJsonResultSync,
  readStateJsonSync,
  readStateManifest,
  readStateTextSync,
  removeStatePathSync,
  sha256,
  stateInfo,
  statePath,
  stateRelPath,
  stateRoot,
  updateStateJsonSync,
  withStateLockSync,
  writeStateBufferSync,
  writeStateJsonSync,
} from '../lib/state/core.js';

function makeRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-state-core-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function runWorker(code) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('close', (codeValue) => {
      if (codeValue === 0) resolve();
      else reject(new Error(`worker exited with ${codeValue}: ${stderr}`));
    });
  });
}

test('state path helpers validate input and expose schema info', (t) => {
  const root = makeRoot(t);
  assert.equal(stateRoot(root), path.join(root, 'store', 'v2', 'state'));
  assert.equal(statePath(root, 'events/a.jsonl'), path.join(root, 'store', 'v2', 'state', 'events', 'a.jsonl'));
  assert.equal(stateRelPath('\\events\\a.jsonl'), 'events/a.jsonl');
  assert.equal(stateRelPath('/instances/alpha.json'), 'instances/alpha.json');
  assert.throws(() => stateRelPath(''), /state path is invalid/);
  assert.throws(() => stateRelPath('../escape'), /state path is invalid/);
  assert.throws(() => statePath(root, 'events/./a.json'), /state path is invalid/);
  assert.throws(() => statePath(root, 'events/../a.json'), /state path is invalid/);
  assert.throws(() => statePath(root, 'events/a\0b.json'), /state path is invalid/);

  const info = stateInfo(root);
  assert.deepEqual(info, { schema: STATE_SCHEMA, version: STATE_VERSION, root: stateRoot(root), durable: true });
  assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(pidAlive(process.pid), true);
  assert.equal(pidAlive(0), false);
  assert.equal(pidAlive(-1), false);
  assert.equal(pidAlive('1'), false);
  assert.equal(pidAlive(2147483647), false);
  assert.equal(isObject({}), true);
  assert.equal(isObject([]), false);
  assert.equal(isObject(null), false);
});

test('initState creates state directories and an idempotent manifest', async (t) => {
  const root = makeRoot(t);
  const first = await initState(root);
  assert.deepEqual(first, stateInfo(root));
  assert.equal(fs.existsSync(path.join(root, 'store', 'v2', 'manifest.json')), true);
  for (const dir of STATE_DIRS) {
    assert.equal(fs.statSync(path.join(stateRoot(root), dir)).isDirectory(), true, dir);
  }
  const manifestFile = statePath(root, STATE_MANIFEST_PATH);
  const manifest = readStateManifest(root);
  assert.equal(manifest.schema, STATE_SCHEMA);
  assert.equal(manifest.version, STATE_VERSION);
  assert.equal(manifest.root, stateRoot(root));
  assert.deepEqual(manifest.dirs, [...STATE_DIRS]);
  assert.equal(typeof manifest.createdAt, 'string');
  assert.equal(manifest.updatedAt, manifest.createdAt);
  assert.deepEqual(JSON.parse(fs.readFileSync(manifestFile, 'utf8')), manifest);
  assert.ok(listStateFilesSync(root).includes(STATE_MANIFEST_PATH));

  const rawFirst = fs.readFileSync(manifestFile, 'utf8');
  await initState(root);
  const rawSecond = fs.readFileSync(manifestFile, 'utf8');
  assert.equal(rawSecond, rawFirst, 'repeated init keeps the manifest byte-identical');

  fs.writeFileSync(manifestFile, '{not json');
  await initState(root);
  const repaired = readStateManifest(root);
  assert.equal(repaired.schema, STATE_SCHEMA);
  assert.equal(repaired.root, stateRoot(root));
  assert.equal(typeof repaired.createdAt, 'string');
});

test('state JSON helpers write atomically and fall back on corrupt data', (t) => {
  const root = makeRoot(t);
  const rel = 'events/state.json';

  writeStateJsonSync(root, rel, { a: 1 });
  assert.deepEqual(readStateJsonSync(root, rel, null), { a: 1 });
  assert.equal(readStateTextSync(root, rel).endsWith('\n'), true);
  assert.deepEqual(readStateJsonResultSync(root, rel), { status: 'ok', value: { a: 1 }, error: null });
  assert.equal(fs.readdirSync(statePath(root, 'events')).some((name) => name.endsWith('.tmp')), false);

  assert.equal(fs.statSync(statePath(root, rel)).mode & 0o777, 0o600);
  writeStateBufferSync(root, 'events/buffer.bin', Buffer.from([1, 2, 3]));
  assert.deepEqual(fs.readFileSync(statePath(root, 'events/buffer.bin')), Buffer.from([1, 2, 3]));

  writeStateJsonSync(root, rel, { a: 2 });
  assert.deepEqual(readStateJsonSync(root, rel, null), { a: 2 });

  assert.deepEqual(readStateJsonSync(root, 'events/missing.json', { fallback: true }), { fallback: true });
  assert.equal(readStateJsonSync(root, 'events/missing.json'), null);
  assert.equal(readStateJsonResultSync(root, 'events/missing.json').status, 'missing');

  const corruptRel = 'events/corrupt.json';
  fs.writeFileSync(statePath(root, corruptRel), '{broken');
  assert.deepEqual(readStateJsonSync(root, corruptRel, { recovered: false }), { recovered: false });
  const corrupt = readStateJsonResultSync(root, corruptRel);
  assert.equal(corrupt.status, 'corrupt');
  assert.equal(corrupt.value, null);
  assert.ok(corrupt.error instanceof Error);

  const updated = updateStateJsonSync(root, corruptRel, (current) => ({ count: (current?.count ?? 0) + 1 }));
  assert.deepEqual(updated, { count: 1 });
  assert.deepEqual(readStateJsonSync(root, corruptRel, null), { count: 1 });

  const kept = updateStateJsonSync(root, corruptRel, () => undefined);
  assert.deepEqual(kept, { count: 1 });
  assert.deepEqual(readStateJsonSync(root, corruptRel, null), { count: 1 });

  assert.throws(() => updateStateJsonSync(root, corruptRel, () => { throw new Error('updater boom'); }), /updater boom/);
  assert.deepEqual(readStateJsonSync(root, corruptRel, null), { count: 1 });
  assert.deepEqual(updateStateJsonSync(root, corruptRel, (current) => ({ count: current.count + 1 })), { count: 2 });

  assert.throws(() => writeStateJsonSync(root, '../escape.json', { x: 1 }), /state path is invalid/);
  assert.equal(fs.existsSync(path.join(stateRoot(root), '..', 'escape.json')), false);
});

test('failed atomic write keeps the previous value and removes its temp file', (t) => {
  const root = makeRoot(t);
  const rel = 'events/keep.json';
  writeStateJsonSync(root, rel, { ok: true });
  assert.throws(() => writeStateBufferSync(root, rel, Symbol('not-writable')));
  assert.deepEqual(readStateJsonSync(root, rel, null), { ok: true });
  const leftovers = fs.readdirSync(statePath(root, 'events')).filter((name) => name.includes('.tmp'));
  assert.deepEqual(leftovers, []);
});

test('appendStateLineSync writes newline-terminated JSONL and repairs missing trailing newlines', (t) => {
  const root = makeRoot(t);
  const rel = 'events/log.jsonl';
  appendStateLineSync(root, rel, { n: 1 });
  appendStateLineSync(root, rel, '{"n":2}');
  appendStateLineSync(root, rel, { n: 3 });
  const lines = readStateTextSync(root, rel).trimEnd().split('\n');
  assert.deepEqual(lines.map((line) => JSON.parse(line)), [{ n: 1 }, { n: 2 }, { n: 3 }]);

  const other = 'events/no-newline.log';
  fs.mkdirSync(statePath(root, 'events'), { recursive: true });
  fs.writeFileSync(statePath(root, other), 'first');
  appendStateLineSync(root, other, 'second');
  assert.equal(readStateTextSync(root, other), 'first\nsecond\n');
});

test('state locks are reentrant, released on errors, and only remove their own file', (t) => {
  const root = makeRoot(t);
  const result = withStateLockSync(root, 'reentrant', () => {
    const lockFile = path.join(stateRoot(root), 'locks', 'reentrant.lock');
    assert.equal(fs.existsSync(lockFile), true);
    return withStateLockSync(root, 'reentrant', () => {
      const value = updateStateJsonSync(root, 'counters/c.json', (current) => ({ count: (current?.count ?? 0) + 1 }), { lock: 'reentrant' });
      assert.deepEqual(value, { count: 1 });
      return 42;
    });
  });
  assert.equal(result, 42);
  assert.equal(fs.existsSync(path.join(stateRoot(root), 'locks', 'reentrant.lock')), false);

  assert.throws(() => withStateLockSync(root, 'throwing', () => { throw new Error('boom'); }), /boom/);
  assert.equal(fs.existsSync(path.join(stateRoot(root), 'locks', 'throwing.lock')), false);
  assert.equal(withStateLockSync(root, 'throwing', () => 'ok'), 'ok');

  const stolen = path.join(stateRoot(root), 'locks', 'stolen.lock');
  withStateLockSync(root, 'stolen', () => {
    fs.writeFileSync(stolen, JSON.stringify({ pid: process.pid, token: 'another-owner' }));
  });
  assert.equal(fs.existsSync(stolen), true, 'a lock replaced by another owner is not deleted');
  fs.rmSync(stolen, { force: true });
});

test('state locks time out on live owners and take over stale locks', (t) => {
  const root = makeRoot(t);
  const locksDir = path.join(stateRoot(root), 'locks');
  fs.mkdirSync(locksDir, { recursive: true });

  const liveFile = path.join(locksDir, 'busy.lock');
  fs.writeFileSync(liveFile, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
  assert.throws(
    () => withStateLockSync(root, 'busy', () => 'never', { timeoutMs: 30 }),
    (error) => error?.code === 'STATE_LOCKED' && /state lock is busy: busy/.test(error.message),
  );
  assert.equal(fs.existsSync(liveFile), true);
  assert.equal(JSON.parse(fs.readFileSync(liveFile, 'utf8')).pid, process.pid);

  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(liveFile, old, old);
  assert.throws(() => withStateLockSync(root, 'busy', () => 'never', { timeoutMs: 30 }), /state lock is busy/);
  fs.rmSync(liveFile, { force: true });

  const deadFile = path.join(locksDir, 'dead.lock');
  fs.writeFileSync(deadFile, JSON.stringify({ pid: 2147483647, at: new Date().toISOString() }));
  assert.equal(withStateLockSync(root, 'dead', () => 'taken'), 'taken');
  assert.equal(fs.existsSync(deadFile), false);

  const unknownFile = path.join(locksDir, 'unknown.lock');
  fs.writeFileSync(unknownFile, '');
  fs.utimesSync(unknownFile, old, old);
  assert.equal(withStateLockSync(root, 'unknown', () => 'taken', { staleMs: 1000 }), 'taken');
  assert.equal(fs.existsSync(unknownFile), false);

  const transient = fs.readdirSync(locksDir).filter((name) => name.includes('.stale.'));
  assert.deepEqual(transient, []);
});

test('state locks and writes stay consistent across child processes', async (t) => {
  const root = makeRoot(t);
  const coreUrl = pathToFileURL(path.resolve('lib/state/core.js')).href;
  const workers = 3;
  const increments = 25;
  const appends = 10;
  const scripts = Array.from({ length: workers }, (_, index) => `
    import { updateStateJsonSync, appendStateLineSync } from ${JSON.stringify(coreUrl)};
    const root = ${JSON.stringify(root)};
    for (let i = 0; i < ${increments}; i += 1) {
      updateStateJsonSync(root, 'counters/shared.json', (current) => ({ count: (Number.isInteger(current?.count) ? current.count : 0) + 1 }), { lock: 'shared-counter' });
    }
    for (let i = 0; i < ${appends}; i += 1) {
      appendStateLineSync(root, 'events/shared.jsonl', { worker: ${index}, i }, { lock: 'shared-log' });
    }
  `);
  await Promise.all(scripts.map(runWorker));

  assert.deepEqual(readStateJsonSync(root, 'counters/shared.json', null), { count: workers * increments });
  const lines = readStateTextSync(root, 'events/shared.jsonl').trimEnd().split('\n');
  assert.equal(lines.length, workers * appends);
  const parsed = lines.map((line) => JSON.parse(line));
  for (let worker = 0; worker < workers; worker += 1) {
    const mine = parsed.filter((row) => row.worker === worker).map((row) => row.i).sort((a, b) => a - b);
    assert.deepEqual(mine, Array.from({ length: appends }, (_, i) => i));
  }
  assert.deepEqual(readStateJsonResultSync(root, 'counters/shared.json').status, 'ok');
});

test('listStateFilesSync and removeStatePathSync manage state paths safely', (t) => {
  const root = makeRoot(t);
  assert.equal(ensureStateDir(root, 'events/a.json'), statePath(root, 'events'));
  writeStateJsonSync(root, 'events/b.json', { b: 1 });
  writeStateJsonSync(root, 'instances/alpha.json', { id: 'alpha' });
  fs.mkdirSync(path.join(stateRoot(root), 'locks'), { recursive: true });
  fs.writeFileSync(path.join(stateRoot(root), 'locks', 'x.lock'), '{}');
  fs.writeFileSync(statePath(root, 'events/stale.tmp'), 'tmp');

  assert.deepEqual(listStateFilesSync(root), ['events/b.json', 'instances/alpha.json']);
  assert.deepEqual(listStateFilesSync(root, 'events'), ['b.json']);
  assert.deepEqual(listStateFilesSync(root, 'missing'), []);

  removeStatePathSync(root, 'events/b.json');
  assert.equal(readStateJsonSync(root, 'events/b.json', null), null);
  removeStatePathSync(root, 'events/b.json');
  removeStatePathSync(root, 'events', { lock: 'events' });
  assert.equal(fs.existsSync(statePath(root, 'events')), false);
});
