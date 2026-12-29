import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEventBus } from '../lib/events.js';
import { readStateJsonSync, resetStateBackend, setStateBackend } from '../lib/state/core.js';
import { sqliteAvailability } from '../lib/state/sqlite.js';

const backends = sqliteAvailability().available ? ['file', 'sqlite'] : ['file'];
for (const backend of backends) {
  test('recovery counts post-snapshot events beyond the replay window on ' + backend, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-replay-'));
    t.after(() => {
      resetStateBackend(root);
      fs.rmSync(root, {recursive:true, force:true});
    });
    setStateBackend(root, backend);
    const open = () => createEventBus({root, limit:2, snapshotEvery:0});
    const writer = open();
    t.after(() => writer.close());
    writer.publish('retry');
    writer.publish('request.matched', {requestId:'before'});
    writer.flush();
    // Completing the first request and starting the second both fall outside
    // the last two rows. They must still affect the counters on recovery.
    writer.publish('response.completed', {requestId:'before', status:200});
    writer.publish('request.matched', {requestId:'after'});
    writer.publish('retry');
    writer.publish('response.completed', {requestId:'after', status:200});
    const saved = readStateJsonSync(root, writer.state.files.snapshot);
    assert.equal(saved.seq, 2);
    assert.equal(saved.metrics.requests.inFlight, 1);

    const reader = open();
    t.after(() => reader.close());
    const metrics = reader.metrics();
    assert.equal(metrics.events.published, 6);
    assert.equal(metrics.retries.total, 2);
    assert.equal(metrics.requests.total, 2);
    assert.equal(metrics.requests.completed, 2);
    assert.equal(metrics.requests.inFlight, 0);
    const page = reader.replay(3, {limit:1});
    assert.equal(page.truncated, true);
    assert.equal(page.oldestSeq, 5);
    assert.equal(page.latestSeq, 6);
    assert.equal(page.nextCursor, 5);
    assert.deepEqual(page.events.map(e => e.seq), [5]);
    assert.equal(page.hasMore, true);
    const next = reader.replay(page.nextCursor);
    assert.deepEqual(next.events.map(e => e.seq), [6]);
    assert.equal(next.hasMore, false);
    assert.equal(next.truncated, false);
    assert.equal(next.nextCursor, 6);
    assert.equal(reader.replay(4).truncated, false);
    assert.equal(reader.publish('retry').seq, 7);
  });
}
