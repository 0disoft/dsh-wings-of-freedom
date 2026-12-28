/** Multi-process worker runtimes: durable job claiming and opt-in remote proxy workers. */
import os from 'node:os';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createJobManager } from './jobs.js';
import { createKernelProxy, DEFAULT_ATTEMPTS } from './proxy.js';
import { createEventBus } from './events.js';
import { redactUrlCredentials } from './endpoint.js';
import {
  WorkerError,
  registerWorker,
  readWorker,
  listWorkers,
  heartbeatWorker,
  stopWorker,
  verifyWorkerToken,
} from './state/workers.js';

export const WORKER_RUNTIME_SCHEMA = 'wings-worker-runtime/v2';
export const WORKER_PROXY_UPSTREAM_ERROR = 'WORKER_UPSTREAM_REQUIRED';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(1, ms)));
const isLoopbackHost = (host) => {
  const value = String(host ?? '').trim().toLowerCase();
  return value === 'localhost' || value === '127.0.0.1' || value === '::1' || value === '[::1]';
};

/** Load an owner-supplied runner module exporting `runners` (or default) functions by kind. */
export async function loadRunnerModule(file) {
  if (!file) return {};
  const loaded = await import(pathToFileURL(path.resolve(String(file))).href);
  const source = loaded.runners ?? loaded.default ?? null;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new WorkerError('runner module must export a runners object or default object', 'WORKER_RUNNER_MODULE_INVALID', 400);
  }
  const out = {};
  for (const [kind, runner] of Object.entries(source)) {
    if (typeof runner === 'function') out[String(kind)] = runner;
  }
  return out;
}

