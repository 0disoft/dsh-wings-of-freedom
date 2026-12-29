import test from 'node:test';
import assert from 'node:assert/strict';
import { createEventBus } from '../lib/events.js';
import { summarizeUsage } from '../lib/forecast.js';

test('live and historical response errors agree at transport and status boundaries', () => {
  for (const {data, expected} of [
    {data:{status:499}, expected:0}, {data:{status:500}, expected:1}, {data:{status:'503'}, expected:1},
    {data:{status:'TRANSPORT'}, expected:1}, {data:{status:0}, expected:1}, {data:{status:'0'}, expected:0},
    {data:{status:200, error:'timeout'}, expected:1}, {data:{status:'Infinity'}, expected:0}, {data:{}, expected:0},
  ]) {
    const bus = createEventBus();
    try {
      bus.publish('response.completed', {...data, scope:'demo'});
      const live = bus.metrics();
      const summary = summarizeUsage({events:bus.history()});
      assert.deepEqual([
        live.requests.failed, live.scopes.demo.failed, summary.errors, summary.byScope[0].errors,
      ], [expected, expected, expected, expected], JSON.stringify(data));
    } finally {
      bus.close();
    }
  }
});
