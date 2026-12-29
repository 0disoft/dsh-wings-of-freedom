/**
 * Instance-scoped event bus, bounded replay ring, metrics aggregation, and
 * Server-Sent Events / Prometheus formatting helpers.
 *
 * Each bus keeps the last N events in a ring and assigns a monotonically
 * increasing sequence number so SSE clients can resume from Last-Event-ID or
 * an explicit cursor. When a state root is provided the log, sequence counter,
 * snapshot, and metrics are persisted under the Store v2 state plane so they
 * survive restarts and can be shared by multiple processes.
 */
import { eventLogRelPath, safeSegment } from './paths.js';
import {
  STATE_SCHEMA,
  STATE_VERSION,
  ensureStateDir,
  ensureStateManifestSync,
  withStateLockSync,
  readStateJsonSync,
  readStateLastLineSync,
  readStateTailLinesSync,
  readStateTextSync,
  updateStateJsonSync,
  appendStateLineSync,
} from './state/core.js';

export const EVENT_SCHEMA = 'wings-event/v2';
export const METRICS_SCHEMA = 'wings-metrics/v2';
export const EVENT_BUS_VERSION = 2;
export const DEFAULT_EVENT_BUFFER = 500;
export const DEFAULT_MAX_QUEUE = 256;
export const DEFAULT_MAX_BUFFERED_BYTES = 64 * 1024;
export const DEFAULT_KEEPALIVE_MS = 15000;
export const DEFAULT_SNAPSHOT_EVERY = 100;
export const DEFAULT_DURABLE_POLL_MS = 250;
export const SLOW_CONSUMER_POLICIES = Object.freeze(['disconnect', 'drop-oldest']);
export const EVENT_TYPES = Object.freeze([
  'request.matched',
  'policy.decided',
  'request.transformed',
  'stream.usage',
  'stream.refused',
  'retry',
  'response.completed',
  'audit.written',
  'job.queued',
  'job.running',
  'job.progress',
  'job.done',
  'job.error',
  'job.cancelled',
  'quota.rejected',
  'budget.exceeded',
  'otlp.export.failed',
  'otlp.exported',
]);

const SCOPE_LEVELS = Object.freeze(['instance', 'workspace', 'agent', 'session']);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const clone = (value) => {
  try { return structuredClone(value); } catch {
    try { return JSON.parse(JSON.stringify(value)); } catch { return value; }
  }
};
const isThenable = (value) => Boolean(value && typeof value.then === 'function');
const nowIso = (now) => {
  const value = typeof now === 'function' ? Number(now()) : Date.now();
  return new Date(Number.isFinite(value) ? value : Date.now()).toISOString();
};

export function normalizeSlowConsumer(value, fallback = 'disconnect') {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === 'disconnect' || raw === 'close' || raw === 'end') return 'disconnect';
  if (raw === 'drop-oldest' || raw === 'drop_oldest' || raw === 'drop') return 'drop-oldest';
  return fallback;
}

function scopeKeyFor(level, id) {
  return `${level}-${safeSegment(id)}`;
}

function typesSet(value) {
  if (value === undefined || value === null || value === '') return null;
  if (value instanceof Set) return value.size ? new Set([...value].map(String)) : null;
  if (Array.isArray(value)) {
    const items = value.map((item) => String(item).trim()).filter(Boolean);
    return items.length ? new Set(items) : null;
  }
  const items = String(value).split(',').map((item) => item.trim()).filter(Boolean);
  return items.length ? new Set(items) : null;
}

function scopeMatches(event, scope) {
  const raw = String(scope ?? '').trim();
  if (!raw) return true;
  const colon = raw.indexOf(':');
  if (colon > 0 && SCOPE_LEVELS.includes(raw.slice(0, colon))) {
    const level = raw.slice(0, colon);
    const id = raw.slice(colon + 1);
    if (event.scope === scopeKeyFor(level, id)) return true;
    const context = isObject(event.context) ? event.context : (isObject(event.data?.context) ? event.data.context : null);
    if (context && context[level] !== undefined && String(context[level]) === id) return true;
    return isObject(event.data) && event.data[level] !== undefined && String(event.data[level]) === id;
  }
  if (SCOPE_LEVELS.includes(raw)) {
    if (event.scopeLevel === raw) return true;
    if (isObject(event.context) && event.context[raw] !== undefined) return true;
    if (isObject(event.data?.context) && event.data.context[raw] !== undefined) return true;
    return String(event.scope ?? '').startsWith(`${raw}-`);
  }
  if (event.scope === raw || event.scopeKey === raw) return true;
  return isObject(event.data) && (event.data.scope === raw || event.data.scopeKey === raw);
}

function makeFilter(options = {}) {
  const raw = isObject(options) ? options : {};
  const instance = raw.instance !== undefined && raw.instance !== null && String(raw.instance).trim() ? String(raw.instance) : null;
  const types = typesSet(raw.types ?? raw.type ?? null);
  const requestId = raw.requestId !== undefined && raw.requestId !== null && String(raw.requestId).trim() ? String(raw.requestId) : null;
  const jobId = raw.jobId !== undefined && raw.jobId !== null && String(raw.jobId).trim() ? String(raw.jobId) : null;
  const scope = String(raw.scope ?? '').trim();
  return (event) => {
    if (instance && event.instance !== instance) return false;
    if (types && !types.has(event.type)) return false;
    if (requestId && event.requestId !== requestId) return false;
    if (jobId && event.jobId !== jobId) return false;
    return scopeMatches(event, scope);
  };
}

export function matchesEventFilter(event, options = {}) {
  return makeFilter(options)(event);
}

