import test from 'node:test';
import assert from 'node:assert/strict';
import { forecastBudgets } from '../lib/forecast.js';

test('budget aggregation keeps independent windows, global rules and overlapping scope matches', () => {
  const now = Date.UTC(2026, 0, 1);
  let lookups = 0;
  const context = { get project() { lookups++; return 7; } };
  const events = [0, 1000, 1001, -1].map(age => ({
    type:'response.completed', at:new Date(now - age).toISOString(),
    scope:'direct', context, data:{usage:{cost:1, total:5}},
  }));
  const shared = {scopeLevel:'project', matchedId:'7', limitUsd:10};
  const budgets = [
    {...shared, scope:' direct ', windowSeconds:1},
    {...shared, scope:'direct', windowSeconds:2},
    {...shared, scope:'indirect'},
    {scope:'', limitUsd:10},
    ...Array.from({length:50}, (_, i) => ({...shared, scope:'other'+i, scopeId:100+i})),
  ];
  const results = forecastBudgets({events, budgets, now});
  assert.equal(results.length, budgets.length);
  assert.deepEqual(results.slice(0, 4).map(r => [r.scope, r.matchedRequests, r.usedUsd, r.tokens]), [
    ['direct', 3, 3, 15], ['indirect', 3, 3, 15], ['', 3, 3, 15], [' direct ', 2, 2, 10],
  ]);
  assert.ok(results.slice(4).every(r => r.matchedRequests === 0));
  assert.ok(lookups <= events.length);
});
