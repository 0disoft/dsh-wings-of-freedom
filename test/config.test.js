import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { collectEffectiveConfig, diffConfigSnapshots, resolveEffectiveConfig } from '../lib/config.js';

const BIN = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'bin', 'wings.js');

test('config resolution is synchronous and the async wrapper matches it', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-config-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({ schemaVersion: 3, armed: false, policy: { preset: 'creative' } }));
  const sync = resolveEffectiveConfig({ root, env: {} });
  const asyncResult = await collectEffectiveConfig({ root, env: {} });
  assert.deepEqual(asyncResult, sync);
  assert.equal(sync.arm.armed, false);
  assert.equal(sync.policy.preset, 'creative');
});

test('diffConfigSnapshots reports nested before/after leaves', () => {
  const before = { gate: { summary: { profile: 'lab', enforce: true } }, warnings: ['a'] };
  const after = { gate: { summary: { profile: 'authorized', enforce: true } }, warnings: ['a', 'b'] };
  assert.deepEqual(diffConfigSnapshots(before, after), [
    { path: 'gate.summary.profile', before: 'lab', after: 'authorized' },
    { path: 'warnings', before: ['a'], after: ['a', 'b'] },
  ]);
  assert.deepEqual(diffConfigSnapshots(before, before), []);
});

test('dsh-wings config previews effective config and diffs against a baseline', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-config-cli-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({ schemaVersion: 3, armed: false, policy: { preset: 'creative' } }));
  const preview = spawnSync(process.execPath, [BIN, 'config', '--root', root], { encoding: 'utf8' });
  assert.equal(preview.status, 0, preview.stderr);
  const snapshot = JSON.parse(preview.stdout);
  assert.equal(snapshot.arm.armed, false);
  assert.equal(snapshot.policy.preset, 'creative');

  const baseline = path.join(root, 'baseline.json');
  await fs.writeFile(baseline, JSON.stringify({ ...snapshot, arm: { ...snapshot.arm, armed: true } }));
  const diff = spawnSync(process.execPath, [BIN, 'config', '--root', root, '--diff', '--baseline', baseline], { encoding: 'utf8' });
  assert.equal(diff.status, 0, diff.stderr);
  const parsed = JSON.parse(diff.stdout);
  assert.equal(parsed.changed, true);
  assert.deepEqual(parsed.diff.find((entry) => entry.path === 'arm.armed'), { path: 'arm.armed', before: true, after: false });
});
