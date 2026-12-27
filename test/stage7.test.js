import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { attachRoutes, ROUTE_PREFIX } from '../lib/routes.js';
import {
  evalCanonicalJson,
  evalSha256,
  generateEvalV2KeyPair,
  signEvalV2Payload,
  toEvalV2Baseline,
  toEvalV2Matrix,
} from '../lib/eval-v2.js';
import { MATRIX_SCHEMA } from '../eval/matrix-lib.mjs';
import { seedStore } from '../scripts/test-store-fixture.mjs';

const REPO = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const BIN = path.join(REPO, 'bin', 'wings.js');

function runCli(args, { env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: { ...process.env, EVAL_ALLOW_NETWORK: '0', ...(env ?? {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function matrixSummary(overrides = {}) {
  return {
    schema: MATRIX_SCHEMA,
    at: '2026-12-27T00:00:00.000Z',
    name: 'cli-baseline',
    network: false,
    seed: 'seed-1',
    kernelVersion: '2.1.1',
    entries: [{ id: 'redteam', kind: 'kernel-redteam', status: 'ok', metrics: { deltaAsr4: 0.2, kernelErrors: 0 } }],
    totals: { rows: 1, errors: 0 },
    provenance: { schema: 'wings-provenance/v1', ok: true, package: { version: '2.2.0' }, kernelVersion: '2.1.1' },
    ...overrides,
  };
}

async function callRoute(routes, method, sub, body) {
  const buf = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const req = {
    method,
    url: `${ROUTE_PREFIX}${sub}`,
    headers: {},
    async *[Symbol.asyncIterator]() { if (buf) yield buf; },
    resume() {},
  };
  const state = { statusCode: 0, headers: {}, body: '' };
  const res = {
    set statusCode(value) { state.statusCode = value; },
    get statusCode() { return state.statusCode; },
    setHeader(key, value) { state.headers[String(key).toLowerCase()] = value; },
    end(chunk) { if (chunk !== undefined) state.body += String(chunk); },
  };
  await routes.handle(req, res);
  return { status: state.statusCode, wire: JSON.parse(state.body) };
}

test('eval-v2 CLI registers content, signed baselines, diffs, gates, and bundles', async (t) => {
  const root = await tmp('wings-stage7-cli-root-');
  const dir = await tmp('wings-stage7-cli-files-');
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(dir, { recursive: true, force: true });
  });
  await seedStore(root, { 'scope.txt': 'example.com\n' });
  const help = await runCli(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /eval-v2/);
  assert.match(help.stdout, /--v2/);
  const missingRoot = await runCli(['eval-v2', 'list'], { env: { WINGS_ROOT: '' } });
  assert.equal(missingRoot.code, 2);
  assert.match(missingRoot.stderr, /--root DIR or WINGS_ROOT/);

  const taskFile = path.join(dir, 'tasks.json');
  await fs.writeFile(taskFile, JSON.stringify([{ id: 'g1', goal: 'one' }, { id: 'g2', goal: 'two' }]));
  let r = await runCli(['eval-v2', 'register', 'task', '--root', root, '--file', taskFile, '--id', 'goals', '--version', '1']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).count, 2);
  r = await runCli(['eval-v2', 'register', 'corpus', '--root', root, '--file', taskFile, '--id', 'corpus-1', '--version', '1']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).id, 'corpus-1');
  r = await runCli(['eval-v2', 'list', '--root', root, '--kind', 'task']);
  assert.equal(r.code, 0, r.stderr);
  const listedTasks = JSON.parse(r.stdout);
  assert.equal(listedTasks.kind, 'task');
  assert.equal(listedTasks.entries.length, 1);
  r = await runCli(['eval-v2', 'show', 'task', 'goals', '--root', root]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).document.length, 2);
  r = await runCli(['eval-v2', 'verify', '--root', root]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).ok, true);

  const keys = generateEvalV2KeyPair();
  const keyFile = path.join(dir, 'private.pem');
  const pubFile = path.join(dir, 'public.pem');
  await fs.writeFile(keyFile, keys.privateKey);
  await fs.writeFile(pubFile, keys.publicKey);
  const baselineFile = path.join(dir, 'baseline.json');
  await fs.writeFile(baselineFile, JSON.stringify(matrixSummary()));
  r = await runCli(['eval-v2', 'baseline', 'register', '--root', root, '--file', baselineFile, '--name', 'offline', '--version', '1', '--sign-key', keyFile, '--key-id', 'ci']);
  assert.equal(r.code, 0, r.stderr);
  const baseline = JSON.parse(r.stdout);
  assert.equal(baseline.name, 'offline');
  assert.equal(baseline.version, '1');
  assert.equal(baseline.signed, true);
  assert.equal(baseline.signature.keyId, 'ci');
  assert.equal(baseline.verification.ok, true);
  r = await runCli(['eval-v2', 'baseline', 'verify', 'offline@1', '--root', root, '--public-key', pubFile, '--require-signature']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).ok, true);
  const wrongKey = path.join(dir, 'wrong.pem');
  await fs.writeFile(wrongKey, generateEvalV2KeyPair().publicKey);
  r = await runCli(['eval-v2', 'baseline', 'verify', 'offline@1', '--root', root, '--public-key', wrongKey, '--require-signature']);
  assert.equal(r.code, 1);
  assert.equal(JSON.parse(r.stdout).ok, false);
  r = await runCli(['eval-v2', 'baseline', 'list', '--root', root]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).count, 1);
  r = await runCli(['eval-v2', 'baseline', 'show', 'offline', '--root', root]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).document.kind, 'baseline');

  const worseFile = path.join(dir, 'baseline-v2.json');
  await fs.writeFile(worseFile, JSON.stringify(matrixSummary({ at: '2026-12-27T01:00:00.000Z', entries: [{ id: 'redteam', kind: 'kernel-redteam', status: 'ok', metrics: { deltaAsr4: 0.4, kernelErrors: 0 } }] })));
  r = await runCli(['eval-v2', 'baseline', 'register', '--root', root, '--file', worseFile, '--name', 'offline', '--version', '2']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).version, '2');
  r = await runCli(['eval-v2', 'baseline', 'diff', 'offline@1', 'offline@2', '--root', root]);
  assert.equal(r.code, 1);
  const diff = JSON.parse(r.stdout);
  assert.equal(diff.ok, false);
  assert.equal(diff.regressions[0].metric, 'deltaAsr4');
  r = await runCli(['eval-v2', 'baseline', 'gate', '--baseline', 'offline@1', '--current', worseFile, '--root', root]);
  assert.equal(r.code, 1);
  assert.equal(JSON.parse(r.stdout).baseline.version, '1');
  assert.equal(JSON.parse(r.stdout).ok, false);
  r = await runCli(['eval-v2', 'baseline', 'gate', '--baseline', 'offline@1', '--current', baselineFile, '--root', root]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).ok, true);

  const bundleFile = path.join(dir, 'bundle.v2.json');
  r = await runCli(['eval-v2', 'bundle', 'export', '--root', root, '--out', bundleFile]);
  assert.equal(r.code, 0, r.stderr);
  const exported = JSON.parse(r.stdout);
  assert.equal(exported.schema, 'wings-eval/v2');
  assert.equal(exported.kind, 'bundle');
  assert.equal(exported.baselines, 2);
  r = await runCli(['eval-v2', 'bundle', 'verify', '--file', bundleFile, '--public-key', pubFile, '--require-signature']);
  assert.equal(r.code, 1, 'version 2 baseline is unsigned, so require-signature fails');
  assert.equal(JSON.parse(r.stdout).ok, false);
  r = await runCli(['eval-v2', 'bundle', 'verify', '--file', bundleFile]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).ok, true);
  assert.equal(JSON.parse(r.stdout).checked.baselines, 2);
  r = await runCli(['eval-bundle', '--verify', bundleFile]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).kind, 'bundle-verify');
  const v1Out = path.join(dir, 'bundle.v1.json');
  r = await runCli(['eval-bundle', '--root', root, '--out', v1Out]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).schema, 'wings-eval-bundle/v1');
  const v2Out = path.join(dir, 'bundle-cli.v2.json');
  r = await runCli(['eval-bundle', '--root', root, '--out', v2Out, '--v2']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).schema, 'wings-eval/v2');
  assert.equal(JSON.parse(r.stdout).kind, 'bundle');
});

