import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEventBus } from '../lib/events.js';
import { readStateJsonSync, removeStatePathSync, resetStateBackend, setStateBackend } from '../lib/state/core.js';
import { sqliteAvailability } from '../lib/state/sqlite.js';

for (const backend of ['file', 'sqlite']) {
  test('event recovery retains snapshot history after log recreation on ' + backend,
    {skip:backend === 'sqlite' && !sqliteAvailability().available}, t => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-recreate-'));
      t.after(() => {
        resetStateBackend(root);
        fs.rmSync(root, {recursive:true, force:true});
      });
      setStateBackend(root, backend);
      const open = () => createEventBus({root, limit:3});
      const original = open();
      const {log, snapshot} = original.state.files;
      original.publish('retry');
      original.publish('retry');
      original.close();
      removeStatePathSync(root, log);
      const restored = open();
      assert.deepEqual(restored.history().map(e => e.seq), [1,2]);
      assert.equal(restored.publish('retry').seq, 3);
      restored.close();
      assert.equal(readStateJsonSync(root, snapshot).seq, 3);
      const reopened = open();
      assert.deepEqual(reopened.history().map(e => e.seq), [1,2,3]);
      assert.equal(reopened.metrics().retries.total, 3);
      assert.equal(reopened.publish('retry').seq, 4);
      reopened.close();
      const final = open();
      assert.deepEqual(final.replay(1).events.map(e => e.seq), [2,3,4]);
      assert.equal(final.metrics().events.published, 4);
      assert.equal(final.metrics().retries.total, 4);
      final.close();
    });
}
