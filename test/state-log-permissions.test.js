import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEventBus } from '../lib/events.js';
import { statePath } from '../lib/state/core.js';

test('durable event logs are private before appending to an existing file',
  {skip:process.platform === 'win32'}, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-log-permissions-'));
    const bus = createEventBus({root});
    t.after(() => {
      bus.dispose();
      fs.rmSync(root, {recursive:true, force:true});
    });
    const file = statePath(root, bus.state.files.log);
    bus.publish('test.initial');
    fs.chmodSync(file, 0o644);
    bus.publish('test.second');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const before = fs.readFileSync(file, 'utf8');
    assert.deepEqual(before.trim().split('\n').map(row => JSON.parse(row).seq), [1,2]);
    fs.chmodSync(file, 0o660);
    t.mock.method(fs, 'fchmodSync', () => {
      throw Object.assign(Error('denied'), {code:'EPERM'});
    });
    assert.throws(() => bus.publish('test.private'), {code:'EPERM'});
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.equal(bus.seq, 2);
  });

test('an existing shared log with another hard link is not modified',
  {skip:process.platform === 'win32'}, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-log-linked-'));
    const bus = createEventBus({root});
    t.after(() => {
      bus.dispose();
      fs.rmSync(root, {recursive:true, force:true});
    });
    const file = statePath(root, bus.state.files.log);
    bus.publish('test.initial');
    fs.chmodSync(file, 0o644);
    const alias = path.join(root, 'other.jsonl');
    fs.linkSync(file, alias);
    const before = fs.readFileSync(alias, 'utf8');
    assert.throws(() => bus.publish('test.private'), /Cannot secure/);
    assert.equal(fs.statSync(alias).mode & 0o777, 0o644);
    assert.equal(fs.readFileSync(alias, 'utf8'), before);
  });

for (const kind of ['hard link', 'symbolic link', 'dangling symbolic link']) {
  test('private event log refuses a ' + kind + ' before appending', {skip:process.platform === 'win32'}, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-private-log-'));
    const bus = createEventBus({root});
    t.after(() => {
      bus.dispose();
      fs.rmSync(root, {recursive:true, force:true});
    });
    const log = statePath(root, bus.state.files.log);
    const target = path.join(root, 'other.jsonl');
    const missing = kind === 'dangling symbolic link';
    if (!missing) fs.writeFileSync(target, '', {mode:0o600});
    if (kind === 'hard link') fs.linkSync(target, log);
    else fs.symlinkSync(target, log);
    assert.throws(() => bus.publish('test.private'), /Cannot secure|ELOOP/);
    assert.equal(bus.seq, 0);
    if (missing) assert.equal(fs.existsSync(target), false);
    else assert.equal(fs.statSync(target).size, 0);
  });
}
