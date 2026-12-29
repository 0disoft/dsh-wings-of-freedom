import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEventBus } from '../lib/events.js';
import { readStateJsonSync, statePath } from '../lib/state/core.js';

test('failed snapshot replacement keeps committed events replayable and retries on the next publish', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-checkpoint-'));
  const writer = createEventBus({root, snapshotEvery:2});
  t.after(() => {
    writer.close();
    fs.rmSync(root, {recursive:true, force:true});
  });
  const {snapshot, seq} = writer.state.files;
  const file = statePath(root, snapshot);
  writer.publish('retry');
  writer.publish('retry');
  const previous = fs.readFileSync(file);
  assert.equal(readStateJsonSync(root, snapshot).seq, 2);

  const rename = fs.renameSync;
  let failures = 0;
  const fault = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file) {
      failures++;
      throw Object.assign(Error('snapshot storage full'), {code:'ENOSPC'});
    }
    return rename(from, to);
  });
  writer.publish('retry');
  assert.equal(writer.publish('retry').seq, 4);
  assert.equal(failures, 1);
  assert.equal(readStateJsonSync(root, seq), 4);
  assert.deepEqual(fs.readFileSync(file), previous);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter(name => name.endsWith('.tmp')), []);
  // Explicit flush reports the failure even though background snapshots are best effort.
  assert.throws(() => writer.flush(), {code:'ENOSPC'});
  assert.equal(failures, 2);
  fault.mock.restore();

  // Closing either bus would rewrite the snapshot and hide the failed replacement.
  const reader = createEventBus({root});
  try {
    assert.deepEqual(reader.history().map(event => event.seq), [1,2,3,4]);
    assert.equal(reader.metrics().retries.total, 4);
    assert.equal(writer.publish('retry').seq, 5);
    const repaired = readStateJsonSync(root, snapshot);
    assert.equal(repaired.seq, 5);
    assert.equal(repaired.metrics.events.published, 5);
    assert.equal(repaired.metrics.retries.total, 5);
    assert.deepEqual(reader.replay(4).events.map(event => event.seq), [5]);
  } finally {
    reader.close();
  }
});
