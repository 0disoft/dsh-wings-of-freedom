import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createEventBus } from '../lib/events.js';
import { eventRoutes } from '../lib/routes/events.js';

test('SSE ignores a connection already closed before the route starts', async t => {
  const bus = createEventBus({keepaliveMs:100});
  t.after(() => bus.dispose());
  bus.publish('existing');
  const route = eventRoutes({bus, hub:null, transport:null, instanceId:'default', logger:null})[0];
  for (const state of ['aborted', 'destroyed', 'writableEnded', 'closed']) {
    const req = Object.assign(new EventEmitter(), {aborted:state === 'aborted'});
    const res = Object.assign(new EventEmitter(), {
      destroyed:state === 'destroyed', writableEnded:state === 'writableEnded', closed:state === 'closed',
      write() { writes++; return true; },
    });
    let writes = 0;
    if (req.aborted) req.emit('aborted');
    else res.emit('close');
    await route.handler(req, res, new URL('http://localhost/events'));
    assert.equal(writes, 0, state);
    assert.equal(bus.subscriberCount, 0, state);
    assert.deepEqual(res.eventNames(), []);
    assert.deepEqual(req.eventNames(), []);
  }
});
