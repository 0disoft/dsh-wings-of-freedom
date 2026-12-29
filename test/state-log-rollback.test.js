import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendStateLineSync, readStateTextSync, resetStateBackend,
  setStateBackend, writeStateBufferSync } from '../lib/state/core.js';
import { sqliteAvailability, sqliteDatabasePath } from '../lib/state/sqlite.js';

test('SQLite rolls back the entire conversion of a stored log when its cursor write fails', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-log-rollback-'));
  t.after(() => {
    resetStateBackend(root);
    fs.rmSync(root, {recursive:true, force:true});
  });
  if (!sqliteAvailability().available) {
    assert.throws(() => setStateBackend(root, 'sqlite'), {code:'SQLITE_UNAVAILABLE'});
    assert.equal(fs.existsSync(sqliteDatabasePath(root)), false);
    return;
  }
  const { DatabaseSync } = await import('node:sqlite');
  setStateBackend(root, 'sqlite');
  const rel = 'events/example.jsonl';
  const initial = '{"seq":1,"msg":"기록"}\n{"seq":2}\n';
  const extra = '{"seq":3}\n{"seq":4}\n';
  writeStateBufferSync(root, rel, Buffer.from(initial));
  const observer = new DatabaseSync(sqliteDatabasePath(root));
  try {
    // ABORT cancels just the final statement. The backend must roll back the
    // earlier inserts and the deletion of the original entry itself.
    observer.exec(`CREATE TRIGGER fail_cursor BEFORE INSERT ON state_log_meta
      WHEN NEW.next_seq = 5 AND NOT EXISTS (SELECT 1 FROM state_entries WHERE path = NEW.path)
      BEGIN SELECT RAISE(ABORT, 'cursor unavailable'); END`);
    assert.throws(() => appendStateLineSync(root, rel, extra), /cursor unavailable/);
    assert.equal(readStateTextSync(root, rel), initial);
    assert.equal(observer.prepare('SELECT count(*) AS n FROM state_log_lines WHERE path=?').get(rel).n, 0);
    assert.equal(observer.prepare('SELECT next_seq FROM state_log_meta WHERE path=?').get(rel), undefined);
    observer.exec('DROP TRIGGER fail_cursor');
  } finally {
    observer.close();
  }
  resetStateBackend(root);
  assert.equal(readStateTextSync(root, rel), initial);
  appendStateLineSync(root, rel, extra);
  resetStateBackend(root);
  appendStateLineSync(root, rel, '{"seq":5}');
  assert.equal(readStateTextSync(root, rel), initial + extra + '{"seq":5}\n');
});
