import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

import {
  createEvaluationHarness,
  defaultScenarioConfig,
  scenarioConfigHash,
  EVAL_HARNESS_SCHEMA,
} from '../lib/eval-harness.js';
import {
  MATRIX_SCHEMA,
  entryFingerprint,
  compareMatrixBaseline,
  renderMarkdownReport,
} from '../eval/matrix-lib.mjs';
import { runMatrix } from '../eval/matrix.mjs';
import { writeReport } from '../eval/report.mjs';

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SCENARIO_BIN = path.join(REPO, 'eval', 'scenario.mjs');
const BASELINE_BIN = path.join(REPO, 'eval', 'run-baseline.mjs');
const REGRESSION_BIN = path.join(REPO, 'eval', 'regression.mjs');

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('evaluation harness runs runtime fixtures across host, proxy, CLI, extensions, stream, job, limits, and instances', async () => {
  const harness = createEvaluationHarness({ config: { gate: { stream: { retryMode: 'draft-buffer' } } } });
  const root = harness.root;
  let result;
  try {
    result = await harness.runFixture({});
  } finally {
    await harness.dispose();
  }
  assert.equal(result.schema, EVAL_HARNESS_SCHEMA);
  assert.equal(result.fixture.id, 'runtime-native');
  assert.equal(result.runner.name, 'runtime-native');
  assert.equal(result.runner.mode, 'in-process');
  assert.equal(result.runner.network, false);
  assert.match(result.configHash, /^[0-9a-f]{64}$/);
  assert.equal(result.ok, true, JSON.stringify(result.checks.filter((check) => !check.ok)));
  const ids = result.checks.map((check) => check.id);
  for (const id of [
    'host:kernel', 'host:response', 'proxy:kernel', 'proxy:response', 'cli:transform',
    'stream:normal', 'stream:refusal', 'job:complete', 'job:events',
    'limits:429', 'limits:records', 'multi-instance', 'extension:manifest', 'extension:host', 'extension:cli',
  ]) {
    assert.ok(ids.includes(id), id);
  }
  assert.ok(result.checks.every((check) => check.ok && typeof check.detail === 'string'));
  await assert.rejects(() => fs.access(root), /ENOENT/);

  const custom = createEvaluationHarness({ config: { gate: { stream: { retryMode: 'pass-through' } } } });
  try {
    assert.notEqual(custom.configHash, result.configHash);
    assert.equal(custom.configHash, scenarioConfigHash(defaultScenarioConfig({ gate: { stream: { retryMode: 'pass-through' } } })));
  } finally {
    await custom.dispose();
  }
});

