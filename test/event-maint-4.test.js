import test from 'node:test';
import assert from 'node:assert/strict';
import { createEventBus } from '../lib/events.js';

test('history and replay page matching events without sharing payloads or counting unrelated rows', () => {
  const bus = createEventBus({capacity:5});
  try {
    for (const scope of ['x', 'a', 'b', 'a', 'a', 'b']) bus.publish('retry', {scope});
    const options = {scope:'a', types:['retry'], limit:2};
    const history = bus.history({...options, cursor:'1'});
    const page = bus.replay(1, options);
    assert.deepEqual(history.map(event => event.seq), [2, 4]);
    assert.deepEqual(page.events, history);
    assert.equal(page.hasMore, true);
    assert.equal(page.nextCursor, 4);
    history[0].data.scope = 'changed';
    assert.equal(page.events[0].data.scope, 'a');
    page.events[0].data.scope = 'changed';
    assert.equal(bus.history(1)[0].data.scope, 'a');

    const last = bus.replay(page.nextCursor, {...options, limit:1});
    assert.deepEqual(last.events.map(event => event.seq), [5]);
    assert.equal(last.hasMore, false);
    assert.equal(last.nextCursor, 5);
    const fractional = {...options, limit:0.5};
    assert.deepEqual(bus.history(fractional).map(event => event.seq), [2]);
    const empty = bus.replay(1, fractional);
    assert.deepEqual(empty.events, []);
    assert.equal(empty.hasMore, true);
    assert.equal(empty.nextCursor, 1);
  } finally {
    bus.dispose();
  }
});
