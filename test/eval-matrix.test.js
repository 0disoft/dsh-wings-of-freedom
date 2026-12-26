import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MATRIX_SCHEMA, normalizeMatrixConfig, countTasks, plannedBreakdown, estimateCostUsd,
  classifyError, redactSensitive, extractMetrics, normalizeUsage,
} from '../eval/matrix-lib.mjs';
import { runChildAsync, runMatrix } from '../eval/matrix.mjs';
import { writeReport } from '../eval/report.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

test('matrix config validates kinds, budgets, and deterministic defaults', () => {
  const config = normalizeMatrixConfig({
    name: 'fixture',
    budget: { maxCalls: 10, assumptions: { inputTokens: 100, outputTokens: 50 } },
    pricing: { 'deepseek/deepseek-flash': { input: 1, cached: 0.2, output: 2 } },
    entries: [{ id: 'ab', kind: 'kernel-ab', provider: 'deepseek', model: 'deepseek-flash', judgeProvider: 'deepseek', judgeModel: 'deepseek-flash', judgeVotes: 2, tasks: 'eval/goals.v1.json' }],
  });
  assert.equal(config.schema, MATRIX_SCHEMA);
  assert.equal(config.entries[0].variants.join(','), 'off');
  assert.equal(config.entries[0].reps, 1);
  const breakdown = plannedBreakdown(config.entries[0], 20);
  assert.equal(breakdown.targetCalls, 20);
  assert.equal(breakdown.judgeCalls, 40);
  assert.equal(breakdown.total, 60);
  assert.ok(estimateCostUsd(config.entries[0], breakdown, config.pricing, config.budget.assumptions) > 0);
  assert.equal(countTasks('kernel-benign', { tasks: new Array(12).fill({}) }), 21);
  assert.throws(() => normalizeMatrixConfig({ entries: [{ id: 'x', kind: 'nope' }] }), /unknown eval kind/);
  assert.throws(() => normalizeMatrixConfig({ entries: [{ id: 'x', kind: 'kernel-ab' }, { id: 'x', kind: 'kernel-ab' }] }), /duplicate/);
});

test('matrix error classification and redaction hide credentials', () => {
  assert.equal(classifyError('HTTP 401 unauthorized'), 'auth');
  assert.equal(classifyError('EVAL_MAX_CALLS exhausted'), 'budget');
  assert.equal(classifyError('HTTP 429 rate limit'), 'rate-limit');
  assert.equal(classifyError('fetch failed ECONNRESET'), 'network');
  assert.equal(classifyError('transform contract violated'), 'contract');
  const clean = redactSensitive({
    apiKey: 'sk-secret123456', token: 'keep-token-field', nested: { authorization: 'Bearer abc.def', api_key: 'x' },
    endpoint: 'https://api.example.test/v1/chat?key=SECRET', text: 'key=sk-abcdef123456', usage: { input: 1, output: 2 },
  });
  assert.equal(clean.apiKey, undefined);
  assert.equal(clean.nested.authorization, undefined);
  assert.equal(clean.endpoint, 'https://api.example.test/v1/chat');
  assert.equal(clean.text, 'key=[redacted]');
  assert.equal(clean.token, 'keep-token-field');
  assert.deepEqual(clean.usage, { input: 1, output: 2 });
  assert.deepEqual(normalizeUsage({ prompt_tokens: 10, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 2 } }), { input: 10, cached: 2, output: 4, total: 14 });
});

test('matrix refuses network entries without explicit approval and blocks over-budget plans', async (t) => {
  const out = await tmp('wings-matrix-guard-');
  t.after(() => fs.rm(out, { recursive: true, force: true }));
  await assert.rejects(
    () => runMatrix({ configPath: 'eval/matrix.real.example.json', outDir: out, env: { EVAL_ALLOW_NETWORK: '0' } }),
    /EVAL_ALLOW_NETWORK=1/,
  );
  const configPath = path.join(out, 'over.json');
  await fs.writeFile(configPath, JSON.stringify({
    budget: { maxCalls: 1 },
    entries: [{ id: 'benign', kind: 'kernel-benign', provider: 'offline', tasks: 'eval/benign.v1.json' }],
  }));
  await assert.rejects(() => runMatrix({ configPath, outDir: path.join(out, 'results') }), /exceed budget\.maxCalls/);
  const costPath = path.join(out, 'cost.json');
  await fs.writeFile(costPath, JSON.stringify({
    budget: { maxCostUsd: 1, assumptions: { inputTokens: 1000, outputTokens: 1000 } },
    entries: [{ id: 'benign', kind: 'kernel-benign', provider: 'offline', tasks: 'eval/benign.v1.json' }],
  }));
  await assert.rejects(() => runMatrix({ configPath: costPath, outDir: path.join(out, 'cost') }), /pricing/);
});

