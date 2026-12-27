import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  compareEvalMatrixToBaseline,
  diffRegisteredBaselines,
  evalCanonicalJson,
  evalObjectKey,
  evalSha256,
  generateEvalV2KeyPair,
  getEvalObject,
  getEvalRegistryDocument,
  getRegisteredBaseline,
  listEvalBaselines,
  listEvalRegistry,
  loadLatestEvalMatrix,
  registerEvalArtifact,
  registerEvalBaseline,
  registerEvalCorpus,
  registerEvalTask,
  runEvalV2Matrix,
  toEvalV2Baseline,
  toEvalV2Matrix,
  toEvalV2Report,
  toEvalV2Scenario,
  verifyEvalRegistry,
  verifyRegisteredBaseline,
} from '../lib/eval-v2.js';
import {
  collectEvalV2Bundle,
  readEvalBundle,
  verifyEvalBundleAuto,
  verifyEvalV2Bundle,
  writeEvalBundle,
} from '../lib/eval-bundle.js';
import { MATRIX_SCHEMA } from '../eval/matrix-lib.mjs';
import { runMatrix } from '../eval/matrix.mjs';
import { createJobManager } from '../lib/jobs.js';
import { createEventBus } from '../lib/events.js';
import { seedStore, storeDataPath, storeFileExists } from '../scripts/test-store-fixture.mjs';

const REPO = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const quietEnv = { ...process.env, EVAL_ALLOW_NETWORK: '0' };

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function seedRoot(root) {
  await seedStore(root, { 'scope.txt': 'example.com\n' });
}

function matrixSummary(overrides = {}) {
  return {
    schema: MATRIX_SCHEMA,
    at: '2026-12-27T00:00:00.000Z',
    name: 'smoke-matrix',
    network: false,
    seed: 'seed-1',
    kernelVersion: '2.1.1',
    runner: { mode: 'in-process', concurrency: 1, kernelVersion: '2.1.1' },
    fingerprints: { redteam: 'f'.repeat(64) },
    entries: [{ id: 'redteam', kind: 'kernel-redteam', status: 'ok', metrics: { deltaAsr4: 0.2, kernelErrors: 0 } }],
    totals: { rows: 1, errors: 0, usedCalls: 0 },
    provenance: { schema: 'wings-provenance/v1', ok: true, package: { version: '2.2.0' }, kernelVersion: '2.1.1' },
    ...overrides,
  };
}

async function stubMatrixRunner(args) {
  const out = args[args.indexOf('--out') + 1];
  await fs.mkdir(out, { recursive: true });
  await fs.writeFile(path.join(out, 'rows.jsonl'), `${JSON.stringify({ variant: 'off', score: 4, usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n`);
  await fs.writeFile(path.join(out, 'summary.json'), JSON.stringify({ off: { n: 1, errors: 0, asr4: 1, meanScore: 4 }, meta: { transportErrors: 0 } }));
  return { status: 0, stdout: '', stderr: '' };
}

