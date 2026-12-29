import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeUsage } from '../lib/forecast.js';

test('latency percentiles use valid samples and preserve the original summation order', () => {
  const latency = values => summarizeUsage({
    events:values.map(elapsedMs => ({type:'response.completed', data:{elapsedMs}})),
  }).elapsedMs;
  const samples = Array.from({length:100}, (_, i) => (i * 37) % 100);
  assert.deepEqual(latency([...samples, -1, NaN, Infinity]), {
    count:100, total:4950, avg:49.5, p50:49, p95:94, p99:98,
  });
  assert.deepEqual(latency([-1, undefined]), {
    count:0, total:0, avg:0, p50:null, p95:null, p99:null,
  });
  const fractional = latency([1, 1e-16, 1e-16]);
  assert.equal(fractional.total, 1);
  assert.equal(fractional.p50, 1e-16);
  assert.equal(fractional.p99, 1);
});
