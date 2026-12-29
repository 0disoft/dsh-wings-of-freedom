import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEventBus } from '../lib/events.js';
import { statePath, writeStateJsonSync } from '../lib/state/core.js';

test('single remote append avoids full log reads and a lagging cursor still recovers every event', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-sync-'));
  const writer = createEventBus({root});
  const reader = createEventBus({root});
  t.after(() => {
    reader.close();
    writer.close();
    fs.rmSync(root, {recursive:true, force:true});
  });
  const seen = [];
  reader.subscribe(event => seen.push(event.seq));
  const { log, seq } = reader.state.files;
  const file = statePath(root, log);
  writer.publish('one');
  const read = fs.readFileSync;
  let fullReads = 0;
  t.mock.method(fs, 'readFileSync', (name, ...args) => {
    if (name === file) fullReads++;
    return Reflect.apply(read, fs, [name, ...args]);
  });
  assert.equal(reader.metrics().events.published, 1);
  assert.deepEqual(seen, [1]);
  assert.equal(fullReads, 0);

  writer.publish('two');
  writer.publish('three');
  writeStateJsonSync(root, seq, 2);
  assert.deepEqual(reader.history().map(event => event.type), ['one', 'two', 'three']);
  assert.equal(reader.publish('four').seq, 4);
  assert.deepEqual(seen, [1, 2, 3, 4]);
});
