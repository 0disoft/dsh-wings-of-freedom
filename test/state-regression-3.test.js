import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSqliteStateBackend, sqliteAvailability, sqliteDatabasePath } from '../lib/state/sqlite.js';

test('failed SQLite statement preparation closes each new handle before returning the error',
  {skip: !sqliteAvailability().available}, async t => {
    const {DatabaseSync} = await import('node:sqlite');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-init-'));
    t.after(() => fs.rmSync(root, {recursive:true, force:true}));
    const file = sqliteDatabasePath(root);
    fs.mkdirSync(path.dirname(file), {recursive:true});
    const db = new DatabaseSync(file);
    try {
      db.exec('CREATE TABLE state_entries (path TEXT PRIMARY KEY)');
    } finally {
      db.close();
    }
    const close = t.mock.method(DatabaseSync.prototype, 'close');
    for (let i = 1; i <= 3; i++) {
      assert.throws(() => createSqliteStateBackend(root), /no such column: content/);
      assert.equal(close.mock.callCount(), i);
    }
    const healthy = createSqliteStateBackend(path.join(root, 'other'));
    try {
      assert.equal(close.mock.callCount(), 3);
      assert.deepEqual(healthy.list(), []);
    } finally {
      healthy.close();
    }
    assert.equal(close.mock.callCount(), 4);
  });
