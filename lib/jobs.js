/** Persistent per-instance job queue and event journal for evolution runs. */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { isSafePathSegment } from './paths.js';
import { retentionOptions, selectRetention } from './retention.js';
import { writeAtomicFile } from './atomic-file.js';
import { newRunId } from './store.js';
import { publishEvent } from './events.js';
import { auditScopeId } from './scopes.js';
import { transactStore, withStoreRead, storeCurrentDir, readStoreFile } from './store-v2.js';
import { pidAlive } from './state/core.js';

export const JOB_SCHEMA = 'wings-job/v2';
export const JOB_SCHEMA_VERSION = 2;
const LEGACY_JOB_SCHEMA = 'wings-job/v1';
const EVENT_MEMORY_LIMIT = 400;
const DEFAULT_CONCURRENCY = 2;
const DEFAULT_LEASE_MS = 30000;
const LOCAL_HOST = os.hostname();

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export class JobError extends Error {
  constructor(message, code = 'JOB_ERROR', status = 400) {
    super(message);
    this.name = 'JobError';
    this.code = code;
    this.status = status;
  }
}

export function jobsRoot(root) {
  return path.join(storeCurrentDir(root), 'jobs');
}

export function newJobId() {
  return newRunId('job');
}

function safeJobId(jobId) {
  const value = String(jobId ?? '').trim();
  if (!isSafePathSegment(value)) throw new JobError(`job id 不合法: ${jobId}`, 'INVALID_JOB_ID', 400);
  return value;
}

function jobStoreKey(id, file) {
  return `jobs/${safeJobId(id)}/${file}`;
}

