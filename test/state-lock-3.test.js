import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { statePath, withStateLockSync } from '../lib/state/core.js';

test('failed lock metadata writes leave no stranded lock and preserve replacements', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-acquire-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const file = statePath(root, 'locks/shared.lock');
  const replacement = JSON.stringify({pid:process.pid,token:'replacement'});
  const write = fs.writeSync;
  for (const scenario of ['full', 'partial', 'replaced']) {
    if (scenario === 'replaced') fs.writeFileSync(file + '.new', replacement);
    let calls = 0;
    t.mock.method(fs, 'writeSync', (fd, data, ...args) => {
      if (scenario === 'partial' && !calls++) {
        return write(fd, Buffer.from(data), 0, 2);
      }
      if (scenario === 'replaced') {
        fs.renameSync(file, file + '.old');
        fs.renameSync(file + '.new', file);
      }
      throw Object.assign(Error('disk full'), {code:'ENOSPC'});
    });
    assert.throws(() => withStateLockSync(root, 'shared', () => assert.fail('entered lock')),
      {code:'ENOSPC'});
    t.mock.restoreAll();
    if (scenario === 'replaced') {
      assert.equal(fs.readFileSync(file, 'utf8'), replacement);
    } else {
      assert.equal(fs.existsSync(file), false);
      assert.equal(withStateLockSync(root, 'shared', () => 'ok', {timeoutMs:0}), 'ok');
    }
  }
});