/** Built-in job kinds; worker processes execute them from durable job payloads. */
export function builtinJobRunners() {
  return {
    'eval-v2': async ({ job, signal, root: workerRoot }) => {
      if (signal?.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
      const { runEvalV2MatrixExecution, evalV2MatrixOutput } = await import('./eval-v2.js');
      const { createEventBus, publishEvent } = await import('./events.js');
      const submitterRoot = typeof job.root === 'string' && job.root ? path.resolve(job.root) : null;
      const localRoot = path.resolve(String(workerRoot ?? job.root));
      const payload = job.payload && typeof job.payload === 'object' && !Array.isArray(job.payload) ? { ...job.payload } : {};
      const remap = (value) => {
        if (typeof value !== 'string' || !value || !path.isAbsolute(value) || !submitterRoot) return value;
        const resolved = path.resolve(value);
        if (resolved !== submitterRoot && !resolved.startsWith(`${submitterRoot}${path.sep}`)) return value;
        return path.join(localRoot, path.relative(submitterRoot, resolved));
      };
      for (const key of ['configPath', 'outDir', 'cwd']) {
        if (payload[key] !== undefined) payload[key] = remap(payload[key]);
      }
      const bus = createEventBus({ root: localRoot, instance: 'eval-v2' });
      const emit = (type, data) => { try { publishEvent(bus, type, data); } catch { /* eval events are best effort */ } };
      try {
        const result = await runEvalV2MatrixExecution({ root: localRoot, payload, signal, jobId: job.id, emit });
        return { result: { stopped: null, calls: { target: 0 } }, output: evalV2MatrixOutput(result) };
      } finally {
        try { bus.dispose(); } catch { /* best effort */ }
      }
    },
  };
}

/** Build a durable limit bridge from root config/scopes for standalone worker processes. */
export async function createWorkerLimitBridge({ root, instance = 'default' } = {}) {
  const { resolveEffectiveConfig } = await import('./config.js');
  const { createScopeStore } = await import('./scopes.js');
  const { createLimitManager } = await import('./limits.js');
  const snapshot = resolveEffectiveConfig({ root, defaultRoot: false });
  const manager = createLimitManager({ root, instance });
  const scopeStore = createScopeStore({ instance });
  if (snapshot.scopes) scopeStore.load?.(snapshot.scopes);
  const baseScopeState = () => ({
    armed: snapshot.arm?.armed !== false,
    policy: snapshot.arm?.policy ?? snapshot.policy ?? {},
    preset: (snapshot.arm?.policy ?? snapshot.policy)?.preset,
    limits: snapshot.policyPack?.limits ?? {},
  });
  const resolve = (scope = {}) => scopeStore.resolve({
    instance: scope.instance ?? instance,
    workspace: scope.workspace,
    agent: scope.agent,
    session: scope.session,
  }, baseScopeState());
  return { manager, resolve };
}

function ensureRegistration({ root, id, kind, instance, host, ttlMs, tokenTtlMs, token, capabilities, endpoint, meta }) {
  const trimmedId = id === undefined || id === null || String(id).trim() === '' ? null : String(id).trim();
  if (token) {
    const verified = verifyWorkerToken(root, token, { id: trimmedId, allowExpired: true });
    if (!verified.ok) {
      throw new WorkerError(`worker token rejected (${verified.code})`, verified.code ?? 'WORKER_TOKEN_INVALID', 401);
    }
    const workerId = trimmedId ?? verified.workerId;
    const worker = readWorker(root, workerId);
    if (!worker) throw new WorkerError(`worker not found: ${workerId}`, 'WORKER_NOT_FOUND', 404);
    if (worker.kind !== 'all' && worker.kind !== kind) {
      throw new WorkerError(`worker ${worker.id} is registered as ${worker.kind}, not ${kind}`, 'WORKER_KIND_MISMATCH', 409);
    }
    const updated = heartbeatWorker(root, workerId, { host, pid: process.pid, capabilities, endpoint, stats: meta }, { extendToken: true, ttlMs }) ?? worker;
    return { workerId, plainToken: String(token), worker: updated, created: false };
  }
  const created = registerWorker(root, {
    id: trimmedId,
    kind,
    instance,
    host,
    pid: process.pid,
    capabilities,
    endpoint,
    ttlMs,
    tokenTtlMs,
    meta,
  });
  return { workerId: created.worker.id, plainToken: created.token, worker: created.worker, created: true };
}

function startTimer(fn, ms) {
  const timer = setInterval(() => { try { fn(); } catch { /* heartbeat loop must not crash */ } }, Math.max(25, Math.floor(ms)));
  timer.unref?.();
  return timer;
}

function makeWakeLoop(intervalMs = 100) {
  let wake = null;
  const wait = () => new Promise((resolve) => {
    let done = false;
    let timer = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      timer = null;
      if (wake === finish) wake = null;
      resolve();
    };
    timer = setTimeout(finish, Math.max(1, intervalMs));
    wake = finish;
  });
  return { wait, nudge: () => { if (wake) wake(); } };
}

