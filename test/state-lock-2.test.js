import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { statePath, withStateLockSync } from '../lib/state/core.js';

test('state lock timeout also bounds repeated stale takeover failures', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-timeout-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const file = statePath(root, 'locks/shared.lock');
  fs.mkdirSync(path.dirname(file), {recursive:true});
  const stale = JSON.stringify({pid:2147483647});
  fs.writeFileSync(file, stale);
  const rename = fs.renameSync;
  let attempts = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    // Bound even a broken implementation, which otherwise spins indefinitely.
    if (from === file && ++attempts <= 50) {
      throw Object.assign(Error('rename denied'), {code:'EACCES'});
    }
    return rename(from, to);
  });
  assert.throws(() => withStateLockSync(root, 'shared', () => assert.fail('entered lock'),
    {timeoutMs:10}), {code:'STATE_LOCKED'});
  assert.ok(attempts > 0 && attempts <= 50);
  assert.equal(fs.readFileSync(file, 'utf8'), stale);
  t.mock.restoreAll();
  assert.equal(withStateLockSync(root, 'shared', () => 'ok'), 'ok');
});
