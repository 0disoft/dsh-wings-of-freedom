import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { createEventBus } from '../lib/events.js';

test('manual and forced unsubscribe discard queued events but only forced closure notifies', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-unsubscribe-'));
  const bus = createEventBus({root, durablePollMs:60000});
  t.after(() => {
    bus.dispose();
    fs.rmSync(root, {recursive:true, force:true});
  });
  const seen = [];
  const reasons = [];
  const listener = event => {
    seen.push(event.seq);
    return Promise.resolve();
  };
  const options = {async:true, maxQueue:1, onClose:reason => reasons.push(reason)};
  const manual = bus.subscribe(listener, options);
  const forced = bus.subscribe(listener, options);
  const poll = bus._durablePollTimer;
  assert.ok(poll);
  bus.publish('first');
  bus.publish('queued');
  assert.equal(bus.unsubscribe(listener), true);
  assert.equal(bus.unsubscribe(manual), false);
  assert.equal(bus._durablePollTimer, poll);
  assert.deepEqual(reasons, []);
  bus.publish('overflow');
  assert.equal(bus.subscriberCount, 0);
  assert.equal(bus._durablePollTimer, null);
  assert.equal(bus.unsubscribe(forced), false);
  await setImmediate();
  assert.deepEqual(seen, [1, 1]);
  assert.deepEqual(reasons, ['slow-consumer']);
});
