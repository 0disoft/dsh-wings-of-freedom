import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { forecastEventLogPath, loadUsageEvents } from '../lib/forecast.js';
import { appendStateLineSync, resetStateBackend, setStateBackend, writeStateBufferSync } from '../lib/state/core.js';
import { sqliteAvailability } from '../lib/state/sqlite.js';

test('SQLite forecasts stop after the newest matching rows, including across invalid and expired rows', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-usage-'));
  t.after(() => {
    resetStateBackend(root);
    fs.rmSync(root, {recursive:true, force:true});
  });
  if (!sqliteAvailability().available) {
    assert.throws(() => setStateBackend(root, 'sqlite'), {code:'SQLITE_UNAVAILABLE'});
    return;
  }
  setStateBackend(root, 'sqlite');
  const log = forecastEventLogPath();
  const now = Date.UTC(2026, 0, 1);
  const options = {root, now, windowMs:1000, limit:2};
  const row = (seq, age) => JSON.stringify({seq, type:'response.completed', at:new Date(now - age).toISOString()});
  const older = row(1, 1);
  const rows = [older, row(2, 1000), row(3, 1001), 'bad', '{}', row(4, 0)];
  writeStateBufferSync(root, log, Buffer.from(rows.join('\n')));
  const read = () => loadUsageEvents(options).map(event => event.seq);
  assert.deepEqual(read(), [2, 4]);
  appendStateLineSync(root, log, 'invalid');
  const parse = JSON.parse;
  let oldReads = 0;
  t.mock.method(JSON, 'parse', (text, ...args) => {
    if (text === older) oldReads++;
    return Reflect.apply(parse, JSON, [text, ...args]);
  });
  assert.deepEqual(read(), [2, 4]);
  assert.equal(oldReads, 0);
  appendStateLineSync(root, log, row(5, 0));
  assert.deepEqual(read(), [4, 5]);
  assert.deepEqual(loadUsageEvents({...options, limit:10}).map(event => event.seq), [1, 2, 4, 5]);
});