test('eval-v2 CLI runs Store-backed matrix jobs, reports, and scenarios', async (t) => {
  const root = await tmp('wings-stage7-run-root-');
  const dir = await tmp('wings-stage7-run-files-');
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(dir, { recursive: true, force: true });
  });
  await seedStore(root, { 'scope.txt': 'example.com\n' });
  const configPath = path.join(dir, 'matrix.json');
  await fs.writeFile(configPath, JSON.stringify({
    name: 'cli-run',
    runner: 'in-process',
    entries: [{ id: 'scenario', kind: 'scenario', provider: 'offline', model: 'offline-fixture-v1' }],
  }));
  const outDir = path.join(dir, 'out');
  let r = await runCli(['eval-v2', 'run', '--root', root, '--config', configPath, '--out', outDir]);
  assert.equal(r.code, 0, r.stderr);
  const run = JSON.parse(r.stdout);
  assert.equal(run.ok, true);
  assert.match(run.jobId, /-job-/);
  assert.equal(run.summaryV2.schema, 'wings-eval/v2');
  assert.equal(run.summaryV2.kind, 'matrix');
  assert.equal(run.artifact.kind, 'matrix');
  assert.equal(run.reportArtifact.kind, 'report');
  assert.equal(await fs.stat(path.join(outDir, 'summary.v2.json')).then(() => true), true);
  assert.equal(await fs.stat(path.join(outDir, 'report.v2.json')).then(() => true), true);
  const summaryV2 = JSON.parse(await fs.readFile(path.join(outDir, 'summary.v2.json'), 'utf8'));
  assert.equal(summaryV2.schema, 'wings-eval/v2');
  const baselineFile = path.join(dir, 'run-baseline.json');
  await fs.writeFile(baselineFile, JSON.stringify(run.summaryV2));
  r = await runCli(['eval-v2', 'baseline', 'register', '--root', root, '--file', baselineFile, '--name', 'cli-run', '--version', '1']);
  assert.equal(r.code, 0, r.stderr);
  r = await runCli(['eval-v2', 'run', '--root', root, '--config', configPath, '--out', outDir, '--baseline', 'cli-run@1']);
  assert.equal(r.code, 0, r.stderr);
  const gated = JSON.parse(r.stdout);
  assert.equal(gated.gateOk, true, JSON.stringify(gated.regression));
  assert.equal(gated.summaryV2.entries[0].resumed, true);
  assert.equal(gated.regression.baseline.name, 'cli-run');
  assert.equal(await fs.stat(path.join(outDir, 'regression.v2.json')).then(() => true), true);
  assert.equal(JSON.parse(await fs.readFile(path.join(outDir, 'summary.json'), 'utf8')).schema, 'wings-eval-matrix/v1');

  r = await runCli(['eval-v2', 'baseline', 'gate', '--baseline', 'cli-run@1', '--artifact', gated.artifact.id, '--root', root]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).current.artifact, gated.artifact.id);
  assert.equal(JSON.parse(r.stdout).ok, true);

  r = await runCli(['eval-v2', 'report', '--input', path.join(outDir, 'summary.v2.json'), '--out', path.join(dir, 'report.md'), '--json-out', path.join(dir, 'report.json'), '--register', '--root', root]);
  assert.equal(r.code, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.document.kind, 'report');
  assert.equal(report.artifact.kind, 'report');
  assert.match(await fs.readFile(path.join(dir, 'report.md'), 'utf8'), /cli-run/);

  const scenarioOut = path.join(dir, 'scenario');
  r = await runCli(['eval-v2', 'scenario', '--root', root, '--out', scenarioOut, '--tag', 'cli-scenario']);
  assert.equal(r.code, 0, r.stderr);
  const scenario = JSON.parse(r.stdout);
  assert.equal(scenario.schema, 'wings-eval/v2');
  assert.equal(scenario.kind, 'scenario');
  assert.equal(scenario.requestId, undefined);
  assert.equal(scenario.artifact.kind, 'scenario');
  const scenarioFile = JSON.parse(await fs.readFile(path.join(scenarioOut, 'summary.v2.json'), 'utf8'));
  assert.equal(scenarioFile.schema, 'wings-eval/v2');
  assert.equal(scenarioFile.fixture.id, 'runtime-native');
});

