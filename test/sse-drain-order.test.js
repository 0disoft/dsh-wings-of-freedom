import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { Writable } from 'node:stream';
import { createEventBus } from '../lib/events.js';
import { eventRoutes } from '../lib/routes/events.js';

for (const policy of ['disconnect', 'drop-oldest']) {
  test('SSE preserves replay/live order across repeated drains under ' + policy, async t => {
    const bus = createEventBus({slowConsumer:policy, maxQueue:2});
    const ids = [];
    const writes = [];
    const res = new Writable({
      highWaterMark:1,
      write(frame, _encoding, done) {
        ids.push(Number(/^id: (\d+)\n/.exec(frame.toString())?.[1]));
        writes.push({bytes:frame.length, done});
      },
    });
    t.after(() => {
      bus.dispose();
      res.destroy();
    });
    const release = async () => {
      assert.equal(writes.length, 1);
      const current = writes.shift();
      // No other frame may be buffered in the stream until drain.
      assert.equal(res.writableLength, current.bytes);
      const drained = once(res, 'drain');
      current.done();
      await drained;
    };
    bus.publish('first');
    bus.publish('second');
    const route = eventRoutes({bus, transport:null, hub:null, instanceId:'default', logger:null})[0];
    await route.handler(new EventEmitter(), res, new URL('http://localhost/events'));
    bus.publish('third');
    assert.deepEqual(ids, [1]);
    assert.equal(bus.subscriberCount, 1);
    assert.equal(bus.metrics().events.dropped, 0);
    await release();
    assert.deepEqual(ids, [1,2]);
    bus.publish('fourth');
    assert.equal(bus.metrics().events.dropped, 0);
    if (policy === 'drop-oldest') bus.publish('fifth');
    const expected = policy === 'drop-oldest' ? [1,2,4,5] : [1,2,3,4];
    await release();
    assert.deepEqual(ids, expected.slice(0,3));
    await release();
    assert.deepEqual(ids, expected);
    await release();
    assert.equal(res.writableLength, 0);
    assert.equal(writes.length, 0);
    assert.equal(bus.metrics().events.dropped, policy === 'drop-oldest' ? 1 : 0);
    assert.equal(bus.subscriberCount, 1);
    const closed = once(res, 'close');
    res.destroy();
    await closed;
    assert.equal(bus.subscriberCount, 0);
  });
}