/** Start a worker that claims durable job-queue entries for supported kinds. */
export async function startWorker({
  root,
  id = null,
  instance = 'default',
  kind = 'job',
  concurrency = 1,
  leaseMs = 30000,
  pollMs = 150,
  ttlMs = null,
  tokenTtlMs = null,
  token = null,
  host = os.hostname(),
  capabilities = [],
  runners = null,
  runnerModule = null,
  kinds = null,
  limits = null,
  events = null,
  logger = null,
} = {}) {
  if (!root) throw new WorkerError('worker requires a data root', 'ROOT_REQUIRED', 400);
  const workerKind = kind === 'all' ? 'all' : (kind === 'proxy' ? 'proxy' : 'job');
  if (workerKind === 'proxy') throw new WorkerError('use startProxyWorker for proxy workers', 'WORKER_KIND_MISMATCH', 400);
  const maxConcurrent = Number.isFinite(Number(concurrency)) && Number(concurrency) >= 1 ? Math.trunc(Number(concurrency)) : 1;
  const leaseDuration = Number.isFinite(Number(leaseMs)) && Number(leaseMs) >= 1 ? Math.trunc(Number(leaseMs)) : 30000;
  const moduleRunners = runnerModule ? await loadRunnerModule(runnerModule) : {};
  const allRunners = { ...builtinJobRunners(), ...(runners && typeof runners === 'object' ? runners : {}), ...moduleRunners };
  const requestedKinds = Array.isArray(kinds) ? [...new Set(kinds.map((kind) => String(kind ?? '').trim()).filter(Boolean))] : null;
  const supportedKinds = Object.entries(allRunners)
    .filter(([key, fn]) => typeof fn === 'function' && (!requestedKinds || requestedKinds.includes(key)))
    .map(([key]) => key);
  if (!supportedKinds.length) throw new WorkerError('worker has no matching job runners', 'WORKER_NO_RUNNERS', 400);
  const registration = ensureRegistration({
    root,
    id,
    kind: workerKind,
    instance,
    host,
    ttlMs,
    tokenTtlMs,
    token,
    capabilities,
    endpoint: null,
    meta: { concurrency: maxConcurrent, kinds: supportedKinds },
  });
  const { workerId, plainToken, worker } = registration;
  let limitHost = limits;
  if (!limitHost) {
    try { limitHost = await createWorkerLimitBridge({ root, instance }); } catch { limitHost = null; }
  }
  const manager = createJobManager({
    root,
    instance,
    concurrency: maxConcurrent,
    leaseMs: leaseDuration,
    logger,
    limits: limitHost,
    events,
    runners: allRunners,
    workerId,
  });
  let stopped = false;
  let resolveDone;
  let loopPromise = null;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const waker = makeWakeLoop(Math.min(100, pollMs));
  let stopPromise = null;
  const stop = async ({ reason = 'stopped' } = {}) => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      if (!stopped) {
        stopped = true;
        waker.nudge();
        try { manager.dispose(); } catch { /* best effort */ }
        try { stopWorker(root, workerId, { reason }); } catch { /* best effort */ }
        if (loopPromise) { try { await loopPromise; } catch { /* loop errors are logged */ } }
      }
      resolveDone();
    })();
    return stopPromise;
  };
  const tokenTtl = worker.tokenTtlMs || Math.min(leaseDuration, 15 * 60 * 1000);
  const heartbeatMs = Math.max(25, Math.floor(Math.min(leaseDuration, tokenTtl) / 3));
  const heartbeat = () => {
    if (stopped) return;
    const verified = verifyWorkerToken(root, plainToken, { id: workerId, allowExpired: true });
    if (!verified.ok) { stop({ reason: verified.code ?? 'token-invalid' }).catch(() => {}); return; }
    const updated = heartbeatWorker(root, workerId, {
      host,
      pid: process.pid,
      capabilities,
      stats: { concurrency: maxConcurrent, kinds: supportedKinds, active: manager.activeCount() },
    }, { extendToken: true, ttlMs });
    if (!updated) stop({ reason: 'worker-removed' }).catch(() => {});
  };
  const heartbeatTimer = startTimer(heartbeat, heartbeatMs);
  const loop = (async () => {
    while (!stopped) {
      let claimed = false;
      try {
        while (!stopped && manager.activeCount() < maxConcurrent) {
          const job = await manager.claimNextJob({ kinds: supportedKinds, root });
          if (!job) break;
          claimed = true;
          heartbeat();
        }
      } catch (error) {
        try { logger?.warn?.(`[wings] worker ${workerId} claim loop: ${error?.message ?? error}`); } catch { /* optional */ }
      }
      if (stopped) break;
      if (!claimed) await waker.wait();
      else await sleep(Math.min(25, pollMs));
    }
  })();
  loopPromise = loop;
  void loop.finally(() => { clearInterval(heartbeatTimer); resolveDone(); });
  return {
    schema: WORKER_RUNTIME_SCHEMA,
    id: workerId,
    token: registration.created ? plainToken : null,
    kind: workerKind,
    root,
    supportedKinds,
    worker,
    manager,
    done,
    stop,
    heartbeat,
  };
}

