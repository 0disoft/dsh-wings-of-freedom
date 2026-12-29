import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEventBus } from '../lib/events.js';
import { appendStateLineSync, readStateTextSync, statePath } from '../lib/state/core.js';

for (const failure of ['read error', 'partial JSON', 'invalid event']) {
  test('event recovery preserves the log-ahead sequence after ' + failure, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-tail-'));
    const bus = createEventBus({root});
    t.after(() => {
      bus.close();
      fs.rmSync(root, {recursive:true, force:true});
    });
    const first = bus.publish('first');
    const log = bus.state.files.log;
    appendStateLineSync(root, log, JSON.stringify({...first, type:'second', seq:2, id:2}));
    if (failure === 'read error') {
      const before = readStateTextSync(root, log);
      const file = statePath(root, log);
      const open = fs.openSync;
      t.mock.method(fs, 'openSync', (name, flags, mode) => {
        if (name === file && flags === 'r') throw Object.assign(Error('I/O error'), {code:'EIO'});
        return open(name, flags, mode);
      });
      assert.throws(() => bus.publish('third'), {code:'EIO'});
      t.mock.restoreAll();
      assert.equal(readStateTextSync(root, log), before);
      assert.equal(bus.seq, 1);
    } else {
      appendStateLineSync(root, log, failure === 'partial JSON' ? '{"seq":' : '{}');
    }
    assert.equal(bus.publish('third').seq, 3);
    assert.deepEqual(bus.history().map(e => e.type), ['first', 'second', 'third']);
    const reopened = createEventBus({root});
    assert.deepEqual(reopened.history().map(e => e.seq), [1,2,3]);
    reopened.close();
  });
}
