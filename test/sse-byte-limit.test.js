import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import { createEventBus, formatEventSse } from '../lib/events.js';
import { eventRoutes } from '../lib/routes/events.js';

for (const source of ['replay', 'live']) {
  test('SSE disconnect uses the exact UTF-8 byte limit during ' + source, async t => {
    const now = () => 1700000000000;
    const sample = createEventBus({now});
    const payload = {message:'한글'};
    const frame = formatEventSse(sample.publish('notice', payload));
    sample.dispose();
    const bytes = Buffer.byteLength(frame);
    assert.ok(bytes > frame.length);

    for (const limit of [bytes, bytes - 1]) {
      const bus = createEventBus({now, maxBufferedBytes:limit, slowConsumer:'disconnect'});
      const req = new EventEmitter();
      const callbacks = [];
      // Leave one write outstanding without hitting Node's own high water mark.
      const res = new Writable({
        highWaterMark:bytes * 2,
        write(_chunk, _encoding, done) { callbacks.push(done); },
      });
      t.after(() => {
        bus.dispose();
        for (const finish of callbacks) finish();
        res.destroy();
      });
      const route = eventRoutes({bus, transport:null, hub:null, instanceId:'default', logger:null})[0];
      if (source === 'replay') bus.publish('notice', payload);
      await route.handler(req, res, new URL('http://localhost/events'));
      if (source === 'live') bus.publish('notice', payload);
      assert.equal(res.writableLength, bytes);
      assert.equal(callbacks.length, 1);
      const over = bytes > limit;
      assert.equal(res.writableEnded, over);
      assert.equal(bus.subscriberCount, over ? 0 : 1);
      assert.equal(req.listenerCount('aborted'), over ? 0 : 1);
      assert.equal(res.listenerCount('drain'), over ? 0 : 1);
      if (over) {
        bus.publish('after.close');
        assert.equal(res.writableLength, bytes);
      }
    }
  });
}
