import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeUsage } from '../lib/forecast.js';

test('usage groups preserve declared totals, zero usage and per-event cost rounding', () => {
  const now = Date.UTC(2026, 0, 1);
  const events = [
    {input:3, cached:1, output:2, total:8, cost:0.0000000006},
    {input:2, cached:3, output:1, cost:0.0000000006},
    null,
  ].map(usage => ({
    type:'response.completed', at:new Date(now).toISOString(), scope:'demo',
    data:{model:'example', usage},
  }));
  const summary = summarizeUsage({events, now, windowMs:1000, buckets:2});
  const expected = {input:5, cached:3, output:3, total:11};
  assert.deepEqual(summary.tokens, expected);
  assert.equal(summary.requestsWithUsage, 2);
  assert.equal(summary.requestsWithCost, 2);
  assert.equal(summary.costUsd, 0.000000001);
  assert.deepEqual(summary.series[0].tokens, {input:0, cached:0, output:0, total:0});
  for (const group of [summary.byScope[0], summary.byModel[0], summary.series[1]]) {
    assert.equal(group.requests, 3);
    assert.deepEqual(group.tokens, expected);
    assert.equal(group.costUsd, 0.000000002);
  }
});
