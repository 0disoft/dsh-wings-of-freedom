import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createEventBus } from '../lib/events.js';
import { eventRoutes } from '../lib/routes/events.js';

test('SSE refuses a disposed event bus with the existing unavailable response', async t => {
  const bus = createEventBus({keepaliveMs:100});
  const route = eventRoutes({bus, hub:null, transport:null, instanceId:'default', logger:null})[0];
  bus.dispose();
  const res = Object.assign(new EventEmitter(), {
    statusCode:0, body:'',
    setHeader() {},
    write() { return true; },
    end(chunk) { this.body = chunk; },
  });
  t.after(() => res.emit('close'));
  await route.handler(new EventEmitter(), res, new URL('http://localhost/events'));
  assert.equal(res.statusCode, 503);
  assert.equal(JSON.parse(res.body).error.code, 'EVENTS_UNAVAILABLE');
  assert.equal(bus.subscriberCount, 0);
  assert.deepEqual(res.eventNames(), []);
});
