/**
 * Instance-scoped event bus, bounded replay ring, metrics aggregation, and
 * Server-Sent Events / Prometheus formatting helpers.
 *
 * Events are process-memory only. Each bus keeps the last N events in a ring
 * and assigns a monotonically increasing sequence number so SSE clients can
 * resume from Last-Event-ID or an explicit cursor.
 */
import { createHash } from 'node:crypto';

export const EVENT_SCHEMA = 'wings-event/v1';
export const METRICS_SCHEMA = 'wings-metrics/v1';
export const EVENT_BUS_VERSION = 1;
export const DEFAULT_EVENT_BUFFER = 500;
export const DEFAULT_MAX_QUEUE = 256;
export const DEFAULT_MAX_BUFFERED_BYTES = 64 * 1024;
export const DEFAULT_KEEPALIVE_MS = 15000;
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

function safeSegment(value) {
  const text = String(value);
  if (/^[A-Za-z0-9._-]{1,64}$/.test(text) && text !== '.' && text !== '..') return text;
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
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
    bytes: { ...scope.bytes },
    elapsed: { ...scope.elapsed },
    jobs: { ...scope.jobs },
  };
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
    this._now = typeof raw.now === 'function' ? raw.now : Date.now;
    this._seq = 0;
    this._ring = [];
    this._subs = new Map();
    this._nextSubId = 1;
    this._closed = false;
    this._dropped = 0;
    this._metrics = createMetricsState();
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

  listenerCount() {
    return this._subs.size;
  }

  publish(type, data = {}, meta = {}) {
    if (this._closed) return null;
    const name = String(type ?? '').trim();
    if (!name) throw new Error('event type is required');
    const payload = data === undefined ? {} : data;
    const source = isObject(payload) ? payload : {};
    const info = isObject(meta) ? meta : {};
    this._seq += 1;
    const seq = this._seq;
    const event = {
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
    this._ring.push(event);
    if (this._ring.length > this.capacity) {
      this._ring.shift();
    }
    this._metrics.events.published += 1;
    updateMetrics(this._metrics, event);
    for (const sub of [...this._subs.values()]) {
      if (sub.closed || !sub.filter(event)) continue;
      this._dispatch(sub, event);
    }
    return event;
  }

  emit(type, data = {}, meta = {}) {
    return this.publish(type, data, meta);
  }

  history(options = {}) {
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
    return true;
  }

  _dispatch(sub, event) {
    if (!sub.async) {
      try { sub.listener(event); sub.delivered += 1; } catch { /* subscriber errors must not break publishing */ }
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
    try { sub.onClose?.(reason); } catch { /* close hooks must not break publishing */ }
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
    this._closed = true;
    for (const sub of [...this._subs.values()]) this._closeSubscription(sub, 'disposed');
    this._subs.clear();
    this._ring.length = 0;
  }

  metrics() {
    const state = this._metrics;
    const elapsedMs = { count: state.elapsed.count, totalMs: state.elapsed.totalMs, sumMs: state.elapsed.totalMs, avgMs: state.elapsed.avgMs };
    const scopes = {};
    for (const key of [...state.scopes.keys()].sort()) scopes[key] = snapshotScope(state.scopes.get(key));
    return {
      schema: METRICS_SCHEMA,
      instance: this.instance,
      at: nowIso(this._now),
      requests: { ...state.requests },
      policies: { ...state.policies },
      retries: { ...state.retries },
      refusals: { ...state.refusals },
      quota: { ...state.quota },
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

function promLabel(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

export function renderPrometheusMetrics(metrics) {
  const m = isObject(metrics) ? metrics : {};
  const requests = isObject(m.requests) ? m.requests : {};
  const retries = isObject(m.retries) ? m.retries : {};
  const refusals = isObject(m.refusals) ? m.refusals : {};
  const quota = isObject(m.quota) ? m.quota : {};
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
