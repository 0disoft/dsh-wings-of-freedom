import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureStateManifestSync, listStateFilesSync, statePath, verifyState, writeStateJsonSync } from '../lib/state/core.js';
import { exportState } from '../lib/state/transfer.js';

test('directory read failures cannot produce a successful partial state archive or verification', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-list-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  assert.deepEqual(listStateFilesSync(root), []);
  ensureStateManifestSync(root);
  assert.deepEqual(listStateFilesSync(root, 'absent'), []);
  writeStateJsonSync(root, 'events/count.json', 37);
  const dir = statePath(root, 'events');
  const read = fs.readdirSync;
  for (const code of ['EIO', 'EACCES', 'ENOENT']) {
    t.mock.method(fs, 'readdirSync', (name, ...args) => {
      if (name === dir) throw Object.assign(Error('directory unavailable'), {code});
      return Reflect.apply(read, fs, [name, ...args]);
    });
    assert.throws(() => exportState(root), {code});
    assert.throws(() => verifyState(root), {code});
    t.mock.restoreAll();
  }
  assert.equal(verifyState(root).ok, true);
  assert.ok(exportState(root).files['events/count.json']);
});
