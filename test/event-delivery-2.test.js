import test from 'node:test';
import assert from 'node:assert/strict';
import { createEventBus } from '../lib/events.js';

test('event delivery isolates rejected promises from default subscribers and close hooks', async () => {
  const bus = createEventBus();
  const seen = [];
  const closed = [];
  bus.subscribe(async () => { throw Error('subscriber failed'); }, {
    onClose: async reason => {
      closed.push(reason);
      throw Error('cleanup failed');
    },
  });
  bus.subscribe(event => seen.push(event.seq));
  bus.publish('one');
  bus.publish('two');
  assert.deepEqual(seen, [1,2]);
  bus.dispose();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(closed, ['disposed']);
  assert.equal(bus.subscriberCount, 0);
});
