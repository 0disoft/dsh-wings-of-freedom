import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { forecastEventLogPath, loadUsageEvents } from '../lib/forecast.js';
import { readStateLastLineSync, writeStateBufferSync } from '../lib/state/core.js';

test('unexpected EOF is tolerated for usage reports but rejected for durable cursors', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-eof-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const log = forecastEventLogPath();
  const event = {type:'response.completed', seq:1};
  const prefix = JSON.stringify(event) + '\n';
  writeStateBufferSync(root, log, Buffer.from(prefix + '{"seq":2}'));
  const read = fs.readSync;
  t.mock.method(fs, 'readSync', (fd, buffer, offset, length, position) => {
    if (position >= prefix.length) return 0;
    return read(fd, buffer, offset, Math.min(length, prefix.length - position), position);
  });
  assert.deepEqual(loadUsageEvents({root, limit:2}), [event]);
  assert.throws(() => readStateLastLineSync(root, log), /Unexpected end of state log/);
});
