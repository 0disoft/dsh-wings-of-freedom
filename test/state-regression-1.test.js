import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEventBus } from '../lib/events.js';
import { appendStateLineSync, readStateLastLineSync, resetStateBackend,
  setStateBackend, writeStateBufferSync } from '../lib/state/core.js';
import { sqliteAvailability } from '../lib/state/sqlite.js';

for (const backend of ['file', 'sqlite']) {
  test(backend + ' recovers the last event across trailing blank lines and a stale cursor',
    { skip: backend === 'sqlite' && !sqliteAvailability().available }, t => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-log-tail-'));
      t.after(() => {
        resetStateBackend(root);
        fs.rmSync(root, { recursive:true, force:true });
      });
      setStateBackend(root, backend);
      const bus = createEventBus({ root });
      const first = bus.publish('test.first');
      const log = bus.state.files.log;
      // Another writer persisted event 2 but stopped before advancing the cursor.
      const second = JSON.stringify({ ...first, seq:2, type:'test.second' });
      appendStateLineSync(root, log, second + '\r\n \t\r\n\n');
      assert.equal(bus.publish('test.third').seq, 3);
      bus.close();
      const rel = 'events/other.jsonl';
      const large = JSON.stringify({ value:'기록'.repeat(16000) });
      writeStateBufferSync(root, rel, Buffer.from(large + '\r\n' + '\t\n'.repeat(33000)));
      assert.equal(readStateLastLineSync(root, rel), large);
      writeStateBufferSync(root, rel, Buffer.from(' \r\n\t\n'));
      assert.equal(readStateLastLineSync(root, rel), null);
    });
}
