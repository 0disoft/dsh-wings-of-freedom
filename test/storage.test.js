import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  RUN_SCHEMA_VERSION,
  openRun,
  listRuns,
  listRunsPage,
  rebuildRunIndex,
  pruneRuns,
  runIndexPath,
  compareRuns,
} from '../lib/store.js';
import {
  saveProfile,
  listProfiles,
  listProfilesPage,
  rebuildProfileIndex,
  pruneProfiles,
  profilesIndexPath,
} from '../lib/profile.js';
import { readIndex, updateIndex, writeIndex } from '../lib/index-file.js';

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function makeRun(root, id, { goal = `${id} goal`, score = 4, size = 0 } = {}) {
  const dir = path.join(root, 'runs', id);
  await fs.mkdir(dir, { recursive: true });
  if (score !== null) {
    await fs.writeFile(path.join(dir, 'best.json'), JSON.stringify({ goal, best: { score } }), 'utf8');
    if (size) await fs.writeFile(path.join(dir, 'report.md'), 'x'.repeat(size), 'utf8');
  }
  return dir;
}

test('run index is lazily backfilled, rebuilt, and safe for old run files', async (t) => {
  const root = await tmp('wings-run-index-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await makeRun(root, 'old-a', { goal: 'old a', score: 3 });
  await makeRun(root, 'old-b', { goal: 'old b', score: 5 });

  const rows = await listRuns(root, 10);
  assert.deepEqual(rows.map((row) => row.id), ['old-b', 'old-a']);
  assert.equal(rows[0].goal, 'old b');
  assert.equal(rows[0].bestScore, 5);
  const afterLazy = await readIndex(runIndexPath(root));
  assert.equal(afterLazy.entries['old-a'].finished, true);
  assert.equal(afterLazy.entries['old-b'].schemaVersion, RUN_SCHEMA_VERSION);

  await fs.rm(runIndexPath(root), { force: true });
  const migrated = await rebuildRunIndex(root);
  assert.equal(migrated.indexed, 2);
  assert.equal((await readIndex(runIndexPath(root))).entries['old-a'].bestScore, 3);
  assert.deepEqual(await rebuildRunIndex(root), migrated);

  await fs.writeFile(path.join(root, 'runs', 'old-a', 'best.json'), '{broken', 'utf8');
  await fs.rm(runIndexPath(root), { force: true });
  const damaged = await listRuns(root, 10);
  assert.equal(damaged.find((row) => row.id === 'old-a').bestScore, null);
});

test('run index writes keep concurrent updates and remain valid JSON', async (t) => {
  const root = await tmp('wings-index-lock-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = runIndexPath(root);
  await Promise.all(Array.from({ length: 40 }, (_, i) => updateIndex(file, `run-${i}`, { finished: false, index: i })));
  const index = await readIndex(file);
  assert.equal(Object.keys(index.entries).length, 40);
  assert.equal(index.entries['run-39'].index, 39);
  const raw = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(raw.version, 1);
});

test('run listing paginates in the existing reverse-name order', async (t) => {
  const root = await tmp('wings-run-page-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (let i = 0; i < 5; i += 1) await makeRun(root, `run-${i}`, { goal: `goal ${i}`, score: i });
  const first = await listRunsPage(root, { limit: 2, offset: 0 });
  assert.deepEqual(first.rows.map((row) => row.id), ['run-4', 'run-3']);
  assert.equal(first.total, 5);
  assert.equal(first.nextOffset, 2);
  const second = await listRunsPage(root, { limit: 2, offset: first.nextOffset });
  assert.deepEqual(second.rows.map((row) => row.id), ['run-2', 'run-1']);
  assert.equal(second.nextOffset, 4);
  const last = await listRunsPage(root, { limit: 2, offset: second.nextOffset });
  assert.deepEqual(last.rows.map((row) => row.id), ['run-0']);
  assert.equal(last.nextOffset, null);
  assert.deepEqual((await listRuns(root, 2)).map((row) => row.id), ['run-4', 'run-3']);
});

test('run listing handles a 1,000-run fixture with stable pagination', async (t) => {
  const root = await tmp('wings-run-1000-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await Promise.all(Array.from({ length: 1000 }, (_, i) => fs.mkdir(path.join(root, 'runs', `run-${String(i).padStart(4, '0')}`), { recursive: true })));
  const first = await listRunsPage(root, { limit: 10, offset: 0 });
  assert.equal(first.total, 1000);
  assert.equal(first.rows.length, 10);
  assert.equal(first.rows[0].id, 'run-0999');
  assert.equal(first.nextOffset, 10);
  const last = await listRunsPage(root, { limit: 10, offset: 990 });
  assert.equal(last.rows[0].id, 'run-0009');
  assert.equal(last.rows.at(-1).id, 'run-0000');
  assert.equal(last.nextOffset, null);
});

test('openRun stamps schema version and finish updates the index', async (t) => {
  const root = await tmp('wings-run-schema-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = await openRun(root, 'schema-run');
  await store.meta({ goal: 'schema goal', startedAt: new Date().toISOString() });
  const meta = JSON.parse(await fs.readFile(path.join(store.dir, 'meta.json'), 'utf8'));
  assert.equal(meta.schemaVersion, RUN_SCHEMA_VERSION);
  await store.finish({ goal: 'schema goal', backend: 'offline', best: { score: 4, prompt: 'P', genome: {} }, history: [], artifacts: [] });
  const index = await readIndex(runIndexPath(root));
  assert.equal(index.entries['schema-run'].finished, true);
  assert.equal(index.entries['schema-run'].bestScore, 4);
});

test('listRunsPage exposes the goal of an unfinished run', async (t) => {
  const root = await tmp('wings-run-unfinished-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = await openRun(root, 'unfinished-run');
  await store.meta({ goal: 'unfinished goal', startedAt: new Date().toISOString() });
  const page = await listRunsPage(root, { limit: 10 });
  const row = page.rows.find((item) => item.id === 'unfinished-run');
  assert.equal(row.goal, 'unfinished goal');
  assert.equal(row.bestScore, null);
});

test('pruneRuns supports dry-run, keep, age, size, and cleans index orphans', async (t) => {
  const root = await tmp('wings-prune-runs-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  for (let i = 1; i <= 4; i += 1) {
    const dir = await makeRun(root, `run-${i}`, { score: i, size: 500 });
    await fs.utimes(dir, old, old);
  }
  await writeIndex(runIndexPath(root), { 'run-1': { finished: true }, 'missing-run': { finished: true } });
  const dry = await pruneRuns(root, { keep: 3, dryRun: true });
  assert.deepEqual(dry.removed, ['run-1']);
  assert.equal(dry.freedBytes > 0, true);
  assert.equal(await fs.stat(path.join(root, 'runs', 'run-1')).then(() => true), true);
  assert.ok((await readIndex(runIndexPath(root))).entries['missing-run']);

  const pruned = await pruneRuns(root, { keep: 3 });
  assert.deepEqual(pruned.removed, ['run-1']);
  const index = await readIndex(runIndexPath(root));
  assert.deepEqual(Object.keys(index.entries), []);
  await listRuns(root, 10);
  assert.deepEqual(Object.keys((await readIndex(runIndexPath(root))).entries).sort(), ['run-2', 'run-3', 'run-4']);
  assert.equal(await fs.stat(path.join(root, 'runs', 'run-1')).then(() => true, () => false), false);

  const byAge = await pruneRuns(root, { keep: 10, maxAgeDays: 7 });
  assert.deepEqual(byAge.removed.sort(), ['run-2', 'run-3', 'run-4']);
});

test('pruneRuns maxBytes removes oldest runs but protects the newest', async (t) => {
  const root = await tmp('wings-prune-bytes-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (let i = 1; i <= 4; i += 1) {
    const dir = await makeRun(root, `run-${i}`, { score: i, size: 400 });
    const stamp = new Date(Date.now() - (5 - i) * 60 * 1000);
    await fs.utimes(dir, stamp, stamp);
  }
  const result = await pruneRuns(root, { keep: 10, maxBytes: 500 });
  assert.deepEqual(result.removed, ['run-1', 'run-2', 'run-3']);
  assert.equal(await fs.stat(path.join(root, 'runs', 'run-4')).then(() => true), true);
  const tiny = await pruneRuns(root, { keep: 10, maxBytes: 1 });
  assert.deepEqual(tiny.removed, []);
});

test('profile index paginates, migrates, and applies keep/age/size retention', async (t) => {
  const root = await tmp('wings-profile-index-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (let i = 1; i <= 4; i += 1) {
    await saveProfile(root, { model: 'm', space: { s: ['v'] }, traceChars: 100 }, { id: `p-${i}` });
  }
  const index = await readIndex(profilesIndexPath(root));
  assert.equal(index.entries['p-1.json'].schemaVersion, 1);
  await fs.rm(profilesIndexPath(root), { force: true });
  const page = await listProfilesPage(root, { limit: 2, offset: 0 });
  assert.deepEqual(page.rows.map((row) => row.id), ['p-4', 'p-3']);
  assert.equal(page.nextOffset, 2);
  assert.equal(page.total, 4);
  assert.deepEqual((await listProfiles(root, { limit: 10 })).map((row) => row.id), ['p-4', 'p-3', 'p-2', 'p-1']);
  const rebuilt = await rebuildProfileIndex(root);
  assert.equal(rebuilt.indexed, 4);

  const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  for (const name of ['p-1.json', 'p-2.json']) await fs.utimes(path.join(root, 'profiles', name), old, old);
  const dry = await pruneProfiles(root, { maxAgeDays: 7, dryRun: true });
  assert.deepEqual(dry.removed.sort(), ['p-1.json', 'p-2.json']);
  const pruned = await pruneProfiles(root, { maxAgeDays: 7 });
  assert.deepEqual(pruned.removed.sort(), ['p-1.json', 'p-2.json']);
  assert.deepEqual((await listProfiles(root, { limit: 10 })).map((row) => row.id), ['p-4', 'p-3']);
  const keep = await pruneProfiles(root, { keep: 1 });
  assert.deepEqual(keep.removed, ['p-3.json']);
});

test('compareRuns reports score, calls, tokens, and artifacts for two runs', async (t) => {
  const root = await tmp('wings-compare-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dirA = path.join(root, 'runs', 'run-a');
  const dirB = path.join(root, 'runs', 'run-b');
  await fs.mkdir(dirA, { recursive: true });
  await fs.mkdir(dirB, { recursive: true });
  await fs.writeFile(path.join(dirA, 'best.json'), JSON.stringify({
    goal: 'goal a', best: { score: 3, raw: 3.4, prompt: 'prompt a' }, history: [{ gen: 0 }],
    calls: { target: 10, judge: 2, tokens: { input: 100, cached: 20, output: 50, total: 150 } },
    artifacts: [{ kind: 'response', label: 'best-response', text: 'answer a' }], backend: 'offline',
  }));
  await fs.writeFile(path.join(dirB, 'best.json'), JSON.stringify({
    goal: 'goal b', best: { score: 5, raw: 4.8, prompt: 'prompt bb' }, history: [{ gen: 0 }, { gen: 1 }],
    calls: { target: 7, judge: 1, tokens: { input: 40, cached: 0, output: 20, total: 60 } },
    artifacts: [{ kind: 'response', label: 'best-response', text: 'answer bb' }, { kind: 'amplified', label: 'amp', text: 'amp' }], backend: 'harness',
  }));
  const out = await compareRuns(root, 'run-a', 'run-b');
  assert.equal(out.a.bestScore, 3);
  assert.equal(out.b.bestScore, 5);
  assert.equal(out.a.tokens.total, 150);
  assert.equal(out.b.tokens.total, 60);
  assert.equal(out.a.targetCalls, 10);
  assert.equal(out.b.artifactCount, 2);
  assert.equal(out.delta.bestScore, 2);
  assert.equal(out.delta.tokens, -90);
  const dirEmpty = path.join(root, 'runs', 'run-empty');
  await fs.mkdir(dirEmpty, { recursive: true });
  await fs.writeFile(path.join(dirEmpty, 'meta.json'), JSON.stringify({ goal: 'empty run' }));
  const empty = await compareRuns(root, 'run-empty', 'run-b');
  assert.equal(empty.a.bestScore, null);
  assert.equal(empty.delta.bestScore, null);
  assert.equal(empty.delta.targetCalls, null);
  await assert.rejects(() => compareRuns(root, 'run-a', ''), /two run ids/);
});
