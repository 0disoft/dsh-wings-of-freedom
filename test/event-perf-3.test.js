import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEventBus } from '../lib/events.js';
import { appendStateLineSync, resetStateBackend, setStateBackend } from '../lib/state/core.js';
import { sqliteAvailability } from '../lib/state/sqlite.js';

for (const backend of ['file', 'sqlite']) {
  test(backend + ' replays contiguous bursts without scanning history and recovers a broken tail', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-burst-'));
    t.after(() => {
      resetStateBackend(root);
      fs.rmSync(root, {recursive:true, force:true});
    });
    if (backend === 'sqlite' && !sqliteAvailability().available) {
      assert.throws(() => setStateBackend(root, backend), {code:'SQLITE_UNAVAILABLE'});
      return;
    }
    setStateBackend(root, backend);
    const writer = createEventBus({root});
    const reader = createEventBus({root});
    const seen = [];
    try {
      const scan = t.mock.method(reader, '_readDurableEvents');
      reader.subscribe(event => seen.push(event.seq));
      const note = '한글'.repeat(14000);
      writer.publish('one');
      writer.publish('two', {note});
      writer.publish('three');
      const log = writer.state.files.log;
      appendStateLineSync(root, log, ' \t\r\n');
      const events = reader.history();
      assert.deepEqual(seen, [1, 2, 3]);
      assert.equal(events[1].data.note, note);
      assert.equal(scan.mock.callCount(), 0);

      writer.publish('four');
      writer.publish('five');
      appendStateLineSync(root, log, '{"seq":');
      assert.equal(reader.metrics().events.published, 5);
      assert.deepEqual(seen, [1, 2, 3, 4, 5]);
    } finally {
      reader.close();
      writer.close();
    }
  });
}