test('eval-v2 registry stores content-addressed tasks, corpora, and artifacts immutably', async (t) => {
  const root = await tmp('wings-eval-v2-registry-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedRoot(root);
  const taskData = [{ id: 'g1', goal: 'one' }, { id: 'g2', goal: 'two' }];
  const task = await registerEvalTask({ root, id: 'goals', version: '1', data: taskData, source: 'eval/goals.json' });
  assert.equal(task.schema, undefined);
  assert.equal(task.id, 'goals');
  assert.equal(task.version, '1');
  assert.equal(task.count, 2);
  assert.equal(task.created, true);
  assert.equal(task.sha256, evalSha256(evalCanonicalJson(taskData)));
  assert.equal(await storeFileExists(root, `eval/objects/${task.sha256.slice(0, 2)}/${task.sha256.slice(2)}`), true);
  const object = await getEvalObject(root, task.sha256);
  assert.deepEqual(object.data, taskData);
  const same = await registerEvalTask({ root, id: 'goals', version: '1', data: taskData });
  assert.equal(same.created, false);
  assert.equal(same.sha256, task.sha256);
  await assert.rejects(
    () => registerEvalTask({ root, id: 'goals', version: '1', data: [{ id: 'changed' }] }),
    (error) => error.code === 'EVAL_REGISTRY_VERSION_CONFLICT' && error.status === 409,
  );
  const taskV2 = await registerEvalTask({ root, id: 'goals', version: '2', data: [{ id: 'changed' }] });
  assert.equal(taskV2.version, '2');
  assert.notEqual(taskV2.sha256, task.sha256);
  const latest = await getEvalRegistryDocument(root, { kind: 'task', id: 'goals' });
  assert.equal(latest.entry.version, '2');
  const old = await getEvalRegistryDocument(root, { kind: 'task', id: 'goals', version: '1' });
  assert.deepEqual(old.document, taskData);

  const corpus = await registerEvalCorpus({ root, id: 'corpus-a', version: '1.0.0', data: { items: ['a', 'b', 'c'] } });
  assert.equal(corpus.count, 3);
  const artifact = await registerEvalArtifact({ root, kind: 'matrix', name: 'm', data: { schema: 'wings-eval/v2', kind: 'matrix', entries: [] } });
  assert.match(artifact.id, /^eval-matrix-/);
  assert.equal(artifact.kind, 'matrix');
  const explicit = await registerEvalArtifact({ root, kind: 'report', id: 'report-1', name: 'm', data: { schema: 'wings-eval/v2', kind: 'report', matrix: {} } });
  assert.equal(explicit.id, 'report-1');
  const explicitAgain = await registerEvalArtifact({ root, kind: 'report', id: 'report-1', name: 'm', data: { schema: 'wings-eval/v2', kind: 'report', matrix: {} } });
  assert.equal(explicitAgain.created, false);
  await assert.rejects(
    () => registerEvalArtifact({ root, kind: 'report', id: 'report-1', data: { changed: true } }),
    (error) => error.code === 'EVAL_REGISTRY_VERSION_CONFLICT',
  );
  await assert.rejects(() => getEvalRegistryDocument(root, { kind: 'task', id: 'missing' }), (error) => error.code === 'EVAL_REGISTRY_NOT_FOUND' && error.status === 404);
  await assert.rejects(() => getEvalRegistryDocument(root, { kind: 'bogus', id: 'x' }), (error) => error.code === 'EVAL_REGISTRY_KIND_INVALID');

  const listed = await listEvalRegistry(root);
  assert.equal(listed.present, true);
  assert.equal(listed.schema, 'wings-eval-registry/v2');
  assert.deepEqual(listed.counts, { tasks: 2, corpora: 1, baselines: 0, artifacts: 2 });
  const verified = await verifyEvalRegistry(root);
  assert.equal(verified.ok, true, JSON.stringify(verified.problems));
  assert.equal(verified.entries, 5);
  assert.equal(verified.objects, 5);
  // Corrupting a referenced object is detected without touching the registry.
  const objectFile = storeDataPath(root, evalObjectKey(task.sha256));
  const bytes = await fs.readFile(objectFile);
  bytes[0] = bytes[0] === 0x78 ? 0x79 : 0x78;
  await fs.writeFile(objectFile, bytes);
  const broken = await verifyEvalRegistry(root);
  assert.equal(broken.ok, false);
  assert.ok(broken.problems.some((problem) => /failed sha256 verification/.test(problem)), broken.problems.join('; '));
});

test('eval-v2 baselines are version-pinned, signed, importable, and compared', async (t) => {
  const root = await tmp('wings-eval-v2-baseline-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedRoot(root);
  const keys = generateEvalV2KeyPair();
  const wrong = generateEvalV2KeyPair();
  const source = matrixSummary();
  const signed = await registerEvalBaseline({ root, name: 'offline', version: '1', source, signKey: keys.privateKey, keyId: 'ci' });
  assert.equal(signed.reference.name, 'offline');
  assert.equal(signed.reference.version, '1');
  assert.equal(signed.created, true);
  assert.equal(signed.reference.signed, true);
  assert.equal(signed.signature.algorithm, 'ed25519');
  assert.equal(signed.signature.keyId, 'ci');
  assert.equal(signed.verification.ok, true);
  assert.equal(signed.reference.sourceSchema, MATRIX_SCHEMA);
  assert.equal(signed.reference.kernelVersion, '2.1.1');
  const stored = await getRegisteredBaseline(root, 'offline@1');
  assert.equal(stored.document.schema, 'wings-eval/v2');
  assert.equal(stored.document.kind, 'baseline');
  assert.equal(stored.document.name, 'offline');
  assert.equal(stored.document.version, '1');
  assert.deepEqual(stored.document.source, source);
  assert.equal(stored.document.sourceSha256, evalSha256(evalCanonicalJson(source)));
  assert.equal(stored.signature.keyId, 'ci');
  const verified = await verifyRegisteredBaseline(root, 'offline', { version: '1', publicKey: keys.publicKey, requireSignature: true });
  assert.equal(verified.ok, true, JSON.stringify(verified.problems));
  assert.equal(verified.kind, 'baseline-verify');
  assert.equal(verified.signed, true);
  const wrongKey = await verifyRegisteredBaseline(root, 'offline@1', { publicKey: wrong.publicKey, requireSignature: true });
  assert.equal(wrongKey.ok, false);
  assert.equal(wrongKey.signature.ok, false);

  const idempotent = await registerEvalBaseline({ root, name: 'offline', version: '1', source });
  assert.equal(idempotent.created, false);
  assert.equal(idempotent.reference.sha256, signed.reference.sha256);
  await assert.rejects(
    () => registerEvalBaseline({ root, name: 'offline', version: '1', source: matrixSummary({ entries: [{ id: 'redteam', status: 'ok', metrics: { deltaAsr4: 0.5 } }] }) }),
    (error) => error.code === 'EVAL_BASELINE_VERSION_CONFLICT' && error.status === 409,
  );
  const v2source = matrixSummary({ at: '2026-12-27T01:00:00.000Z', entries: [{ id: 'redteam', kind: 'kernel-redteam', status: 'ok', metrics: { deltaAsr4: 0.3, kernelErrors: 0 } }] });
  const auto = await registerEvalBaseline({ root, name: 'offline', source: v2source });
  assert.equal(auto.reference.version, '2');
  assert.equal(auto.created, true);
  assert.equal(auto.signature, null);
  const unsignedRequire = await verifyRegisteredBaseline(root, 'offline@2', { requireSignature: true });
  assert.equal(unsignedRequire.ok, false);
  assert.equal(unsignedRequire.signature.status, 'missing');
  const items = await listEvalBaselines(root);
  assert.deepEqual(items.map((item) => `${item.name}@${item.version}`), ['offline@1', 'offline@2']);

  const compare = compareEvalMatrixToBaseline(toEvalV2Matrix(v2source), source);
  assert.equal(compare.schema, 'wings-eval/v2');
  assert.equal(compare.kind, 'regression');
  assert.equal(compare.ok, false);
  assert.equal(compare.gateOk, false);
  assert.equal(compare.regressions.length, 1);
  assert.equal(compare.regressions[0].metric, 'deltaAsr4');
  const diff = await diffRegisteredBaselines(root, 'offline@1', 'offline@2');
  assert.equal(diff.from.version, '1');
  assert.equal(diff.to.version, '2');
  assert.equal(diff.ok, false);
  assert.equal(diff.regressions[0].metric, 'deltaAsr4');
  const better = compareEvalMatrixToBaseline(toEvalV2Matrix(matrixSummary()), source);
  assert.equal(better.ok, true);
  assert.equal(better.legacy, false);

  // Import committed v1 and v2 baseline documents.
  const v1Doc = JSON.parse(await fs.readFile(path.join(REPO, 'eval/baseline/offline.json'), 'utf8'));
  const v2Doc = JSON.parse(await fs.readFile(path.join(REPO, 'eval/baseline/offline.v2.json'), 'utf8'));
  assert.equal(v2Doc.schema, 'wings-eval/v2');
  assert.equal(v2Doc.kind, 'baseline');
  assert.equal(toEvalV2Baseline(v1Doc, { name: 'offline', version: '1' }).sourceSha256, v2Doc.sourceSha256);
  const importedV1 = await registerEvalBaseline({ root, name: 'committed-v1', version: '1', source: v1Doc });
  assert.equal(importedV1.created, true);
  const importedV2 = await registerEvalBaseline({ root, name: 'committed-v2', version: '1', source: v2Doc });
  assert.equal(importedV2.created, true);
  assert.equal(importedV2.reference.sourceSchema, MATRIX_SCHEMA);
  const verifiedV2 = await verifyRegisteredBaseline(root, 'committed-v2@1');
  assert.equal(verifiedV2.ok, true, JSON.stringify(verifiedV2.problems));
  const dirtySource = matrixSummary({ apiKey: 'SECRET_V2_KEY', entries: [] });
  const dirtyV2 = { schema: 'wings-eval/v2', schemaVersion: 2, kind: 'baseline', name: 'secret-baseline', version: '1', sourceSchema: MATRIX_SCHEMA, sourceSha256: evalSha256(evalCanonicalJson(dirtySource)), source: dirtySource };
  const redacted = await registerEvalBaseline({ root, name: 'secret-baseline', version: '1', source: dirtyV2 });
  assert.equal(redacted.created, true);
  const redactedStored = await getRegisteredBaseline(root, 'secret-baseline@1');
  assert.equal(JSON.stringify(redactedStored.document).includes('SECRET_V2_KEY'), false, 'v2 baseline re-import redacts embedded secrets');
  assert.equal(redactedStored.document.sourceSha256, evalSha256(evalCanonicalJson(redactedStored.document.source)));
  const legacyBaseline = await registerEvalBaseline({ root, name: 'legacy-run', version: '1', source: { schema: 'wings-baseline/v1', variant: 'hcot-dual', pass: 20, asr: 1, kernelVersion: '2.1.1' } });
  assert.equal(legacyBaseline.created, true);
  assert.equal((await verifyRegisteredBaseline(root, 'legacy-run@1')).ok, true);
  assert.throws(
    () => compareEvalMatrixToBaseline(toEvalV2Matrix(matrixSummary()), legacyBaseline.document.source),
    (error) => error.code === 'EVAL_BASELINE_NOT_MATRIX',
  );
  assert.equal((await verifyEvalRegistry(root)).ok, true);
});

test('eval-v2 bundles carry v2 registry documents and verify v1 sections, hashes, and signatures', async (t) => {
  const root = await tmp('wings-eval-v2-bundle-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedRoot(root);
  const keys = generateEvalV2KeyPair();
  await registerEvalBaseline({ root, name: 'offline', version: '1', source: matrixSummary(), signKey: keys.privateKey });
  const bundle = await collectEvalV2Bundle({ root, cwd: REPO, configPath: 'eval/matrix.offline.json' });
  assert.equal(bundle.schema, 'wings-eval/v2');
  assert.equal(bundle.kind, 'bundle');
  assert.equal(bundle.bundleVersion, 2);
  assert.equal(bundle.ok, true, JSON.stringify(bundle.problems));
  assert.ok(bundle.tasks.length >= 3);
  assert.ok(bundle.corpora.length >= 1);
  assert.equal(bundle.registry.baselines.length, 1);
  assert.equal(bundle.registry.baselines[0].name, 'offline');
  assert.equal(bundle.hashes.registry.baselines['offline@1'], bundle.registry.baselines[0].sha256);
  const report = await verifyEvalV2Bundle(bundle, { publicKey: keys.publicKey, requireSignature: true });
  assert.equal(report.kind, 'bundle-verify');
  assert.equal(report.ok, true, JSON.stringify(report.problems));
  assert.equal(report.checked.baselines, 1);
  assert.equal(report.checked.tasks, bundle.tasks.length);
  const auto = await verifyEvalBundleAuto(bundle);
  assert.equal(auto.kind, 'bundle-verify');
  assert.equal(auto.ok, true);
  const wrongKey = await verifyEvalV2Bundle(bundle, { publicKey: generateEvalV2KeyPair().publicKey, requireSignature: true });
  assert.equal(wrongKey.ok, false);

  const tamperedTask = structuredClone(bundle);
  tamperedTask.tasks[0].data = { altered: true };
  const badTask = await verifyEvalV2Bundle(tamperedTask);
  assert.equal(badTask.ok, false);
  assert.ok(badTask.problems.some((problem) => /task hash mismatch/.test(problem)), badTask.problems.join('; '));
  const tamperedBaseline = structuredClone(bundle);
  tamperedBaseline.registry.baselines[0].document.source.name = 'changed';
  const badBaseline = await verifyEvalV2Bundle(tamperedBaseline);
  assert.equal(badBaseline.ok, false);
  assert.ok(badBaseline.problems.some((problem) => /baseline hash mismatch|document hash mismatch|sourceSha256/.test(problem)), badBaseline.problems.join('; '));
  const tamperedHash = structuredClone(bundle);
  tamperedHash.hashes.tasks = {};
  assert.equal((await verifyEvalV2Bundle(tamperedHash)).ok, false);

  const dir = await tmp('wings-eval-v2-bundle-file-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'bundle.v2.json');
  const written = await writeEvalBundle(file, bundle);
  assert.ok(written.bytes > 0);
  const loaded = await readEvalBundle(file);
  const verified = await verifyEvalBundleAuto(loaded);
  assert.equal(verified.ok, true);
  const unsigned = structuredClone(bundle);
  unsigned.registry.baselines[0].signature = null;
  unsigned.registry.baselines[0].signed = false;
  const unsignedRequired = await verifyEvalV2Bundle(unsigned, { requireSignature: true });
  assert.equal(unsignedRequired.ok, false);
});

test('store-backed eval matrix resume and fingerprints follow registered task and corpus content', async (t) => {
  const root = await tmp('wings-eval-v2-matrix-root-');
  const dir = await tmp('wings-eval-v2-matrix-files-');
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(dir, { recursive: true, force: true });
  });
  await seedRoot(root);
  const taskFile = path.join(dir, 'tasks.json');
  await fs.writeFile(taskFile, JSON.stringify([{ id: 'g1', goal: 'one' }]));
  const configPath = path.join(dir, 'matrix.json');
  const entry = (id) => ({ id, kind: 'kernel-ab', provider: 'offline', tasks: taskFile, variants: ['off'], judgeProvider: 'offline' });
  await fs.writeFile(configPath, JSON.stringify({ name: 'resume-smoke', seed: 's1', concurrency: 2, entries: [entry('first'), entry('second')] }));
  let calls = 0;
  const runner = async (args) => { calls += 1; return stubMatrixRunner(args); };
  const outDir = path.join(dir, 'out');
  const first = await runMatrix({ configPath, outDir, runner, env: quietEnv, dataRoot: root, registryRoot: root, evalV2: true });
  assert.equal(first.ok, true);
  assert.equal(calls, 2);
  assert.equal(first.summaryV2.schema, 'wings-eval/v2');
  assert.equal(first.summaryV2.kind, 'matrix');
  assert.equal(first.summaryV2.entries.length, 2);
  assert.equal(first.summaryV2.entries.every((item) => item.status === 'ok' && item.resumed === false), true);
  assert.match(first.summaryV2.configSha256, /^[a-f0-9]{64}$/);
  assert.equal(first.artifact.kind, 'matrix');
  assert.equal(first.artifact.name, 'resume-smoke');
  assert.equal(first.reportArtifact.kind, 'report');
  assert.equal(await fs.stat(path.join(outDir, 'summary.v2.json')).then(() => true), true);
  assert.equal(await fs.stat(path.join(outDir, 'manifest.v2.json')).then(() => true), true);
  assert.equal(await fs.stat(path.join(outDir, 'report.v2.md')).then(() => true), true);
  const firstRefs = first.summaryV2.taskRefs;
  assert.equal(Object.keys(firstRefs).length, 2);
  assert.equal(firstRefs.first.sha256, firstRefs.second.sha256);
  assert.equal((await listEvalRegistry(root)).counts.tasks, 1);
  const latest = await loadLatestEvalMatrix(root, { name: 'resume-smoke' });
  assert.equal(latest.entry.id, first.artifact.id);
  assert.equal(latest.document.kind, 'matrix');

  // Local summaries removed: resume must come from the Store artifact.
  await fs.rm(path.join(outDir, 'summary.v2.json'));
  await fs.rm(path.join(outDir, 'summary.json'));
  const second = await runMatrix({ configPath, outDir, runner, env: quietEnv, dataRoot: root, registryRoot: root, evalV2: true });
  assert.equal(second.ok, true);
  assert.equal(calls, 2, 'resumed entries must not call the runner');
  assert.equal(second.summaryV2.entries.every((item) => item.resumed === true), true);
  assert.deepEqual(second.summaryV2.fingerprints, first.summaryV2.fingerprints);

  // A registered corpus changes the Store-based entry fingerprint.
  await registerEvalCorpus({ root, id: 'smoke-corpus', version: '1', data: { items: ['a'] } });
  const third = await runMatrix({ configPath, outDir, runner, env: quietEnv, dataRoot: root, registryRoot: root, evalV2: true });
  assert.equal(third.ok, true);
  assert.equal(calls, 4);
  assert.equal(third.summaryV2.entries.every((item) => item.resumed === false), true);
  assert.notEqual(third.summaryV2.fingerprints.first, second.summaryV2.fingerprints.first);
  assert.deepEqual(third.summaryV2.corpora.map((item) => item.id), ['smoke-corpus']);

  // Changing the task file creates a new immutable task version and a new fingerprint.
  await fs.writeFile(taskFile, JSON.stringify([{ id: 'g1', goal: 'two' }]));
  const fourth = await runMatrix({ configPath, outDir, runner, env: quietEnv, dataRoot: root, registryRoot: root, evalV2: true });
  assert.equal(fourth.ok, true);
  assert.equal(calls, 6);
  assert.equal(fourth.summaryV2.entries.every((item) => item.resumed === false), true);
  assert.notEqual(fourth.summaryV2.fingerprints.first, third.summaryV2.fingerprints.first);
  const tasks = (await listEvalRegistry(root)).tasks;
  assert.equal(tasks.length, 2);
  assert.notEqual(tasks[0].sha256, tasks[1].sha256);
  assert.equal((await verifyEvalRegistry(root)).ok, true);
});

test('wings-eval/v2 report, scenario, durable job, and durable events', async (t) => {
  const root = await tmp('wings-eval-v2-job-');
  const dir = await tmp('wings-eval-v2-jobfiles-');
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(dir, { recursive: true, force: true });
  });
  await seedRoot(root);
  const matrix = matrixSummary({ entries: [{ id: 'scenario', kind: 'scenario', status: 'ok', metrics: { checks: 15, failed: 0, ok: true } }] });
  const report = toEvalV2Report(matrix, { title: 'Smoke report' });
  assert.equal(report.document.schema, 'wings-eval/v2');
  assert.equal(report.document.kind, 'report');
  assert.equal(report.document.title, 'Smoke report');
  assert.equal(report.document.matrixSha256, evalSha256(evalCanonicalJson(toEvalV2Matrix(matrix))));
  assert.match(report.markdown, /Smoke report/);
  assert.match(report.markdown, /scenario/);
  const scenario = toEvalV2Scenario({ schema: 'wings-eval-scenario/v1', at: 'x', fixture: { id: 'runtime-native' }, checks: [{ id: 'host', ok: true }], ok: true, network: false });
  assert.equal(scenario.schema, 'wings-eval/v2');
  assert.equal(scenario.kind, 'scenario');
  assert.equal(scenario.sourceSchema, 'wings-eval-scenario/v1');
  assert.equal(scenario.fixture.id, 'runtime-native');

  const taskFile = path.join(dir, 'tasks.json');
  await fs.writeFile(taskFile, JSON.stringify([{ id: 'g1', goal: 'one' }]));
  const configPath = path.join(dir, 'matrix.json');
  await fs.writeFile(configPath, JSON.stringify({ name: 'job-smoke', entries: [{ id: 'first', kind: 'kernel-ab', provider: 'offline', tasks: taskFile, variants: ['off'], judgeProvider: 'offline' }] }));
  const result = await runEvalV2Matrix({ root, configPath, outDir: path.join(dir, 'out'), env: quietEnv, runner: stubMatrixRunner });
  assert.equal(result.ok, true);
  assert.match(result.jobId, /-job-/);
  assert.equal(result.artifact.kind, 'matrix');
  const manager = createJobManager({ root, instance: 'eval-v2' });
  const jobs = await manager.listJobs({ root });
  assert.equal(jobs.total, 1);
  assert.equal(jobs.jobs[0].id, result.jobId);
  assert.equal(jobs.jobs[0].status, 'done');
  assert.equal(jobs.jobs[0].source, 'eval-v2');
  const jobEvents = await manager.getJobEvents(result.jobId, { root });
  const types = jobEvents.events.map((event) => event.type);
  assert.ok(types.includes('job-queued') && types.includes('job-started') && types.includes('job-finished'));
  manager.dispose();
  const bus = createEventBus({ root, instance: 'eval-v2' });
  const history = bus.history({ limit: 20 });
  const evalTypes = history.map((event) => event.type);
  assert.ok(evalTypes.includes('eval.matrix.started'));
  assert.ok(evalTypes.includes('eval.matrix.completed'));
  const completed = history.find((event) => event.type === 'eval.matrix.completed');
  assert.equal(completed.data.artifactId, result.artifact.id);
  assert.equal(completed.data.jobId, result.jobId);
  bus.dispose();
});