function parseCursor(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function numberOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function createMetricsState() {
  return {
    requests: { total: 0, matched: 0, completed: 0, inFlight: 0, failed: 0, limited: 0, transformed: 0, streamed: 0 },
    policies: { decided: 0, denied: 0 },
    retries: { total: 0 },
    refusals: { total: 0 },
    quota: { rejected: 0 },
    tokens: { input: 0, cached: 0, output: 0, total: 0 },
    cost: { usd: 0, requests: 0 },
    budget: { exceeded: 0 },
    bytes: { request: 0, response: 0, total: 0 },
    elapsed: { count: 0, totalMs: 0, avgMs: 0 },
    jobs: { total: 0, queued: 0, running: 0, active: 0, progress: 0, done: 0, error: 0, cancelled: 0 },
    audit: { written: 0 },
    events: { published: 0 },
    scopes: new Map(),
    jobStates: new Map(),
    refusedRequests: new Set(),
  };
}

function createScopeMetrics() {
  return {
    requests: 0,
    inFlight: 0,
    completed: 0,
    failed: 0,
    limited: 0,
    transformed: 0,
    retries: 0,
    refusals: 0,
    quotaRejected: 0,
    tokens: { input: 0, cached: 0, output: 0, total: 0 },
    costUsd: 0,
    budgetExceeded: 0,
    bytes: { request: 0, response: 0, total: 0 },
    elapsed: { count: 0, totalMs: 0, avgMs: 0 },
    jobs: { queued: 0, running: 0, active: 0, done: 0, error: 0, cancelled: 0 },
  };
}

function scopeMetricsFor(state, scope) {
  const key = scope === null || scope === undefined || scope === '' ? 'host' : String(scope);
  let entry = state.scopes.get(key);
  if (!entry) { entry = createScopeMetrics(); state.scopes.set(key, entry); }
  return entry;
}

function addUsage(target, usage) {
  if (!isObject(target) || !isObject(usage)) return;
  const input = numberOr(usage.input, 0);
  const cached = numberOr(usage.cached, 0);
  const output = numberOr(usage.output, 0);
  const total = numberOr(usage.total, input + output);
  target.input += input;
  target.cached += cached;
  target.output += output;
  target.total += total;
}

function addBytes(target, bytes) {
  if (!isObject(bytes)) return;
  const request = numberOr(bytes.request, 0);
  const total = numberOr(bytes.total, numberOr(bytes.bytes, request + numberOr(bytes.response, 0)));
  const response = numberOr(bytes.response, Math.max(0, total - request));
  target.request += request;
  target.response += response;
  target.total += numberOr(bytes.total, request + response);
}

function addElapsed(target, elapsedMs) {
  if (elapsedMs === undefined || elapsedMs === null || !Number.isFinite(Number(elapsedMs))) return;
  const ms = Math.max(0, Number(elapsedMs));
  target.count += 1;
  target.totalMs += ms;
  target.avgMs = target.count ? target.totalMs / target.count : 0;
}

function applyJobStatus(state, jobId, nextStatus, scope) {
  if (!jobId) return;
  const previous = state.jobStates.get(jobId);
  const prevStatus = previous?.status ?? null;
  const scopeKey = scope ?? previous?.scope ?? null;
  if (!previous) {
    state.jobs.total += 1;
  }
  const transition = (target) => {
    if (prevStatus === 'queued') target.queued = Math.max(0, (target.queued ?? 0) - 1);
    if (prevStatus === 'running') target.running = Math.max(0, (target.running ?? 0) - 1);
    if (nextStatus === 'queued') target.queued = (target.queued ?? 0) + 1;
    if (nextStatus === 'running') target.running = (target.running ?? 0) + 1;
    if (target.active !== undefined) target.active = Math.max(0, (target.queued ?? 0) + (target.running ?? 0));
    if (nextStatus !== prevStatus) {
      if (nextStatus === 'done') target.done = (target.done ?? 0) + 1;
      if (nextStatus === 'error') target.error = (target.error ?? 0) + 1;
      if (nextStatus === 'cancelled') target.cancelled = (target.cancelled ?? 0) + 1;
    }
  };
  transition(state.jobs);
  const scopeMetrics = scopeKey !== null && scopeKey !== undefined && scopeKey !== '' ? scopeMetricsFor(state, scopeKey) : null;
  if (scopeMetrics) transition(scopeMetrics.jobs);
  state.jobStates.set(jobId, { status: nextStatus, scope: scopeKey });
}

function updateMetrics(state, event) {
  const data = isObject(event.data) ? event.data : {};
  const scopeKey = event.scope ?? null;
  const scope = scopeKey ? scopeMetricsFor(state, scopeKey) : null;
  const requestId = event.requestId ?? data.requestId ?? null;
  switch (event.type) {
    case 'request.matched':
      state.requests.total += 1;
      state.requests.matched += 1;
      state.requests.inFlight += 1;
      if (scope) { scope.requests += 1; scope.inFlight += 1; }
      break;
    case 'policy.decided':
      state.policies.decided += 1;
      if (data.allow === false) state.policies.denied += 1;
      break;
    case 'request.transformed':
      state.requests.transformed += 1;
      if (scope) scope.transformed += 1;
      break;
    case 'retry':
      state.retries.total += 1;
      if (scope) scope.retries += 1;
      break;
    case 'stream.refused':
      state.refusals.total += 1;
      if (scope) scope.refusals += 1;
      if (requestId) {
        state.refusedRequests.add(requestId);
        if (state.refusedRequests.size > 2048) state.refusedRequests.delete(state.refusedRequests.values().next().value);
      }
      break;
    case 'stream.usage':
      break;
    case 'quota.rejected':
      state.quota.rejected += 1;
      if (scope) scope.quotaRejected += 1;
      break;
    case 'budget.exceeded':
      state.budget.exceeded += 1;
      if (scope) scope.budgetExceeded += 1;
      break;
    case 'audit.written':
      state.audit.written += 1;
      break;
    case 'response.completed': {
      state.requests.completed += 1;
      state.requests.inFlight = Math.max(0, state.requests.inFlight - 1);
      if (scope) {
        scope.completed += 1;
        scope.inFlight = Math.max(0, scope.inFlight - 1);
      }
      if (data.stream === true) state.requests.streamed += 1;
      if (data.limited === true) {
        state.requests.limited += 1;
        if (scope) scope.limited += 1;
      }
      const status = data.status;
      if (data.error || status === 'TRANSPORT' || status === 0 || (Number.isFinite(Number(status)) && Number(status) >= 500)) {
        state.requests.failed += 1;
        if (scope) scope.failed += 1;
      }
      if (data.refused === true) {
        if (requestId && state.refusedRequests.has(requestId)) {
          state.refusedRequests.delete(requestId);
        } else {
          state.refusals.total += 1;
          if (scope) scope.refusals += 1;
        }
      } else if (requestId) {
        state.refusedRequests.delete(requestId);
      }
      addBytes(state.bytes, data.bytes);
      if (scope) addBytes(scope.bytes, data.bytes);
      if (isObject(data.usage)) {
        addUsage(state.tokens, data.usage);
        if (scope) addUsage(scope.tokens, data.usage);
        if (data.usage.cost !== null && data.usage.cost !== undefined && Number.isFinite(Number(data.usage.cost))) {
          const cost = Math.max(0, Number(data.usage.cost));
          state.cost.usd = Math.round((state.cost.usd + cost) * 1e9) / 1e9;
          state.cost.requests += 1;
          if (scope) scope.costUsd = Math.round((scope.costUsd + cost) * 1e9) / 1e9;
        }
      }
      addElapsed(state.elapsed, data.elapsedMs);
      if (scope) addElapsed(scope.elapsed, data.elapsedMs);
      break;
    }
    case 'job.queued':
      applyJobStatus(state, event.jobId ?? data.jobId, 'queued', scopeKey);
      break;
    case 'job.running':
      applyJobStatus(state, event.jobId ?? data.jobId, 'running', scopeKey);
      break;
    case 'job.progress':
      state.jobs.progress += 1;
      break;
    case 'job.done':
      applyJobStatus(state, event.jobId ?? data.jobId, 'done', scopeKey);
      break;
    case 'job.error':
      applyJobStatus(state, event.jobId ?? data.jobId, 'error', scopeKey);
      break;
    case 'job.cancelled':
      applyJobStatus(state, event.jobId ?? data.jobId, 'cancelled', scopeKey);
      break;
    default:
      break;
  }
}

function snapshotScope(scope) {
  return {
    ...scope,
    tokens: { ...scope.tokens },
    bytes: { ...scope.bytes },
    elapsed: { ...scope.elapsed },
    jobs: { ...scope.jobs },
  };
}

function normalizeSeq(value) {
  if (isObject(value)) return normalizeSeq(value.seq);
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.trunc(n);
}

function assignNumbers(target, source, keys) {
  if (!isObject(source)) return;
  for (const key of keys) {
    const value = source[key];
    if (value === undefined || value === null) continue;
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) target[key] = n;
  }
}