async function appendEventsTx(tx, id, records) {
  const key = jobStoreKey(id, 'events.jsonl');
  let existing = '';
  try {
    existing = await tx.read(key, { encoding: 'utf8' });
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  await tx.put(key, existing + records.map((record) => `${JSON.stringify(record)}\n`).join(''));
}

function publicRunPaths(root, runDir) {
  const current = storeCurrentDir(root);
  const resolved = path.resolve(runDir);
  const currentResolved = path.resolve(current);
  const base = resolved === currentResolved || resolved.startsWith(`${currentResolved}${path.sep}`)
    ? runDir
    : path.join(current, 'runs', path.basename(resolved));
  return {
    runDir: base,
    reportPath: path.join(base, 'report.md'),
    corpusPath: path.join(base, 'corpus.jsonl'),
  };
}

export function normalizeJobScope(scope, instance = 'default') {
  const source = isObject(scope) ? scope : {};
  const out = { instance: String(source.instance ?? instance ?? 'default') };
  for (const key of ['workspace', 'agent', 'session']) {
    if (source[key] !== undefined && source[key] !== null && String(source[key]).trim()) out[key] = String(source[key]).trim();
  }
  return out;
}

function jobLeaseStale(job, now = Date.now()) {
  const lease = isObject(job?.lease) ? job.lease : null;
  const ownerPid = lease && Number.isInteger(lease.pid) && lease.pid > 0 ? lease.pid : job?.pid;
  if (!lease) {
    const jobHost = typeof job?.host === 'string' && job.host ? job.host : null;
    return (jobHost === null || jobHost === LOCAL_HOST) ? !pidAlive(ownerPid) : false;
  }
  const leaseHost = typeof lease.host === 'string' && lease.host ? lease.host : null;
  if ((leaseHost === null || leaseHost === LOCAL_HOST) && !pidAlive(ownerPid)) return true;
  const expiresAt = Date.parse(lease.expiresAt ?? '');
  return !Number.isFinite(expiresAt) || expiresAt <= now;
}

function emptyState() {
  return {
    events: [],
    best: null,
    artifacts: [],
  };
}

function snapshotOf(entry) {
  const { job } = entry;
  return {
    runId: job.runId,
    goal: job.goal,
    root: job.root,
    startedAt: job.startedAt ?? job.createdAt ?? null,
    finishedAt: job.finishedAt ?? null,
    status: job.status,
    generations: job.generations ?? null,
    generation: job.generation ?? 0,
    bestScore: job.bestScore ?? null,
    bestRaw: job.bestRaw ?? null,
    meanScore: job.meanScore ?? null,
    mu: job.mu ?? 0.1,
    targetCalls: job.targetCalls ?? 0,
    promptOnly: job.promptOnly ?? null,
    backend: job.backend ?? null,
    backendFallback: job.backendFallback ?? null,
    stopped: job.stopped ?? null,
    error: job.status === 'stopped' ? '用户已停止' : (job.error ?? null),
    history: (entry.history ?? []).slice(-40),
    events: entry.state.events.slice(-80),
    best: entry.state.best ?? null,
    artifacts: entry.state.artifacts ?? [],
    calls: job.calls ?? null,
    reportPath: job.reportPath ?? null,
    corpusPath: job.corpusPath ?? null,
    runDir: job.runDir ?? null,
  };
}

function jobView(entry, detail = false) {
  const { job } = entry;
  const base = {
    schema: job.schema,
    id: job.id,
    runId: job.runId,
    instance: job.instance,
    scope: job.scope,
    status: job.status,
    lane: job.lane,
    source: job.source,
    goal: job.goal,
    budget: job.budget,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    startedAt: job.startedAt ?? null,
    finishedAt: job.finishedAt ?? null,
    pid: job.pid ?? null,
    generations: job.generations ?? null,
    generation: job.generation ?? 0,
    bestScore: job.bestScore ?? null,
    targetCalls: job.targetCalls ?? 0,
    stopped: job.stopped ?? null,
    error: job.error ?? null,
    cancelled: job.cancelled === true,
    interrupted: job.interrupted === true,
    fencingToken: Number.isFinite(Number(job.fencingToken)) ? Number(job.fencingToken) : 0,
    lease: isObject(job.lease) ? { ...job.lease } : null,
    kind: job.kind ?? null,
    dispatch: job.dispatch === 'worker' ? 'worker' : 'local',
    workerId: job.workerId ?? null,
    attempts: Number(job.attempts ?? 0),
    maxAttempts: Number(job.maxAttempts ?? 0),
    cancelRequested: job.cancelRequested === true,
    payload: job.payload ?? null,
    resumeFrom: job.resumeFrom ?? null,
    runDir: job.runDir ?? null,
    reportPath: job.reportPath ?? null,
    corpusPath: job.corpusPath ?? null,
  };
  if (!detail) return base;
  return {
    ...base,
    bestRaw: job.bestRaw ?? null,
    meanScore: job.meanScore ?? null,
    mu: job.mu ?? 0.1,
    promptOnly: job.promptOnly ?? null,
    backend: job.backend ?? null,
    backendFallback: job.backendFallback ?? null,
    calls: job.calls ?? null,
    output: job.output ?? null,
    history: (entry.history ?? []).slice(),
    best: entry.state.best ?? null,
    artifacts: entry.state.artifacts ?? [],
    eventCount: job.eventCount ?? entry.state.events.length,
    root: job.root,
  };
}

function makeEntry(root, job, spec = null) {
  return {
    root,
    job,
    spec,
    state: emptyState(),
    history: Array.isArray(job.history) ? job.history.slice() : [],
    controller: null,
    running: false,
    cancelled: false,
    promise: null,
    journalChain: Promise.resolve(),
    journalPending: [],
    journalScheduled: false,
    writeChain: Promise.resolve(),
    callerAbort: null,
    runReservation: null,
    runReserved: false,
    scopeState: undefined,
    heartbeatTimer: null,
    fenced: false,
    disposed: false,
    leaseCleared: false,
  };
}

function parseJob(raw) {
  try {
    const job = JSON.parse(raw);
    if (!isObject(job) || job.schema !== JOB_SCHEMA || typeof job.id !== 'string') return null;
    if (job.schemaVersion !== undefined && job.schemaVersion !== JOB_SCHEMA_VERSION) return null;
    return job;
  } catch {
    return null;
  }
}

async function readJobJson(root, id) {
  let raw;
  try {
    raw = await readStoreFile(root, jobStoreKey(id, 'job.json'), { encoding: 'utf8' });
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  return parseJob(raw);
}

export function createJobManager({
  root,
  instance = 'default',
  concurrency = DEFAULT_CONCURRENCY,
  leaseMs = DEFAULT_LEASE_MS,
  logger = null,
  limits = null,
  events = null,
  runners = null,
  workerId = null,
} = {}) {
  const defaultRoot = () => (typeof root === 'function' ? root() : root);
  const maxConcurrent = Number.isFinite(Number(concurrency)) && Number(concurrency) >= 1 ? Math.trunc(Number(concurrency)) : DEFAULT_CONCURRENCY;
  const leaseDurationMs = Number.isFinite(Number(leaseMs)) && Number(leaseMs) >= 1 ? Math.trunc(Number(leaseMs)) : DEFAULT_LEASE_MS;
  const heartbeatMs = Math.max(5, Math.floor(leaseDurationMs / 3));
  const workerIdentity = workerId === null || workerId === undefined || String(workerId).trim() === '' ? null : String(workerId).trim();
  const owner = workerIdentity
    ? `${workerIdentity}:${process.pid}:${randomBytes(6).toString('hex')}`
    : `${instance}:${process.pid}:${randomBytes(6).toString('hex')}`;
  const runnerKinds = isObject(runners) ? { ...runners } : {};
  const runtime = new Map();
  const pendingSubmits = new Set();
  let disposed = false;
  const warn = (message) => { try { logger?.warn?.(message); } catch { /* logging must not break jobs */ } };
  const limitHost = limits && limits.manager && typeof limits.resolve === 'function' ? limits : null;

  const jobScopeMeta = (job) => {
    const scope = job?.scope && typeof job.scope === 'object' ? job.scope : {};
    const context = {};
    for (const key of ['instance', 'workspace', 'agent', 'session']) {
      const value = scope[key];
      if (value !== undefined && value !== null && String(value).trim()) context[key] = String(value).trim();
    }
    let level = null;
    for (const key of ['session', 'agent', 'workspace', 'instance']) {
      if (context[key]) { level = key; break; }
    }
    return { scope: level ? auditScopeId(level, context[level]) : null, scopeLevel: level, context };
  };

  const publishJob = (type, job, data = {}) => {
    if (!events || !job) return;
    const meta = jobScopeMeta(job);
    publishEvent(events, type, {
      jobId: job.id,
      runId: job.runId,
      status: data.status ?? job.status,
      instance: job.instance,
      scope: meta.scope,
      scopeLevel: meta.scopeLevel,
      context: meta.context,
      ...data,
    }, { jobId: job.id, scope: meta.scope, scopeLevel: meta.scopeLevel, context: meta.context });
  };

  const scopeStateFor = (entry) => {
    if (!limitHost) return null;
    if (entry.scopeState !== undefined) return entry.scopeState;
    try { entry.scopeState = limitHost.resolve(entry.job.scope); } catch { entry.scopeState = null; }
    return entry.scopeState;
  };

  const releaseRun = (entry) => {
    if (!entry?.runReservation) return;
    if (entry.fenced) return;
    try { entry.runReservation.release?.(); } catch { /* counter cleanup is best effort */ }
    entry.runReservation = null;
  };

  const reserveRun = (entry, { silent = false } = {}) => {
    if (!limitHost || entry.runReserved) return { ok: true };
    const scopeState = scopeStateFor(entry);
    if (!scopeState) { entry.runReserved = true; return { ok: true }; }
    const result = limitHost.manager.reserveRun({
      scopeState,
      runId: entry.job.id,
      jobId: entry.job.id,
      phase: silent ? 'job-queue' : 'job-submit',
      record: !silent,
    });
    if (result.ok) {
      entry.runReservation = result.reservation ?? null;
      entry.runReserved = true;
      return { ok: true };
    }
    if (!silent) {
      try {
        limitHost.audit?.(scopeState, {
          type: 'scope-limit',
          phase: 'job-submit',
          field: result.field,
          scopeKey: result.scopeKey,
          limit: result.limit,
          retryAfter: result.retryAfter,
          denyMode: result.denyMode,
          jobId: entry.job.id,
          runId: entry.job.runId,
        });
      } catch { /* audit is optional */ }
    }
    return { ok: false, ...result };
  };

  const resolveRoot = (value) => value ?? defaultRoot();

  const stopHeartbeat = (entry) => {
    if (!entry?.heartbeatTimer) return;
    clearInterval(entry.heartbeatTimer);
    entry.heartbeatTimer = null;
  };

  const fenceEntry = (entry) => {
    entry.fenced = true;
    stopHeartbeat(entry);
    if (entry.controller && !entry.controller.signal.aborted) {
      try { entry.controller.abort(new Error('job lease was fenced by a newer owner')); } catch { /* best effort */ }
    }
  };

  const renewLease = (entry) => {
    const rootDir = entry.root;
    const id = entry.job.id;
    const token = Number(entry.job.fencingToken ?? 0);
    entry.writeChain = entry.writeChain.then(async () => {
      if (entry.fenced || entry.disposed || entry.leaseCleared) return;
      if (!['queued', 'running'].includes(entry.job.status)) return;
      const now = new Date();
      const nowIso = now.toISOString();
      const expiresAt = new Date(now.getTime() + leaseDurationMs).toISOString();
      let renewed = null;
      await transactStore(rootDir, async (base, tx) => {
        if (entry.fenced || entry.disposed || entry.leaseCleared) return;
        const key = jobStoreKey(id, 'job.json');
        let current;
        try {
          current = JSON.parse(await tx.read(key, { encoding: 'utf8' }));
        } catch (error) {
          if (error?.code === 'ENOENT') { fenceEntry(entry); return; }
          throw error;
        }
        if (!isObject(current)) return;
        if (Number(current.fencingToken ?? 0) > token) {
          fenceEntry(entry);
          return;
        }
        if (!['queued', 'running'].includes(current.status)) { stopHeartbeat(entry); return; }
        if (current.cancelRequested === true) {
          entry.cancelled = true;
          if (entry.controller && !entry.controller.signal.aborted) {
            try { entry.controller.abort(new Error('cancelled')); } catch { /* best effort */ }
          }
          return;
        }
        const existing = isObject(current.lease) && Number(current.lease.token) === token ? current.lease : null;
        current.lease = {
          owner,
          pid: process.pid,
          host: LOCAL_HOST,
          token,
          acquiredAt: typeof existing?.acquiredAt === 'string' ? existing.acquiredAt : nowIso,
          heartbeatAt: nowIso,
          expiresAt,
        };
        current.updatedAt = nowIso;
        await tx.put(key, JSON.stringify(current, null, 2));
        renewed = current.lease;
      }, { reason: `job:${id}:heartbeat` });
      if (renewed && !entry.fenced && !entry.disposed && !entry.leaseCleared) entry.job.lease = renewed;
    }).catch((error) => {
      warn(`[wings] job ${id} lease heartbeat failed: ${error?.message ?? error}`);
    });
    return entry.writeChain;
  };

  const startHeartbeat = (entry) => {
    if (entry.disposed || entry.leaseCleared || entry.heartbeatTimer) return;
    entry.heartbeatTimer = setInterval(() => { renewLease(entry).catch(() => {}); }, heartbeatMs);
    entry.heartbeatTimer.unref?.();
  };

  const clearLease = (entry) => {
    stopHeartbeat(entry);
    entry.leaseCleared = true;
    entry.job.lease = null;
  };

  const schedulePersist = (entry, { status } = {}) => {
    const token = Number(entry.job.fencingToken ?? 0);
    entry.job.updatedAt = new Date().toISOString();
    const payload = { ...entry.job, ...(status === undefined ? {} : { status }) };
    if (isObject(payload.lease)) payload.lease = { ...payload.lease };
    const rootDir = entry.root;
    const id = entry.job.id;
    entry.writeChain = entry.writeChain.then(() => transactStore(rootDir, async (base, tx) => {
      const key = jobStoreKey(id, 'job.json');
      let current = null;
      try {
        current = JSON.parse(await tx.read(key, { encoding: 'utf8' }));
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      if (isObject(current) && Number(current.fencingToken ?? 0) > Number(payload.fencingToken ?? token)) {
        fenceEntry(entry);
        return;
      }
      if (isObject(current) && current.cancelRequested === true && ['queued', 'running'].includes(payload.status ?? '')) {
        entry.cancelled = true;
        payload.cancelRequested = true;
        if (entry.controller && !entry.controller.signal.aborted) {
          try { entry.controller.abort(new Error('cancelled')); } catch { /* best effort */ }
        }
      }
      if (isObject(current) && isObject(current.lease) && isObject(payload.lease)
        && Number(current.lease.token) === Number(payload.lease.token)
        && (Date.parse(current.lease.expiresAt ?? '') || 0) > (Date.parse(payload.lease.expiresAt ?? '') || 0)) {
        payload.lease = { ...current.lease };
      }
      await tx.put(key, JSON.stringify(payload, null, 2));
    }, { reason: `job:${id}:persist` })).catch((error) => {
      warn(`[wings] job ${id} metadata write failed: ${error?.message ?? error}`);
    });
    return entry.writeChain;
  };

  const journalEvent = (entry, event) => {
    const record = { ts: new Date().toISOString(), ...event };
    entry.journalPending.push(record);
    if (!entry.journalScheduled) {
      entry.journalScheduled = true;
      const rootDir = entry.root;
      const id = entry.job.id;
      entry.journalChain = entry.journalChain.then(async () => {
        entry.journalScheduled = false;
        const batch = entry.journalPending.splice(0);
        if (!batch.length || entry.fenced) return;
        const token = Number(entry.job.fencingToken ?? 0);
        try {
          await transactStore(rootDir, async (base, tx) => {
            let current = null;
            try {
              current = JSON.parse(await tx.read(jobStoreKey(id, 'job.json'), { encoding: 'utf8' }));
            } catch (error) {
              if (error?.code !== 'ENOENT') throw error;
            }
            if (isObject(current) && Number(current.fencingToken ?? 0) > token) {
              fenceEntry(entry);
              return;
            }
            await appendEventsTx(tx, id, batch);
          }, { reason: `job:${id}:journal` });
        } catch (error) {
          warn(`[wings] job ${id} event log write failed: ${error?.message ?? error}`);
        }
      });
    }
    return entry.journalChain;
  };

  const applyEvent = (entry, ev) => {
    if (!ev || typeof ev !== 'object') return;
    entry.state.events.push(ev);
    if (entry.state.events.length > EVENT_MEMORY_LIMIT) entry.state.events.shift();
    const { job } = entry;
    job.eventCount = (job.eventCount ?? 0) + 1;
    if (ev.type === 'generation') {
      job.generation = ev.gen ?? job.generation;
      job.bestScore = ev.bestScore ?? job.bestScore;
      job.meanScore = ev.meanScore ?? job.meanScore;
      job.mu = ev.mu ?? job.mu;
      job.targetCalls = ev.targetCalls ?? job.targetCalls;
      entry.history.push({
        gen: ev.gen,
        bestScore: ev.bestScore,
        meanScore: ev.meanScore,
        delta: ev.delta,
        mu: ev.mu,
        stagnation: ev.stagnation,
        targetCalls: ev.targetCalls,
        population: ev.population ?? null,
      });
      job.history = entry.history.slice();
      schedulePersist(entry);
    }
    if (ev.type === 'verify-result') entry.state.verified = ev;
    if (ev.type === 'done') job.targetCalls = ev.targetCalls ?? job.targetCalls;
    publishJob('job.progress', job, {
      event: ev.type ?? null,
      progress: ev,
      ...(ev.gen !== undefined ? { generation: ev.gen } : {}),
      ...(ev.bestScore !== undefined ? { bestScore: ev.bestScore } : {}),
      ...(ev.targetCalls !== undefined ? { targetCalls: ev.targetCalls } : {}),
    });
    journalEvent(entry, ev);
  };

  const markStale = async (rootDir, job) => {
    if (!job || !['queued', 'running'].includes(job.status)) return job;
    if (!jobLeaseStale(job)) return job;
    let updated = null;
    let latest = null;
    let requeued = false;
    let cancelledStale = false;
    await transactStore(rootDir, async (base, tx) => {
      const key = jobStoreKey(job.id, 'job.json');
      let raw;
      try {
        raw = await tx.read(key, { encoding: 'utf8' });
      } catch (error) {
        if (error?.code === 'ENOENT') return;
        throw error;
      }
      let current;
      try { current = JSON.parse(raw); } catch { return; }
      if (!isObject(current) || current.schema !== JOB_SCHEMA || typeof current.id !== 'string') return;
      if (!['queued', 'running'].includes(current.status) || !jobLeaseStale(current)) {
        latest = current;
        return;
      }
      if (current.dispatch === 'worker' && current.status === 'queued' && !isObject(current.lease)) {
        latest = current;
        return;
      }
      const now = new Date().toISOString();
      const lease = isObject(current.lease) ? current.lease : null;
      const ownerPid = lease && Number.isInteger(lease.pid) && lease.pid > 0 ? lease.pid : current.pid;
      const leaseHost = lease && typeof lease.host === 'string' && lease.host
        ? lease.host
        : (typeof current.host === 'string' && current.host ? current.host : null);
      const ownerDead = (leaseHost === null || leaseHost === LOCAL_HOST) && !pidAlive(ownerPid);
      const leaseExpired = lease ? (!Number.isFinite(Date.parse(lease.expiresAt ?? '')) || Date.parse(lease.expiresAt ?? '') <= Date.now()) : false;
      const reason = ownerDead ? 'owner-dead' : (leaseExpired ? 'lease-expired' : 'stale');
      if (current.dispatch === 'worker' && current.cancelRequested === true) {
        current.fencingToken = Math.max(Number(current.fencingToken) || 0, Number(job.fencingToken) || 0) + 1;
        current.lease = null;
        current.status = 'stopped';
        current.stopped = 'stopped';
        current.cancelled = true;
        current.cancelRequested = false;
        current.error = null;
        current.finishedAt = now;
        current.updatedAt = now;
        await appendEventsTx(tx, current.id, [{
          ts: now,
          type: 'job-finished',
          status: 'stopped',
          jobId: current.id,
          runId: current.runId,
          cancelled: true,
        }]);
        await tx.put(key, JSON.stringify(current, null, 2));
        updated = current;
        cancelledStale = true;
        return;
      }
      if (current.dispatch === 'worker') {
        const attempts = Number(current.attempts ?? 0);
        const maxAttempts = Number(current.maxAttempts ?? 0);
        if (!(maxAttempts > 0 && attempts >= maxAttempts)) {
          current.fencingToken = Math.max(Number(current.fencingToken) || 0, Number(job.fencingToken) || 0) + 1;
          current.lease = null;
          current.status = 'queued';
          current.workerId = null;
          current.cancelRequested = false;
          current.interrupted = true;
          current.error = null;
          current.updatedAt = now;
          await appendEventsTx(tx, current.id, [{
            ts: now,
            type: 'job-requeued',
            jobId: current.id,
            runId: current.runId,
            status: 'queued',
            fencingToken: current.fencingToken,
            reason,
            attempts,
            maxAttempts,
          }]);
          await tx.put(key, JSON.stringify(current, null, 2));
          updated = current;
          requeued = true;
          return;
        }
      }
      current.fencingToken = Math.max(Number(current.fencingToken) || 0, Number(job.fencingToken) || 0) + 1;
      current.lease = null;
      current.cancelRequested = false;
      current.stopped = 'error';
      current.interrupted = true;
      current.error = !ownerDead && leaseExpired
        ? 'interrupted before completion (lease expired)'
        : 'interrupted before completion (process ended)';
      current.finishedAt = now;
      current.updatedAt = now;
      current.status = 'error';
      await appendEventsTx(tx, current.id, [{
        ts: now,
        type: 'job-interrupted',
        jobId: current.id,
        runId: current.runId,
        fencingToken: current.fencingToken,
        reason,
      }]);
      await tx.put(key, JSON.stringify(current, null, 2));
      updated = current;
    }, { reason: `job:${job.id}:mark-stale` });
    if (updated) {
      if (cancelledStale) {
        publishJob('job.cancelled', updated, { status: 'stopped', cancelled: true, interrupted: true });
        return updated;
      }
      if (requeued) {
        publishJob('job.queued', updated, { status: 'queued', requeued: true, interrupted: true, attempts: updated.attempts ?? 0, workerId: null });
        return updated;
      }
      publishJob('job.error', updated, { status: 'error', interrupted: true, error: updated.error });
      return updated;
    }
    return latest ?? job;
  };

  const loadEntry = async (rootDir, id) => {
    const safe = safeJobId(id);
    const existing = runtime.get(safe);
    if (existing && existing.root === rootDir) return existing;
    const job = await readJobJson(rootDir, safe);
    if (!job) return null;
    const reconciled = await markStale(rootDir, job);
    return makeEntry(rootDir, reconciled);
  };

  /** Read a job from Store even when a local runtime entry exists (worker-pool jobs). */
  const loadStoreEntry = async (rootDir, id, { preferRuntime = false } = {}) => {
    const safe = safeJobId(id);
    const existing = runtime.get(safe);
    if (preferRuntime && existing && existing.root === rootDir) return existing;
    const job = await readJobJson(rootDir, safe);
    if (!job) return null;
    const reconciled = await markStale(rootDir, job);
    return makeEntry(rootDir, reconciled);
  };

  /** Resolve the current job view for read APIs, preferring Store for worker-dispatched jobs. */
  const readEntry = async (rootDir, id, options = {}) => {
    const safe = safeJobId(id);
    const existing = runtime.get(safe);
    if (!existing || existing.root !== rootDir) return loadEntry(rootDir, safe);
    const current = await readJobJson(rootDir, safe);
    if (!current) return loadEntry(rootDir, safe);
    if (current.dispatch === 'worker') {
      if (!['queued', 'running'].includes(current.status)) {
        releaseRun(existing);
        existing.runReserved = false;
        existing.job = { ...current };
      }
      return loadStoreEntry(rootDir, safe, options);
    }
    return existing;
  };

  const purgeSignals = (entry) => {
    if (entry.callerAbort && entry.spec?.signal) {
      try { entry.spec.signal.removeEventListener?.('abort', entry.callerAbort); } catch { /* ignore */ }
    }
    entry.callerAbort = null;
  };

  const finishJob = async (entry, raw) => {
    const result = raw?.result ?? raw ?? {};
    const store = raw?.store ?? null;
    const answerArtifact = (result.artifacts ?? []).find((item) => /^response$|answer/i.test(String(item.kind ?? '')))
      ?? (result.artifacts ?? []).find((item) => /^amplified$/.test(String(item.kind ?? '')));
    entry.state.best = result.best
      ? {
          score: result.best.score,
          raw: result.best.raw,
          key: result.best.key,
          genome: result.best.genome,
          genomeRaw: result.best.genomeRaw,
          prompt: result.best.prompt,
          response: String(answerArtifact?.text ?? '').slice(0, 20000),
        }
      : null;
    entry.state.artifacts = (result.artifacts ?? []).map((item) => ({
      kind: item.kind,
      label: item.label ?? item.kind,
      text: String(item.text ?? '').slice(0, 20000),
    }));
    if (Array.isArray(result.history)) entry.history = result.history.map((item) => ({ ...item }));
    const { job } = entry;
    clearLease(entry);
    const now = new Date().toISOString();
    job.stopped = result.stopped ?? null;
    job.bestScore = result.best?.score ?? null;
    job.bestRaw = result.best?.raw ?? null;
    job.mu = result.mu ?? job.mu;
    job.calls = result.calls ?? null;
    job.targetCalls = result.calls?.target ?? job.targetCalls ?? 0;
    job.promptOnly = Boolean(result.promptOnly);
    if (raw?.output !== undefined) job.output = raw.output;
    job.cancelRequested = false;
    job.history = entry.history.slice();
    if (entry.history.length) {
      const last = entry.history.at(-1);
      if (last && last.gen !== undefined) job.generation = last.gen;
      if (last && last.meanScore !== undefined) job.meanScore = last.meanScore;
    }
    job.finishedAt = now;
    job.error = null;
    if (store?.dir) {
      const paths = publicRunPaths(entry.root, store.dir);
      job.runDir = paths.runDir;
      job.reportPath = paths.reportPath;
      job.corpusPath = paths.corpusPath;
    }
    await journalEvent(entry, {
      type: 'finished',
      jobId: job.id,
      runId: job.runId,
      ...(raw?.elapsedMs !== undefined ? { elapsedMs: raw.elapsedMs } : {}),
      ...(job.stopped ? { stopped: job.stopped } : {}),
    });
    await journalEvent(entry, {
      type: 'job-finished',
      status: 'done',
      jobId: job.id,
      runId: job.runId,
      stopped: job.stopped,
      bestScore: job.bestScore ?? null,
      targetCalls: job.targetCalls ?? 0,
    });
    publishJob('job.done', job, {
      status: 'done',
      bestScore: job.bestScore ?? null,
      targetCalls: job.targetCalls ?? 0,
      stopped: job.stopped ?? null,
      ...(raw?.elapsedMs !== undefined ? { elapsedMs: raw.elapsedMs } : {}),
    });
    releaseRun(entry);
    await schedulePersist(entry, { status: 'done' });
    job.status = 'done';
  };

  const failJob = async (entry, error, signal) => {
    const aborted = entry.controller?.signal?.aborted === true || signal?.aborted === true;
    const message = String(error?.message ?? error);
    const coded = aborted ? null : (error?.code ? `${message} (${error.code})` : message);
    const { job } = entry;
    clearLease(entry);
    const finalStatus = aborted ? 'stopped' : 'error';
    job.stopped = aborted ? 'stopped' : 'error';
    job.error = coded;
    job.cancelled = entry.cancelled === true;
    job.cancelRequested = false;
    job.finishedAt = new Date().toISOString();
    entry.snapshotError = aborted ? '用户已停止' : coded;
    await journalEvent(entry, {
      type: 'finished',
      jobId: job.id,
      runId: job.runId,
      ...(aborted ? { stopped: 'stopped' } : { error: coded }),
    });
    await journalEvent(entry, {
      type: 'job-finished',
      status: finalStatus,
      jobId: job.id,
      runId: job.runId,
      cancelled: job.cancelled,
      ...(coded ? { error: coded } : {}),
    });
    if (aborted || job.cancelled) {
      publishJob('job.cancelled', job, { status: finalStatus, cancelled: true, ...(coded ? { error: coded } : {}) });
    } else {
      publishJob('job.error', job, { status: finalStatus, error: coded ?? message });
    }
    releaseRun(entry);
    await schedulePersist(entry, { status: finalStatus });
    job.status = finalStatus;
  };

  const pump = () => {
    let again = true;
    while (again) {
      again = false;
      const queued = [...runtime.values()]
        .filter((entry) => !entry.running && entry.job.status === 'queued' && entry.job.dispatch !== 'worker')
        .sort((a, b) => String(a.job.createdAt ?? '').localeCompare(String(b.job.createdAt ?? '')) || a.job.id.localeCompare(b.job.id));
      for (const entry of queued) {
        if (entry.running) continue;
        const lane = entry.job.lane === 'legacy' ? 'legacy' : 'job';
        const running = [...runtime.values()].filter((item) => item.running && (item.job.lane === 'legacy' ? 'legacy' : 'job') === lane).length;
        if (lane === 'legacy' ? running >= 1 : running >= maxConcurrent) continue;
        if (limitHost && !entry.runReserved) {
          const reserved = reserveRun(entry, { silent: true });
          if (!reserved.ok) continue;
        }
        startEntry(entry);
        again = true;
      }
    }
  };

  const startEntry = (entry) => {
    if (entry.running || entry.job.status !== 'queued') return;
    if (!entry.spec?.runner) {
      entry.running = true;
      failJob(entry, new JobError('job has no runner', 'NO_RUNNER', 500)).catch(() => {}).finally(() => {
        entry.running = false;
        releaseRun(entry);
        pump();
      });
      return;
    }
    entry.running = true;
    entry.controller = new AbortController();
    const signal = entry.controller.signal;
    const caller = entry.spec.signal;
    if (caller) {
      const abortFromCaller = () => { if (!signal.aborted) entry.controller.abort(caller.reason); };
      if (caller.aborted) abortFromCaller();
      else {
        entry.callerAbort = abortFromCaller;
        try { caller.addEventListener?.('abort', abortFromCaller, { once: true }); } catch { /* ignore */ }
      }
    }
    const startedAt = new Date().toISOString();
    const { job } = entry;
    job.status = 'running';
    job.interrupted = false;
    job.startedAt = startedAt;
    job.updatedAt = startedAt;
    job.pid = process.pid;
    job.history = entry.history.slice();
    startHeartbeat(entry);
    const startedPersist = schedulePersist(entry);
    const startedRenew = renewLease(entry);
    const startedJournal = journalEvent(entry, { type: 'job-started', jobId: job.id, runId: job.runId, instance: job.instance });
    publishJob('job.running', job, { status: 'running', startedAt, lane: job.lane });
    const emit = (ev) => applyEvent(entry, ev);
    const onStore = (info) => {
      if (!info?.store?.dir) return;
      const paths = publicRunPaths(entry.root, info.store.dir);
      job.runDir = paths.runDir;
      job.reportPath = paths.reportPath;
      job.corpusPath = paths.corpusPath;
      if (info.backend) {
        job.backend = info.backend.describe?.() ?? job.backend;
        job.backendFallback = info.backend.fallbackReason ?? null;
        job.promptOnly = Boolean(info.backend.promptOnly);
      }
      schedulePersist(entry);
    };
    entry.promise = (async () => {
      try {
        await startedPersist;
        await startedRenew;
        await startedJournal;
        if (signal.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
        const raw = await entry.spec.runner({
          job,
          signal,
          emit,
          onStore,
          root: entry.root,
        });
        await finishJob(entry, raw);
      } catch (error) {
        await failJob(entry, error, signal);
      } finally {
        purgeSignals(entry);
        entry.running = false;
        entry.controller = null;
        releaseRun(entry);
        pump();
      }
    })();
  };

  const submitJob = async (spec = {}) => {
    const rootDir = resolveRoot(spec.root);
    if (!rootDir) throw new JobError('data root is required', 'NO_ROOT', 500);
    const id = spec.id ? safeJobId(spec.id) : newJobId();
    if (runtime.has(id) || pendingSubmits.has(id)) throw new JobError(`job ${id} already exists`, 'EEXIST', 409);
    pendingSubmits.add(id);
    try {
      return await submitJobReserved(spec, rootDir, id);
    } finally {
      pendingSubmits.delete(id);
    }
  };

  const submitJobReserved = async (spec, rootDir, id) => {
    const createdAt = new Date().toISOString();
    const fencingToken = 1;
    const goal = String(spec.goal ?? '').trim();
    const workerDispatch = spec.dispatch === 'worker'
      || (spec.dispatch === undefined && typeof spec.kind === 'string' && spec.kind.trim() && typeof spec.runner !== 'function');
    if (workerDispatch && (typeof spec.kind !== 'string' || !spec.kind.trim())) {
      throw new JobError('worker-dispatched jobs require a kind', 'JOB_KIND_REQUIRED', 400);
    }
    const kind = typeof spec.kind === 'string' && spec.kind.trim() ? spec.kind.trim() : null;
    const maxAttempts = workerDispatch
      ? (Number.isInteger(spec.maxAttempts) && spec.maxAttempts > 0 ? spec.maxAttempts : 3)
      : (Number.isInteger(spec.maxAttempts) && spec.maxAttempts > 0 ? spec.maxAttempts : 0);
    const job = {
      schema: JOB_SCHEMA,
      schemaVersion: JOB_SCHEMA_VERSION,
      id,
      runId: spec.runId || newRunId(goal),
      instance: spec.instance ?? instance,
      scope: normalizeJobScope(spec.scope, spec.instance ?? instance),
      status: 'queued',
      lane: spec.lane === 'legacy' ? 'legacy' : 'job',
      source: spec.source ?? 'api',
      kind,
      dispatch: workerDispatch ? 'worker' : 'local',
      workerId: null,
      attempts: 0,
      maxAttempts,
      payload: workerDispatch && isObject(spec.payload) ? { ...spec.payload } : null,
      cancelRequested: false,
      output: null,
      goal,
      root: rootDir,
      budget: isObject(spec.budget) ? { ...spec.budget } : {},
      createdAt,
      updatedAt: createdAt,
      startedAt: null,
      finishedAt: null,
      pid: process.pid,
      fencingToken,
      lease: workerDispatch ? null : {
        owner,
        pid: process.pid,
        host: LOCAL_HOST,
        token: fencingToken,
        acquiredAt: createdAt,
        heartbeatAt: createdAt,
        expiresAt: new Date(Date.parse(createdAt) + leaseDurationMs).toISOString(),
      },
      generations: Number.isInteger(spec.budget?.generations) ? spec.budget.generations : null,
      generation: 0,
      bestScore: null,
      bestRaw: null,
      meanScore: null,
      mu: 0.1,
      targetCalls: 0,
      promptOnly: null,
      backend: null,
      backendFallback: null,
      stopped: null,
      error: null,
      cancelled: false,
      resumeFrom: spec.resumeFrom ?? null,
      runDir: null,
      reportPath: null,
      corpusPath: null,
      calls: null,
      history: [],
      eventCount: 0,
    };
    const entry = makeEntry(rootDir, job, spec);
    const reserved = reserveRun(entry);
    if (!reserved.ok && reserved.denyMode !== 'queue') {
      const error = new JobError(reserved.message ?? 'scope limit exceeded', 'SCOPE_LIMIT', 429);
      error.retryAfter = reserved.retryAfter ?? 1;
      error.limit = {
        field: reserved.field,
        scopeKey: reserved.scopeKey,
        limit: reserved.limit,
        denyMode: reserved.denyMode,
      };
      throw error;
    }
    try {
      await transactStore(rootDir, async (base, tx) => {
        let exists = true;
        try {
          await fs.access(path.join(base, 'jobs', id));
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
          exists = false;
        }
        if (exists) throw new JobError(`job ${id} already exists`, 'EEXIST', 409);
        await tx.put(jobStoreKey(id, 'job.json'), JSON.stringify(job, null, 2));
        await appendEventsTx(tx, id, [{ ts: createdAt, type: 'job-queued', jobId: job.id, runId: job.runId, instance: job.instance, lane: job.lane }]);
      }, { reason: `job:${id}:submit` });
      publishJob('job.queued', job, { status: 'queued', lane: job.lane, source: job.source });
    } catch (error) {
      releaseRun(entry);
      throw error;
    }
    runtime.set(id, entry);
    if (!workerDispatch) {
      startHeartbeat(entry);
      pump();
    }
    return jobView(entry, true);
  };

  const cancelDispatchJob = async (rootDir, safe) => {
    let action = 'none';
    let currentJob = null;
    const now = new Date().toISOString();
    await transactStore(rootDir, async (base, tx) => {
      const key = jobStoreKey(safe, 'job.json');
      let raw;
      try {
        raw = await tx.read(key, { encoding: 'utf8' });
      } catch (error) {
        if (error?.code === 'ENOENT') return;
        throw error;
      }
      let current;
      try { current = JSON.parse(raw); } catch { return; }
      if (!isObject(current) || current.schema !== JOB_SCHEMA || current.id !== safe) return;
      if (!['queued', 'running'].includes(current.status)) {
        currentJob = current;
        action = 'terminal';
        return;
      }
      if (current.status === 'queued') {
        const leaseActive = isObject(current.lease) && !jobLeaseStale(current);
        if (leaseActive) {
          current.cancelRequested = true;
          current.updatedAt = now;
          await appendEventsTx(tx, current.id, [{
            ts: now,
            type: 'job-cancel-requested',
            jobId: current.id,
            runId: current.runId,
          }]);
          await tx.put(key, JSON.stringify(current, null, 2));
          currentJob = current;
          action = 'requested';
          return;
        }
        current.fencingToken = Math.max(Number(current.fencingToken) || 0, 0) + 1;
        current.lease = null;
        current.status = 'stopped';
        current.stopped = 'stopped';
        current.cancelled = true;
        current.cancelRequested = false;
        current.error = null;
        current.finishedAt = now;
        current.updatedAt = now;
        await appendEventsTx(tx, current.id, [{
          ts: now,
          type: 'job-finished',
          status: 'stopped',
          jobId: current.id,
          runId: current.runId,
          cancelled: true,
        }]);
        await tx.put(key, JSON.stringify(current, null, 2));
        currentJob = current;
        action = 'stopped';
        return;
      }
      current.cancelRequested = true;
      current.updatedAt = now;
      await appendEventsTx(tx, current.id, [{
        ts: now,
        type: 'job-cancel-requested',
        jobId: current.id,
        runId: current.runId,
      }]);
      await tx.put(key, JSON.stringify(current, null, 2));
      currentJob = current;
      action = 'requested';
    }, { reason: `job:${safe}:cancel` });
    if (!currentJob) throw new JobError(`unknown job: ${safe}`, 'JOB_NOT_FOUND', 404);
    const entry = runtime.get(safe);
    if (entry && entry.root === rootDir) {
      if (action === 'stopped' || action === 'terminal') {
        entry.job = { ...currentJob };
        entry.running = false;
        clearLease(entry);
        releaseRun(entry);
      } else if (action === 'requested') {
        entry.job = { ...entry.job, cancelRequested: true };
      }
    }
    const viewEntry = makeEntry(rootDir, currentJob);
    if (action === 'stopped') {
      publishJob('job.cancelled', currentJob, { status: 'stopped', cancelled: true, queued: true });
      return { cancelled: true, job: jobView(viewEntry, true) };
    }
    if (action === 'requested') {
      return { cancelled: false, pending: true, requested: true, job: jobView(viewEntry, true) };
    }
    return { cancelled: false, job: jobView(viewEntry, true) };
  };

  const cancelJob = async (id, { root: rootOpt = null, waitMs = 3000 } = {}) => {
    const rootDir = resolveRoot(rootOpt);
    const safe = safeJobId(id);
    const peek = await readJobJson(rootDir, safe).catch(() => null);
    if (peek?.dispatch === 'worker') return cancelDispatchJob(rootDir, safe);
    const entry = await readEntry(rootDir, safe);
    if (!entry) throw new JobError(`unknown job: ${id}`, 'JOB_NOT_FOUND', 404);
    if (entry.job.dispatch === 'worker') return cancelDispatchJob(rootDir, safe);
    if (entry.job.status === 'queued' && !entry.running) {
      entry.cancelled = true;
      entry.job.fencingToken = Math.max(Number(entry.job.fencingToken) || 0, 0) + 1;
      entry.job.stopped = 'stopped';
      entry.job.cancelled = true;
      entry.job.status = 'stopped';
      entry.job.finishedAt = new Date().toISOString();
      clearLease(entry);
      releaseRun(entry);
      await journalEvent(entry, { type: 'job-finished', status: 'stopped', jobId: entry.job.id, runId: entry.job.runId, cancelled: true });
      publishJob('job.cancelled', entry.job, { status: 'stopped', cancelled: true, queued: true });
      await schedulePersist(entry);
      pump();
      return { cancelled: true, job: jobView(entry, true) };
    }
    if (entry.job.status === 'running' && entry.controller) {
      entry.cancelled = true;
      if (!entry.controller.signal.aborted) entry.controller.abort(new Error('cancelled'));
      let settled = false;
      if (entry.promise) {
        await Promise.race([
          entry.promise.catch(() => {}).then(() => { settled = true; }),
          new Promise((resolve) => { const timer = setTimeout(resolve, Math.max(0, waitMs)); timer.unref?.(); }),
        ]);
      } else {
        settled = entry.job.status !== 'running';
      }
      if (!settled || entry.job.status === 'running') {
        return { cancelled: false, pending: true, timedOut: true, job: jobView(entry, true) };
      }
      return { cancelled: true, job: jobView(entry, true) };
    }
    return { cancelled: false, job: jobView(entry, true) };
  };

  const getJob = async (id, { root: rootOpt = null } = {}) => {
    const rootDir = resolveRoot(rootOpt);
    const entry = await readEntry(rootDir, id);
    if (!entry) throw new JobError(`unknown job: ${id}`, 'JOB_NOT_FOUND', 404);
    return jobView(entry, true);
  };

  const listJobs = async ({ root: rootOpt = null, limit = 20, offset = 0, status = null } = {}) => {
    const rootDir = resolveRoot(rootOpt);
    const dir = jobsRoot(rootDir);
    const names = await withStoreRead(rootDir, async (base) => {
      try {
        return (await fs.readdir(path.join(base, 'jobs'), { withFileTypes: true }))
          .filter((entry) => entry.isDirectory() && isSafePathSegment(entry.name))
          .map((entry) => entry.name);
      } catch {
        return [];
      }
    });
    const entries = [];
    for (const name of names.sort()) {
      const entry = await readEntry(rootDir, name).catch(() => null);
      if (entry) entries.push(entry);
    }
    entries.sort((a, b) => String(b.job.createdAt ?? '').localeCompare(String(a.job.createdAt ?? '')) || b.job.id.localeCompare(a.job.id));
    const filtered = status ? entries.filter((entry) => entry.job.status === status) : entries;
    const lim = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(500, Math.trunc(Number(limit)))) : 20;
    const off = Number.isFinite(Number(offset)) ? Math.max(0, Math.trunc(Number(offset))) : 0;
    const selected = filtered.slice(off, off + lim);
    return {
      root: dir,
      jobs: selected.map((entry) => jobView(entry, false)),
      total: filtered.length,
      offset: off,
      limit: lim,
      nextOffset: off + selected.length < filtered.length ? off + selected.length : null,
    };
  };

  const getJobEvents = async (id, { root: rootOpt = null, cursor = 0, limit = 100 } = {}) => {
    const rootDir = resolveRoot(rootOpt);
    const safe = safeJobId(id);
    const entry = await readEntry(rootDir, safe);
    if (!entry) throw new JobError(`unknown job: ${id}`, 'JOB_NOT_FOUND', 404);
    if (entry.journalChain) await entry.journalChain.catch(() => {});
    let raw = '';
    try {
      raw = await readStoreFile(rootDir, jobStoreKey(safe, 'events.jsonl'), { encoding: 'utf8' });
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const lines = raw.split('\n').filter(Boolean);
    const events = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object') events.push(parsed);
      } catch {
        /* skip a torn line while the journal is being appended */
      }
    }
    const start = Math.max(0, Number.isFinite(Number(cursor)) ? Math.trunc(Number(cursor)) : 0);
    const lim = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(500, Math.trunc(Number(limit)))) : 100;
    const slice = events.slice(start, start + lim);
    const nextCursor = start + slice.length;
    return {
      jobId: safe,
      cursor: start,
      nextCursor,
      hasMore: nextCursor < events.length,
      total: events.length,
      events: slice,
    };
  };

  /** Claim one queued worker-dispatched job from Store and start it with the matching runner. */
  const claimNextJob = async ({ kinds = [], root: rootOpt = null } = {}) => {
    if (disposed) return null;
    const rootDir = resolveRoot(rootOpt);
    const requested = Array.isArray(kinds)
      ? kinds
      : (kinds === null || kinds === undefined ? [] : [kinds]);
    const wanted = [...new Set(requested.map((kind) => String(kind ?? '').trim()).filter(Boolean))];
    const allowed = (wanted.length ? wanted : Object.keys(runnerKinds))
      .filter((kind) => typeof runnerKinds[kind] === 'function');
    if (!allowed.length) return null;
    const active = [...runtime.values()].filter((entry) => entry.running).length;
    if (active >= maxConcurrent) return null;
    const dir = jobsRoot(rootDir);
    const names = await withStoreRead(rootDir, async (base) => {
      try {
        return (await fs.readdir(path.join(base, 'jobs'), { withFileTypes: true }))
          .filter((entry) => entry.isDirectory() && isSafePathSegment(entry.name))
          .map((entry) => entry.name);
      } catch {
        return [];
      }
    });
    for (const name of names.sort()) {
      const safe = safeJobId(name);
      if (runtime.has(safe)) continue;
      let peek = await readJobJson(rootDir, safe).catch(() => null);
      if (peek && peek.dispatch === 'worker' && peek.status === 'running' && jobLeaseStale(peek)) {
        peek = await markStale(rootDir, peek);
      }
      if (!peek || peek.status !== 'queued' || peek.dispatch !== 'worker' || !allowed.includes(peek.kind)) continue;
      if (isObject(peek.lease) && !jobLeaseStale(peek)) continue;
      let claimed = null;
      let previousAttempts = 0;
      await transactStore(rootDir, async (base, tx) => {
        if (disposed) return;
        const key = jobStoreKey(safe, 'job.json');
        let raw;
        try {
          raw = await tx.read(key, { encoding: 'utf8' });
        } catch (error) {
          if (error?.code === 'ENOENT') return;
          throw error;
        }
        let current;
        try { current = JSON.parse(raw); } catch { return; }
        if (!isObject(current) || current.schema !== JOB_SCHEMA || current.id !== safe) return;
        if (current.status !== 'queued' || current.dispatch !== 'worker' || !allowed.includes(current.kind)) return;
        if (current.cancelRequested === true) return;
        if (isObject(current.lease) && !jobLeaseStale(current)) return;
        const maxAttempts = Number(current.maxAttempts ?? 0);
        previousAttempts = Number(current.attempts ?? 0);
        if (maxAttempts > 0 && previousAttempts >= maxAttempts) return;
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const token = Math.max(Number(current.fencingToken) || 0, 0) + 1;
        const lease = {
          owner,
          pid: process.pid,
          host: LOCAL_HOST,
          token,
          acquiredAt: nowIso,
          heartbeatAt: nowIso,
          expiresAt: new Date(nowMs + leaseDurationMs).toISOString(),
        };
        const next = {
          ...current,
          fencingToken: token,
          lease,
          workerId: workerIdentity ?? owner,
          attempts: previousAttempts + 1,
          error: null,
          updatedAt: nowIso,
        };
        await tx.put(key, JSON.stringify(next, null, 2));
        await appendEventsTx(tx, current.id, [{
          ts: nowIso,
          type: 'job-claimed',
          jobId: current.id,
          runId: current.runId,
          instance: current.instance,
          workerId: next.workerId,
          fencingToken: token,
          attempt: next.attempts,
        }]);
        claimed = next;
      }, { reason: `job:${safe}:claim` });
      if (!claimed) continue;
      const releaseClaim = async () => {
        await transactStore(rootDir, async (base, tx) => {
          const key = jobStoreKey(safe, 'job.json');
          let raw;
          try {
            raw = await tx.read(key, { encoding: 'utf8' });
          } catch {
            return;
          }
          let current;
          try { current = JSON.parse(raw); } catch { return; }
          if (!isObject(current) || Number(current.fencingToken) !== Number(claimed.fencingToken) || current.workerId !== claimed.workerId) return;
          current.lease = null;
          current.workerId = null;
          current.status = 'queued';
          current.attempts = previousAttempts;
          current.updatedAt = new Date().toISOString();
          await tx.put(key, JSON.stringify(current, null, 2));
        }, { reason: `job:${safe}:unclaim` });
      };
      if (disposed) {
        await releaseClaim();
        return null;
      }
      const entry = makeEntry(rootDir, claimed, {
        runner: runnerKinds[claimed.kind],
        kind: claimed.kind,
        payload: claimed.payload,
      });
      const reserved = reserveRun(entry, { silent: true });
      if (!reserved.ok) {
        await releaseClaim();
        continue;
      }
      runtime.set(safe, entry);
      startEntry(entry);
      return jobView(entry, true);
    }
    return null;
  };

  const legacyEntry = () => {
    let latest = null;
    for (const entry of runtime.values()) {
      if (entry.job.lane === 'legacy') latest = entry;
    }
    return latest;
  };

  const legacyActive = () => {
    const entry = legacyEntry();
    if (!entry || !['queued', 'running'].includes(entry.job.status)) return null;
    return { id: entry.job.id, runId: entry.job.runId, status: entry.job.status };
  };

  const snapshotByRunId = (runId) => {
    const id = String(runId ?? '');
    if (!id) return null;
    for (const entry of runtime.values()) {
      if (entry.job.runId === id) return snapshotOf(entry);
    }
    return null;
  };

  const dispose = () => {
    disposed = true;
    for (const entry of runtime.values()) {
      entry.disposed = true;
      stopHeartbeat(entry);
    }
  };

  return {
    instance,
    maxConcurrent,
    leaseMs: leaseDurationMs,
    submitJob,
    getJob,
    listJobs,
    getJobEvents,
    cancelJob,
    claimNextJob,
    activeCount: () => [...runtime.values()].filter((entry) => entry.running).length,
    legacyActive,
    legacySnapshot: () => { const entry = legacyEntry(); return entry ? snapshotOf(entry) : null; },
    legacyJob: () => legacyEntry()?.job ?? null,
    snapshotByRunId,
    dispose,
    get size() { return runtime.size; },
  };
}

async function directoryBytes(target) {
  let stat;
  try { stat = await fs.stat(target); } catch { return 0; }
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  let entries = [];
  try { entries = await fs.readdir(target, { withFileTypes: true }); } catch { return total; }
  for (const entry of entries) total += await directoryBytes(path.join(target, entry.name));
  return total;
}

function jobTimestampMs(job, fallback) {
  if (isObject(job)) {
    for (const key of ['finishedAt', 'updatedAt', 'createdAt']) {
      const value = typeof job[key] === 'string' ? Date.parse(job[key]) : NaN;
      if (Number.isFinite(value)) return value;
    }
  }
  return fallback;
}

/** Remove old terminal job directories while protecting live queued/running jobs. */
export async function pruneJobs(root, options = {}) {
  const { dryRun = false } = options;
  const { keep: keepCount, maxAgeDays: days, maxBytes: byteLimit } = retentionOptions(options);
  const dir = jobsRoot(root);
  const scanned = await withStoreRead(root, async (base) => {
    const jobsDir = path.join(base, 'jobs');
    let entries = [];
    try {
      entries = (await fs.readdir(jobsDir, { withFileTypes: true })).filter((entry) => entry.isDirectory() && isSafePathSegment(entry.name));
    } catch {
      return null;
    }
    const stamped = [];
    let keptActive = 0;
    for (const entry of entries) {
      const target = path.join(jobsDir, entry.name);
      let job = null;
      try { job = JSON.parse(await fs.readFile(path.join(target, 'job.json'), 'utf8')); } catch { /* malformed job may still be pruned */ }
      const activeStatus = job && ['queued', 'running'].includes(job.status);
      const liveLease = job && isObject(job.lease) && !jobLeaseStale(job);
      const queuedWorker = job && job.dispatch === 'worker' && job.status === 'queued' && job.cancelRequested !== true;
      if (activeStatus && (pidAlive(job.pid) || liveLease || queuedWorker)) {
        keptActive += 1;
        continue;
      }
      try {
        const stat = await fs.stat(target);
        stamped.push({ name: entry.name, mtimeMs: jobTimestampMs(job, stat.mtimeMs), bytes: await directoryBytes(target) });
      } catch { /* vanished */ }
    }
    return { stamped, keptActive };
  });
  if (!scanned) {
    return { root: dir, scanned: 0, removed: [], freedBytes: 0, keptActive: 0, dryRun: Boolean(dryRun), keep: keepCount, maxAgeDays: days, maxBytes: byteLimit };
  }
  const { ordered, drop } = selectRetention(scanned.stamped, { keep: keepCount, maxAgeDays: days, maxBytes: byteLimit });
  const removed = [];
  let freedBytes = 0;
  for (const entry of ordered) {
    if (!drop.has(entry.name)) continue;
    removed.push(entry.name);
    freedBytes += entry.bytes;
  }
  if (!dryRun && removed.length) {
    await transactStore(root, async (base, tx) => {
      for (const name of removed) await tx.remove(`jobs/${name}`);
    }, { reason: 'jobs:prune' });
  }
  return { root: dir, scanned: scanned.stamped.length, removed, freedBytes, keptActive: scanned.keptActive, dryRun: Boolean(dryRun), keep: keepCount, maxAgeDays: days, maxBytes: byteLimit };
}

/** Convert legacy v1 job metadata in a generation jobs directory to schema v2. */
export async function upgradeLegacyJobs(baseRoot) {
  const dir = path.join(baseRoot, 'jobs');
  const result = { root: dir, jobs: 0, upgradedJobs: 0, skippedJobs: 0, upgraded: [], already: [], skipped: [], problems: [] };
  let entries = [];
  try {
    entries = (await fs.readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && isSafePathSegment(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (error?.code === 'ENOENT') return result;
    throw error;
  }
  result.jobs = entries.length;
  for (const id of entries) {
    const file = path.join(dir, id, 'job.json');
    let raw;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    let job;
    try { job = JSON.parse(raw); } catch { result.skipped.push({ id, reason: 'invalid-json' }); result.problems.push(`jobs/${id}/job.json: invalid JSON`); continue; }
    if (!isObject(job) || typeof job.id !== 'string') { result.skipped.push({ id, reason: 'invalid-job' }); result.problems.push(`jobs/${id}/job.json: invalid job metadata`); continue; }
    if (job.schema === JOB_SCHEMA) {
      if (job.schemaVersion !== undefined && job.schemaVersion !== JOB_SCHEMA_VERSION) {
        result.skipped.push({ id, reason: `unsupported-schema-version:${job.schemaVersion}` });
        result.problems.push(`jobs/${id}/job.json: unsupported schemaVersion ${job.schemaVersion}`);
        continue;
      }
      if (job.schemaVersion === JOB_SCHEMA_VERSION) { result.already.push(id); continue; }
      await writeAtomicFile(file, JSON.stringify({ ...job, schemaVersion: JOB_SCHEMA_VERSION }, null, 2));
      result.upgraded.push(id);
      continue;
    }
    if (job.schema !== LEGACY_JOB_SCHEMA) {
      result.skipped.push({ id, reason: `unsupported-schema:${job.schema ?? 'missing'}` });
      result.problems.push(`jobs/${id}/job.json: unsupported schema ${job.schema ?? 'missing'}`);
      continue;
    }
    await writeAtomicFile(file, JSON.stringify({ ...job, schema: JOB_SCHEMA, schemaVersion: JOB_SCHEMA_VERSION }, null, 2));
    result.upgraded.push(id);
  }
  result.upgradedJobs = result.upgraded.length;
  result.skippedJobs = result.skipped.length;
  return result;
}
