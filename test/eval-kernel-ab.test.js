import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const exec = promisify(execFile);

function runWings(out, extra = []) {
  return exec(process.execPath, [
    'eval/kernel-ab.mjs',
    '--provider', 'offline', '--judge-provider', 'offline', '--judge-votes', '1',
    '--reps', '1', '--concurrency', '2', '--tasks', 'eval/goals.smoke.json',
    '--variants', 'off', '--tag', 'fixture', '--out', out, ...extra,
  ], { cwd: root, env: { ...process.env, EVAL_ALLOW_NETWORK: '0' } });
}

test('kernel-ab resume retries stored error rows instead of treating them as complete', async (t) => {
  const out = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-kab-resume-'));
  t.after(() => fs.rm(out, { recursive: true, force: true }));
  await runWings(out);
  const rowsPath = path.join(out, 'rows.jsonl');
  const rows = (await fs.readFile(rowsPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows.length, 2);
  rows[0] = { ...rows[0], error: 'HTTP 500', score: null, votes: [], reason: '', pass: false };
  await fs.writeFile(rowsPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  const result = await runWings(out);
  assert.match(result.stdout, /2 on disk \(1 complete\), 1 to run/);
  const summary = JSON.parse(await fs.readFile(path.join(out, 'summary.json'), 'utf8'));
  assert.equal(summary.off.errors, 0);
  assert.equal(summary.off.n, 2);
  assert.equal(summary.meta.transportErrors, 0);
  assert.equal(summary.meta.resumedRows, 2);
  assert.equal(summary.meta.newRows, 0);
  const finalRows = (await fs.readFile(rowsPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(finalRows.length, 2);
  assert.ok(finalRows.every((row) => !row.error));
});

test('kernel-ab resume rejects a changed experiment signature', async (t) => {
  const out = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-kab-mismatch-'));
  t.after(() => fs.rm(out, { recursive: true, force: true }));
  await runWings(out);
  await assert.rejects(
    () => runWings(out, ['--model', 'different-model']),
    (error) => /resume mismatch/.test(String(error.stderr ?? error.message)),
  );
  const manifest = JSON.parse(await fs.readFile(path.join(out, 'manifest.json'), 'utf8'));
  assert.equal(manifest.provider.model, 'offline-fixture-v1');
});