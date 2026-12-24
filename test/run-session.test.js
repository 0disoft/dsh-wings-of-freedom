import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { executeEvolutionRun } from '../lib/run-session.js';

test('run-session persists budget, elapsed time, calls, and failure metadata', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-run-session-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const startedAtMs = Date.now() - 5;
  const { store, result, failures, elapsedMs } = await executeEvolutionRun({
    ctx: null,
    cfg: { mode: 'offline', generations: 1, population: 2, maxTargetCalls: 7, concurrency: 2 },
    goal: 'run session metadata fixture',
    root,
    runId: 'meta-run',
    seed: 'meta-seed',
    startedAtMs,
  });
  assert.equal(result.promptOnly, true);
  assert.equal(failures, 0);
  assert.ok(elapsedMs >= 0);
  const meta = JSON.parse(await fs.readFile(path.join(store.dir, 'meta.json'), 'utf8'));
  assert.equal(meta.runId, 'meta-run');
  assert.equal(meta.stopped, result.stopped);
  assert.equal(meta.failures, 0);
  assert.ok(meta.elapsedMs >= 0);
  assert.deepEqual(meta.budget, { maxTargetCalls: 7, generations: 1, population: 2, concurrency: 2 });
  assert.equal(meta.calls.target, 0);
  assert.deepEqual(meta.tokens, { input: 0, cached: 0, output: 0, total: 0 });
});
