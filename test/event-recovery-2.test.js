import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEventBus } from '../lib/events.js';
import { readStateJsonSync, writeStateJsonSync, removeStatePathSync } from '../lib/state/core.js';

for (const damage of ['missing metrics', 'empty metrics', 'snapshot only']) {
  test('event recovery rebuilds totals after restart with ' + damage, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-metrics-'));
    t.after(() => fs.rmSync(root, {recursive:true, force:true}));
    const bus = createEventBus({root, limit:damage === 'snapshot only' ? 5 : 1});
    bus.publish('retry');
    bus.publish('retry');
    bus.recordDropped(3);
    const { log, snapshot } = bus.state.files;
    bus.close();
    const saved = readStateJsonSync(root, snapshot);
    if (damage === 'empty metrics') saved.metrics = {};
    else delete saved.metrics;
    writeStateJsonSync(root, snapshot, saved);
    if (damage === 'snapshot only') removeStatePathSync(root, log);
    const next = createEventBus({root});
    t.after(() => next.dispose());
    assert.equal(next.seq, 2);
    assert.equal(next.metrics().events.published, 2);
    assert.equal(next.metrics().events.dropped, 3);
    assert.equal(next.metrics().retries.total, 2);
    assert.equal(next.publish('retry').seq, 3);
    next.close();
    const final = createEventBus({root});
    t.after(() => final.dispose());
    assert.equal(final.metrics().events.published, 3);
    assert.equal(final.metrics().retries.total, 3);
    assert.equal(final.metrics().events.dropped, 3);
  });
}
