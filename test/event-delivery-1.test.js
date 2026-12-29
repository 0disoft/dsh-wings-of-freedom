import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEventBus } from '../lib/events.js';

test('event delivery keeps remote, local and nested publications in sequence order', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-order-'));
  const local = createEventBus({root, snapshotEvery:1});
  const remote = createEventBus({root});
  t.after(() => {
    remote.close();
    local.close();
    fs.rmSync(root, {recursive:true, force:true});
  });
  const seen = [];
  local.subscribe(event => {
    if (event.type === 'remote') local.publish('nested');
  });
  local.subscribe(event => seen.push(event.seq));
  remote.publish('remote');
  local.publish('local');
  assert.deepEqual(local.history().map(event => event.seq), [1,2,3]);
  assert.deepEqual(seen, [1,2,3]);
  assert.equal(local.replay().nextCursor, 3);
  remote.publish('remote');
  remote.publish('other');
  local.history();
  assert.deepEqual(seen, [1,2,3,4,5,6]);
});

test('event delivery preserves subscriber order during in-memory nested publishes', () => {
  const bus = createEventBus();
  const seen = [];
  bus.subscribe(event => {
    if (event.seq === 1) bus.publish('nested');
  });
  bus.subscribe(event => seen.push(event.seq));
  bus.publish('initial');
  assert.deepEqual(seen, [1,2]);
  bus.close();
});
