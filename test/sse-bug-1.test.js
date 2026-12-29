import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createEventBus } from '../lib/events.js';
import { eventRoutes } from '../lib/routes/events.js';

for (const slowConsumer of ['disconnect', 'drop-oldest']) {
  test('SSE keepalives preserve queued events under ' + slowConsumer, async t => {
    t.mock.timers.enable({apis:['setInterval']});
    const bus = createEventBus({ maxQueue: 1, slowConsumer, keepaliveMs: 100 });
    t.after(() => bus.dispose());
    const writes = [];
    const res = Object.assign(new EventEmitter(), {
      write(chunk) { writes.push(chunk); return writes.length > 1; },
    });
    const route = eventRoutes({ bus, hub:null, transport:null, instanceId:'default', logger:null })[0];
    await route.handler(new EventEmitter(), res, new URL('http://localhost/events'));
    bus.publish('first');
    bus.publish('second');
    t.mock.timers.tick(100);
    t.mock.timers.tick(100);
    assert.equal(writes.length, 1);
    assert.match(writes[0], /^id: 1\n/);
    assert.equal(bus.subscriberCount, 1);
    assert.equal(bus.metrics().events.dropped, 0);
    res.emit('drain');
    assert.equal(writes.length, 2);
    assert.match(writes[1], /^id: 2\n/);
    t.mock.timers.tick(99);
    assert.equal(writes.length, 2);
    t.mock.timers.tick(1);
    assert.equal(writes.length, 3);
    assert.ok(writes.includes(': keepalive\n\n'));
    t.mock.timers.tick(100);
    assert.deepEqual(writes.slice(2), [': keepalive\n\n', ': keepalive\n\n']);
    res.emit('close');
    assert.equal(bus.subscriberCount, 0);
    assert.equal(res.listenerCount('drain'), 0);
    t.mock.timers.tick(300);
    assert.equal(writes.length, 4);
  });
}
