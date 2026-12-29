import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEventBus } from '../lib/events.js';
import { writeStateBufferSync } from '../lib/state/core.js';

test('recovery merges snapshot and unordered log using the last valid row per numeric sequence', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-order-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const writer = createEventBus({root});
  const {log} = writer.state.files;
  writer.publish('snapshot-only');
  writer.publish('snapshot-copy');
  writer.close();
  const rows = [
    '{"seq":3,"type":"third"}',
    '{"seq":"2","type":"old"}',
    'broken',
    '{"seq":2,"type":"replacement"}',
    '{"seq":2,"type":""}',
    '{"seq":',
  ];
  writeStateBufferSync(root, log, Buffer.from(rows.join('\r\n') + '\n'));
  const reader = createEventBus({root});
  try {
    assert.deepEqual(reader.history().map(e => [e.seq, e.type]), [
      [1, 'snapshot-only'], [2, 'replacement'], [3, 'third'],
    ]);
    assert.equal(reader.metrics().events.published, 3);
    assert.equal(reader.publish('next').seq, 4);
  } finally {
    reader.close();
  }
});
