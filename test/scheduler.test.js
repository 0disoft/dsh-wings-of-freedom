import test from 'node:test';
import assert from 'node:assert/strict';
import { mapConcurrent } from '../lib/scheduler.js';

test('mapConcurrent bounds active workers and preserves input order', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let active = 0;
  let peak = 0;
  const run = mapConcurrent([1, 2, 3, 4], async (value) => {
    active += 1;
    peak = Math.max(peak, active);
    if (value === 1) await gate;
    active -= 1;
    return value * 10;
  }, { concurrency: 2 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(peak, 2);
  release();
  assert.deepEqual(await run, [10, 20, 30, 40]);
});

test('mapConcurrent defaults to sequential execution', async () => {
  let active = 0;
  let peak = 0;
  const out = await mapConcurrent([1, 2, 3], async (value) => {
    active += 1;
    peak = Math.max(peak, active);
    await Promise.resolve();
    active -= 1;
    return value;
  });
  assert.equal(peak, 1);
  assert.deepEqual(out, [1, 2, 3]);
});

test('mapConcurrent propagates a worker error', async () => {
  await assert.rejects(
    () => mapConcurrent([1, 2], async () => { throw new Error('worker failed'); }, { concurrency: 2 }),
    /worker failed/,
  );
});
