import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { forecastEventLogPath, loadUsageEvents } from '../lib/forecast.js';
import { writeStateBufferSync } from '../lib/state/core.js';

test('file forecast reconstructs long UTF-8 rows once and handles block-aligned newlines', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-tail-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const first = {type:'start'};
  const large = {type:'response.completed', note:'기록'.repeat(70000)};
  const last = {type:'end'};
  const log = forecastEventLogPath();
  const line = JSON.stringify(large);
  const prefix = JSON.stringify(first) + '\r\n' + line + '\ninvalid\n';
  const suffix = JSON.stringify(last);
  for (const padding of [0, 65535 - suffix.length, 65536 - suffix.length]) {
    writeStateBufferSync(root, log, Buffer.from(prefix + suffix + ' '.repeat(padding)));
    assert.deepEqual(loadUsageEvents({root, limit:2}), [large, last]);
    assert.deepEqual(loadUsageEvents({root, limit:4}), [first, large, last]);
  }
  writeStateBufferSync(root, log, Buffer.from(line));
  const concat = Buffer.concat;
  let copied = 0;
  t.mock.method(Buffer, 'concat', (parts, ...args) => {
    const result = Reflect.apply(concat, Buffer, [parts, ...args]);
    copied += result.length;
    return result;
  });
  assert.deepEqual(loadUsageEvents({root, limit:1}), [large]);
  assert.ok(copied <= Buffer.byteLength(line));
});
