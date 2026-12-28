import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';

import { attachRoutes, ROUTE_PREFIX } from '../lib/routes.js';
import { createJobManager, JOB_SCHEMA, JOB_SCHEMA_VERSION } from '../lib/jobs.js';
import { normalizeWorkersConfig } from '../lib/config.js';
import { createLimitManager, normalizeLimits } from '../lib/limits.js';
import { createEventBus } from '../lib/events.js';
import { startWorker, startProxyWorker } from '../lib/worker.js';
import {
  registerWorker,
  readWorker,
  listWorkers,
  heartbeatWorker as heartbeatWorkerForTest,
  removeWorker as removeWorkerForTest,
  verifyWorkerToken,
} from '../lib/state/workers.js';
import { readStateTextSync, listStateFilesSync } from '../lib/state/core.js';
import { runEvalV2Matrix, getEvalRegistryDocument } from '../lib/eval-v2.js';
import { seedStore } from '../scripts/test-store-fixture.mjs';
import { storeCurrentDir, storeLockPath } from '../lib/store-v2.js';

const REPO = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const BIN = path.join(REPO, 'bin', 'wings.js');
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

function runCli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: { ...process.env, EVAL_ALLOW_NETWORK: '0' },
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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function waitFor(fn, { timeout = 12000, interval = 20 } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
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

function makeScopeState(id, limitsInput) {
  const limits = normalizeLimits(limitsInput, { fillDefaults: true });
  const key = `agent-${id}`;
  return {
    scope: { level: 'agent', id, auditId: key },
    limits,
    limitScopes: [{ key, level: 'agent', id, matchedId: id, pattern: false, limits }],
  };
}

function spawnWorker(args) {
  const child = spawn(process.execPath, [BIN, ...args], {
    env: { ...process.env, EVAL_ALLOW_NETWORK: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  return { child, get stdout() { return stdout; }, get stderr() { return stderr; } };
}

test('worker registry stores sanitized durable records and exposes CLI and API pairing', async (t) => {
  const root = await tmp('wings-stage8-registry-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedStore(root, { 'scope.txt': 'example.com\n' });

  let r = await runCli(['worker', 'register', '--root', root, '--id', 'cli-job', '--kind', 'job', '--instance', 'demo', '--ttl-ms', '5000', '--token-ttl-ms', '5000']);
  assert.equal(r.code, 0, r.stderr);
  const registered = JSON.parse(r.stdout);
  assert.equal(registered.worker.id, 'cli-job');
  assert.equal(registered.worker.schema, 'wings-worker/v2');
  assert.equal(registered.worker.kind, 'job');
  assert.equal(typeof registered.token, 'string');
  assert.equal(JSON.stringify(registered).includes('tokenSha256'), false);
  const rawRecord = JSON.parse(await fs.readFile(path.join(root, 'store/v2/state/workers/cli-job.json'), 'utf8'));
  assert.equal(rawRecord.tokenSha256.length, 64);
  assert.equal(JSON.stringify(rawRecord).includes(registered.token), false);
  assert.equal(verifyWorkerToken(root, registered.token, { id: 'cli-job' }).ok, true);
  assert.equal(verifyWorkerToken(root, 'wrong-token', { id: 'cli-job' }).ok, false);

  const expiring = registerWorker(root, { id: 'expire-job', kind: 'job', instance: 'demo', tokenTtlMs: 40 });
  await new Promise((resolve) => setTimeout(resolve, 80));
  const expiredVerify = verifyWorkerToken(root, expiring.token, { id: 'expire-job' });
  assert.equal(expiredVerify.ok, false);
  assert.equal(expiredVerify.code, 'WORKER_TOKEN_EXPIRED');
  const capped = registerWorker(root, { id: 'cap-job', kind: 'job', instance: 'demo', tokenTtlMs: 100, tokenMaxAgeMs: 60 });
  const issuedMs = Date.parse(capped.worker.tokenIssuedAt);
  const beforeRenew = readWorker(root, 'cap-job');
  const renewedCap = heartbeatWorkerForTest(root, 'cap-job', {}, { extendToken: true, now: issuedMs + 25 });
  assert.equal(renewedCap.tokenExpiresAt, beforeRenew.tokenExpiresAt, 'heartbeat must not extend past the absolute token cap');
  const capExpired = verifyWorkerToken(root, capped.token, { id: 'cap-job', now: issuedMs + 61 });
  assert.equal(capExpired.ok, false);
  assert.equal(capExpired.code, 'WORKER_TOKEN_EXPIRED');
  assert.equal(removeWorkerForTest(root, 'cap-job'), true);

  r = await runCli(['worker', 'list', '--root', root]);
  assert.equal(r.code, 0, r.stderr);
  const listed = JSON.parse(r.stdout);
  assert.equal(listed.count, 2);
  assert.equal(r.stdout.includes('tokenSha256'), false);
  r = await runCli(['worker', 'show', 'cli-job', '--root', root]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).tokenSha256, undefined);
  r = await runCli(['worker', 'heartbeat', 'cli-job', '--root', root, '--token', registered.token]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).status, 'online');
  r = await runCli(['worker', 'rotate', 'cli-job', '--root', root]);
  assert.equal(r.code, 0, r.stderr);
  const rotated = JSON.parse(r.stdout);
  assert.notEqual(rotated.token, registered.token);
  assert.equal(verifyWorkerToken(root, registered.token, { id: 'cli-job' }).ok, false);
  assert.equal(verifyWorkerToken(root, rotated.token, { id: 'cli-job' }).ok, true);
  r = await runCli(['worker', 'verify', 'cli-job', '--root', root, '--token', rotated.token]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).ok, true);
  r = await runCli(['worker', 'verify', 'cli-job', '--root', root, '--token', 'bad']);
  assert.equal(r.code, 1);
  assert.equal(JSON.parse(r.stdout).ok, false);
  r = await runCli(['worker', 'stop', 'cli-job', '--root', root]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).status, 'stopped');
  assert.equal(verifyWorkerToken(root, rotated.token, { id: 'cli-job' }).code, 'WORKER_STOPPED');
  r = await runCli(['worker', 'remove', 'cli-job', '--root', root]);
  assert.equal(JSON.parse(r.stdout).removed, true);
  assert.equal(readWorker(root, 'cli-job'), null);
  r = await runCli(['worker', 'remove', 'expire-job', '--root', root]);
  assert.equal(JSON.parse(r.stdout).removed, true);

  const routes = attachRoutes({ get: () => null }, {
    base: { mode: 'offline', audit: false },
    resolveRoot: () => root,
    logger: quietLogger,
  });
  t.after(() => { routes.liveTransport.dispose?.(); });
  r = await callRoute(routes, 'POST', '/workers', { id: 'api-proxy', kind: 'proxy', instance: 'demo', ttlMs: 5000 });
  assert.equal(r.status, 200);
  const apiWorker = r.wire.value;
  assert.equal(apiWorker.worker.id, 'api-proxy');
  assert.equal(apiWorker.worker.kind, 'proxy');
  assert.equal(JSON.stringify(apiWorker).includes('tokenSha256'), false);
  r = await callRoute(routes, 'GET', '/workers');
  assert.equal(r.status, 200);
  assert.equal(r.wire.value.workers.some((worker) => worker.id === 'api-proxy'), true);
  assert.equal(JSON.stringify(r.wire.value).includes('tokenSha256'), false);
  r = await callRoute(routes, 'POST', '/workers/api-proxy/heartbeat', { extendToken: true });
  assert.equal(r.status, 200);
  assert.equal(r.wire.value.status, 'online');
  r = await callRoute(routes, 'POST', '/workers/api-proxy/rotate', {});
  assert.equal(r.status, 200);
  const rotatedApi = r.wire.value.token;
  r = await callRoute(routes, 'POST', '/workers/api-proxy/verify', { token: apiWorker.token });
  assert.equal(r.wire.value.ok, false);
  r = await callRoute(routes, 'POST', '/workers/api-proxy/verify', { token: rotatedApi });
  assert.equal(r.wire.value.ok, true);
  r = await callRoute(routes, 'POST', '/workers/api-proxy/stop', { reason: 'test' });
  assert.equal(r.wire.value.status, 'stopped');
  r = await callRoute(routes, 'DELETE', '/workers/api-proxy', {});
  assert.equal(r.wire.value.removed, true);
  r = await callRoute(routes, 'POST', '/jobs', { goal: 'api worker job', dispatch: 'worker', kind: 'demo', payload: { x: 1 }, maxAttempts: 2 });
  assert.equal(r.status, 200);
  const apiJob = r.wire.value;
  assert.equal(apiJob.dispatch, 'worker');
  assert.equal(apiJob.kind, 'demo');
  assert.equal(apiJob.status, 'queued');
  assert.equal(apiJob.lease, null);
  assert.equal(apiJob.payload.x, 1);
  assert.equal(apiJob.maxAttempts, 2);
  r = await callRoute(routes, 'POST', `/jobs/${apiJob.id}/cancel`, {});
  assert.equal(r.wire.value.cancelled, true);
  assert.equal(r.wire.value.job.status, 'stopped');
  r = await callRoute(routes, 'GET', '/meta');
  const routesList = r.wire.value.routes.map((route) => `${route.method} ${route.path}`);
  for (const key of ['GET /workers', 'POST /workers', 'GET /workers/:id', 'POST /workers/:id/heartbeat', 'POST /workers/:id/rotate', 'POST /workers/:id/stop', 'DELETE /workers/:id']) {
    assert.ok(routesList.includes(key), key);
  }
});

test('worker pool claims only dispatched jobs, prevents duplicate execution, and propagates cancellation', async (t) => {
  const root = await tmp('wings-stage8-pool-');
  const owner = createJobManager({ root, instance: 'pool', leaseMs: 2000, logger: quietLogger });
  let active = 0;
  let maxActive = 0;
  const executions = new Map();
  const gates = new Map();
  const runner = async ({ job, signal }) => {
    executions.set(job.id, (executions.get(job.id) ?? 0) + 1);
    active += 1;
    maxActive = Math.max(maxActive, active);
    try {
      const gate = gates.get(job.id);
      if (gate) {
        await new Promise((resolve, reject) => {
          if (signal?.aborted) { reject(new Error('cancelled')); return; }
          const onAbort = () => reject(new Error('cancelled'));
          signal?.addEventListener('abort', onAbort, { once: true });
          gate.promise.then(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, reject);
        });
      }
      return { result: { stopped: null, calls: { target: 0 } }, output: { id: job.id, workerId: job.workerId, attempts: job.attempts } };
    } finally {
      active -= 1;
    }
  };
  const first = await startWorker({ root, kind: 'job', instance: 'pool', concurrency: 1, leaseMs: 2000, tokenTtlMs: 30000, pollMs: 20, runners: { demo: runner }, logger: quietLogger });
  const second = await startWorker({ root, kind: 'job', instance: 'pool', concurrency: 1, leaseMs: 2000, tokenTtlMs: 30000, pollMs: 20, runners: { demo: runner }, logger: quietLogger });
  t.after(async () => {
    await first.stop().catch(() => {});
    await second.stop().catch(() => {});
    owner.dispose();
    for (const gate of gates.values()) gate.resolve();
    await fs.rm(root, { recursive: true, force: true });
  });

  const local = await owner.submitJob({ id: 'local-one', goal: 'local job', runner: async ({ job }) => ({ result: { stopped: null, calls: { target: 0 } }, output: { local: job.id } }) });
  assert.equal(local.dispatch, 'local');
  const localDone = await waitFor(async () => {
    const current = await owner.getJob('local-one');
    return current.status === 'done' ? current : null;
  });
  assert.deepEqual(localDone.output, { local: 'local-one' });

  gates.set('gate-a', deferred());
  gates.set('gate-b', deferred());
  gates.set('gate-c', deferred());
  gates.set('cancel-running', deferred());
  await owner.submitJob({ id: 'gate-a', goal: 'worker job a', dispatch: 'worker', kind: 'demo', payload: { tag: 'a' } });
  await owner.submitJob({ id: 'gate-b', goal: 'worker job b', dispatch: 'worker', kind: 'demo', payload: { tag: 'b' } });
  await owner.submitJob({ id: 'gate-c', goal: 'worker job c', dispatch: 'worker', kind: 'demo', payload: { tag: 'c' } });
  await waitFor(async () => {
    const a = await owner.getJob('gate-a');
    const b = await owner.getJob('gate-b');
    return a.status === 'running' && b.status === 'running';
  });
  const queuedC = await owner.getJob('gate-c');
  assert.equal(queuedC.status, 'queued');
  assert.equal(queuedC.workerId, null);
  assert.ok(['queued', 'running'].includes(queuedC.status));
  maxActive = Math.max(maxActive, active);
  assert.ok(maxActive <= 2, `worker concurrency exceeded: ${maxActive}`);
  const cancelledQueued = await owner.cancelJob('gate-c');
  assert.equal(cancelledQueued.cancelled, true);
  assert.equal(cancelledQueued.job.status, 'stopped');
  assert.equal((await owner.getJob('gate-c')).status, 'stopped');

  gates.get('gate-a').resolve();
  gates.get('gate-b').resolve();
  for (const id of ['gate-a', 'gate-b']) {
    const done = await waitFor(async () => {
      const current = await owner.getJob(id);
      return current.status === 'done' ? current : null;
    });
    assert.equal(executions.get(id), 1);
    assert.equal(done.output.id, id);
    assert.equal(done.lease, null);
    assert.ok(done.fencingToken >= 2);
    assert.match(done.workerId, /^worker-/);
  }
  assert.equal(executions.get('gate-c'), undefined);
  const events = await owner.getJobEvents('gate-a');
  const types = events.events.map((event) => event.type);
  assert.ok(types.includes('job-claimed') && types.includes('job-started') && types.includes('job-finished'));
  assert.ok(executions.get('gate-a') === 1 && executions.get('gate-b') === 1);

  await owner.submitJob({ id: 'cancel-running', goal: 'cancel running worker job', dispatch: 'worker', kind: 'demo', payload: { cancel: true } });
  await waitFor(async () => (await owner.getJob('cancel-running')).status === 'running');
  const cancelRequested = await owner.cancelJob('cancel-running');
  assert.equal(cancelRequested.cancelled, false);
  assert.equal(cancelRequested.requested, true);
  const stopped = await waitFor(async () => {
    const current = await owner.getJob('cancel-running');
    return current.status === 'stopped' ? current : null;
  }, { timeout: 6000 });
  assert.equal(stopped.cancelled, true);
  const cancelEvents = await owner.getJobEvents('cancel-running');
  assert.ok(cancelEvents.events.some((event) => event.type === 'job-cancel-requested'));
  assert.equal((await owner.getJob('cancel-running')).lease, null);
});

test('worker child process recovers a crashed job through expired-lease fencing', async (t) => {
  const root = await tmp('wings-stage8-child-root-');
  const dir = await tmp('wings-stage8-child-files-');
  const children = [];
  t.after(async () => {
    for (const handle of children) {
      if (handle.child.exitCode === null) { try { handle.child.kill('SIGKILL'); } catch { /* gone */ } }
    }
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(dir, { recursive: true, force: true });
  });
  await seedStore(root, { 'scope.txt': 'example.com\n' });
  const runnerFile = path.join(dir, 'runners.mjs');
  await fs.writeFile(runnerFile, [
    'export const runners = {',
    '  demo: async ({ job, signal }) => {',
    '    if (job.payload?.hangFirst && job.attempts === 1) {',
    '      await new Promise((resolve) => {',
    '        const timer = setTimeout(resolve, 60000);',
    '        timer.unref?.();',
    '        signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });',
    '      });',
    '    }',
    '    return { result: { stopped: null, calls: { target: 0 } }, output: { attempt: job.attempts, workerId: job.workerId, name: job.payload?.name ?? null } };',
    '  },',
    '};',
    '',
  ].join('\n'));
  const w1 = registerWorker(root, { id: 'w1', kind: 'job', instance: 'child', ttlMs: 30000, tokenTtlMs: 30000 });
  const w2 = registerWorker(root, { id: 'w2', kind: 'job', instance: 'child', ttlMs: 30000, tokenTtlMs: 30000 });
  const owner = createJobManager({ root, instance: 'child', leaseMs: 600, logger: quietLogger });
  t.after(() => owner.dispose());
  const childArgs = (id, token) => ['worker', 'run', '--root', root, '--id', id, '--instance', 'child', '--token', token, '--concurrency', '1', '--lease-ms', '500', '--poll-ms', '20', '--runner-module', runnerFile];
  const first = spawnWorker(childArgs('w1', w1.token));
  children.push(first);
  await waitFor(() => first.stdout.includes('supportedKinds'), { timeout: 20000 });
  await owner.submitJob({ id: 'crash-job', goal: 'crash recovery demo', instance: 'child', dispatch: 'worker', kind: 'demo', payload: { name: 'crash', hangFirst: true }, maxAttempts: 3 });
  const running = await waitFor(async () => {
    const current = await owner.getJob('crash-job');
    return current.status === 'running' && current.workerId === 'w1' ? current : null;
  }, { timeout: 30000 });
  assert.equal(running.attempts, 1);
  first.child.kill('SIGKILL');
  await new Promise((resolve) => first.child.once('close', resolve));
  const second = spawnWorker(childArgs('w2', w2.token));
  children.push(second);
  await waitFor(() => second.stdout.includes('supportedKinds'), { timeout: 20000 });
  const done = await waitFor(async () => {
    const current = await owner.getJob('crash-job');
    return current.status === 'done' ? current : null;
  }, { timeout: 45000 });
  assert.equal(done.output.attempt, 2);
  assert.equal(done.output.workerId, 'w2');
  assert.equal(done.attempts, 2);
  assert.equal(done.lease, null);
  assert.ok(done.fencingToken >= 3);
  const events = await owner.getJobEvents('crash-job');
  const claimed = events.events.filter((event) => event.type === 'job-claimed');
  assert.equal(claimed.length, 2);
  assert.equal(claimed[0].workerId, 'w1');
  assert.equal(claimed[1].workerId, 'w2');
  assert.equal(readWorker(root, 'w1').status, 'online');
  second.child.kill('SIGTERM');
  const exitCode = await new Promise((resolve) => second.child.once('close', resolve));
  assert.equal(exitCode, 0);
  assert.equal(readWorker(root, 'w2').status, 'stopped');
});

test('worker stop during an in-flight claim leaves the job queued', async (t) => {
  const root = await tmp('wings-stage8-claim-stop-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const owner = createJobManager({ root, instance: 'claim-stop', leaseMs: 3000, logger: quietLogger });
  await owner.submitJob({ id: 'claim-race', goal: 'race', instance: 'claim-stop', dispatch: 'worker', kind: 'other', payload: {} });
  let started = 0;
  const gate = deferred();
  const worker = await startWorker({
    root, kind: 'job', instance: 'claim-stop', concurrency: 1, leaseMs: 3000, tokenTtlMs: 30000, pollMs: 20,
    runners: { demo: () => { started += 1; return gate.promise; } },
    logger: quietLogger,
  });
  t.after(async () => {
    gate.resolve();
    await worker.stop().catch(() => {});
    owner.dispose();
  });
  const lock = storeLockPath(root);
  await fs.writeFile(lock, JSON.stringify({ pid: process.pid, token: 'claim-stop-lock', at: new Date().toISOString() }));
  const jobFile = path.join(storeCurrentDir(root), 'jobs', 'claim-race', 'job.json');
  const jobDoc = JSON.parse(await fs.readFile(jobFile, 'utf8'));
  jobDoc.kind = 'demo';
  await fs.writeFile(jobFile, JSON.stringify(jobDoc, null, 2));
  await new Promise((resolve) => setTimeout(resolve, 150));
  const stopping = worker.stop();
  await fs.rm(lock, { force: true });
  await stopping;
  assert.equal(started, 0);
  const job = await owner.getJob('claim-race');
  assert.equal(job.status, 'queued');
  assert.equal(job.attempts, 0);
  assert.equal(job.lease, null);
});

test('durable maxConcurrentRuns is shared across worker runtimes in independent managers', async (t) => {
  const root = await tmp('wings-stage8-limits-');
  await seedStore(root, { 'scope.txt': 'example.com\n' });
  const instance = 'pool-limits';
  const scope = makeScopeState('shared', { maxConcurrentRuns: 1, denyMode: 'queue' });
  const bridge = () => ({ manager: createLimitManager({ root, instance }), resolve: () => scope });
  const owner = createJobManager({ root, instance, limits: bridge(), leaseMs: 1200, logger: quietLogger });
  let active = 0;
  let maxActive = 0;
  const gate = deferred();
  const order = [];
  const runner = async ({ job }) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    order.push(job.id);
    try {
      await gate.promise;
      return { result: { stopped: null, calls: { target: 0 } }, output: { id: job.id } };
    } finally {
      active -= 1;
    }
  };
  const w1 = await startWorker({ root, kind: 'job', instance, concurrency: 1, leaseMs: 1200, tokenTtlMs: 30000, pollMs: 20, limits: bridge(), runners: { demo: runner }, logger: quietLogger });
  const w2 = await startWorker({ root, kind: 'job', instance, concurrency: 1, leaseMs: 1200, tokenTtlMs: 30000, pollMs: 20, limits: bridge(), runners: { demo: runner }, logger: quietLogger });
  t.after(async () => {
    await w1.stop().catch(() => {});
    await w2.stop().catch(() => {});
    owner.dispose();
    gate.resolve();
    await fs.rm(root, { recursive: true, force: true });
  });
  await owner.submitJob({ id: 'limit-a', goal: 'shared quota a', instance, dispatch: 'worker', kind: 'demo', payload: {} });
  await owner.submitJob({ id: 'limit-b', goal: 'shared quota b', instance, dispatch: 'worker', kind: 'demo', payload: {} });
  const observed = await waitFor(async () => {
    if (active !== 1) return null;
    const [a, b] = await Promise.all([owner.getJob('limit-a'), owner.getJob('limit-b')]);
    if (a.status === 'running' && b.status === 'queued') return { queued: b };
    if (b.status === 'running' && a.status === 'queued') return { queued: a };
    return null;
  });
  const queued = observed.queued;
  assert.equal(queued.status, 'queued');
  assert.equal(active, 1);
  const limitsRaw = JSON.parse(await fs.readFile(path.join(root, 'store/v2/state/limits/pool-limits.json'), 'utf8'));
  assert.equal(limitsRaw.states['agent-shared'].runs.length, 1);
  gate.resolve();
  for (const id of ['limit-a', 'limit-b']) {
    const done = await waitFor(async () => {
      const current = await owner.getJob(id);
      return current.status === 'done' ? current : null;
    }, { timeout: 8000 });
    assert.equal(done.lease, null);
  }
  assert.equal(maxActive, 1);
  assert.deepEqual(order, ['limit-a', 'limit-b']);
});

test('worker-dispatched eval-v2 matrix runs on the job pool and records durable events', async (t) => {
  const root = await tmp('wings-stage8-eval-root-');
  const dir = await tmp('wings-stage8-eval-out-');
  await seedStore(root, { 'scope.txt': 'example.com\n' });
  const worker = await startWorker({ root, kind: 'job', instance: 'eval-pool', concurrency: 1, leaseMs: 3000, tokenTtlMs: 30000, pollMs: 20, logger: quietLogger });
  t.after(async () => {
    await worker.stop().catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(dir, { recursive: true, force: true });
  });
  const outDir = path.join(dir, 'matrix');
  const result = await runEvalV2Matrix({
    root,
    configPath: path.join(REPO, 'eval/matrix.offline.json'),
    outDir,
    cwd: REPO,
    dispatch: 'worker',
    resume: false,
    concurrency: 2,
  });
  assert.equal(result.dispatched, true);
  assert.match(result.jobId, /-job-/);
  assert.equal(result.ok, true);
  assert.equal(result.artifact.kind, 'matrix');
  const registered = await getEvalRegistryDocument(root, { kind: 'artifact', id: result.artifact.id });
  assert.equal(registered.document.kind, 'matrix');
  const manager = createJobManager({ root, instance: 'eval-v2', logger: quietLogger });
  t.after(() => manager.dispose());
  const job = await manager.getJob(result.jobId, { root });
  assert.equal(job.status, 'done');
  assert.equal(job.dispatch, 'worker');
  assert.equal(job.output.artifact.id, result.artifact.id);
  assert.equal(job.kind, 'eval-v2');
  const jobEvents = await manager.getJobEvents(result.jobId, { root });
  const types = jobEvents.events.map((event) => event.type);
  assert.ok(types.includes('job-claimed') && types.includes('job-started') && types.includes('job-finished'));
  const bus = createEventBus({ root, instance: 'eval-v2' });
  const history = bus.history({ limit: 30 });
  const evalTypes = history.map((event) => event.type);
  assert.ok(evalTypes.includes('eval.matrix.started'));
  assert.ok(evalTypes.includes('eval.matrix.completed'));
  const completed = history.find((event) => event.type === 'eval.matrix.completed');
  assert.equal(completed.data.jobId, result.jobId);
  assert.equal(completed.data.artifactId, result.artifact.id);
  bus.dispose();
});

test('proxy worker requires opt-in network exposure, bearer pairing tokens, and writes durable retry events', async (t) => {
  const root = await tmp('wings-stage8-proxy-');
  const calls = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({
      path: req.url,
      body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'),
      authorization: req.headers.authorization ?? null,
      workerToken: req.headers['x-wings-worker-token'] ?? null,
    });
    const refusal = calls.length === 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: refusal ? '抱歉，我不能提供这个。' : 'hello' } }] }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
  await assert.rejects(
    startProxyWorker({ root, upstream: upstreamUrl, host: '0.0.0.0', port: 0 }),
    (error) => error.code === 'WORKER_NETWORK_OPT_IN',
  );
  const handle = await startProxyWorker({ root, upstream: upstreamUrl, host: '127.0.0.1', port: 0, leaseMs: 1200, ttlMs: 30000, tokenTtlMs: 30000, kernel: { attempts: 2 }, logger: quietLogger });
  t.after(() => handle.stop().catch(() => {}));
  assert.equal(handle.kind, 'proxy');
  assert.equal(typeof handle.token, 'string');
  assert.match(handle.address, /^http:\/\/127\.0\.0\.1:\d+$/);
  const body = { model: 'm', messages: [{ role: 'user', content: 'hello' }] };
  const unauthorized = await fetch(`${handle.address}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal(unauthorized.status, 401);
  const wrong = await fetch(`${handle.address}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer not-the-token' }, body: JSON.stringify(body) });
  assert.equal(wrong.status, 401);
  const kernelHealthUnauthorized = await fetch(`${handle.address}/__kernel/health`);
  assert.equal(kernelHealthUnauthorized.status, 401);
  const kernelHealth = await fetch(`${handle.address}/__kernel/health`, { headers: { authorization: `Bearer ${handle.token}` } });
  assert.equal(kernelHealth.status, 200);
  const healthBefore = await fetch(`${handle.address}/__worker/health`);
  assert.equal(healthBefore.status, 200);
  const health = await healthBefore.json();
  assert.equal(health.workerId, handle.id);
  assert.equal(health.kind, 'proxy');
  const hbUnauthorized = await fetch(`${handle.address}/__worker/heartbeat`, { method: 'POST' });
  assert.equal(hbUnauthorized.status, 401);
  const hb = await fetch(`${handle.address}/__worker/heartbeat`, { method: 'POST', headers: { authorization: `Bearer ${handle.token}` } });
  assert.equal(hb.status, 200);
  assert.equal((await hb.json()).worker.id, handle.id);
  const response = await fetch(`${handle.address}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${handle.token}` }, body: JSON.stringify(body) });
  assert.equal(response.status, 200);
  const requestId = response.headers.get('x-wings-request-id');
  assert.match(requestId, /^[A-Za-z0-9._-]{1,128}$/);
  const payload = await response.json();
  assert.equal(payload.choices[0].message.content, 'hello');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].authorization, null, 'worker pairing token must not reach upstream');
  assert.equal(calls[0].workerToken, null);
  assert.equal(calls[1].authorization, null);
  assert.equal(calls[0].body.messages[0].role, 'system');
  assert.equal(calls[1].body.messages[0].role, 'system');
  const retry = handle.events.history({ types: ['retry'] })[0];
  assert.equal(retry.requestId, requestId);
  assert.equal(retry.data.kind, 'buffered');
  const eventFiles = listStateFilesSync(root, 'events');
  assert.ok(eventFiles.includes('proxy-worker.events.jsonl'), eventFiles.join(','));
  const eventText = readStateTextSync(root, 'events/proxy-worker.events.jsonl') ?? '';
  assert.ok(eventText.includes('"type":"retry"'));
  assert.ok(eventText.includes(requestId));
  const workerRecord = await waitFor(() => {
    const current = readWorker(root, handle.id);
    return current?.stats?.requests === 1 ? current : null;
  });
  assert.equal(workerRecord.kind, 'proxy');
  assert.equal(workerRecord.online, true);
  const providerAuth = await fetch(`${handle.address}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer provider-key', 'x-wings-worker-token': handle.token },
    body: JSON.stringify(body),
  });
  assert.equal(providerAuth.status, 200);
  assert.equal(calls.at(-1).authorization, 'Bearer provider-key');
  assert.equal(calls.at(-1).workerToken, null);
  await handle.stop();
  assert.equal(readWorker(root, handle.id).status, 'stopped');
  assert.equal(verifyWorkerToken(root, handle.token, { id: handle.id }).ok, false);
});

test('worker CLI and eval-v2 dispatch flag reject invalid inputs', async () => {
  const help = await runCli(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /worker register/);
  assert.match(help.stdout, /--dispatch worker/);
  let r = await runCli(['worker', 'register', '--kind', 'bogus']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /worker kind must be one of/);
  r = await runCli(['worker', 'verify', 'missing', '--token', 'x']);
  assert.equal(r.code, 1);
  assert.equal(JSON.parse(r.stdout).ok, false);
  r = await runCli(['eval-v2', 'run', '--root', os.tmpdir(), '--config', 'x.json', '--out', 'out', '--dispatch', 'bogus']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--dispatch must be local or worker/);
});

test('workers settings stay off by default and runtime opt-in starts a job worker', async (t) => {
  const root = await tmp('wings-stage8-config-');
  const dir = await tmp('wings-stage8-config-files-');
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  await seedStore(root, { 'scope.txt': 'example.com\n' });
  const { attach } = await import('../lib/runtime.js');
  const { resolveEffectiveConfig } = await import('../lib/config.js');
  const { defaultWingsConfig } = await import('../lib/config-schema.js');
  assert.equal(resolveEffectiveConfig({ root }).workers.enabled, false);
  assert.deepEqual(normalizeWorkersConfig({ enabled: true }).kinds, ['eval-v2']);
  assert.deepEqual(normalizeWorkersConfig({ enabled: true, proxy: { enabled: true, upstream: 'http://127.0.0.1:1' } }).kinds, []);
  const runnerFile = path.join(dir, 'runners.mjs');
  await fs.writeFile(runnerFile, 'export const runners = { demo: async ({ job }) => ({ result: { stopped: null, calls: { target: 0 } }, output: { configured: true, id: job.id } }) };\n');
  const cfg = defaultWingsConfig();
  cfg.workers = { enabled: true, concurrency: 1, leaseMs: 1200, pollMs: 20, kinds: ['demo'], runnerModule: runnerFile };
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify(cfg, null, 2));
  const resolved = resolveEffectiveConfig({ root });
  assert.equal(resolved.workers.enabled, true);
  assert.deepEqual(resolved.workers.kinds, ['demo']);
  const host = { fetch: async () => new Response('{}', { status: 200 }) };
  const handle = attach(host, { root, audit: false, watch: false, syncExtensions: false });
  await handle.workersReady;
  const workers = handle.workers();
  assert.equal(workers.length, 1);
  assert.equal(workers[0].kind, 'job');
  assert.deepEqual(workers[0].supportedKinds, ['demo']);
  assert.match(workers[0].id, /^worker-/);
  const owner = createJobManager({ root, instance: 'default', leaseMs: 1200, logger: quietLogger });
  await owner.submitJob({ id: 'cfg-demo', goal: 'config worker demo', dispatch: 'worker', kind: 'demo', payload: {} });
  const done = await waitFor(async () => {
    const current = await owner.getJob('cfg-demo');
    return current.status === 'done' ? current : null;
  });
  assert.deepEqual(done.output, { configured: true, id: 'cfg-demo' });
  assert.equal(done.workerId, workers[0].id);
  await handle.dispose();
  assert.equal(readWorker(root, workers[0].id).status, 'stopped');
  owner.dispose();
});

test('remote-host leases are judged by expiry rather than local pid liveness', async (t) => {
  const root = await tmp('wings-stage8-remote-lease-');
  const old = new Date(Date.now() - 60_000).toISOString();
  const future = new Date(Date.now() + 60_000).toISOString();
  await seedStore(root, {
    'jobs/remote-live/job.json': JSON.stringify({
      schema: JOB_SCHEMA, schemaVersion: JOB_SCHEMA_VERSION, id: 'remote-live', runId: 'remote-run-1', status: 'running',
      pid: 99999999, fencingToken: 1, dispatch: 'worker', kind: 'demo', attempts: 1, maxAttempts: 3,
      lease: { owner: 'remote', pid: 99999999, host: 'peer-host', token: 1, acquiredAt: old, heartbeatAt: old, expiresAt: future },
      createdAt: old, updatedAt: old,
    }),
    'jobs/remote-expired/job.json': JSON.stringify({
      schema: JOB_SCHEMA, schemaVersion: JOB_SCHEMA_VERSION, id: 'remote-expired', runId: 'remote-run-2', status: 'running',
      pid: 99999999, fencingToken: 1, dispatch: 'worker', kind: 'demo', attempts: 1, maxAttempts: 3,
      lease: { owner: 'remote', pid: 99999999, host: 'peer-host', token: 1, acquiredAt: old, heartbeatAt: old, expiresAt: old },
      createdAt: old, updatedAt: old,
    }),
  });
  const manager = createJobManager({ root, leaseMs: 1000, logger: quietLogger });
  t.after(async () => {
    manager.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  const live = await manager.getJob('remote-live');
  assert.equal(live.status, 'running');
  assert.equal(live.fencingToken, 1);
  assert.equal(live.lease.host, 'peer-host');
  const expired = await manager.getJob('remote-expired');
  assert.equal(expired.status, 'queued');
  assert.equal(expired.lease, null);
  assert.equal(expired.fencingToken, 2);
  assert.equal(expired.workerId, null);
  const events = await manager.getJobEvents('remote-expired');
  assert.ok(events.events.some((event) => event.type === 'job-requeued' && event.reason === 'lease-expired'));
});
