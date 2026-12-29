import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendStateLineSync, readStateTextSync, statePath, writeStateBufferSync } from '../lib/state/core.js';

test('short log writes preserve UTF-8 and roll back incomplete records on failure', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-short-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const rel = 'events/test.jsonl';
  const first = '{"seq":1}';
  const second = '{"seq":2,"message":"기록"}';
  writeStateBufferSync(root, rel, Buffer.from(first));
  const logPath = statePath(root, rel);
  const write = fs.writeSync;
  const open = fs.openSync;
  let logFd = -1;
  let remaining = Infinity;
  t.mock.method(fs, 'openSync', (file, flags, mode) => {
    const fd = open(file, flags, mode);
    logFd = file === logPath ? fd : -1;
    return fd;
  });
  t.mock.method(fs, 'writeSync', (fd, data, ...args) => {
    if (fd !== logFd) return Reflect.apply(write, fs, [fd, data, ...args]);
    if (remaining-- === 0) throw Object.assign(Error('disk full'), {code:'ENOSPC'});
    const bytes = typeof data === 'string' ? Buffer.from(data) : data;
    return write(fd, bytes, args[0] ?? 0, Math.min(2, args[1] ?? bytes.length));
  });
  appendStateLineSync(root, rel, second);
  const expected = first + '\n' + second + '\n';
  assert.equal(readStateTextSync(root, rel), expected);
  remaining = 1;
  assert.throws(() => appendStateLineSync(root, rel, '{"seq":3}'), {code:'ENOSPC'});
  assert.equal(readStateTextSync(root, rel), expected);
});
