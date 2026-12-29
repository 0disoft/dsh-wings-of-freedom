import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { statePath, withStateLockSync } from '../lib/state/core.js';

test('a read failure during release cannot remove a different owner’s lock', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-release-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const file = statePath(root, 'locks/shared.lock');
  const replacement = JSON.stringify({pid:process.pid, token:'other-owner'});
  const read = fs.readFileSync;
  for (const changeOwner of [false, true]) {
    let fault = false;
    withStateLockSync(root, 'shared', () => {
      if (changeOwner) fs.writeFileSync(file, replacement);
      t.mock.method(fs, 'readFileSync', (name, ...args) => {
        if (name === file && !fault) {
          fault = true;
          throw Object.assign(Error('read failed'), {code:'EIO'});
        }
        return Reflect.apply(read, fs, [name, ...args]);
      });
    });
    t.mock.restoreAll();
    assert.equal(fault, true);
    assert.equal(fs.existsSync(file), changeOwner);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), replacement);
});