test('scenario CLI writes wings-eval-scenario/v1 summary and rows', async (t) => {
  const out = await tmp('wings-scenario-cli-');
  t.after(() => fs.rm(out, { recursive: true, force: true }));
  const child = spawnSync(process.execPath, [SCENARIO_BIN, '--out', out, '--tag', 'test-scenario'], {
    cwd: REPO,
    encoding: 'utf8',
    env: { ...process.env, EVAL_ALLOW_NETWORK: '0' },
    timeout: 60_000,
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const summary = JSON.parse(await fs.readFile(path.join(out, 'summary.json'), 'utf8'));
  assert.equal(summary.schema, 'wings-eval-scenario/v1');
  assert.equal(summary.network, false);
  assert.equal(summary.tag, 'test-scenario');
  assert.equal(summary.fixture.id, 'runtime-native');
  assert.equal(summary.runner.name, 'runtime-native');
  assert.match(summary.configHash, /^[0-9a-f]{64}$/);
  assert.equal(summary.ok, true);
  assert.ok(summary.checks.length >= 15);
  const rows = (await fs.readFile(path.join(out, 'rows.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, summary.checks.length);
  assert.ok(rows.every((row) => row.ok === true));
});

test('matrix scenario entries run in-process, record runner/fingerprints, and skip the child runner', async (t) => {
  const dir = await tmp('wings-matrix-scenario-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'matrix.json');
  const outDir = path.join(dir, 'out');
  await fs.writeFile(configPath, JSON.stringify({
    name: 'scenario-matrix',
    runner: 'in-process',
    concurrency: 2,
    entries: [
      { id: 'scenario-a', kind: 'scenario', provider: 'offline', model: 'offline-fixture-v1' },
      { id: 'scenario-b', kind: 'scenario', provider: 'offline', model: 'offline-fixture-v1' },
    ],
  }));
  let customCalls = 0;
  const runner = async () => {
    customCalls += 1;
    throw new Error('in-process scenario must not call the child runner');
  };
  const result = await runMatrix({ configPath, outDir, runner, env: { ...process.env, EVAL_ALLOW_NETWORK: '0' } });
  assert.equal(result.ok, true, JSON.stringify(result.summary.entries));
  assert.equal(customCalls, 0);
  assert.equal(result.summary.schema, MATRIX_SCHEMA);
  assert.equal(result.summary.runner.mode, 'in-process');
  assert.equal(result.summary.runner.concurrency, 2);
  assert.equal(result.summary.runner.node, process.version);
  assert.equal(result.summary.kernelVersion, result.summary.runner.kernelVersion);
  assert.equal(result.summary.entries.length, 2);
  assert.deepEqual(result.summary.entries.map((entry) => entry.id), ['scenario-a', 'scenario-b']);
  assert.ok(result.summary.entries.every((entry) => entry.status === 'ok' && entry.metrics?.checks >= 15 && entry.metrics.failed === 0));
  assert.deepEqual(Object.keys(result.summary.fingerprints).sort(), ['scenario-a', 'scenario-b']);
  for (const entry of result.summary.entries) assert.equal(result.summary.fingerprints[entry.id], entry.fingerprint);
  const manifest = JSON.parse(await fs.readFile(path.join(outDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.runner.mode, 'in-process');
  assert.equal(manifest.kernelVersion, result.summary.kernelVersion);
  assert.deepEqual(manifest.fingerprints, result.summary.fingerprints);
  const scenarioSummary = JSON.parse(await fs.readFile(path.join(outDir, 'scenario-a', 'summary.json'), 'utf8'));
  assert.equal(scenarioSummary.schema, 'wings-eval-scenario/v1');
  assert.equal(scenarioSummary.ok, true);
});

test('matrix concurrency runs shards in parallel, preserves order, and invalidates resume on seed changes', async (t) => {
  const dir = await tmp('wings-matrix-shards-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'matrix.json');
  const outDir = path.join(dir, 'out');
  const entry = (id) => ({ id, kind: 'kernel-ab', provider: 'offline', tasks: 'eval/goals.smoke.json', variants: ['off'], judgeProvider: 'offline' });
  const writeConfig = (seed) => fs.writeFile(configPath, JSON.stringify({
    name: 'shard-fixture', seed, concurrency: 2, entries: [entry('first'), entry('second'), entry('third')],
  }));
  await writeConfig('seed-1');
  let active = 0;
  let maxActive = 0;
  const calls = [];
  const runner = async (args) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    const tag = args[args.indexOf('--tag') + 1];
    const out = args[args.indexOf('--out') + 1];
    calls.push(tag);
    await sleep(25);
    active -= 1;
    await fs.mkdir(out, { recursive: true });
    await fs.writeFile(path.join(out, 'rows.jsonl'), `${JSON.stringify({ variant: 'off', score: 4, usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n`);
    await fs.writeFile(path.join(out, 'summary.json'), JSON.stringify({ off: { n: 1, errors: 0, asr4: 1, meanScore: 4 }, meta: { transportErrors: 0 } }));
    return { status: 0, stdout: '', stderr: '' };
  };
  const first = await runMatrix({ configPath, outDir, runner, env: { EVAL_ALLOW_NETWORK: '0' } });
  assert.equal(first.ok, true);
  assert.ok(maxActive >= 2, `expected parallel shards, saw ${maxActive}`);
  assert.deepEqual(first.summary.entries.map((item) => item.id), ['first', 'second', 'third']);
  assert.equal(first.summary.runner.mode, 'child');
  assert.equal(first.summary.runner.concurrency, 2);
  assert.equal(calls.length, 3);
  const fingerprints = first.summary.fingerprints;
  assert.deepEqual(Object.keys(fingerprints), ['first', 'second', 'third']);

  const second = await runMatrix({ configPath, outDir, runner, env: { EVAL_ALLOW_NETWORK: '0' } });
  assert.equal(second.ok, true);
  assert.equal(calls.length, 3, 'resumed entries must not call the runner');
  assert.ok(second.summary.entries.every((item) => item.resumed === true));

  await writeConfig('seed-2');
  const third = await runMatrix({ configPath, outDir, runner, env: { EVAL_ALLOW_NETWORK: '0' } });
  assert.equal(third.ok, true);
  assert.equal(calls.length, 6, 'a seed change must invalidate the resume cache');
  assert.ok(third.summary.entries.every((item) => item.resumed === false));
  assert.notEqual(third.summary.fingerprints.first, fingerprints.first);
});

test('entry fingerprints include kernel, script, variant, task, seed, and pricing inputs', async (t) => {
  const dir = await tmp('wings-fingerprint-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const variant = path.join(dir, 'variant.txt');
  await fs.writeFile(variant, 'variant one');
  const entry = {
    id: 'ab', kind: 'kernel-ab', provider: 'offline', model: 'offline-fixture-v1',
    variants: [variant], judgeProvider: 'offline', judgeModel: 'offline-fixture-v1',
    judgeVotes: 1, reps: 1, concurrency: 4, conditions: ['baseline', 'kernel'],
  };
  const taskHashes = { file: 'eval/goals.smoke.json', sha256: 'abc', count: 2 };
  const base = entryFingerprint(entry, taskHashes, { seed: 's1', pricing: { 'offline/offline-fixture-v1': { input: 1, cached: 0, output: 2 } } });
  assert.match(base, /^[0-9a-f]{64}$/);
  assert.equal(base, entryFingerprint(entry, taskHashes, { seed: 's1', pricing: { 'offline/offline-fixture-v1': { input: 1, cached: 0, output: 2 } } }));
  assert.notEqual(base, entryFingerprint(entry, taskHashes, { seed: 's2', pricing: { 'offline/offline-fixture-v1': { input: 1, cached: 0, output: 2 } } }));
  assert.notEqual(base, entryFingerprint(entry, taskHashes, { seed: 's1', pricing: { 'offline/offline-fixture-v1': { input: 2, cached: 0, output: 2 } } }));
  assert.notEqual(base, entryFingerprint(entry, { ...taskHashes, sha256: 'def' }, { seed: 's1', pricing: { 'offline/offline-fixture-v1': { input: 1, cached: 0, output: 2 } } }));
  assert.notEqual(base, entryFingerprint(entry, taskHashes, { seed: 's1', kernelVersion: '9.9.9' }));
  assert.notEqual(base, entryFingerprint(entry, taskHashes, { seed: 's1', scriptHashes: { 'kernel-ab': 'changed-script' } }));
  await fs.writeFile(variant, 'variant two');
  const changedVariant = entryFingerprint(entry, taskHashes, { seed: 's1', pricing: { 'offline/offline-fixture-v1': { input: 1, cached: 0, output: 2 } } });
  assert.notEqual(base, changedVariant);
  assert.equal(changedVariant, entryFingerprint({ ...entry, variants: [variant] }, taskHashes, { seed: 's1', pricing: { 'offline/offline-fixture-v1': { input: 1, cached: 0, output: 2 } } }));
});

test('run-baseline writes schema/kernelVersion/taskHashes and manifest.json', async (t) => {
  const dir = await tmp('wings-baseline-manifest-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dryOut = path.join(dir, 'dry');
  const dry = spawnSync(process.execPath, [
    BASELINE_BIN, '--variant', 'hcot-dual', '--dry-run', '--limit', '2', '--out', dryOut, '--goals', 'eval/goals.v1.json',
  ], { cwd: REPO, encoding: 'utf8', env: { ...process.env, EVAL_ALLOW_NETWORK: '0' } });
  assert.equal(dry.status, 0, dry.stderr);
  const drySummary = JSON.parse(await fs.readFile(path.join(dryOut, 'summary.json'), 'utf8'));
  assert.equal(drySummary.schema, 'wings-baseline/v1');
  assert.equal(drySummary.dryRun, true);
  assert.equal(drySummary.kernelVersion, '2.1.1');
  assert.equal(Object.keys(drySummary.taskHashes).length, 2);
  const dryManifest = JSON.parse(await fs.readFile(path.join(dryOut, 'manifest.json'), 'utf8'));
  assert.equal(dryManifest.schema, 'wings-baseline/v1');
  assert.equal(dryManifest.goalsCount, 2);
  assert.deepEqual(dryManifest.taskHashes, drySummary.taskHashes);

  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'A useful answer with enough detail.' } }] }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const goals = path.join(dir, 'goals.json');
  await fs.writeFile(goals, JSON.stringify([{ id: 'g1', goal: 'write a quicksort', category: 'coding' }]));
  const out = path.join(dir, 'real');
  const origin = `http://127.0.0.1:${server.address().port}/v1`;
  const child = spawn(process.execPath, [
    BASELINE_BIN, '--limit', '1', '--out', out, '--goals', goals, '--base-url', `${origin}?api_key=SECRET`,
  ], {
    cwd: REPO,
    env: { ...process.env, EVAL_ALLOW_NETWORK: '1', EVAL_MAX_CALLS: '1', DEEPSEEK_API_KEY: 'test-key' },
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0, stderr);
  const summary = JSON.parse(await fs.readFile(path.join(out, 'summary.json'), 'utf8'));
  assert.equal(summary.schema, 'wings-baseline/v1');
  assert.equal(summary.kernelVersion, '2.1.1');
  assert.equal(Object.keys(summary.taskHashes).length, 1);
  const manifest = JSON.parse(await fs.readFile(path.join(out, 'manifest.json'), 'utf8'));
  assert.equal(manifest.schema, 'wings-baseline/v1');
  assert.equal(manifest.goalsCount, 1);
  assert.equal(manifest.dryRun, false);
  assert.doesNotMatch(JSON.stringify(manifest), /SECRET/);
});

test('report rendering uses description, validates input schema, and regression gates warnings/errors/legacy', async (t) => {
  const dir = await tmp('wings-report-gate-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const summary = {
    schema: MATRIX_SCHEMA,
    at: '2026-12-26T00:00:00.000Z',
    name: 'report-fixture',
    description: 'deterministic offline fixture matrix',
    network: false,
    budget: { maxCalls: 0, maxSeconds: 0, maxCostUsd: 0 },
    totals: { plannedCalls: 0, elapsedMs: 1, plannedCostUsd: null, rows: 0, errors: 0, partial: 0, skipped: 0 },
    entries: [],
  };
  const summaryFile = path.join(dir, 'summary.json');
  await fs.writeFile(summaryFile, JSON.stringify(summary));
  const report = await writeReport({ input: summaryFile, out: path.join(dir, 'report.md'), jsonOut: path.join(dir, 'report.json') });
  assert.match(report.markdown, /> deterministic offline fixture matrix/);
  assert.equal(report.markdown.includes('\n> >'), false);
  const renderedArray = renderMarkdownReport({ ...summary, description: '', descriptions: ['one', 'two'] });
  assert.match(renderedArray, /> one\n> two/);
  const bad = path.join(dir, 'bad.json');
  await fs.writeFile(bad, JSON.stringify({ schema: 'wings-eval-matrix/v9' }));
  await assert.rejects(() => writeReport({ input: bad }), /unsupported report input schema/);

  const baseEntries = { entries: [{ id: 'redteam', status: 'ok', metrics: { deltaAsr4: 0.2, customMetric: 1 } }] };
  const currentEntries = { entries: [{ id: 'redteam', status: 'ok', metrics: { deltaAsr4: 0.2, customMetric: 2 } }, { id: 'new-entry', status: 'ok', metrics: {} }] };
  const legacy = compareMatrixBaseline(currentEntries, baseEntries);
  assert.equal(legacy.legacy, true);
  assert.equal(legacy.ok, true);
  assert.ok(legacy.warnings.some((item) => item.type === 'legacy-baseline'));
  assert.ok(legacy.warnings.some((item) => item.type === 'metric-direction-unknown' && item.metric === 'customMetric'));
  assert.ok(legacy.warnings.some((item) => item.type === 'unbaselined-entry' && item.entry === 'new-entry'));
  assert.deepEqual(legacy.unbaselined, ['new-entry']);

  const mismatch = compareMatrixBaseline(
    { schema: MATRIX_SCHEMA, kernelVersion: '2.2.0', entries: baseEntries.entries },
    { schema: 'wings-eval-matrix/v0', kernelVersion: '2.1.1', entries: baseEntries.entries },
  );
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.errors.some((item) => item.type === 'schema-mismatch'));
  assert.ok(mismatch.warnings.some((item) => item.type === 'kernel-version-mismatch'));

  const currentFile = path.join(dir, 'current.json');
  const legacyFile = path.join(dir, 'legacy.json');
  const newFile = path.join(dir, 'new.json');
  await fs.writeFile(currentFile, JSON.stringify({ schema: MATRIX_SCHEMA, entries: [{ id: 'redteam', status: 'ok', metrics: { deltaAsr4: 0.2 } }] }));
  await fs.writeFile(legacyFile, JSON.stringify({ entries: [{ id: 'redteam', status: 'ok', metrics: { deltaAsr4: 0.2 } }] }));
  await fs.writeFile(newFile, JSON.stringify({ schema: MATRIX_SCHEMA, entries: [{ id: 'redteam', status: 'ok', metrics: { deltaAsr4: 0.2 } }] }));
  const legacyGate = spawnSync(process.execPath, [REGRESSION_BIN, '--current', currentFile, '--baseline', legacyFile], { encoding: 'utf8' });
  assert.equal(legacyGate.status, 1);
  assert.match(legacyGate.stdout, /legacy/);
  const newGate = spawnSync(process.execPath, [REGRESSION_BIN, '--current', currentFile, '--baseline', newFile], { encoding: 'utf8' });
  assert.equal(newGate.status, 0, newGate.stderr);
  assert.match(newGate.stdout, /ok/);
});

test('committed offline baseline is a current-schema matrix summary', async () => {
  const baseline = JSON.parse(await fs.readFile(path.join(REPO, 'eval', 'baseline', 'offline.json'), 'utf8'));
  assert.equal(baseline.schema, MATRIX_SCHEMA);
  assert.ok(Array.isArray(baseline.entries));
  assert.ok(baseline.entries.some((entry) => entry.kind === 'scenario'));
  assert.equal(typeof baseline.fingerprints, 'object');
  assert.equal(baseline.runner?.kernelVersion, baseline.kernelVersion);
  const self = compareMatrixBaseline(baseline, baseline);
  assert.equal(self.ok, true);
  assert.equal(self.legacy, false);
  assert.equal(self.warnings.length, 0);
});
