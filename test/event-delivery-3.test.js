import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEventBus } from '../lib/events.js';

test('event delivery retains newly synced events when the local write fails', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-failed-publish-'));
  const local = createEventBus({root});
  const remote = createEventBus({root});
  t.after(() => {
    remote.dispose();
    local.dispose();
    fs.rmSync(root, {recursive:true, force:true});
  });
  const seen = [];
  local.subscribe(event => seen.push(event.type));
  remote.publish('remote.first');
  remote.publish('remote.second');
  assert.throws(() => local.publish('invalid', {value:1n}), TypeError);
  assert.deepEqual(seen, ['remote.first', 'remote.second']);
  assert.equal(local.history().length, 2);
  assert.equal(local.publish('local.next').seq, 3);
  assert.deepEqual(seen, ['remote.first', 'remote.second', 'local.next']);
  assert.deepEqual(remote.history().map(event => event.type), seen);
});