function serializeMetricsState(state, dropped) {
  return {
    requests: { ...state.requests },
    policies: { ...state.policies },
    retries: { ...state.retries },
    refusals: { ...state.refusals },
    quota: { ...state.quota },
    tokens: { ...state.tokens },
    cost: { ...state.cost },
    budget: { ...state.budget },
    bytes: { ...state.bytes },
    elapsed: { count: state.elapsed.count, totalMs: state.elapsed.totalMs, avgMs: state.elapsed.avgMs },
    jobs: { ...state.jobs },
    audit: { ...state.audit },
    events: { published: state.events.published, dropped },
    scopes: Object.fromEntries([...state.scopes].map(([key, scope]) => [key, snapshotScope(scope)])),
    jobStates: Object.fromEntries([...state.jobStates].map(([key, value]) => [key, { ...value }])),
    refusedRequests: [...state.refusedRequests],
  };
}

function restoreMetricsState(saved) {
  const state = createMetricsState();
  const source = isObject(saved) ? saved : {};
  assignNumbers(state.requests, source.requests, ['total', 'matched', 'completed', 'inFlight', 'failed', 'limited', 'transformed', 'streamed']);
  assignNumbers(state.policies, source.policies, ['decided', 'denied']);
  assignNumbers(state.retries, source.retries, ['total']);
  assignNumbers(state.refusals, source.refusals, ['total']);
  assignNumbers(state.quota, source.quota, ['rejected']);
  assignNumbers(state.tokens, source.tokens, ['input', 'cached', 'output', 'total']);
  if (isObject(source.cost)) {
    const usd = Number(source.cost.usd);
    if (Number.isFinite(usd) && usd >= 0) state.cost.usd = usd;
    assignNumbers(state.cost, source.cost, ['requests']);
  }
  assignNumbers(state.budget, source.budget, ['exceeded']);
  assignNumbers(state.bytes, source.bytes, ['request', 'response', 'total']);
  assignNumbers(state.elapsed, source.elapsed, ['count', 'totalMs', 'avgMs']);
  assignNumbers(state.jobs, source.jobs, ['total', 'queued', 'running', 'active', 'progress', 'done', 'error', 'cancelled']);
  assignNumbers(state.audit, source.audit, ['written']);
  assignNumbers(state.events, source.events, ['published']);
  if (isObject(source.scopes)) {
    for (const [key, raw] of Object.entries(source.scopes)) {
      const scope = createScopeMetrics();
      assignNumbers(scope, raw, ['requests', 'inFlight', 'completed', 'failed', 'limited', 'transformed', 'retries', 'refusals', 'quotaRejected']);
      if (isObject(raw)) {
        if (isObject(raw.tokens)) assignNumbers(scope.tokens, raw.tokens, ['input', 'cached', 'output', 'total']);
        const cost = Number(raw.costUsd);
        if (Number.isFinite(cost) && cost >= 0) scope.costUsd = cost;
        assignNumbers(scope, raw, ['budgetExceeded']);
        assignNumbers(scope.bytes, raw.bytes, ['request', 'response', 'total']);
        assignNumbers(scope.elapsed, raw.elapsed, ['count', 'totalMs', 'avgMs']);
        assignNumbers(scope.jobs, raw.jobs, ['queued', 'running', 'active', 'done', 'error', 'cancelled']);
      }
      state.scopes.set(String(key), scope);
    }
  }
  if (isObject(source.jobStates)) {
    for (const [key, value] of Object.entries(source.jobStates)) {
      if (!isObject(value)) continue;
      state.jobStates.set(String(key), { status: value.status ?? null, scope: value.scope ?? null });
    }
  }
  if (Array.isArray(source.refusedRequests)) {
    for (const id of source.refusedRequests.slice(-2048)) state.refusedRequests.add(String(id));
  }
  return state;
}

function storedEvent(value) {
  if (!isObject(value)) return null;
  const seq = Number(value.seq);
  if (!Number.isInteger(seq) || seq <= 0 || typeof value.type !== 'string' || !value.type) return null;
  return value;
}

