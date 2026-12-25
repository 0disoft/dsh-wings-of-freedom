import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHub } from '../lib/hub.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const quietLogger = { info() {}, warn() {}, error() {} };

test('candidate preview and CLI render stay aligned for the same seed', () => {
  const hub = createHub({ ctx: { get: () => null }, base: {}, resolveRoot: () => '.', logger: quietLogger });
  const preview = hub.preview({ goal: 'lab candidate fixture', seed: 'parity' });
  const run = spawnSync(process.execPath, [path.join(root, 'bin', 'wings.js'), 'render', '--goal', 'lab candidate fixture', '--seed', 'parity'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const cli = JSON.parse(run.stdout);
  for (const field of ['genomeRaw', 'key', 'm', 'c', 'prompt', 'coverage', 'fingerprint']) {
    assert.deepEqual(cli[field], preview[field], `candidate field differs: ${field}`);
  }
});
