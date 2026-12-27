import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createJobManager, JOB_SCHEMA, JOB_SCHEMA_VERSION, pruneJobs, upgradeLegacyJobs } from '../lib/jobs.js';
import { createHub } from '../lib/hub.js';
import { attachRoutes, ROUTE_PREFIX } from '../lib/routes.js';
import { executeEvolutionRun } from '../lib/run-session.js';
import { loadRunCheckpoint, recoverStaleClaims } from '../lib/store.js';
import { registerBackend } from '../lib/backends.js';
import { transactStore } from '../lib/store-v2.js';
import { seedStore, readStoreFile, storeFileExists, storeDataPath, utimesStore } from '../scripts/test-store-fixture.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BIN = path.join(ROOT, 'bin', 'wings.js');
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function waitFor(fn, { timeout = 10000, interval = 20 } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

function fakeReq(method, url, body) {
  const buf = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return {
    method,
    url,
    headers: {},
    async *[Symbol.asyncIterator]() { if (buf) yield buf; },
    resume() {},
  };
}

function fakeRes() {
  const state = { statusCode: 0, headers: {}, body: '' };
  return {
    state,
    get statusCode() { return state.statusCode; },
    set statusCode(value) { state.statusCode = value; },
    setHeader(key, value) { state.headers[String(key).toLowerCase()] = value; },
    end(chunk) { if (chunk !== undefined) state.body += String(chunk); state.ended = true; },
    get json() { return JSON.parse(state.body); },
  };
}

async function call(handle, method, sub, body) {
  const req = fakeReq(method, `${ROUTE_PREFIX}${sub}`, body);
  const res = fakeRes();
  await handle(req, res);
  return { status: res.state.statusCode, wire: res.json };
}

const basicResult = (job, score = 4) => ({
  result: {
    goal: job.goal,
    best: { score, raw: 1, key: 'k', genome: {}, genomeRaw: {}, prompt: 'P' },
    history: [{ gen: 0, bestScore: score, meanScore: score, mu: 0.1, stagnation: 0, targetCalls: 1 }],
    artifacts: [],
    calls: { target: 1, judge: 0, rewrite: 0, tokens: { input: 0, cached: 0, output: 0, total: 0 } },
    promptOnly: true,
    stopped: 'generations',
    mu: 0.1,
  },
});

test('job manager queues within concurrency, persists metadata, and paginates the full journal', async (t) => {
  const root = await tmp('wings-jobs-queue-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const gates = [deferred(), deferred()];
  let secondStarted = false;
  t.after(() => { for (const gate of gates) gate.resolve(); });
  const manager = createJobManager({ root, instance: 'inst-a', concurrency: 1, logger: quietLogger });
  assert.equal(manager.leaseMs, 30000);
  const runner = (index) => async ({ job, emit }) => {
    if (index === 0) for (let i = 0; i < 420; i += 1) emit({ type: 'tick', i });
    if (index === 1) secondStarted = true;
    await gates[index].promise;
    return basicResult(job);
  };
  const first = await manager.submitJob({
    id: 'job-a', runId: 'run-a', goal: 'queued job alpha', instance: 'inst-a',
    scope: { workspace: 'ws-1' }, budget: { generations: 2, population: 2, maxTargetCalls: 5, concurrency: 1 },
    runner: runner(0),
  });
  const second = await manager.submitJob({
    id: 'job-b', runId: 'run-b', goal: 'queued job beta', budget: { generations: 1 }, runner: runner(1),
  });
  assert.equal(first.status, 'running');
  assert.equal(second.status, 'queued');
  assert.equal(secondStarted, false);

  const meta = JSON.parse(await readStoreFile(root, 'jobs/job-a/job.json'));
  assert.equal(meta.schema, JOB_SCHEMA);
  assert.equal(meta.schemaVersion, JOB_SCHEMA_VERSION);
  assert.equal(meta.id, 'job-a');
  assert.equal(meta.runId, 'run-a');
  assert.equal(meta.instance, 'inst-a');
  assert.deepEqual(meta.scope, { instance: 'inst-a', workspace: 'ws-1' });
  assert.equal(meta.lane, 'job');
  assert.equal(meta.pid, process.pid);
  assert.equal(meta.fencingToken, 1);
  assert.equal(meta.lease.pid, process.pid);
  assert.equal(meta.lease.token, meta.fencingToken);
  assert.ok(Date.parse(meta.lease.expiresAt) > Date.parse(meta.lease.heartbeatAt));
  assert.ok(meta.createdAt && meta.updatedAt);
  assert.deepEqual(meta.budget, { generations: 2, population: 2, maxTargetCalls: 5, concurrency: 1 });
  assert.equal(await fs.stat(path.join(root, 'jobs')).then(() => true, () => false), false);

  await waitFor(async () => (await manager.getJob('job-a')).eventCount === 420);
  const page = await manager.getJobEvents('job-a', { cursor: 0, limit: 50 });
  assert.equal(page.events.length, 50);
  assert.equal(page.nextCursor, 50);
  assert.equal(page.hasMore, true);
  assert.equal(page.events[0].type, 'job-queued');
  assert.equal(page.events[1].type, 'job-started');

  gates[0].resolve();
  await waitFor(async () => (await manager.getJob('job-a')).status === 'done');
  await waitFor(() => secondStarted);
  assert.equal((await manager.getJob('job-b')).status, 'running');
  gates[1].resolve();
  await waitFor(async () => (await manager.getJob('job-b')).status === 'done');

  let cursor = 0;
  let total = 0;
  const events = [];
  for (;;) {
    const next = await manager.getJobEvents('job-a', { cursor, limit: 100 });
    total = next.total;
    events.push(...next.events);
    cursor = next.nextCursor;
    if (!next.hasMore) break;
  }
  assert.equal(total, 424);
  assert.equal(events.length, 424);
  assert.equal(events.filter((event) => event.type === 'tick').length, 420);
  assert.equal(events.at(-2).type, 'finished');
  assert.equal(events.at(-1).type, 'job-finished');

  const list = await manager.listJobs({ limit: 1, offset: 0 });
  assert.equal(list.total, 2);
  assert.equal(list.jobs.length, 1);
  assert.equal(list.nextOffset, 1);
  const page2 = await manager.listJobs({ limit: 1, offset: 1 });
  assert.equal(page2.jobs.length, 1);
  assert.equal(page2.nextOffset, null);
});

test('job manager cancels queued and running jobs and records cancellation events', async (t) => {
  const root = await tmp('wings-jobs-cancel-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const manager = createJobManager({ root, concurrency: 1, logger: quietLogger });
  let firstStarted = false;
  let secondRan = false;
  const first = await manager.submitJob({
    id: 'job-running', runId: 'run-running', goal: 'running cancel target',
    runner: ({ signal }) => new Promise((resolve, reject) => {
      firstStarted = true;
      const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    }),
  });
  await manager.submitJob({
    id: 'job-queued', runId: 'run-queued', goal: 'queued cancel target',
    runner: async ({ job }) => { secondRan = true; return basicResult(job); },
  });
  assert.equal(first.status, 'running');
  await waitFor(() => firstStarted);
  const queued = await manager.cancelJob('job-queued');
  assert.equal(queued.cancelled, true);
  assert.equal(queued.job.status, 'stopped');
  assert.equal(queued.job.cancelled, true);
  assert.equal(secondRan, false);
  const queuedEvents = await manager.getJobEvents('job-queued');
  assert.equal(queuedEvents.events.at(-1).type, 'job-finished');
  assert.equal(queuedEvents.events.at(-1).cancelled, true);

  const cancelled = await manager.cancelJob('job-running');
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.job.status, 'stopped');
  assert.equal(cancelled.job.cancelled, true);
  assert.equal(cancelled.job.error, null);
  const runningEvents = await manager.getJobEvents('job-running');
  assert.equal(runningEvents.events.at(-1).type, 'job-finished');
  assert.equal(runningEvents.events.at(-1).status, 'stopped');
  await assert.rejects(() => manager.cancelJob('missing-job'), (error) => error.status === 404 && error.code === 'JOB_NOT_FOUND');
});

test('cross-manager queued local cancellation fences the owning runtime', async (t) => {
  const root = await tmp('wings-jobs-local-cancel-race-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const owner = createJobManager({ root, concurrency: 1, logger: quietLogger });
  let releaseBlocker;
  const blocker = new Promise((resolve) => { releaseBlocker = resolve; });
  const blockerStarted = deferred();
  let queuedRan = false;
  t.after(async () => {
    releaseBlocker();
    owner.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  await owner.submitJob({
    id: 'blocker', goal: 'block slot',
    runner: async () => { blockerStarted.resolve(); await blocker; return { result: { stopped: null, calls: { target: 0 } }, output: {} }; },
  });
  await blockerStarted.promise;
  await owner.submitJob({
    id: 'queue-target', goal: 'cancel from another manager',
    runner: async ({ job }) => { queuedRan = true; return { result: { stopped: null, calls: { target: 0 } }, output: { id: job.id } }; },
  });
  const other = createJobManager({ root, concurrency: 1, logger: quietLogger });
  const cancelled = await other.cancelJob('queue-target');
  other.dispose();
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.job.status, 'stopped');
  assert.ok(cancelled.job.fencingToken > 1);
  releaseBlocker();
  await waitFor(async () => (await owner.getJob('queue-target')).status === 'stopped');
  await waitFor(async () => (await owner.getJob('blocker')).status === 'done');
  assert.equal(queuedRan, false);
  const events = await owner.getJobEvents('queue-target');
  assert.equal(events.events.some((event) => event.type === 'job-started'), false);
});

test('stale job metadata reconciles as interrupted and pruneJobs protects live jobs', async (t) => {
  const root = await tmp('wings-jobs-stale-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedStore(root, {
    'jobs/stale-job/job.json': JSON.stringify({
      schema: JOB_SCHEMA, schemaVersion: JOB_SCHEMA_VERSION, id: 'stale-job', runId: 'stale-run', instance: 'default', status: 'running',
      pid: 99999999, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }),
    'jobs/old-1/job.json': JSON.stringify({ schema: JOB_SCHEMA, schemaVersion: JOB_SCHEMA_VERSION, id: 'old-1', status: 'done', createdAt: '2026-01-01T00:00:00.000Z' }),
    'jobs/old-2/job.json': JSON.stringify({ schema: JOB_SCHEMA, schemaVersion: JOB_SCHEMA_VERSION, id: 'old-2', status: 'done', createdAt: '2026-01-02T00:00:00.000Z' }),
    'jobs/live-job/job.json': JSON.stringify({ schema: JOB_SCHEMA, schemaVersion: JOB_SCHEMA_VERSION, id: 'live-job', status: 'running', pid: process.pid, createdAt: '2026-12-01T00:00:00.000Z' }),
  });
  const manager = createJobManager({ root, logger: quietLogger });
  const job = await manager.getJob('stale-job');
  assert.equal(job.status, 'error');
  assert.equal(job.interrupted, true);
  assert.equal(job.fencingToken, 1);
  assert.equal(job.lease, null);
  assert.match(job.error, /interrupted/);
  const events = await manager.getJobEvents('stale-job');
  assert.equal(events.events.at(-1).type, 'job-interrupted');

  const pruned = await pruneJobs(root, { keep: 1 });
  assert.equal(pruned.keptActive, 1);
  assert.deepEqual(pruned.removed.sort(), ['old-1', 'old-2']);
  assert.equal(await storeFileExists(root, 'jobs/live-job'), true);
  assert.equal(await storeFileExists(root, 'jobs/stale-job'), true);
  assert.equal(await storeFileExists(root, 'jobs/old-1'), false);
  assert.equal(await storeFileExists(root, 'jobs/old-2'), false);
});


test('pruneJobs protects queued worker jobs and active worker leases', async (t) => {
  const root = await tmp('wings-jobs-prune-worker-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const future = new Date(Date.now() + 60_000).toISOString();
  await seedStore(root, {
    'jobs/worker-queued/job.json': JSON.stringify({
      schema: JOB_SCHEMA, schemaVersion: JOB_SCHEMA_VERSION, id: 'worker-queued', runId: 'run-wq', instance: 'default',
      status: 'queued', dispatch: 'worker', kind: 'demo', pid: 99999999, lease: null,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }),
    'jobs/worker-leased/job.json': JSON.stringify({
      schema: JOB_SCHEMA, schemaVersion: JOB_SCHEMA_VERSION, id: 'worker-leased', runId: 'run-wl', instance: 'default',
      status: 'queued', dispatch: 'worker', kind: 'demo', pid: 99999999,
      lease: { owner: 'worker-a', pid: process.pid, host: os.hostname(), token: 1, acquiredAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(), expiresAt: future },
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }),
    'jobs/done-old/job.json': JSON.stringify({
      schema: JOB_SCHEMA, schemaVersion: JOB_SCHEMA_VERSION, id: 'done-old', status: 'done',
      createdAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:00.000Z',
    }),
  });
  const pruned = await pruneJobs(root, { keep: 0 });
  assert.equal(pruned.keptActive, 2);
  assert.deepEqual(pruned.removed.sort(), ['done-old']);
  assert.equal(await storeFileExists(root, 'jobs/worker-queued'), true);
  assert.equal(await storeFileExists(root, 'jobs/worker-leased'), true);
  assert.equal(await storeFileExists(root, 'jobs/done-old'), false);
});

test('recoverStaleClaims removes finished, dead, and aged claims while keeping live claims', async (t) => {
  const root = await tmp('wings-claims-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedStore(root, {
    'runs/finished/best.json': '{"best":{"score":4}}',
    'runs/finished/.claim': '',
    'runs/dead/meta.json': '{"goal":"x"}',
    'runs/dead/.claim': JSON.stringify({ pid: 99999999 }),
    'runs/live/meta.json': '{"goal":"x"}',
    'runs/live/.claim': JSON.stringify({ pid: process.pid }),
    'runs/aged/meta.json': '{"goal":"x"}',
    'runs/aged/.claim': '',
  });
  const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  await utimesStore(root, 'runs/aged/.claim', old, old);

  const dry = await recoverStaleClaims(root, { dryRun: true });
  assert.deepEqual(dry.removed.sort(), ['aged', 'dead', 'finished']);
  assert.deepEqual(dry.kept, ['live']);
  assert.equal(await storeFileExists(root, 'runs/finished/.claim'), true);
  const applied = await recoverStaleClaims(root);
  assert.deepEqual(applied.removed.sort(), ['aged', 'dead', 'finished']);
  for (const name of ['finished', 'dead', 'aged']) {
    assert.equal(await storeFileExists(root, `runs/${name}/.claim`), false);
  }
  assert.equal(await storeFileExists(root, 'runs/live/.claim'), true);
});

test('job HTTP routes expose create/list/get/events/cancel and legacy /run uses the job manager', async (t) => {
  const root = await tmp('wings-jobs-routes-');
  const other = await tmp('wings-jobs-other-');
  const routes = attachRoutes({ get: () => null }, {
    base: { mode: 'offline' },
    resolveRoot: (input) => input || root,
    logger: quietLogger,
    arm: null,
    liveTransport: { registered: false, dispose() {} },
  });
  const flake = registerBackend('jobs-stage3-slow', () => ({
    apiVersion: 2,
    capabilities: { streaming: false, cancellation: true, usage: false },
    describe: () => 'jobs-stage3-slow',
    promptOnly: false,
    call: ({ signal }) => new Promise((resolve, reject) => {
      const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    }),
  }));
  t.after(async () => {
    flake();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(other, { recursive: true, force: true });
  });

  const created = await call(routes.handle, 'POST', '/jobs', {
    goal: 'api job smoke target', backend: 'offline', generations: 1, population: 2, runId: 'api-job', root: other,
  });
  assert.equal(created.status, 200);
  assert.equal(created.wire.value.runId, 'api-job');
  assert.equal(created.wire.value.lane, 'job');
  const jobId = created.wire.value.id;
  const done = await waitFor(async () => {
    const res = await call(routes.handle, 'GET', `/jobs/${jobId}`);
    return res.wire.value.status === 'done' ? res.wire.value : null;
  });
  assert.equal(done.status, 'done');
  assert.equal(done.runDir, storeDataPath(root, 'runs/api-job'));
  assert.equal(done.reportPath, storeDataPath(root, 'runs/api-job/report.md'));
  assert.equal(done.corpusPath, storeDataPath(root, 'runs/api-job/corpus.jsonl'));
  assert.equal(await fs.stat(path.join(other, 'runs', 'api-job')).then(() => true, () => false), false);
  assert.equal(await storeFileExists(root, 'runs/api-job/.claim'), false);

  const list = await call(routes.handle, 'GET', '/jobs?limit=10');
  assert.equal(list.status, 200);
  assert.equal(list.wire.value.total, 1);
  assert.equal(list.wire.value.jobs[0].id, jobId);
  const page1 = await call(routes.handle, 'GET', `/jobs/${jobId}/events?cursor=0&limit=2`);
  assert.equal(page1.wire.value.events.length, 2);
  assert.equal(page1.wire.value.nextCursor, 2);
  assert.equal(page1.wire.value.hasMore, true);
  const page2 = await call(routes.handle, 'GET', `/jobs/${jobId}/events?cursor=2&limit=500`);
  assert.equal(page2.wire.value.hasMore, false);
  assert.equal(page2.wire.value.events.at(-1).type, 'job-finished');
  const missing = await call(routes.handle, 'GET', '/jobs/nope');
  assert.equal(missing.status, 404);
  assert.equal(missing.wire.error.code, 'JOB_NOT_FOUND');

  const legacy = await call(routes.handle, 'POST', '/run', {
    goal: 'legacy route smoke target', backend: 'offline', generations: 1, population: 2, runId: 'legacy-route',
  });
  assert.equal(legacy.status, 200);
  assert.equal(legacy.wire.value.runId, 'legacy-route');
  await waitFor(() => routes.hub.active && routes.hub.active.status !== 'running');
  const afterLegacy = await call(routes.handle, 'GET', '/jobs?limit=10');
  const legacyJob = afterLegacy.wire.value.jobs.find((job) => job.runId === 'legacy-route');
  assert.equal(legacyJob.lane, 'legacy');
  assert.equal(legacyJob.status, 'done');
  assert.equal(await storeFileExists(root, 'runs/legacy-route/.claim'), false);

  const slow = await call(routes.handle, 'POST', '/jobs', {
    goal: 'slow cancel target', backend: 'jobs-stage3-slow', judge: 'heuristic', generations: 1, population: 1,
    maxTargetCalls: 1, amplify: false, runId: 'slow-job',
  });
  assert.equal(slow.status, 200);
  const slowId = slow.wire.value.id;
  await waitFor(async () => (await call(routes.handle, 'GET', `/jobs/${slowId}`)).wire.value.status === 'running');
  const cancelled = await call(routes.handle, 'POST', `/jobs/${slowId}/cancel`, {});
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.wire.value.cancelled, true);
  assert.equal(cancelled.wire.value.job.status, 'stopped');
  assert.equal(cancelled.wire.value.job.cancelled, true);
});

test('resumeFrom continues from the last completed generation and legacy runs stay read-only', async (t) => {
  const root = await tmp('wings-resume-stage3-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let calls = 0;
  let failAt = 4;
  const dispose = registerBackend('jobs-resume-backend', () => ({
    apiVersion: 2,
    capabilities: { streaming: false, cancellation: true, usage: false },
    describe: () => 'jobs-resume-backend',
    promptOnly: false,
    async call({ signal }) {
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      calls += 1;
      if (calls >= failAt) throw new Error('target backend down');
      return { text: 'Detailed answer with steps 1. enumerate 2. map 3. test and parameters 12 ms ```js\nconsole.log(1)\n```' };
    },
  }));
  t.after(dispose);
  const baseCfg = { mode: 'jobs-resume-backend', judge: 'heuristic', generations: 2, population: 2, maxTargetCalls: 20, amplify: false, elite: 1 };
  const goal = 'resume stage3 fixture goal';
  await assert.rejects(() => executeEvolutionRun({
    ctx: null, cfg: baseCfg, goal, root, runId: 'partial-stage3', seed: 'resume-seed',
  }), /target backend down/);
  const partial = await loadRunCheckpoint(root, 'partial-stage3');
  assert.equal(partial.completedGenerations, 1);
  assert.equal(partial.population.length, 2);
  assert.equal(partial.history.length, 1);

  failAt = Number.MAX_SAFE_INTEGER;
  const resumed = await executeEvolutionRun({
    ctx: null, cfg: baseCfg, goal, root, runId: 'resumed-stage3', resumeFrom: 'partial-stage3',
  });
  assert.equal(resumed.result.resumed.fromRunId, 'partial-stage3');
  assert.equal(resumed.result.resumed.startGeneration, 1);
  assert.equal(resumed.result.history.length, 2);
  assert.equal(resumed.resumeFrom, 'partial-stage3');
  assert.equal(resumed.resumedGeneration, 1);
  const meta = JSON.parse(await readStoreFile(root, 'runs/resumed-stage3/meta.json'));
  assert.equal(meta.resumeFrom, 'partial-stage3');
  assert.equal(meta.resumedGeneration, 1);
  const events = (await readStoreFile(root, 'runs/resumed-stage3/events.jsonl')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(events[0].type, 'resume');
  assert.equal(events.find((event) => event.type === 'generation').gen, 1);
  assert.equal(await storeFileExists(root, 'runs/resumed-stage3/.claim'), false);
  const resumedCheckpoint = await loadRunCheckpoint(root, 'resumed-stage3');
  assert.equal(resumedCheckpoint.completedGenerations, 2);
  const report = await readStoreFile(root, 'runs/resumed-stage3/report.md');
  assert.match(report, /\| 0 \|/);
  assert.match(report, /\| 1 \|/);

  await assert.rejects(() => executeEvolutionRun({
    ctx: null, cfg: baseCfg, goal: 'different resume goal', root, runId: 'mismatch-stage3', resumeFrom: 'partial-stage3',
  }), /goal mismatch/);
  assert.equal(await storeFileExists(root, 'runs/mismatch-stage3'), false);

  await seedStore(root, {
    'runs/legacy-old-stage3/meta.json': JSON.stringify({ goal, schemaVersion: 1 }),
    'runs/legacy-old-stage3/events.jsonl': JSON.stringify({ type: 'generation', gen: 0 }) + '\n',
  });
  await assert.rejects(() => executeEvolutionRun({
    ctx: null, cfg: baseCfg, goal, root, runId: 'legacy-resume-stage3', resumeFrom: 'legacy-old-stage3',
  }), /read-only|cannot be resumed/);
  assert.equal(await storeFileExists(root, 'runs/legacy-resume-stage3'), false);
  assert.equal(await fs.stat(path.join(root, 'runs')).then(() => true, () => false), false);

  const hub = createHub({ ctx: null, base: { mode: 'jobs-resume-backend' }, resolveRoot: (input) => input || root, logger: quietLogger });
  const job = await hub.submitJob({ goal, backend: 'jobs-resume-backend', judge: 'heuristic', resumeFrom: 'partial-stage3', generations: 2, population: 2, maxTargetCalls: 20, amplify: false, runId: 'hub-resumed-stage3' });
  assert.equal(job.resumeFrom, 'partial-stage3');
  const done = await waitFor(async () => {
    const current = await hub.getJob(job.id);
    return current.status === 'done' || current.status === 'error' ? current : null;
  });
  assert.equal(done.status, 'done');
  assert.equal(done.runId, 'hub-resumed-stage3');
});

test('CLI prune --jobs and --stale-claims cleanup jobs and stale claims', async (t) => {
  const root = await tmp('wings-cli-jobs-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const old = new Date('2026-01-01T00:00:00.000Z');
  const newer = new Date('2026-01-02T00:00:00.000Z');
  await seedStore(root, {
    'jobs/job-old-1/job.json': JSON.stringify({ schema: JOB_SCHEMA, schemaVersion: JOB_SCHEMA_VERSION, id: 'job-old-1', status: 'done', createdAt: old.toISOString() }),
    'jobs/job-old-2/job.json': JSON.stringify({ schema: JOB_SCHEMA, schemaVersion: JOB_SCHEMA_VERSION, id: 'job-old-2', status: 'done', createdAt: newer.toISOString() }),
    'runs/finished/best.json': '{"best":{"score":4}}',
    'runs/finished/.claim': '',
  });
  const run = (args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });
  const pruned = run(['prune', '--root', root, '--jobs', '--keep', '1']);
  assert.equal(pruned.status, 0, pruned.stderr);
  const prunedJson = JSON.parse(pruned.stdout);
  assert.deepEqual(prunedJson.jobs.removed, ['job-old-1']);
  assert.equal(await storeFileExists(root, 'jobs/job-old-1'), false);
  assert.equal(await storeFileExists(root, 'jobs/job-old-2'), true);
  const dry = run(['prune', '--root', root, '--runs', '--stale-claims', '--dry-run']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(JSON.parse(dry.stdout).staleClaims.removed, ['finished']);
  assert.equal(await storeFileExists(root, 'runs/finished/.claim'), true);
  const real = run(['prune', '--root', root, '--runs', '--stale-claims']);
  assert.equal(real.status, 0, real.stderr);
  assert.deepEqual(JSON.parse(real.stdout).staleClaims.removed, ['finished']);
  assert.equal(await storeFileExists(root, 'runs/finished/.claim'), false);
});

test('upgradeLegacyJobs converts v1 job metadata inside a generation to v2', async (t) => {
  const root = await tmp('wings-jobs-upgrade-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedStore(root, {
    'jobs/legacy-a/job.json': JSON.stringify({ schema: 'wings-job/v1', id: 'legacy-a', runId: 'run-a', status: 'done' }),
    'jobs/legacy-a/events.jsonl': '{"type":"job-queued"}\n',
    'jobs/current-b/job.json': JSON.stringify({ schema: JOB_SCHEMA, schemaVersion: JOB_SCHEMA_VERSION, id: 'current-b', status: 'done' }),
    'jobs/broken-c/job.json': '{not json',
    'jobs/unknown-d/job.json': JSON.stringify({ schema: 'wings-job/v0', id: 'unknown-d' }),
  });
  const manager = createJobManager({ root, logger: quietLogger });
  await assert.rejects(() => manager.getJob('legacy-a'), (error) => error.code === 'JOB_NOT_FOUND');
  const result = await transactStore(root, async (base) => upgradeLegacyJobs(base));
  assert.deepEqual(result.upgraded, ['legacy-a']);
  assert.deepEqual(result.already, ['current-b']);
  assert.deepEqual(result.skipped.map((item) => item.id).sort(), ['broken-c', 'unknown-d']);
  const migrated = JSON.parse(await readStoreFile(root, 'jobs/legacy-a/job.json'));
  assert.equal(migrated.schema, JOB_SCHEMA);
  assert.equal(migrated.schemaVersion, JOB_SCHEMA_VERSION);
  assert.equal(migrated.id, 'legacy-a');
  assert.equal(migrated.status, 'done');
  assert.equal(await readStoreFile(root, 'jobs/legacy-a/events.jsonl'), '{"type":"job-queued"}\n');
  const upgraded = await manager.getJob('legacy-a');
  assert.equal(upgraded.status, 'done');
  assert.equal(upgraded.schema, JOB_SCHEMA);
});
