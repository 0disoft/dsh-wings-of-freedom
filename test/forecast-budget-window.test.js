import test from 'node:test';
import assert from 'node:assert/strict';
import { forecastBudgets } from '../lib/forecast.js';

test('budget resets shift the inclusive start while invalid durations use the report window', () => {
  const now = Date.UTC(2026, 0, 1);
  const resetsAt = new Date(now + 500).toISOString();
  const events = [1001, 1000, 500, 0, -1].map(age => ({
    type:'response.completed', at:new Date(now - age).toISOString(), scope:'app',
    data:{usage:{cost:1, total:3}},
  }));
  const budgets = [
    {scope:'app', limitUsd:4, windowSeconds:'1.5', resetsAt},
    {scope:'app', limitUsd:4, windowSeconds:0.25},
  ];
  const result = forecastBudgets({now, events, budgets, windowMs:500, warnRatio:0.75});
  assert.deepEqual(result.map(row => [
    row.windowSeconds, row.matchedRequests, row.tokens, row.usedUsd, row.risk,
  ]), [[1.5, 3, 9, 3, 'warn'], [0.5, 2, 6, 2, 'ok']]);
  assert.equal(result[0].resetsAt, resetsAt);
  assert.equal(result[0].burnRateUsdPerHour, 10800);
  assert.equal(result[0].projectedWindowCostUsd, 4.5);
});
