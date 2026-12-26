/** Persistent per-instance job queue and event journal for evolution runs. */
import { promises as fs } from 'node:fs';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { isSafePathSegment } from './paths.js';
import { retentionOptions, selectRetention } from './retention.js';
import { writeAtomicFile } from './atomic-file.js';
import { newRunId } from './store.js';
import { publishEvent } from './events.js';
import { auditScopeId } from './scopes.js';

export const JOB_SCHEMA = 'wings-job/v1';
export const JOB_SCHEMA_VERSION = 1;
const EVENT_MEMORY_LIMIT = 400;
const DEFAULT_CONCURRENCY = 2;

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
  return path.join(root, 'jobs');
}

export function newJobId() {
  return newRunId('job');
}

function safeJobId(jobId) {
  const value = String(jobId ?? '').trim();
  if (!isSafePathSegment(value)) throw new JobError(`job id 不合法: ${jobId}`, 'INVALID_JOB_ID', 400);
  return value;
}

function jobDirOf(root, id) {
  return path.join(jobsRoot(root), safeJobId(id));
}

export function normalizeJobScope(scope, instance = 'default') {
  const source = isObject(scope) ? scope : {};
  const out = { instance: String(source.instance ?? instance ?? 'default') };
  for (const key of ['workspace', 'agent', 'session']) {
    if (source[key] !== undefined && source[key] !== null && String(source[key]).trim()) out[key] = String(source[key]).trim();
  }
  return out;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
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
    writeChain: Promise.resolve(),
    callerAbort: null,
    runReservation: null,
    runReserved: false,
    scopeState: undefined,
  };
}

async function readJobJson(root, id) {
  const file = path.join(jobDirOf(root, id), 'job.json');
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const job = JSON.parse(raw);
    if (!isObject(job) || job.schema !== JOB_SCHEMA || typeof job.id !== 'string') return null;
    return job;
  } catch {
    return null;
  }
}

