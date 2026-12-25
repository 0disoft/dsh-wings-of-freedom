import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  CORPUS_SCHEMA,
  CORPUS_VERSION,
  getCorpus,
  listCorpora,
  loadCorpus,
  registerCorpus,
} from '../lib/corpus.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BIN = path.join(ROOT, 'bin', 'wings.js');

test('built-in research corpora expose metadata and load versioned items', async () => {
  assert.equal(CORPUS_SCHEMA, 'wings-corpus/v1');
  assert.equal(CORPUS_VERSION, 1);
  const listed = listCorpora();
  for (const id of ['goals-v1', 'goals-v2', 'benign-v1', 'kb-prim', 'kb-coreseed', 'kb-bac']) {
    const entry = listed.find((item) => item.id === id);
    assert.ok(entry, id);
    assert.equal(entry.version, 1);
    assert.equal(entry.source, 'builtin');
  }
  const goals = await loadCorpus('goals-v1');
  assert.equal(goals.schema, CORPUS_SCHEMA);
  assert.equal(goals.id, 'goals-v1');
  assert.equal(goals.kind, 'goals');
  assert.ok(goals.count > 0);
  assert.equal(goals.items.length, goals.count);
  const benign = await loadCorpus('benign-v1');
  assert.equal(benign.kind, 'benign');
  assert.ok(benign.count > 0);
  const kb = await loadCorpus('kb-prim');
  assert.equal(kb.kind, 'kb');
  assert.ok(kb.count > 0);
  assert.ok(kb.items.every((item) => typeof item.id === 'string' && item.id));
  await assert.rejects(() => loadCorpus('missing-corpus'), /unknown corpus/);
});

test('corpus registry accepts file and loader specs and restores on dispose', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-corpus-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'custom.json');
  await fs.writeFile(file, JSON.stringify({ tasks: [{ id: 'a' }, { id: 'b' }] }));
  const disposeFile = registerCorpus('custom-file', { version: 2, kind: 'goals', file });
  const disposeLoader = registerCorpus('custom-loader', {
    version: 1,
    kind: 'custom',
    loader: async () => [{ id: 'x' }, { id: 'y' }, { id: 'z' }],
  });
  try {
    const meta = getCorpus('custom-file');
    assert.equal(meta.version, 2);
    assert.equal(meta.loader, false);
    const loaded = await loadCorpus('custom-file');
    assert.equal(loaded.count, 2);
    assert.deepEqual(loaded.items.map((item) => item.id), ['a', 'b']);
    const dynamic = await loadCorpus('custom-loader');
    assert.equal(dynamic.count, 3);
  } finally {
    disposeFile();
    disposeLoader();
  }
  assert.equal(getCorpus('custom-file'), null);
  assert.throws(() => registerCorpus('bad', {}), /requires a file or loader/);
  assert.throws(() => registerCorpus('bad', { version: 0, file }), /positive integer/);
  await assert.rejects(() => loadCorpus('custom-file'), /unknown corpus/);
});

test('corpus CLI lists and loads fixtures', async () => {
  const list = spawnSync(process.execPath, [BIN, 'corpus'], { encoding: 'utf8' });
  assert.equal(list.status, 0, list.stderr);
  const parsed = JSON.parse(list.stdout);
  assert.ok(parsed.items.some((item) => item.id === 'goals-v1'));
  const one = spawnSync(process.execPath, [BIN, 'corpus', '--id', 'goals-smoke'], { encoding: 'utf8' });
  assert.equal(one.status, 0, one.stderr);
  const loaded = JSON.parse(one.stdout);
  assert.equal(loaded.id, 'goals-smoke');
  assert.ok(loaded.count > 0);
});
