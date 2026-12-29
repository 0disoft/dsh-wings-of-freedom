import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEventBus } from '../lib/events.js';
import { readStateJsonSync, writeStateJsonSync } from '../lib/state/core.js';

test('restart restores only known counters and preserves scoped job transitions', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-counters-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const writer = createEventBus({root});
  const {snapshot} = writer.state.files;
  writer.publish('request.matched', {scope:'demo'});
  writer.publish('response.completed', {
    scope:'demo', status:503, elapsedMs:72, bytes:{request:1, response:3, total:4},
    usage:{input:8, cached:2, output:4, total:12, cost:0.125},
  });
  writer.publish('job.running', {scope:'demo', jobId:'job'});
  writer.close();
  const saved = readStateJsonSync(root, snapshot);
  const expected = structuredClone(saved.metrics);
  saved.metrics.tokens.input = '8';
  saved.metrics.requests.inFlight = -1;
  saved.metrics.cost.extra = 8;
  saved.metrics.scopes.demo.tokens.cached = '2';
  saved.metrics.scopes.demo.jobs.done = 'NaN';
  saved.metrics.scopes.demo.jobs.total = 17;
  saved.metrics.scopes.demo.costUsd = '0.125';
  writeStateJsonSync(root, snapshot, saved);

  const reader = createEventBus({root});
  try {
    reader.flush();
    assert.deepEqual(readStateJsonSync(root, snapshot).metrics, expected);
    reader.publish('job.done', {jobId:'job'});
    const metrics = reader.metrics();
    assert.equal(metrics.jobs.total, 1);
    assert.equal(metrics.scopes.demo.jobs.running, 0);
    assert.equal(metrics.scopes.demo.jobs.done, 1);
  } finally {
    reader.close();
  }
});
