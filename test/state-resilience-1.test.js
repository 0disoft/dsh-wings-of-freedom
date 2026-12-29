import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resetStateBackend, setStateBackend, writeStateJsonSync, readStateJsonSync } from '../lib/state/core.js';
import { sqliteAvailability, sqliteDatabasePath } from '../lib/state/sqlite.js';
import { exportState } from '../lib/state/transfer.js';

for (const damage of ['missing', 'empty']) {
  test('reopening a ' + damage + ' SQLite state database never initializes a replacement',
    {skip: !sqliteAvailability().available}, t => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-reopen-'));
      t.after(() => {
        resetStateBackend(root);
        fs.rmSync(root, {recursive:true, force:true});
      });
      setStateBackend(root, 'sqlite');
      const rel = 'events/count.json';
      writeStateJsonSync(root, rel, 37);
      resetStateBackend(root);
      const file = sqliteDatabasePath(root);
      fs.renameSync(file, file + '.saved');
      if (damage === 'empty') fs.writeFileSync(file, '');
      for (const operation of [() => exportState(root), () => writeStateJsonSync(root, rel, 1),
        () => setStateBackend(root, 'sqlite')]) {
        assert.throws(operation, {code:'STATE_DATABASE_INVALID'});
        assert.equal(fs.statSync(file, {throwIfNoEntry:false})?.size, damage === 'empty' ? 0 : undefined);
      }
      fs.renameSync(file + '.saved', file);
      assert.equal(readStateJsonSync(root, rel), 37);
    });
}