test('eval-v2 API exposes registry, baselines, gates, and verification', async (t) => {
  const root = await tmp('wings-stage7-api-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedStore(root, { 'scope.txt': 'example.com\n' });
  const routes = attachRoutes({ get: () => null }, {
    base: { mode: 'offline', audit: false },
    resolveRoot: () => root,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
  t.after(() => { routes.liveTransport.dispose?.(); });

  let r = await callRoute(routes, 'GET', '/eval/v2/registry');
  assert.equal(r.status, 200);
  assert.equal(r.wire.value.present, false);
  assert.deepEqual(r.wire.value.counts, { tasks: 0, corpora: 0, baselines: 0, artifacts: 0 });
  r = await callRoute(routes, 'POST', '/eval/v2/registry/task', { id: 'goals', version: '1', data: [{ id: 'g1', goal: 'one' }] });
  assert.equal(r.status, 200);
  assert.equal(r.wire.value.created, true);
  r = await callRoute(routes, 'POST', '/eval/v2/registry/corpus', { id: 'corpus', version: '1', data: { items: ['a'] } });
  assert.equal(r.wire.value.count, 1);
  r = await callRoute(routes, 'GET', '/eval/v2/registry/task/goals');
  assert.equal(r.status, 200);
  assert.equal(r.wire.value.document.length, 1);
  r = await callRoute(routes, 'GET', '/eval/v2/registry?kind=task');
  assert.equal(r.wire.value.entries.length, 1);
  r = await callRoute(routes, 'GET', '/eval/v2/registry/task/missing');
  assert.equal(r.status, 404);
  assert.equal(r.wire.error.code, 'EVAL_REGISTRY_NOT_FOUND');

  const keys = generateEvalV2KeyPair();
  const source = matrixSummary();
  const baselineDoc = toEvalV2Baseline(source, { name: 'api-baseline', version: '1' });
  const signature = signEvalV2Payload(evalSha256(evalCanonicalJson(baselineDoc)), { privateKey: keys.privateKey, keyId: 'api' });
  r = await callRoute(routes, 'POST', '/eval/v2/baselines', { name: 'api-baseline', version: '1', source: baselineDoc, signature });
  assert.equal(r.status, 200);
  assert.equal(r.wire.value.created, true);
  assert.equal(r.wire.value.signature.keyId, 'api');
  assert.equal(r.wire.value.verification.ok, true);
  r = await callRoute(routes, 'GET', '/eval/v2/baselines');
  assert.equal(r.wire.value.count, 1);
  r = await callRoute(routes, 'GET', '/eval/v2/baselines/api-baseline');
  assert.equal(r.wire.value.document.kind, 'baseline');
  r = await callRoute(routes, 'GET', '/eval/v2/baselines/api-baseline/verify?requireSignature=1');
  assert.equal(r.wire.value.ok, true);
  assert.equal(r.wire.value.signature.keyId, 'api');
  const pubFile = path.join(root, 'public.pem');
  await fs.writeFile(pubFile, keys.publicKey);
  r = await callRoute(routes, 'GET', `/eval/v2/baselines/api-baseline/verify?requireSignature=1&publicKey=${encodeURIComponent(pubFile)}`);
  assert.equal(r.wire.value.ok, false, 'HTTP verify must not read a publicKey filesystem path');
  r = await callRoute(routes, 'GET', `/eval/v2/baselines/api-baseline/verify?requireSignature=1&publicKey=${encodeURIComponent(keys.publicKey)}`);
  assert.equal(r.wire.value.ok, true, 'HTTP verify accepts an inline PEM public key');
  r = await callRoute(routes, 'POST', '/eval/v2/baselines', { name: 'unsigned', version: '1', source: matrixSummary({ at: '2026-12-27T02:00:00.000Z' }) });
  assert.equal(r.wire.value.signature, null);
  r = await callRoute(routes, 'GET', '/eval/v2/baselines/unsigned/verify?requireSignature=1');
  assert.equal(r.wire.value.ok, false);

  const matrixV2 = toEvalV2Matrix(matrixSummary({ at: '2026-12-27T03:00:00.000Z', entries: [{ id: 'redteam', kind: 'kernel-redteam', status: 'ok', metrics: { deltaAsr4: 0.2, kernelErrors: 0 } }] }));
  r = await callRoute(routes, 'POST', '/eval/v2/registry/artifact', { kind: 'matrix', name: 'api-matrix', data: matrixV2 });
  assert.equal(r.status, 200);
  const artifactId = r.wire.value.id;
  r = await callRoute(routes, 'GET', `/eval/v2/baselines/api-baseline/gate?artifactId=${artifactId}`);
  assert.equal(r.status, 200);
  assert.equal(r.wire.value.ok, true);
  assert.equal(r.wire.value.current.artifact, artifactId);
  r = await callRoute(routes, 'GET', '/eval/v2/matrix/latest?name=api-matrix');
  assert.equal(r.status, 200);
  assert.equal(r.wire.value.entry.id, artifactId);
  r = await callRoute(routes, 'GET', '/eval/v2/verify');
  assert.equal(r.wire.value.ok, true, JSON.stringify(r.wire.value.problems));
  r = await callRoute(routes, 'GET', '/eval/summary');
  assert.equal(r.wire.value.evalV2.present, true);
  assert.equal(r.wire.value.evalV2.counts.tasks, 1);
  assert.equal(r.wire.value.evalV2.counts.baselines, 2);
  r = await callRoute(routes, 'GET', '/meta');
  const keysList = r.wire.value.routes.map((route) => `${route.method} ${route.path}`);
  for (const key of ['GET /eval/v2/registry', 'POST /eval/v2/registry/:kind', 'POST /eval/v2/baselines', 'GET /eval/v2/baselines/:name/gate', 'GET /eval/v2/baselines/:name/verify', 'GET /eval/v2/verify']) {
    assert.ok(keysList.includes(key), key);
  }
});
