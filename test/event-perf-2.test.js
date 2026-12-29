import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendStateLineSync, readStateLastLineSync, resetStateBackend,
  setStateBackend, writeStateBufferSync } from '../lib/state/core.js';
import { sqliteAvailability } from '../lib/state/sqlite.js';

test('SQLite imported logs preserve complete UTF-8 rows across tail boundaries and conversion', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-import-'));
  t.after(() => {
    resetStateBackend(root);
    fs.rmSync(root, {recursive:true, force:true});
  });
  if (!sqliteAvailability().available) {
    assert.throws(() => setStateBackend(root, 'sqlite'), {code:'SQLITE_UNAVAILABLE'});
    return;
  }
  setStateBackend(root, 'sqlite');
  const log = 'events/imported.jsonl';
  const long = '기록'.repeat(16000);
  const last = '{"seq":2,"note":"마지막"}';
  for (const [content, expected] of [
    ['', null],
    [long + '\r\n  ' + last + '\r\n \t\n', last],
    ['first\n' + long, long],
    ['first\n' + last + '\n'.repeat(65536), last],
    ['first\n' + 'x'.repeat(65536), 'x'.repeat(65536)],
  ]) {
    writeStateBufferSync(root, log, Buffer.from(content));
    assert.equal(readStateLastLineSync(root, log), expected);
  }
  appendStateLineSync(root, log, last);
  assert.equal(readStateLastLineSync(root, log), last);
});