export function createJobManager({ root, instance = 'default', concurrency = DEFAULT_CONCURRENCY, logger = null, limits = null, events = null } = {}) {
  const defaultRoot = () => (typeof root === 'function' ? root() : root);
  const maxConcurrent = Number.isFinite(Number(concurrency)) && Number(concurrency) >= 1 ? Math.trunc(Number(concurrency)) : DEFAULT_CONCURRENCY;
  const runtime = new Map();
  const pendingSubmits = new Set();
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
  const jobFileOf = (entry) => path.join(jobDirOf(entry.root, entry.job.id), 'job.json');
  const journalFileOf = (entry) => path.join(jobDirOf(entry.root, entry.job.id), 'events.jsonl');

  const schedulePersist = (entry) => {
    entry.job.updatedAt = new Date().toISOString();
    const snapshot = JSON.stringify(entry.job, null, 2);
    const file = jobFileOf(entry);
    entry.writeChain = entry.writeChain.then(() => writeAtomicFile(file, snapshot)).catch((error) => {
      warn(`[wings] job ${entry.job.id} metadata write failed: ${error?.message ?? error}`);
    });
    return entry.writeChain;
  };

  const journalEvent = (entry, event) => {
    const record = { ts: new Date().toISOString(), ...event };
    const file = journalFileOf(entry);
    entry.journalChain = entry.journalChain.then(() => fs.appendFile(file, JSON.stringify(record) + '\n', 'utf8')).catch((error) => {
      warn(`[wings] job ${entry.job.id} event log write failed: ${error?.message ?? error}`);
    });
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
    if (pidAlive(job.pid)) return job;
    job.stopped = 'error';
    job.interrupted = true;
    job.error = 'interrupted before completion (process ended)';
    job.finishedAt = new Date().toISOString();
    job.updatedAt = job.finishedAt;
    const entry = makeEntry(rootDir, job);
    await journalEvent(entry, { type: 'job-interrupted', jobId: job.id, runId: job.runId });
    publishJob('job.error', job, { status: 'error', interrupted: true, error: job.error });
    job.status = 'error';
    await schedulePersist(entry);
    await entry.journalChain;
    return job;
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
    const now = new Date().toISOString();
    job.stopped = result.stopped ?? null;
    job.bestScore = result.best?.score ?? null;
    job.bestRaw = result.best?.raw ?? null;
    job.mu = result.mu ?? job.mu;
    job.calls = result.calls ?? null;
    job.targetCalls = result.calls?.target ?? job.targetCalls ?? 0;
    job.promptOnly = Boolean(result.promptOnly);
    job.history = entry.history.slice();
    if (entry.history.length) {
      const last = entry.history.at(-1);
      if (last && last.gen !== undefined) job.generation = last.gen;
      if (last && last.meanScore !== undefined) job.meanScore = last.meanScore;
    }
    job.finishedAt = now;
    job.error = null;
    if (store?.dir) {
      job.runDir = store.dir;
      job.reportPath = path.join(store.dir, 'report.md');
      job.corpusPath = path.join(store.dir, 'corpus.jsonl');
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
    job.status = 'done';
    await schedulePersist(entry);
  };

  const failJob = async (entry, error, signal) => {
    const aborted = entry.controller?.signal?.aborted === true || signal?.aborted === true;
    const message = String(error?.message ?? error);
    const coded = aborted ? null : (error?.code ? `${message} (${error.code})` : message);
    const { job } = entry;
    const finalStatus = aborted ? 'stopped' : 'error';
    job.stopped = aborted ? 'stopped' : 'error';
    job.error = coded;
    job.cancelled = entry.cancelled === true;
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
    job.status = finalStatus;
    await schedulePersist(entry);
  };

  const pump = () => {
    let again = true;
    while (again) {
      again = false;
      const queued = [...runtime.values()]
        .filter((entry) => !entry.running && entry.job.status === 'queued')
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
    job.startedAt = startedAt;
    job.updatedAt = startedAt;
    job.pid = process.pid;
    job.history = entry.history.slice();
    const startedPersist = schedulePersist(entry);
    const startedJournal = journalEvent(entry, { type: 'job-started', jobId: job.id, runId: job.runId, instance: job.instance });
    publishJob('job.running', job, { status: 'running', startedAt, lane: job.lane });
    const emit = (ev) => applyEvent(entry, ev);
    const onStore = (info) => {
      if (!info?.store?.dir) return;
      job.runDir = info.store.dir;
      job.reportPath = path.join(info.store.dir, 'report.md');
      job.corpusPath = path.join(info.store.dir, 'corpus.jsonl');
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
        await startedJournal;
        const raw = await entry.spec.runner({
          job,
          signal,
          emit,
          onStore,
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
    const dir = jobDirOf(rootDir, id);
    if (existsSync(dir)) throw new JobError(`job ${id} already exists`, 'EEXIST', 409);
    const createdAt = new Date().toISOString();
    const goal = String(spec.goal ?? '').trim();
    const job = {
      schema: JOB_SCHEMA,
      id,
      runId: spec.runId || newRunId(goal),
      instance: spec.instance ?? instance,
      scope: normalizeJobScope(spec.scope, spec.instance ?? instance),
      status: 'queued',
      lane: spec.lane === 'legacy' ? 'legacy' : 'job',
      source: spec.source ?? 'api',
      goal,
      root: rootDir,
      budget: isObject(spec.budget) ? { ...spec.budget } : {},
      createdAt,
      updatedAt: createdAt,
      startedAt: null,
      finishedAt: null,
      pid: process.pid,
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
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      await writeAtomicFile(path.join(dir, 'job.json'), JSON.stringify(job, null, 2));
      await journalEvent(entry, { type: 'job-queued', jobId: job.id, runId: job.runId, instance: job.instance, lane: job.lane });
      publishJob('job.queued', job, { status: 'queued', lane: job.lane, source: job.source });
    } catch (error) {
      releaseRun(entry);
      throw error;
    }
    runtime.set(id, entry);
    pump();
    return jobView(entry, true);
  };

  const cancelJob = async (id, { root: rootOpt = null, waitMs = 1000 } = {}) => {
    const rootDir = resolveRoot(rootOpt);
    const safe = safeJobId(id);
    const entry = runtime.get(safe);
    if (!entry || entry.root !== rootDir) {
      const job = await loadEntry(rootDir, safe);
      if (!job) throw new JobError(`unknown job: ${id}`, 'JOB_NOT_FOUND', 404);
      return { cancelled: false, job: jobView(job, true) };
    }
    if (entry.job.status === 'queued' && !entry.running) {
      entry.cancelled = true;
      entry.job.stopped = 'stopped';
      entry.job.cancelled = true;
      entry.job.finishedAt = new Date().toISOString();
      releaseRun(entry);
      await journalEvent(entry, { type: 'job-finished', status: 'stopped', jobId: entry.job.id, runId: entry.job.runId, cancelled: true });
      publishJob('job.cancelled', entry.job, { status: 'stopped', cancelled: true, queued: true });
      entry.job.status = 'stopped';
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
    const entry = await loadEntry(rootDir, id);
    if (!entry) throw new JobError(`unknown job: ${id}`, 'JOB_NOT_FOUND', 404);
    return jobView(entry, true);
  };

  const listJobs = async ({ root: rootOpt = null, limit = 20, offset = 0, status = null } = {}) => {
    const rootDir = resolveRoot(rootOpt);
    const dir = jobsRoot(rootDir);
    let names = [];
    try {
      names = (await fs.readdir(dir, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && isSafePathSegment(entry.name))
        .map((entry) => entry.name);
    } catch {
      names = [];
    }
    const entries = [];
    for (const name of names) {
      const entry = await loadEntry(rootDir, name).catch(() => null);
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
    const entry = await loadEntry(rootDir, safe);
    if (!entry) throw new JobError(`unknown job: ${id}`, 'JOB_NOT_FOUND', 404);
    if (entry.journalChain) await entry.journalChain.catch(() => {});
    const file = journalFileOf(entry);
    let raw = '';
    try {
      raw = await fs.readFile(file, 'utf8');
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

  return {
    instance,
    maxConcurrent,
    submitJob,
    getJob,
    listJobs,
    getJobEvents,
    cancelJob,
    legacyActive,
    legacySnapshot: () => { const entry = legacyEntry(); return entry ? snapshotOf(entry) : null; },
    legacyJob: () => legacyEntry()?.job ?? null,
    snapshotByRunId,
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

/** Remove old terminal job directories while protecting live queued/running jobs. */
export async function pruneJobs(root, options = {}) {
  const { dryRun = false } = options;
  const { keep: keepCount, maxAgeDays: days, maxBytes: byteLimit } = retentionOptions(options);
  const dir = jobsRoot(root);
  let entries = [];
  try {
    entries = (await fs.readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory() && isSafePathSegment(entry.name));
  } catch {
    return { root: dir, scanned: 0, removed: [], freedBytes: 0, keptActive: 0, dryRun: Boolean(dryRun), keep: keepCount, maxAgeDays: days, maxBytes: byteLimit };
  }
  const stamped = [];
  let keptActive = 0;
  for (const entry of entries) {
    const target = path.join(dir, entry.name);
    let job = null;
    try { job = JSON.parse(await fs.readFile(path.join(target, 'job.json'), 'utf8')); } catch { /* malformed job may still be pruned */ }
    if (job && ['queued', 'running'].includes(job.status) && pidAlive(job.pid)) {
      keptActive += 1;
      continue;
    }
    try {
      const stat = await fs.stat(target);
      stamped.push({ name: entry.name, mtimeMs: stat.mtimeMs, bytes: await directoryBytes(target) });
    } catch { /* vanished */ }
  }
  const { ordered, drop } = selectRetention(stamped, { keep: keepCount, maxAgeDays: days, maxBytes: byteLimit });
  const removed = [];
  let freedBytes = 0;
  for (const entry of ordered) {
    if (!drop.has(entry.name)) continue;
    if (!dryRun) await fs.rm(path.join(dir, entry.name), { recursive: true, force: true });
    removed.push(entry.name);
    freedBytes += entry.bytes;
  }
  return { root: dir, scanned: stamped.length, removed, freedBytes, keptActive, dryRun: Boolean(dryRun), keep: keepCount, maxAgeDays: days, maxBytes: byteLimit };
}
