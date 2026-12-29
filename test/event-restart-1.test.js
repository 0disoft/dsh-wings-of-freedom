import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEventBus } from '../lib/events.js';
import { readStateJsonSync, removeStatePathSync, resetStateBackend, setStateBackend } from '../lib/state/core.js';
import { sqliteAvailability } from '../lib/state/sqlite.js';

for (const backend of ['file', 'sqlite']) {
  test('event recovery protects a newer snapshot from stale disposal on ' + backend,
    {skip:backend === 'sqlite' && !sqliteAvailability().available}, t => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-stale-'));
      t.after(() => {
        resetStateBackend(root);
        fs.rmSync(root, {recursive:true, force:true});
      });
      setStateBackend(root, backend);
      const writer = createEventBus({root});
      const {snapshot, log} = writer.state.files;
      writer.publish('first');
      const stale = createEventBus({root});
      writer.publish('second');
      const sameCursor = createEventBus({root});
      writer.recordDropped(4);
      writer.close();
      const saved = readStateJsonSync(root, snapshot);
      assert.equal(saved.seq, 2);
      stale.close();
      assert.deepEqual(readStateJsonSync(root, snapshot), saved);
      sameCursor.close();
      assert.equal(readStateJsonSync(root, snapshot).dropped, 4);
      removeStatePathSync(root, log);
      const recovered = createEventBus({root});
      assert.deepEqual(recovered.history().map(e => e.seq), [1,2]);
      assert.equal(recovered.metrics().events.dropped, 4);
      recovered.close();
    });
}