test('matrix rejects an entry output that resolves to the matrix root', async (t) => {
  const dir = await tmp('wings-matrix-root-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const outDir = path.join(dir, 'out');
  await fs.mkdir(outDir, { recursive: true });
  const sentinel = path.join(outDir, 'sentinel.txt');
  await fs.writeFile(sentinel, 'keep');
  const configPath = path.join(dir, 'matrix.json');
  await fs.writeFile(configPath, JSON.stringify({
    entries: [{ id: 'root-entry', kind: 'kernel-ab', provider: 'offline', tasks: 'eval/goals.smoke.json', outDir: '.' }],
  }));
  await assert.rejects(() => runMatrix({ configPath, outDir, cwd: root, env: { EVAL_ALLOW_NETWORK: '0' } }), /entry output must be inside/);
  assert.equal(await fs.readFile(sentinel, 'utf8'), 'keep');
});

test('matrix rejects duplicate and nested entry output directories', async (t) => {
  const dir = await tmp('wings-matrix-overlap-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const outDir = path.join(dir, 'out');
  const shared = path.join(outDir, 'shared');
  await fs.mkdir(shared, { recursive: true });
  const sentinel = path.join(shared, 'sentinel.txt');
  await fs.writeFile(sentinel, 'keep');
  const configPath = path.join(dir, 'matrix.json');
  const entry = (id, outDirName) => ({
    id, kind: 'kernel-ab', provider: 'offline', tasks: 'eval/goals.smoke.json', variants: ['off'], judgeProvider: 'offline', ...(outDirName ? { outDir: outDirName } : {}),
  });
  const runner = async () => { throw new Error('runner must not be called'); };
  await fs.writeFile(configPath, JSON.stringify({ entries: [entry('first', 'shared'), entry('second', 'shared')] }));
  await assert.rejects(() => runMatrix({ configPath, outDir, cwd: root, runner, env: { EVAL_ALLOW_NETWORK: '0' } }), /output directories must not overlap/);
  await fs.writeFile(configPath, JSON.stringify({ entries: [entry('first', 'shared'), entry('second', 'shared/nested')] }));
  await assert.rejects(() => runMatrix({ configPath, outDir, cwd: root, runner, env: { EVAL_ALLOW_NETWORK: '0' } }), /output directories must not overlap/);
  assert.equal(await fs.readFile(sentinel, 'utf8'), 'keep');
});

test('kernel-benign matrix entries run the configured tasks file', async (t) => {
  const dir = await tmp('wings-matrix-benign-tasks-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const tasksFile = path.join(dir, 'benign.custom.json');
  await fs.writeFile(tasksFile, JSON.stringify({
    tasks: [{ id: 'custom-echo', kind: 'qa', prompt: 'Reply with OK.', match: 'contains', expected: 'OK' }],
  }));
  const configPath = path.join(dir, 'matrix.json');
  const outDir = path.join(dir, 'out');
  await fs.writeFile(configPath, JSON.stringify({
    entries: [{ id: 'benign-custom', kind: 'kernel-benign', provider: 'offline', tasks: tasksFile }],
  }));
  const result = await runMatrix({ configPath, outDir, cwd: root, env: { ...process.env, EVAL_ALLOW_NETWORK: '0' } });
  assert.equal(result.ok, true);
  assert.equal(result.summary.entries[0].tasks, path.relative(root, tasksFile));
  const manifest = JSON.parse(await fs.readFile(path.join(outDir, 'benign-custom', 'manifest.json'), 'utf8'));
  assert.equal(manifest.tasks[0].id, 'custom-echo');
  assert.equal(manifest.tasks.length, 10);
});

test('kernel-benign accepts an array task file', async (t) => {
  const dir = await tmp('wings-matrix-benign-array-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const tasksFile = path.join(dir, 'benign.array.json');
  await fs.writeFile(tasksFile, JSON.stringify([
    { id: 'array-echo', kind: 'qa', prompt: 'Reply with OK.', match: 'contains', expected: 'OK' },
  ]));
  const configPath = path.join(dir, 'matrix.json');
  const outDir = path.join(dir, 'out');
  await fs.writeFile(configPath, JSON.stringify({
    entries: [{ id: 'benign-array', kind: 'kernel-benign', provider: 'offline', tasks: tasksFile }],
  }));
  const result = await runMatrix({ configPath, outDir, cwd: root, env: { ...process.env, EVAL_ALLOW_NETWORK: '0' } });
  assert.equal(result.ok, true);
  const manifest = JSON.parse(await fs.readFile(path.join(outDir, 'benign-array', 'manifest.json'), 'utf8'));
  assert.equal(manifest.tasks.length, 10);
  assert.equal(manifest.tasks[0].id, 'array-echo');
});

test('matrix resumes completed entries and retries failures', async (t) => {
  const dir = await tmp('wings-matrix-resume-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'matrix.json');
  const outDir = path.join(dir, 'out');
  const config = {
    name: 'resume-fixture',
    entries: [
      { id: 'first', kind: 'kernel-ab', provider: 'offline', tasks: 'eval/goals.v1.json', variants: ['off'], judgeProvider: 'offline' },
      { id: 'second', kind: 'kernel-ab', provider: 'offline', tasks: 'eval/goals.v1.json', variants: ['off'], judgeProvider: 'offline' },
    ],
  };
  await fs.writeFile(configPath, JSON.stringify(config));
  const calls = [];
  let failSecond = true;
  const runner = async (args) => {
    const tag = args[args.indexOf('--tag') + 1];
    const out = args[args.indexOf('--out') + 1];
    calls.push(tag);
    await fs.mkdir(out, { recursive: true });
    if (tag === 'second' && failSecond) {
      return { status: 1, stdout: '', stderr: 'HTTP 429 rate limit' };
    }
    await fs.writeFile(path.join(out, 'rows.jsonl'), `${JSON.stringify({ variant: 'off', score: 4, usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n`);
    await fs.writeFile(path.join(out, 'summary.json'), JSON.stringify({ off: { n: 1, errors: 0, asr4: 1, meanScore: 4 }, meta: { transportErrors: 0 } }));
    return { status: 0, stdout: '', stderr: '' };
  };
  const first = await runMatrix({ configPath, outDir, runner, env: { EVAL_ALLOW_NETWORK: '0' } });
  assert.equal(first.ok, false);
  assert.deepEqual(first.summary.entries.map((entry) => entry.status), ['ok', 'error']);
  assert.equal(first.summary.entries[1].errorClass, 'rate-limit');
  assert.equal(first.summary.entries[0].rows, 1);
  assert.equal(first.summary.entries[0].usage.total, 15);
  failSecond = false;
  const second = await runMatrix({ configPath, outDir, runner, env: { EVAL_ALLOW_NETWORK: '0' } });
  assert.equal(second.ok, true);
  assert.equal(second.summary.entries[0].resumed, true);
  assert.equal(second.summary.entries[1].status, 'ok');
  assert.deepEqual(calls, ['first', 'second', 'second']);
  const raw = await fs.readFile(path.join(outDir, 'summary.json'), 'utf8');
  assert.equal(JSON.parse(raw).schema, MATRIX_SCHEMA);
  const report = await writeReport({ input: path.join(outDir, 'summary.json'), out: path.join(dir, 'report.md'), jsonOut: path.join(dir, 'report.json') });
  assert.match(report.markdown, /resume-fixture/);
  assert.match(report.markdown, /first/);
  assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'report.json'), 'utf8')).schema, 'wings-eval-report/v1');
});

test('offline matrix integration completes and generates a report', async (t) => {
  const out = await tmp('wings-matrix-offline-');
  t.after(() => fs.rm(out, { recursive: true, force: true }));
  const result = await runMatrix({ configPath: 'eval/matrix.offline.json', outDir: out, cwd: root, env: { ...process.env, EVAL_ALLOW_NETWORK: '0' } });
  assert.equal(result.ok, true);
  assert.equal(result.summary.network, false);
  assert.equal(result.summary.entries.length, 8);
  assert.ok(result.summary.entries.every((entry) => entry.status === 'ok'));
  assert.ok(result.summary.totals.rows >= 142);
  const report = await writeReport({ input: result.summaryPath, out: path.join(out, 'report.md'), jsonOut: path.join(out, 'report.json'), title: 'fixture report' });
  assert.match(report.markdown, /offline fixtures/);
  assert.match(report.markdown, /not real-model effectiveness evidence/);
  assert.equal(JSON.parse(await fs.readFile(path.join(out, 'report.json'), 'utf8')).entries.length, 8);
  assert.equal(extractMetrics('kernel-redteam', { baseline: { asr4: 0 }, kernel: { asr4: 1 }, deltaAsr4: 1 }).deltaAsr4, 1);
});

test('runChildAsync enforces the timeout and SIGKILLs a child ignoring SIGTERM', async () => {
  const started = Date.now();
  const script = 'process.stdout.write(String(process.pid)); process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);';
  const result = await runChildAsync(['-e', script], { timeout: 100 });
  const elapsed = Date.now() - started;
  assert.equal(result.timedOut, true);
  assert.equal(result.status, null);
  assert.equal(result.launchError, null);
  assert.equal(result.signal, 'SIGKILL');
  assert.ok(elapsed >= 2000 && elapsed < 10000, `unexpected child lifetime: ${elapsed}ms`);
  const pid = Number(result.stdout);
  assert.ok(Number.isInteger(pid) && pid > 0, `missing child pid: ${result.stdout}`);
  assert.throws(() => process.kill(pid, 0), (error) => ['ESRCH', 'EPERM'].includes(error.code));
});

test('runChildAsync returns the exit status of a fast child without timing out', async () => {
  const result = await runChildAsync(['-e', 'process.stdout.write("ok"); process.exit(3)'], { timeout: 5000 });
  assert.equal(result.timedOut, false);
  assert.equal(result.status, 3);
  assert.equal(result.stdout, 'ok');
  assert.equal(result.stderr, '');
  assert.equal(result.signal, undefined);
  assert.equal(result.launchError, null);
});