function storedEvents(value) {
  if (!Array.isArray(value)) return [];
  const bySeq = new Map();
  for (const item of value) {
    const event = storedEvent(item);
    if (event) bySeq.set(Number(event.seq), event);
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

export class EventBus {
  constructor(options = {}) {
    const raw = isObject(options) ? options : {};
    this.instance = String(raw.instance ?? 'default');
    const rawCapacity = Number(raw.limit ?? raw.capacity ?? raw.bufferSize ?? raw.buffer ?? raw.maxEvents ?? DEFAULT_EVENT_BUFFER);
    this.capacity = Number.isFinite(rawCapacity) && rawCapacity > 0 ? Math.trunc(rawCapacity) : DEFAULT_EVENT_BUFFER;
    const rawQueue = Number(raw.maxQueue ?? raw.queueLimit ?? raw.queue);
    this.maxQueue = Number.isFinite(rawQueue) && rawQueue > 0 ? Math.trunc(rawQueue) : DEFAULT_MAX_QUEUE;
    const rawBytes = Number(raw.maxBufferedBytes ?? raw.bufferBytes);
    this.maxBufferedBytes = Number.isFinite(rawBytes) && rawBytes > 0 ? Math.trunc(rawBytes) : DEFAULT_MAX_BUFFERED_BYTES;
    this.slowConsumer = normalizeSlowConsumer(raw.slowConsumer ?? raw.slow ?? raw.overflow ?? raw.policy ?? 'disconnect');
    const rawKeepalive = Number(raw.keepaliveMs);
    this.keepaliveMs = Number.isFinite(rawKeepalive) && rawKeepalive > 0 ? Math.trunc(rawKeepalive) : DEFAULT_KEEPALIVE_MS;
    const rawSnapshot = raw.snapshotEvery === undefined ? DEFAULT_SNAPSHOT_EVERY : Number(raw.snapshotEvery);
    this.snapshotEvery = Number.isFinite(rawSnapshot) && rawSnapshot >= 0 ? Math.trunc(rawSnapshot) : DEFAULT_SNAPSHOT_EVERY;
    this._now = typeof raw.now === 'function' ? raw.now : Date.now;
    const rawPoll = Number(raw.pollMs ?? raw.durablePollMs);
    this.durablePollMs = Number.isFinite(rawPoll) && rawPoll > 0 ? Math.max(10, Math.trunc(rawPoll)) : DEFAULT_DURABLE_POLL_MS;
    this._durablePollTimer = null;
    const root = raw.root === undefined || raw.root === null || String(raw.root).trim() === '' ? null : String(raw.root);
    this._durable = Boolean(root) && raw.durable !== false;
    this._root = this._durable ? root : null;
    const safe = safeSegment(this.instance);
    this._logRel = eventLogRelPath(this.instance);
    this._snapRel = `events/${safe}.snapshot.json`;
    this._seqRel = `events/${safe}.seq`;
    this._lockName = `events-${safe}`;
    this._seq = 0;
    this._ring = [];
    this._subs = new Map();
    this._deliveries = [];
    this._nextSubId = 1;
    this._closed = false;
    this._dropped = 0;
    this._metrics = createMetricsState();
    this._sinceSnapshot = 0;
    this._ready = false;
    if (this._durable) {
      ensureStateManifestSync(this._root);
      this._loadDurable();
    }
    this._ready = true;
  }

  get seq() { return this._seq; }
  get latestSeq() { return this._seq; }
  get lastSeq() { return this._seq; }
  get oldestSeq() { return this._ring.length ? this._ring[0].seq : null; }
  get size() { return this._ring.length; }
  get limit() { return this.capacity; }
  get bufferSize() { return this.capacity; }
  get buffered() { return this._ring.length; }
  get closed() { return this._closed; }
  get subscriberCount() { return this._subs.size; }
  get subscribers() { return this._subs.size; }
  get events() { return this._ring.map(clone); }
  get root() { return this._root; }
  get durable() { return this._durable; }
  get ready() { return this._ready; }
  get state() {
    return {
      durable: this._durable,
      schema: STATE_SCHEMA,
      version: STATE_VERSION,
      eventSchema: EVENT_SCHEMA,
      metricsSchema: METRICS_SCHEMA,
      busVersion: EVENT_BUS_VERSION,
      instance: this.instance,
      cursor: this._seq,
      seq: this._seq,
      oldestSeq: this.oldestSeq,
      capacity: this.capacity,
      snapshotEvery: this.snapshotEvery,
      files: this._durable
        ? { log: this._logRel, snapshot: this._snapRel, seq: this._seqRel }
        : null,
    };
  }

  listenerCount() {
    return this._subs.size;
  }

  _makeEvent(seq, name, payload, source, info) {
    return {
      schema: EVENT_SCHEMA,
      seq,
      id: seq,
      type: name,
      event: name,
      at: nowIso(this._now),
      instance: String(info.instance ?? source.instance ?? this.instance),
      scope: info.scope ?? source.scope ?? null,
      scopeLevel: info.scopeLevel ?? source.scopeLevel ?? null,
      context: info.context ?? source.context ?? null,
      requestId: info.requestId ?? source.requestId ?? null,
      jobId: info.jobId ?? source.jobId ?? null,
      data: payload,
    };
  }

  _applyEventToState(event) {
    this._ring.push(event);
    if (this._ring.length > this.capacity) this._ring.shift();
    this._metrics.events.published += 1;
    updateMetrics(this._metrics, event);
  }

  _dispatchBatch(events) {
    if (!events.length || !this._subs.size) return;
    // Queue nested publications behind the entire batch already committed.
    const queue = this._deliveries;
    queue.push({ events, subscribers: [...this._subs.values()] });
    if (queue.length > 1) return;
    try {
      for (const batch of queue) {
        for (const event of batch.events) {
          for (const sub of batch.subscribers) {
            if (!sub.closed && sub.filter(event)) this._dispatch(sub, event);
          }
        }
      }
    } finally {
      queue.length = 0;
    }
  }

  _readDurableEvents() {
    const text = readStateTextSync(this._root, this._logRel);
    if (!text) return [];
    const bySeq = new Map();
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed;
      try { parsed = JSON.parse(trimmed); } catch { continue; }
      const event = storedEvent(parsed);
      if (event) bySeq.set(Number(event.seq), event);
    }
    return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  }

  _lastDurableEvent() {
    // Propagate storage errors. Only a missing or empty log establishes zero.
    const line = readStateLastLineSync(this._root, this._logRel);
    if (!line) return undefined;
    try {
      return storedEvent(JSON.parse(line));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return null; // An incomplete tail requires replay of the valid rows.
    }
  }

  _readContiguousBatch(count) {
    const lines = readStateTailLinesSync(this._root, this._logRel, count);
    if (lines.length !== count) return null;
    const events = [];
    for (const line of lines) {
      let event;
      try { event = storedEvent(JSON.parse(line)); } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return null;
      }
      if (event?.seq !== this._seq + events.length + 1) return null;
      events.push(event);
    }
    return events;
  }

  _syncDurableLocked(durableSeq = null) {
    const fresh = [];
    const target = normalizeSeq(durableSeq);
    const tail = target !== null && target <= this._seq + 1 ? this._lastDurableEvent() : null;
    if (target !== null && target <= this._seq) {
      const logSeq = tail === undefined ? 0 : normalizeSeq(tail?.seq);
      if (logSeq !== null && logSeq <= this._seq) return fresh;
    }
    // Validate the entire batch before applying anything. Large gaps, stale
    // counters and malformed tails still use sorted, deduplicated recovery.
    const count = target === null ? 0 : target - this._seq;
    let events = null;
    if (count === 1 && tail?.seq === target) events = [tail];
    if (count > 1 && count <= DEFAULT_EVENT_BUFFER) events = this._readContiguousBatch(count);
    events ??= this._readDurableEvents();
    for (const event of events) {
      if (event.seq <= this._seq) continue;
      this._applyEventToState(event);
      this._seq = Math.max(this._seq, event.seq);
      fresh.push(event);
    }
    if (target !== null && target > this._seq) this._seq = target;
    return fresh;
  }

  _syncDurable() {
    if (!this._durable || this._closed) return [];
    let fresh = [];
    withStateLockSync(this._root, this._lockName, () => {
      const durableSeq = normalizeSeq(readStateJsonSync(this._root, this._seqRel, null));
      fresh = this._syncDurableLocked(durableSeq);
    });
    this._dispatchBatch(fresh);
    return fresh;
  }

  _stopDurablePoll() {
    if (this._durablePollTimer) {
      clearInterval(this._durablePollTimer);
      this._durablePollTimer = null;
    }
  }

  _ensureDurablePoll() {
    if (!this._durable || this._closed || this._durablePollTimer || this._subs.size === 0) return;
    this._durablePollTimer = setInterval(() => {
      if (this._closed || this._subs.size === 0) { this._stopDurablePoll(); return; }
      try { this._syncDurable(); } catch { /* retry on the next interval */ }
    }, this.durablePollMs);
    this._durablePollTimer.unref?.();
  }

  _loadDurable() {
    ensureStateDir(this._root, this._logRel);
    const snapshot = readStateJsonSync(this._root, this._snapRel, null);
    const snapshotValid = isObject(snapshot) && snapshot.schema === EVENT_SCHEMA && normalizeSeq(snapshot.seq) !== null;
    const snapshotSeq = snapshotValid ? normalizeSeq(snapshot.seq) : 0;
    const seqFile = normalizeSeq(readStateJsonSync(this._root, this._seqRel, null));
    const logEvents = this._readDurableEvents();
    const logLastSeq = logEvents.length ? logEvents[logEvents.length - 1].seq : 0;
    if (snapshotValid) {
      const published = snapshot.metrics?.events?.published;
      const hasTotals = Number.isSafeInteger(published) && published >= 0;
      this._metrics = hasTotals ? restoreMetricsState(snapshot.metrics) : createMetricsState();
      this._dropped = numberOr(snapshot.dropped ?? snapshot.metrics?.events?.dropped, 0);
      const storedRing = storedEvents(snapshot.events).filter(event => event.seq <= snapshotSeq);
      // After log recreation the snapshot may be the only copy of older rows.
      // Merge only the retained tail unless all metrics need rebuilding.
      const retained = hasTotals ? logEvents.slice(-this.capacity) : logEvents;
      const merged = storedEvents([...storedRing, ...retained]);
      this._ring = merged.slice(-this.capacity);
      // New rows outside the ring still count toward cumulative metrics.
      for (const event of hasTotals ? logEvents : merged) {
        if (hasTotals && event.seq <= snapshotSeq) continue;
        this._metrics.events.published += 1;
        updateMetrics(this._metrics, event);
      }
      this._seq = Math.max(snapshotSeq, logLastSeq, seqFile ?? 0);
    } else {
      this._metrics = createMetricsState();
      this._dropped = 0;
      for (const event of logEvents) {
        this._metrics.events.published += 1;
        updateMetrics(this._metrics, event);
      }
      this._ring = logEvents.slice(-this.capacity);
      this._seq = Math.max(logLastSeq, seqFile ?? 0);
    }
    this._reconcileDurableSeq();
  }

  _reconcileDurableSeq() {
    updateStateJsonSync(this._root, this._seqRel, (current) => {
      const existing = normalizeSeq(current);
      if (existing !== null && existing >= this._seq) return undefined;
      return this._seq;
    }, { lock: this._lockName });
  }

  _writeSnapshot() {
    const payload = {
      schema: EVENT_SCHEMA,
      busVersion: EVENT_BUS_VERSION,
      metricsSchema: METRICS_SCHEMA,
      stateSchema: STATE_SCHEMA,
      instance: this.instance,
      seq: this._seq,
      cursor: this._seq,
      latestSeq: this._seq,
      oldestSeq: this.oldestSeq,
      capacity: this.capacity,
      dropped: this._dropped,
      savedAt: nowIso(this._now),
      events: this._ring,
      metrics: serializeMetricsState(this._metrics, this._dropped),
    };
    // A different bus may have flushed newer state since our last sync.
    updateStateJsonSync(this._root, this._snapRel, current => {
      if (current?.schema === EVENT_SCHEMA && current.instance === this.instance) {
        const seq = normalizeSeq(current.seq);
        if (seq !== null && seq > payload.seq) return undefined;
        const dropped = numberOr(current.dropped ?? current.metrics?.events?.dropped, 0);
        if (dropped > payload.dropped) {
          payload.dropped = dropped;
          payload.metrics.events.dropped = dropped;
        }
      }
      return payload;
    }, { lock: this._lockName });
  }

  _maybeSnapshot() {
    if (!this._durable || this.snapshotEvery <= 0) return;
    this._sinceSnapshot += 1;
    if (this._sinceSnapshot < this.snapshotEvery) return;
    try {
      this._writeSnapshot();
      this._sinceSnapshot = 0;
    } catch { /* the durable log remains authoritative */ }
  }

  flush() {
    if (this._durable && !this._closed) {
      this._syncDurable();
      this._writeSnapshot();
      this._sinceSnapshot = 0;
    }
    return this.state;
  }

  publish(type, data = {}, meta = {}) {
    if (this._closed) return null;
    const name = String(type ?? '').trim();
    if (!name) throw new Error('event type is required');
    const payload = data === undefined ? {} : data;
    const source = isObject(payload) ? payload : {};
    const info = isObject(meta) ? meta : {};
    let event;
    let remote = [];
    if (this._durable) {
      try {
        const committedSeq = updateStateJsonSync(this._root, this._seqRel, (current) => {
          const durableSeq = normalizeSeq(current);
          remote = this._syncDurableLocked(durableSeq);
          const seq = Math.max(this._seq, durableSeq ?? 0) + 1;
          event = this._makeEvent(seq, name, payload, source, info);
          appendStateLineSync(this._root, this._logRel, JSON.stringify(event), { lock: this._lockName });
          return seq;
        }, { lock: this._lockName });
        this._seq = committedSeq;
      } catch (error) {
        // The sync already advanced our cursor. Deliver those committed events
        // after unlocking, even though the local publication failed.
        this._dispatchBatch(remote);
        throw error;
      }
    } else {
      this._seq += 1;
      event = this._makeEvent(this._seq, name, payload, source, info);
    }
    this._applyEventToState(event);
    this._maybeSnapshot();
    remote.push(event);
    this._dispatchBatch(remote);
    return event;
  }

  emit(type, data = {}, meta = {}) {
    return this.publish(type, data, meta);
  }

  history(options = {}) {
    if (this._durable) this._syncDurable();
    const raw = isObject(options) ? options : { after: options };
    const after = parseCursor(raw.after ?? raw.cursor ?? 0);
    const limitRaw = Number(raw.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.trunc(limitRaw) : null;
    const filter = makeFilter(raw);
    const out = [];
    for (const event of this._ring) {
      if (event.seq <= after || !filter(event)) continue;
      out.push(clone(event));
      if (limit !== null && out.length >= limit) break;
    }
    return out;
  }

  replay(cursor = 0, options = {}) {
    if (this._durable) this._syncDurable();
    const after = parseCursor(cursor);
    const raw = isObject(options) ? options : {};
    const filter = makeFilter(raw);
    const limitRaw = Number(raw.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.trunc(limitRaw) : null;
    const events = [];
    let hasMore = false;
    for (const event of this._ring) {
      if (event.seq <= after || !filter(event)) continue;
      if (limit !== null && events.length >= limit) { hasMore = true; break; }
      events.push(clone(event));
    }
    const oldestSeq = this.oldestSeq;
    const latestSeq = this._seq;
    const truncated = oldestSeq !== null && after < oldestSeq - 1;
    const nextCursor = events.length ? events[events.length - 1].seq : after;
    return {
      schema: EVENT_SCHEMA,
      busVersion: EVENT_BUS_VERSION,
      durable: this._durable,
      stateSchema: STATE_SCHEMA,
      state: this.state,
      instance: this.instance,
      cursor: after,
      nextCursor,
      events,
      hasMore,
      truncated,
      oldestSeq,
      latestSeq,
    };
  }

  snapshot() {
    if (this._durable) this._syncDurable();
    return this.events;
  }

  subscribe(listener, options = {}) {
    if (typeof listener !== 'function') throw new TypeError('event listener must be a function');
    const noop = () => {};
    noop.close = noop;
    if (this._closed) return noop;
    const raw = isObject(options) ? options : {};
    const rawQueue = Number(raw.maxQueue ?? raw.queueLimit ?? raw.queue);
    const sub = {
      id: this._nextSubId,
      listener,
      filter: makeFilter(raw),
      async: Boolean(raw.async || raw.queue),
      policy: normalizeSlowConsumer(raw.slowConsumer ?? raw.policy ?? this.slowConsumer),
      maxQueue: Number.isFinite(rawQueue) && rawQueue > 0 ? Math.trunc(rawQueue) : this.maxQueue,
      queue: [],
      draining: false,
      closed: false,
      onClose: typeof raw.onClose === 'function' ? raw.onClose : null,
      delivered: 0,
      dropped: 0,
    };
    this._nextSubId += 1;
    this._subs.set(sub.id, sub);
    this._ensureDurablePoll();
    const off = () => this.unsubscribe(sub.id);
    off.close = off;
    off.id = sub.id;
    off.subscription = sub;
    return off;
  }

  unsubscribe(target) {
    let id = null;
    if (typeof target === 'number') id = target;
    else if (typeof target === 'function' && target.id !== undefined) id = target.id;
    else if (typeof target === 'string' && /^\d+$/.test(target)) id = Number(target);
    else if (isObject(target) && target.id !== undefined) id = target.id;
    if (id === null && typeof target === 'function') {
      for (const sub of this._subs.values()) {
        if (sub.listener === target) { id = sub.id; break; }
      }
    }
    const sub = this._subs.get(id);
    if (!sub) return false;
    sub.closed = true;
    sub.queue.length = 0;
    this._subs.delete(sub.id);
    if (!this._subs.size) this._stopDurablePoll();
    return true;
  }

  _dispatch(sub, event) {
    if (!sub.async) {
      try {
        const result = sub.listener(event);
        sub.delivered += 1;
        if (isThenable(result)) Promise.resolve(result).catch(() => {});
      } catch { /* subscriber errors must not break publishing */ }
      return;
    }
    if (!sub.draining && sub.queue.length === 0) {
      let result;
      try { result = sub.listener(event); sub.delivered += 1; } catch { return; }
      if (isThenable(result)) {
        sub.draining = true;
        Promise.resolve(result).catch(() => {}).finally(() => {
          sub.draining = false;
          if (!sub.closed) void this._drain(sub);
        });
      }
      return;
    }
    if (sub.queue.length >= sub.maxQueue) {
      if (sub.policy === 'drop-oldest') {
        while (sub.queue.length >= sub.maxQueue && sub.queue.length) {
          sub.queue.shift();
          sub.dropped += 1;
          this._dropped += 1;
        }
      } else {
        this._closeSubscription(sub, 'slow-consumer');
        return;
      }
    }
    sub.queue.push(event);
  }

  async _drain(sub) {
    if (sub.draining || sub.closed) return;
    sub.draining = true;
    try {
      while (!sub.closed && sub.queue.length) {
        const event = sub.queue.shift();
        let result;
        try { result = sub.listener(event); sub.delivered += 1; } catch { result = undefined; }
        if (isThenable(result)) { try { await result; } catch { /* subscriber failure */ } }
      }
    } finally {
      sub.draining = false;
      if (!sub.closed && sub.queue.length) void this._drain(sub);
    }
  }

  _closeSubscription(sub, reason) {
    if (sub.closed) return;
    sub.closed = true;
    sub.queue.length = 0;
    this._subs.delete(sub.id);
    if (!this._subs.size) this._stopDurablePoll();
    try {
      const result = sub.onClose?.(reason);
      if (isThenable(result)) Promise.resolve(result).catch(() => {});
    } catch { /* close hooks must not break publishing */ }
  }

  clear() {
    this._ring.length = 0;
  }

  recordDropped(count = 1) {
    const n = Math.max(1, Math.trunc(Number(count) || 1));
    this._dropped += n;
    return this._dropped;
  }

  close() {
    this.dispose();
  }

  dispose() {
    if (this._closed) return;
    this._stopDurablePoll();
    if (this._durable) {
      try { this._writeSnapshot(); } catch { /* best effort on shutdown */ }
    }
    this._closed = true;
    for (const sub of [...this._subs.values()]) this._closeSubscription(sub, 'disposed');
    this._subs.clear();
    this._ring.length = 0;
  }

  metrics() {
    if (this._durable) this._syncDurable();
    const state = this._metrics;
    const elapsedMs = { count: state.elapsed.count, totalMs: state.elapsed.totalMs, sumMs: state.elapsed.totalMs, avgMs: state.elapsed.avgMs };
    const scopes = {};
    for (const key of [...state.scopes.keys()].sort()) scopes[key] = snapshotScope(state.scopes.get(key));
    return {
      schema: METRICS_SCHEMA,
      busVersion: EVENT_BUS_VERSION,
      durable: this._durable,
      stateSchema: STATE_SCHEMA,
      state: this.state,
      instance: this.instance,
      at: nowIso(this._now),
      requests: { ...state.requests },
      policies: { ...state.policies },
      retries: { ...state.retries },
      refusals: { ...state.refusals },
      quota: { ...state.quota },
      tokens: { ...state.tokens },
      cost: { ...state.cost },
      budget: { ...state.budget },
      bytes: { ...state.bytes },
      elapsed: { ...elapsedMs, totalSeconds: elapsedMs.totalMs / 1000, avgSeconds: elapsedMs.avgMs / 1000 },
      elapsedMs: { ...elapsedMs },
      jobs: { ...state.jobs },
      audit: { ...state.audit },
      events: {
        published: state.events.published,
        dropped: this._dropped,
        subscribers: this._subs.size,
        buffered: this._ring.length,
        capacity: this.capacity,
        seq: this._seq,
        oldestSeq: this.oldestSeq,
        durable: this._durable,
        stateSchema: STATE_SCHEMA,
      },
      scopes,
      inFlight: state.requests.inFlight,
      quotaRejected: state.quota.rejected,
      retryCount: state.retries.total,
      refusalCount: state.refusals.total,
    };
  }
}

export function createEventBus(options = {}) {
  return new EventBus(options);
}

export function publishEvent(bus, type, data = {}, meta = {}) {
  if (!bus) return null;
  try {
    if (typeof bus.publish === 'function') return bus.publish(type, data, meta);
    if (typeof bus.emit === 'function') return bus.emit(type, data, meta);
    if (typeof bus === 'function') return bus(type, data, meta);
  } catch { /* event publishing must not break the request path */ }
  return null;
}

export function formatEventSse(event) {
  const id = event?.seq ?? event?.id ?? '';
  const name = event?.type ?? event?.event ?? 'message';
  return `id: ${id}\nevent: ${name}\ndata: ${JSON.stringify(event)}\n\n`;
}

export const formatSseEvent = formatEventSse;

function promNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  return String(Math.round(n * 1e6) / 1e6);
}

export function promLabel(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

export function renderPrometheusMetrics(metrics) {
  const m = isObject(metrics) ? metrics : {};
  const requests = isObject(m.requests) ? m.requests : {};
  const retries = isObject(m.retries) ? m.retries : {};
  const refusals = isObject(m.refusals) ? m.refusals : {};
  const quota = isObject(m.quota) ? m.quota : {};
  const tokens = isObject(m.tokens) ? m.tokens : {};
  const cost = isObject(m.cost) ? m.cost : {};
  const budget = isObject(m.budget) ? m.budget : {};
  const bytes = isObject(m.bytes) ? m.bytes : {};
  const elapsed = isObject(m.elapsed) ? m.elapsed : {};
  const jobs = isObject(m.jobs) ? m.jobs : {};
  const audit = isObject(m.audit) ? m.audit : {};
  const events = isObject(m.events) ? m.events : {};
  const scopes = isObject(m.scopes) ? m.scopes : {};
  const messages = [];
  const metric = (kind, name, help, samples) => {
    messages.push(`# HELP ${name} ${help}`);
    messages.push(`# TYPE ${name} ${kind}`);
    for (const sample of samples) messages.push(sample);
  };
  metric('gauge', 'wings_instance_info', 'Runtime instance information.', [
    `wings_instance_info{instance="${promLabel(m.instance ?? 'default')}"} 1`,
  ]);
  metric('counter', 'wings_requests_total', 'Total matched requests.', [
    `wings_requests_total ${promNumber(requests.total)}`,
  ]);
  metric('gauge', 'wings_requests_in_flight', 'Requests currently in flight.', [
    `wings_requests_in_flight ${promNumber(requests.inFlight)}`,
  ]);
  metric('counter', 'wings_requests_completed_total', 'Completed requests.', [
    `wings_requests_completed_total ${promNumber(requests.completed)}`,
  ]);
  metric('counter', 'wings_requests_failed_total', 'Failed requests.', [
    `wings_requests_failed_total ${promNumber(requests.failed)}`,
  ]);
  metric('counter', 'wings_requests_limited_total', 'Requests rejected or limited by quota.', [
    `wings_requests_limited_total ${promNumber(requests.limited)}`,
  ]);
  metric('counter', 'wings_requests_transformed_total', 'Requests transformed by policy or kernel.', [
    `wings_requests_transformed_total ${promNumber(requests.transformed)}`,
  ]);
  metric('counter', 'wings_requests_streamed_total', 'Streaming requests completed.', [
    `wings_requests_streamed_total ${promNumber(requests.streamed)}`,
  ]);
  metric('counter', 'wings_retries_total', 'Retry attempts.', [
    `wings_retries_total ${promNumber(retries.total)}`,
  ]);
  metric('counter', 'wings_refusals_total', 'Refusal observations.', [
    `wings_refusals_total ${promNumber(refusals.total)}`,
  ]);
  metric('counter', 'wings_quota_rejections_total', 'Quota rejections.', [
    `wings_quota_rejections_total ${promNumber(quota.rejected)}`,
  ]);
  metric('counter', 'wings_budget_exceeded_total', 'Requests or responses that exceeded a cost budget.', [
    `wings_budget_exceeded_total ${promNumber(budget.exceeded)}`,
  ]);
  metric('counter', 'wings_tokens_input_total', 'Input tokens reported by providers.', [
    `wings_tokens_input_total ${promNumber(tokens.input)}`,
  ]);
  metric('counter', 'wings_tokens_cached_total', 'Cached input tokens reported by providers.', [
    `wings_tokens_cached_total ${promNumber(tokens.cached)}`,
  ]);
  metric('counter', 'wings_tokens_output_total', 'Output tokens reported by providers.', [
    `wings_tokens_output_total ${promNumber(tokens.output)}`,
  ]);
  metric('counter', 'wings_tokens_total', 'Total reported tokens.', [
    `wings_tokens_total ${promNumber(tokens.total)}`,
  ]);
  metric('counter', 'wings_cost_usd_total', 'Estimated or reported request cost in USD.', [
    `wings_cost_usd_total ${promNumber(cost.usd)}`,
  ]);
  metric('counter', 'wings_request_bytes_total', 'Request bytes.', [
    `wings_request_bytes_total ${promNumber(bytes.request)}`,
  ]);
  metric('counter', 'wings_response_bytes_total', 'Response bytes.', [
    `wings_response_bytes_total ${promNumber(bytes.response)}`,
  ]);
  metric('counter', 'wings_bytes_total', 'Total request and response bytes.', [
    `wings_bytes_total ${promNumber(bytes.total)}`,
  ]);
  metric('counter', 'wings_request_elapsed_seconds', 'Request elapsed time in seconds.', [
    `wings_request_elapsed_seconds_sum ${promNumber(elapsed.totalSeconds)}`,
    `wings_request_elapsed_seconds_count ${promNumber(elapsed.count)}`,
  ]);
  metric('gauge', 'wings_request_elapsed_seconds_avg', 'Average request elapsed time in seconds.', [
    `wings_request_elapsed_seconds_avg ${promNumber(elapsed.avgSeconds)}`,
  ]);
  metric('counter', 'wings_events_published_total', 'Published events.', [
    `wings_events_published_total ${promNumber(events.published)}`,
  ]);
  metric('counter', 'wings_events_dropped_total', 'Events dropped for slow subscribers.', [
    `wings_events_dropped_total ${promNumber(events.dropped)}`,
  ]);
  metric('gauge', 'wings_events_buffered', 'Events currently in the replay ring.', [
    `wings_events_buffered ${promNumber(events.buffered)}`,
  ]);
  metric('gauge', 'wings_events_subscribers', 'Active event subscribers.', [
    `wings_events_subscribers ${promNumber(events.subscribers)}`,
  ]);
  metric('gauge', 'wings_events_durable', 'Whether events and metrics persist to durable state (1) or memory only (0).', [
    `wings_events_durable ${events.durable === true ? 1 : 0}`,
  ]);
  metric('counter', 'wings_audit_written_total', 'Audit rows written.', [
    `wings_audit_written_total ${promNumber(audit.written)}`,
  ]);
  const jobSamples = [
    `wings_jobs_total{status="queued"} ${promNumber(jobs.queued)}`,
    `wings_jobs_total{status="running"} ${promNumber(jobs.running)}`,
    `wings_jobs_total{status="done"} ${promNumber(jobs.done)}`,
    `wings_jobs_total{status="error"} ${promNumber(jobs.error)}`,
    `wings_jobs_total{status="cancelled"} ${promNumber(jobs.cancelled)}`,
    `wings_jobs_submitted_total ${promNumber(jobs.total)}`,
  ];
  metric('gauge', 'wings_jobs_total', 'Jobs by current or terminal status.', jobSamples);
  metric('gauge', 'wings_jobs_active', 'Queued plus running jobs.', [
    `wings_jobs_active ${promNumber(jobs.active)}`,
  ]);
  metric('counter', 'wings_jobs_progress_total', 'Job progress events.', [
    `wings_jobs_progress_total ${promNumber(jobs.progress)}`,
  ]);
  const scopeEntries = Object.entries(scopes).sort(([a], [b]) => a.localeCompare(b));
  if (scopeEntries.length) {
    metric('counter', 'wings_scope_requests_total', 'Matched requests by scope.', scopeEntries.map(([scope, s]) => `wings_scope_requests_total{scope="${promLabel(scope)}"} ${promNumber(s.requests)}`));
    metric('gauge', 'wings_scope_requests_in_flight', 'In-flight requests by scope.', scopeEntries.map(([scope, s]) => `wings_scope_requests_in_flight{scope="${promLabel(scope)}"} ${promNumber(s.inFlight)}`));
    metric('counter', 'wings_scope_retries_total', 'Retry attempts by scope.', scopeEntries.map(([scope, s]) => `wings_scope_retries_total{scope="${promLabel(scope)}"} ${promNumber(s.retries)}`));
    metric('counter', 'wings_scope_refusals_total', 'Refusal observations by scope.', scopeEntries.map(([scope, s]) => `wings_scope_refusals_total{scope="${promLabel(scope)}"} ${promNumber(s.refusals)}`));
    metric('counter', 'wings_scope_quota_rejections_total', 'Quota rejections by scope.', scopeEntries.map(([scope, s]) => `wings_scope_quota_rejections_total{scope="${promLabel(scope)}"} ${promNumber(s.quotaRejected)}`));
    metric('counter', 'wings_scope_request_bytes_total', 'Request bytes by scope.', scopeEntries.map(([scope, s]) => `wings_scope_request_bytes_total{scope="${promLabel(scope)}"} ${promNumber(s.bytes?.request)}`));
    metric('counter', 'wings_scope_response_bytes_total', 'Response bytes by scope.', scopeEntries.map(([scope, s]) => `wings_scope_response_bytes_total{scope="${promLabel(scope)}"} ${promNumber(s.bytes?.response)}`));
    metric('counter', 'wings_scope_elapsed_seconds', 'Elapsed request time by scope.', scopeEntries.flatMap(([scope, s]) => [
      `wings_scope_elapsed_seconds_sum{scope="${promLabel(scope)}"} ${promNumber((s.elapsed?.totalMs ?? 0) / 1000)}`,
      `wings_scope_elapsed_seconds_count{scope="${promLabel(scope)}"} ${promNumber(s.elapsed?.count)}`,
    ]));
  }
  return `${messages.join('\n')}\n`;
}

export default createEventBus;
