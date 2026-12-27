import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createJobManager, JOB_SCHEMA, JOB_SCHEMA_VERSION } from '../lib/jobs.js';
import { transactStore } from '../lib/store-v2.js';
import { readStoreFile, seedStore } from '../scripts/test-store-fixture.mjs';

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

async function waitFor(fn, { timeout = 5000, interval = 20 } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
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

async function readJobMeta(root, id) {
  return JSON.parse(await readStoreFile(root, `jobs/${id}/job.json`));
}

async function readJobEvents(root, id) {
  const raw = await readStoreFile(root, `jobs/${id}/events.jsonl`).catch(() => '');
  return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test('jobs acquire leases on submit and running, renew heartbeat, and clear leases on terminal', async (t) => {
  const root = await tmp('wings-jobs-leases-');
  const manager = createJobManager({ root, instance: 'inst-lease', concurrency: 1, leaseMs: 240, logger: quietLogger });
  t.after(async () => {
    manager.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  assert.equal(manager.leaseMs, 240);
  const gates = [deferred(), deferred()];
  t.after(() => { for (const gate of gates) gate.resolve(); });
  let secondStarted = false;
  const runner = (index) => async ({ job }) => {
    if (index === 1) secondStarted = true;
    await gates[index].promise;
    return basicResult(job);
  };
  const first = await manager.submitJob({ id: 'lease-a', runId: 'run-a', goal: 'lease job a', runner: runner(0) });
  const second = await manager.submitJob({ id: 'lease-b', runId: 'run-b', goal: 'lease job b', runner: runner(1) });
  assert.equal(first.status, 'running');
  assert.equal(second.status, 'queued');
  for (const view of [first, second]) {
    assert.equal(view.fencingToken, 1);
    assert.equal(view.lease.pid, process.pid);
    assert.equal(view.lease.token, view.fencingToken);
    assert.equal(typeof view.lease.owner, 'string');
    assert.ok(view.lease.owner.length > 0);
    assert.ok(Date.parse(view.lease.acquiredAt));
    assert.ok(Date.parse(view.lease.heartbeatAt));
    assert.equal(Date.parse(view.lease.expiresAt) - Date.parse(view.lease.acquiredAt), 240);
  }
  assert.equal(first.lease.owner, second.lease.owner);

  const metaA = await waitFor(async () => {
    const meta = await readJobMeta(root, 'lease-a').catch(() => null);
    return meta?.status === 'running' ? meta : null;
  });
  assert.equal(metaA.schema, JOB_SCHEMA);
  assert.equal(metaA.schemaVersion, JOB_SCHEMA_VERSION);
  assert.equal(metaA.fencingToken, 1);
  assert.equal(metaA.lease.owner, first.lease.owner);
  assert.equal(metaA.lease.token, 1);
  assert.equal(metaA.lease.pid, process.pid);

  const queuedHeartbeat = second.lease.heartbeatAt;
  await waitFor(async () => {
    const view = await manager.getJob('lease-b');
    return view.status === 'queued' && view.lease?.heartbeatAt > queuedHeartbeat ? view : null;
  });
  const liveHeartbeat = metaA.lease.heartbeatAt;
  await waitFor(async () => {
    const meta = await readJobMeta(root, 'lease-a');
    return meta.lease?.heartbeatAt > liveHeartbeat ? meta : null;
  });
  const renewed = await manager.getJob('lease-a');
  assert.equal(renewed.fencingToken, 1);
  assert.equal(renewed.lease.token, 1);
  assert.equal(renewed.lease.acquiredAt, first.lease.acquiredAt);

  gates[0].resolve();
  await waitFor(() => secondStarted, { timeout: 10000 });
  const runningB = await waitFor(async () => {
    const view = await manager.getJob('lease-b');
    return view.status === 'running' ? view : null;
  });
  assert.equal(runningB.fencingToken, 1);
  assert.equal(runningB.lease.token, 1);
  assert.equal(runningB.lease.owner, second.lease.owner);
  assert.ok(Date.parse(runningB.lease.expiresAt) > Date.now() - 1000);

  gates[1].resolve();
  for (const id of ['lease-a', 'lease-b']) {
    const done = await waitFor(async () => {
      const view = await manager.getJob(id);
      return view.status === 'done' ? view : null;
    });
    assert.equal(done.fencingToken, 1);
    assert.equal(done.lease, null);
    const meta = await readJobMeta(root, id);
    assert.equal(meta.status, 'done');
    assert.equal(meta.fencingToken, 1);
    assert.equal(meta.lease, null);
  }
});

test('stale queued and running jobs reclaim when lease expires or owner pid is dead', async (t) => {
  const root = await tmp('wings-jobs-stale-lease-');
  const manager = createJobManager({ root, leaseMs: 1000, logger: quietLogger });
  t.after(async () => {
    manager.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  const old = new Date(Date.now() - 5000).toISOString();
  const future = new Date(Date.now() + 60000).toISOString();
  await seedStore(root, {
    'jobs/expired-running/job.json': JSON.stringify({
      schema: JOB_SCHEMA, schemaVersion: JOB_SCHEMA_VERSION, id: 'expired-running', runId: 'run-1', status: 'running',
      pid: process.pid, fencingToken: 3,
      lease: { owner: 'other', pid: process.pid, token: 3, acquiredAt: old, heartbeatAt: old, expiresAt: old },
      createdAt: old, updatedAt: old,
    }),
    'jobs/expired-queued/job.json': JSON.stringify({
      schema: JOB_SCHEMA, schemaVersion: JOB_SCHEMA_VERSION, id: 'expired-queued', runId: 'run-2', status: 'queued',
      pid: process.pid, fencingToken: 1,
      lease: { owner: 'other', pid: process.pid, token: 1, acquiredAt: old, heartbeatAt: old, expiresAt: old },
      createdAt: old, updatedAt: old,
    }),
    'jobs/dead-owner/job.json': JSON.stringify({
      schema: JOB_SCHEMA, schemaVersion: JOB_SCHEMA_VERSION, id: 'dead-owner', runId: 'run-3', status: 'running',
      pid: 99999999, fencingToken: 7,
      lease: { owner: 'dead', pid: 99999999, token: 7, acquiredAt: old, heartbeatAt: old, expiresAt: future },
      createdAt: old, updatedAt: old,
    }),
    'jobs/live-lease/job.json': JSON.stringify({
      schema: JOB_SCHEMA, schemaVersion: JOB_SCHEMA_VERSION, id: 'live-lease', runId: 'run-4', status: 'running',
      pid: process.pid, fencingToken: 5,
      lease: { owner: 'other-live', pid: process.pid, token: 5, acquiredAt: old, heartbeatAt: new Date().toISOString(), expiresAt: future },
      createdAt: old, updatedAt: old,
    }),
  });

  const live = await manager.getJob('live-lease');
  assert.equal(live.status, 'running');
  assert.equal(live.fencingToken, 5);
  assert.equal(live.lease.owner, 'other-live');
  assert.equal((await readJobMeta(root, 'live-lease')).fencingToken, 5);
  assert.deepEqual(await readJobEvents(root, 'live-lease'), []);

  const expiredRunning = await manager.getJob('expired-running');
  assert.equal(expiredRunning.status, 'error');
  assert.equal(expiredRunning.interrupted, true);
  assert.equal(expiredRunning.fencingToken, 4);
  assert.equal(expiredRunning.lease, null);
  assert.match(expiredRunning.error, /interrupted/);
  const metaRunning = await readJobMeta(root, 'expired-running');
  assert.equal(metaRunning.status, 'error');
  assert.equal(metaRunning.interrupted, true);
  assert.equal(metaRunning.fencingToken, 4);
  assert.equal(metaRunning.lease, null);
  const eventsRunning = await readJobEvents(root, 'expired-running');
  assert.equal(eventsRunning.at(-1).type, 'job-interrupted');
  assert.equal(eventsRunning.at(-1).fencingToken, 4);
  assert.equal(eventsRunning.at(-1).reason, 'lease-expired');

  const expiredQueued = await manager.getJob('expired-queued');
  assert.equal(expiredQueued.status, 'error');
  assert.equal(expiredQueued.interrupted, true);
  assert.equal(expiredQueued.fencingToken, 2);
  assert.equal(expiredQueued.lease, null);

  const deadOwner = await manager.getJob('dead-owner');
  assert.equal(deadOwner.status, 'error');
  assert.equal(deadOwner.interrupted, true);
  assert.equal(deadOwner.fencingToken, 8);
  assert.equal(deadOwner.lease, null);
  assert.match(deadOwner.error, /process ended/);
  const eventsDead = await readJobEvents(root, 'dead-owner');
  assert.equal(eventsDead.at(-1).reason, 'owner-dead');
  assert.equal(eventsDead.at(-1).fencingToken, 8);
});

test('cross-manager stale reclaim fences old manager job and journal writes', async (t) => {
  const root = await tmp('wings-jobs-fencing-');
  const managerA = createJobManager({ root, instance: 'a', leaseMs: 60000, logger: quietLogger });
  const managerB = createJobManager({ root, instance: 'b', leaseMs: 60000, logger: quietLogger });
  t.after(async () => {
    managerA.dispose();
    managerB.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  const gate = deferred();
  t.after(() => gate.resolve());
  let started = false;
  const job = await managerA.submitJob({
    id: 'fenced-job', runId: 'run-fenced', goal: 'fencing target',
    runner: async ({ job: current, emit }) => {
      started = true;
      await gate.promise;
      emit({ type: 'generation', gen: 1, bestScore: 2, meanScore: 1 });
      emit({ type: 'tick', afterReclaim: true });
      return basicResult(current, 2);
    },
  });
  assert.equal(job.fencingToken, 1);
  assert.equal(job.lease.token, 1);
  await waitFor(() => started);
  await waitFor(async () => (await readJobEvents(root, 'fenced-job')).some((event) => event.type === 'job-started'));

  await transactStore(root, async (base, tx) => {
    const key = 'jobs/fenced-job/job.json';
    const current = JSON.parse(await tx.read(key, { encoding: 'utf8' }));
    current.lease.expiresAt = new Date(Date.now() - 1000).toISOString();
    await tx.put(key, JSON.stringify(current, null, 2));
  }, { reason: 'test-expire-lease' });

  const reclaimed = await managerB.getJob('fenced-job');
  assert.equal(reclaimed.status, 'error');
  assert.equal(reclaimed.interrupted, true);
  assert.equal(reclaimed.fencingToken, 2);
  assert.equal(reclaimed.lease, null);
  assert.match(reclaimed.error, /lease expired/);
  const reclaimedMeta = await readJobMeta(root, 'fenced-job');
  assert.equal(reclaimedMeta.fencingToken, 2);
  assert.equal(reclaimedMeta.status, 'error');
  assert.equal(reclaimedMeta.lease, null);
  const reclaimedEvents = await readJobEvents(root, 'fenced-job');
  assert.equal(reclaimedEvents.at(-1).type, 'job-interrupted');
  assert.equal(reclaimedEvents.at(-1).fencingToken, 2);
  const eventsSnapshot = await readStoreFile(root, 'jobs/fenced-job/events.jsonl');

  gate.resolve();
  const localDone = await waitFor(async () => {
    const view = await managerA.getJob('fenced-job');
    return view.status === 'done' ? view : null;
  });
  assert.equal(localDone.fencingToken, 1);
  const finalMeta = await readJobMeta(root, 'fenced-job');
  assert.equal(finalMeta.status, 'error');
  assert.equal(finalMeta.interrupted, true);
  assert.equal(finalMeta.fencingToken, 2);
  assert.equal(finalMeta.lease, null);
  assert.match(finalMeta.error, /lease expired/);
  assert.equal(await readStoreFile(root, 'jobs/fenced-job/events.jsonl'), eventsSnapshot);
});

test('dispose clears job heartbeat timers and stops lease renewal', async (t) => {
  const root = await tmp('wings-jobs-dispose-');
  const manager = createJobManager({ root, leaseMs: 200, logger: quietLogger });
  const gate = deferred();
  t.after(async () => {
    gate.resolve();
    manager.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  let started = false;
  await manager.submitJob({
    id: 'dispose-job', runId: 'run-dispose', goal: 'dispose target',
    runner: async ({ job }) => {
      started = true;
      await gate.promise;
      return basicResult(job);
    },
  });
  await waitFor(() => started);
  const before = await readJobMeta(root, 'dispose-job');
  assert.equal(before.status, 'running');
  assert.ok(before.lease);
  manager.dispose();
  manager.dispose();
  // Let any heartbeat already in flight settle, then verify no further renewal.
  await new Promise((resolve) => setTimeout(resolve, 400));
  const settled = await readJobMeta(root, 'dispose-job');
  await new Promise((resolve) => setTimeout(resolve, 300));
  const after = await readJobMeta(root, 'dispose-job');
  assert.equal(after.lease.heartbeatAt, settled.lease.heartbeatAt);
  assert.equal(after.lease.expiresAt, settled.lease.expiresAt);
  gate.resolve();
  const done = await waitFor(async () => {
    const view = await manager.getJob('dispose-job');
    return view.status === 'done' ? view : null;
  });
  assert.equal(done.lease, null);
  const metaDone = await readJobMeta(root, 'dispose-job');
  assert.equal(metaDone.status, 'done');
  assert.equal(metaDone.lease, null);
});
