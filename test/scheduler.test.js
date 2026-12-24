import test from 'node:test';
import assert from 'node:assert/strict';
import { mapConcurrent, retryOnRateLimit, isRateLimitError } from '../lib/scheduler.js';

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

test('mapConcurrent enforces maxCalls and stops launching lanes after abort', async () => {
  await assert.rejects(
    () => mapConcurrent([1, 2, 3], async (value) => value, { concurrency: 2, maxCalls: 2 }),
    (error) => error.name === 'BudgetError' && /call budget exhausted/.test(error.message),
  );
  const controller = new AbortController();
  let seen = 0;
  const running = mapConcurrent([1, 2, 3], async (value) => {
    seen += 1;
    if (value === 1) controller.abort();
    return value;
  }, { concurrency: 1, signal: controller.signal });
  await assert.rejects(() => running, (error) => error.name === 'AbortError');
  assert.equal(seen, 1);
});

test('retryOnRateLimit retries only throttling errors with bounded attempts', async () => {
  let attempts = 0;
  const value = await retryOnRateLimit(async () => {
    attempts += 1;
    if (attempts < 3) throw Object.assign(new Error('HTTP 429 rate limit'), { status: 429 });
    return 'ok';
  }, { retries: 2, baseDelayMs: 1 });
  assert.equal(value, 'ok');
  assert.equal(attempts, 3);
  let nonRate = 0;
  await assert.rejects(() => retryOnRateLimit(async () => { nonRate += 1; throw new Error('HTTP 401'); }, { retries: 5, baseDelayMs: 1 }), /401/);
  assert.equal(nonRate, 1);
  assert.equal(isRateLimitError({ status: 429 }), true);
  assert.equal(isRateLimitError({ message: 'too many requests' }), true);
  assert.equal(isRateLimitError({ message: 'unauthorized' }), false);
});