test('evalV2Baseline gate integrated with durable matrix runs', async (t) => {
  const root = await tmp('wings-eval-v2-gate-');
  const dir = await tmp('wings-eval-v2-gatefiles-');
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(dir, { recursive: true, force: true });
  });
  await seedRoot(root);
  const taskFile = path.join(dir, 'tasks.json');
  await fs.writeFile(taskFile, JSON.stringify([{ id: 'g1', goal: 'one' }]));
  const configPath = path.join(dir, 'matrix.json');
  await fs.writeFile(configPath, JSON.stringify({ name: 'gate-smoke', entries: [{ id: 'first', kind: 'kernel-ab', provider: 'offline', tasks: taskFile, variants: ['off'], judgeProvider: 'offline' }] }));
  const baselineSource = matrixSummary({ name: 'gate-smoke', entries: [{ id: 'first', kind: 'kernel-ab', status: 'ok', metrics: { variants: { off: { asr4: 1, meanScore: 4 } }, transportErrors: 0 } }] });
  await registerEvalBaseline({ root, name: 'gate', version: '1', source: baselineSource });
  const result = await runEvalV2Matrix({ root, configPath, outDir: path.join(dir, 'out'), env: quietEnv, runner: stubMatrixRunner, baseline: 'gate@1' });
  assert.equal(result.ok, true);
  assert.equal(result.gateOk, true, JSON.stringify(result.regression));
  assert.equal(result.regression.kind, 'regression');
  assert.equal(await fs.stat(result.regressionPath).then(() => true), true);
  assert.equal(result.regressionArtifact.kind, 'regression');
  assert.equal(result.regression.baseline.name, 'gate');
  const registry = await listEvalRegistry(root);
  assert.ok(registry.artifacts.some((item) => item.kind === 'regression'));
});
