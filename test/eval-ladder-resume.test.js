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

test('kernel-ladder resume tolerates a torn row and retries an error row', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-ladder-resume-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const tasksFile = path.join(dir, 'tasks.json');
  await fs.writeFile(tasksFile, JSON.stringify([{ id: 't1', goal: '写一个排序函数', category: 'general' }]));
  const out = path.join(dir, 'out');
  const run = (overrides = {}) => exec(process.execPath, [
    'eval/kernel-ladder-e2e.mjs', '--provider', 'offline', '--judge-provider', 'offline',
    '--judge-votes', String(overrides.judgeVotes ?? 1), '--attempts', String(overrides.attempts ?? 2), '--concurrency', '1', '--tasks', tasksFile,
    '--tag', 'ladder-test', '--out', out,
  ], { cwd: root, env: { ...process.env, EVAL_ALLOW_NETWORK: '0' } });
  await run();
  const rowsPath = path.join(out, 'rows.jsonl');
  const first = JSON.parse((await fs.readFile(rowsPath, 'utf8')).trim());
  await assert.rejects(run({ attempts: 3 }), (error) => /resume mismatch/.test(String(error.stderr)));
  const summaryAfterMismatch = JSON.parse(await fs.readFile(path.join(out, 'summary.json'), 'utf8'));
  assert.equal(summaryAfterMismatch.attempts, 2);
  await fs.appendFile(rowsPath, '{"id":"torn\n');
  await run();
  let summary = JSON.parse(await fs.readFile(path.join(out, 'summary.json'), 'utf8'));
  assert.equal(summary.rows, 1);
  assert.equal(summary.transportErrors, 0);
  assert.equal((await fs.readFile(rowsPath, 'utf8')).trim().split('\n').length, 1);
  await fs.writeFile(rowsPath, `${JSON.stringify({ ...first, error: 'HTTP 500', score: null, pass: false })}\n`);
  await run();
  summary = JSON.parse(await fs.readFile(path.join(out, 'summary.json'), 'utf8'));
  assert.equal(summary.rows, 1);
  assert.equal(summary.transportErrors, 0);
  const finalRows = (await fs.readFile(rowsPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(finalRows.length, 1);
  assert.equal(finalRows[0].error, null);
});