/** Start an opt-in HTTP proxy worker authenticated with a pairing token. */
export async function startProxyWorker({
  root,
  id = null,
  instance = 'default',
  upstream,
  host = '127.0.0.1',
  port = 8788,
  token = null,
  tokenTtlMs = null,
  ttlMs = null,
  leaseMs = 90000,
  allowNetwork = false,
  kernel = {},
  stream = null,
  requests = null,
  attemptBudgetMs = undefined,
  requestTimeoutMs = undefined,
  maxBodyBytes = undefined,
  maxRetryBytes = undefined,
  logger = null,
  events = null,
} = {}) {
  if (!root) throw new WorkerError('proxy worker requires a data root', 'ROOT_REQUIRED', 400);
  if (!upstream) throw new WorkerError('proxy worker requires an upstream URL', WORKER_PROXY_UPSTREAM_ERROR, 400);
  const target = new URL(String(upstream));
  if (!['http:', 'https:'].includes(target.protocol)) throw new WorkerError('proxy worker upstream must be HTTP(S)', 'WORKER_UPSTREAM_INVALID', 400);
  const bindHost = String(host || '127.0.0.1');
  if (!isLoopbackHost(bindHost) && allowNetwork !== true) {
    throw new WorkerError('binding a proxy worker beyond loopback requires --allow-network', 'WORKER_NETWORK_OPT_IN', 400);
  }
  const bindPort = Number(port);
  if (!Number.isInteger(bindPort) || bindPort < 0 || bindPort > 65535) throw new WorkerError('proxy worker port is invalid', 'WORKER_PORT_INVALID', 400);
  const leaseDuration = Number.isFinite(Number(leaseMs)) && Number(leaseMs) >= 1 ? Math.trunc(Number(leaseMs)) : 90000;
  const registration = ensureRegistration({
    root,
    id,
    kind: 'proxy',
    instance,
    host: bindHost,
    ttlMs,
    tokenTtlMs,
    token,
    capabilities: ['proxy'],
    endpoint: null,
    meta: { address: null },
  });
  const { workerId, plainToken, worker } = registration;
  let stopped = false;
  let address = null;
  let stopPromise = null;
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const bus = events ?? createEventBus({ root, instance: 'proxy-worker' });
  const ownsBus = !events;
  const tokenTtl = worker.tokenTtlMs || Math.min(leaseDuration, 15 * 60 * 1000);
  const heartbeatMs = Math.max(25, Math.floor(Math.min(leaseDuration, tokenTtl) / 3));
  const extractToken = (req) => {
    const header = String(req.headers?.authorization ?? '');
    if (header.toLowerCase().startsWith('bearer ')) return header.slice(7).trim();
    return String(req.headers?.['x-wings-worker-token'] ?? '').trim();
  };
  const tokenMatches = (candidate) => {
    if (!candidate) return false;
    const a = Buffer.from(candidate);
    const b = Buffer.from(plainToken);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  };
  const authorizeRequest = (req) => {
    const headers = req.headers ?? {};
    const header = String(headers.authorization ?? '');
    const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    const workerHeader = String(headers['x-wings-worker-token'] ?? '').trim();
    const valid = (candidate) => Boolean(candidate) && tokenMatches(candidate) && verifyWorkerToken(root, candidate, { id: workerId }).ok;
    const headerValid = valid(workerHeader);
    const bearerValid = valid(bearer);
    if (!headerValid && !bearerValid) return false;
    delete headers['x-wings-worker-token'];
    if (bearerValid) delete headers.authorization;
    return true;
  };
  const writeJson = (res, status, payload, headers = {}) => {
    const body = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers });
    res.end(body);
  };
  const heartbeat = () => {
    if (stopped) return null;
    const verified = verifyWorkerToken(root, plainToken, { id: workerId, allowExpired: true });
    if (!verified.ok) { shutdown(verified.code ?? 'token-invalid').catch(() => {}); return null; }
    const updated = heartbeatWorker(root, workerId, {
      host: bindHost,
      pid: process.pid,
      endpoint: address,
      stats: { ...proxy.stats, address },
    }, { extendToken: true, ttlMs });
    if (!updated) { shutdown('worker-removed').catch(() => {}); return null; }
    return updated;
  };
  const control = async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://worker.local');
    if (url.pathname === '/__worker/health') {
      if (req.method !== 'GET') { writeJson(res, 405, { error: { type: 'method_not_allowed', message: 'GET required' } }); return true; }
      writeJson(res, 200, {
        ok: true,
        schema: WORKER_RUNTIME_SCHEMA,
        workerId,
        kind: 'proxy',
        pid: process.pid,
        endpoint: address,
        stats: {
          requests: proxy.stats.requests,
          transformed: proxy.stats.transformed,
          passthrough: proxy.stats.passthrough,
          errors: proxy.stats.errors,
          retried: proxy.stats.retried,
          streams: proxy.stats.streams,
          refusedStreams: proxy.stats.refusedStreams,
          streamEvents: proxy.stats.streamEvents,
        },
      });
      return true;
    }
    if (url.pathname === '/__worker/heartbeat') {
      if (req.method !== 'POST') { writeJson(res, 405, { error: { type: 'method_not_allowed', message: 'POST required' } }); return true; }
      const candidate = extractToken(req);
      const verified = verifyWorkerToken(root, candidate, { id: workerId, allowExpired: true });
      if (!verified.ok) {
        writeJson(res, 401, { error: { type: 'worker_auth_error', message: 'worker token required' } }, { 'www-authenticate': 'Bearer realm="wings-worker"' });
        return true;
      }
      const updated = heartbeatWorker(root, workerId, { endpoint: address, stats: { ...proxy.stats, address } }, { extendToken: true, ttlMs });
      if (!updated) { writeJson(res, 409, { error: { type: 'worker_stopped', message: 'worker is stopped' } }); return true; }
      writeJson(res, 200, { ok: true, worker: updated });
      return true;
    }
    return false;
  };
  const proxy = createKernelProxy({
    upstream: target.href,
    host: bindHost,
    port: bindPort,
    kernel: { attempts: DEFAULT_ATTEMPTS, ...(kernel && typeof kernel === 'object' ? kernel : {}) },
    ...(stream ? { stream } : {}),
    ...(requests ? { requests } : {}),
    ...(attemptBudgetMs !== undefined ? { attemptBudgetMs } : {}),
    ...(requestTimeoutMs !== undefined ? { requestTimeoutMs } : {}),
    ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
    ...(maxRetryBytes !== undefined ? { maxRetryBytes } : {}),
    logger,
    events: bus,
    authorize: authorizeRequest,
    control,
    instance: 'proxy-worker',
  });
  async function shutdown(reason = 'stopped') {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      if (stopped) return;
      stopped = true;
      clearInterval(heartbeatTimer);
      try { await proxy.close(); } catch { /* best effort */ }
      try { stopWorker(root, workerId, { reason }); } catch { /* best effort */ }
      if (ownsBus) { try { bus.dispose?.(); } catch { /* best effort */ } }
      resolveDone();
    })();
    return stopPromise;
  }
  try {
    address = await proxy.listen();
  } catch (error) {
    try { stopWorker(root, workerId, { reason: 'listen-failed' }); } catch { /* best effort */ }
    if (ownsBus) { try { bus.dispose?.(); } catch { /* best effort */ } }
    throw error;
  }
  const heartbeatTimer = startTimer(heartbeat, heartbeatMs);
  heartbeat();
  return {
    schema: WORKER_RUNTIME_SCHEMA,
    id: workerId,
    token: registration.created ? plainToken : null,
    kind: 'proxy',
    root,
    address,
    upstream: redactUrlCredentials(String(upstream)),
    worker,
    proxy,
    events: bus,
    done,
    stop: shutdown,
    heartbeat,
  };
}

/** Register/read/list helpers re-exported for CLI surfaces. */
export { WorkerError, registerWorker, readWorker, listWorkers, heartbeatWorker, stopWorker, verifyWorkerToken };
