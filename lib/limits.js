/**
 * Process-memory admission control for scope limits.
 *
 * Limits come from policy packs (instance-wide defaults) and scope patches
 * (instance/workspace/agent/session). Each applicable scope rule keeps its own
 * token bucket (requestsPerMinute), concurrency counter
 * (maxConcurrentRequests/maxConcurrentRuns), and fixed window counters
 * (maxTargetCallsPerWindow/maxBytes over windowSeconds). Counters reset on
 * process restart; durable quotas are intentionally out of scope.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { publishEvent } from './events.js';

export const LIMIT_FIELDS = Object.freeze([
  'requestsPerMinute',
  'maxConcurrentRequests',
  'maxTargetCallsPerWindow',
  'windowSeconds',
  'maxBytes',
  'maxConcurrentRuns',
  'denyMode',
]);
export const DENY_MODES = Object.freeze(['reject', 'queue']);
export const LIMIT_DEFAULTS = Object.freeze({
  requestsPerMinute: null,
  maxConcurrentRequests: null,
  maxTargetCallsPerWindow: null,
  windowSeconds: 60,
  maxBytes: null,
  maxConcurrentRuns: null,
  denyMode: 'reject',
});
const COUNT_FIELDS = Object.freeze(['requestsPerMinute', 'maxConcurrentRequests', 'maxTargetCallsPerWindow', 'maxBytes', 'maxConcurrentRuns']);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function validateLimitField(key, value) {
  if (key === 'denyMode') {
    if (!DENY_MODES.includes(value)) throw new Error('limits.denyMode must be reject or queue');
    return value;
  }
  if (key === 'windowSeconds') {
    if (value === null) return null;
    if (!Number.isFinite(value) || value < 1) throw new Error('limits.windowSeconds must be a number >= 1 or null');
    return value;
  }
  if (value === null) return null;
  if (!Number.isInteger(value) || value < 0) throw new Error(`limits.${key} must be a non-negative integer or null`);
  return value;
}

/**
 * Validate and normalize a limits object. With fillDefaults the result has
 * every field (defaults included); otherwise only explicitly provided fields
 * are kept so scope patches can override single fields.
 */
export function normalizeLimits(input = {}, { base = null, fillDefaults = false } = {}) {
  if (input !== undefined && input !== null && !isObject(input)) throw new Error('limits must be an object');
  if (base !== undefined && base !== null && !isObject(base)) throw new Error('limits base must be an object');
  const source = isObject(input) ? input : {};
  const baseSource = isObject(base) ? base : {};
  for (const key of Object.keys(source)) {
    if (!LIMIT_FIELDS.includes(key)) throw new Error(`limits.${key} is not supported`);
  }
  for (const key of Object.keys(baseSource)) {
    if (!LIMIT_FIELDS.includes(key)) throw new Error(`limits.${key} is not supported`);
  }
  const out = {};
  if (fillDefaults) {
    for (const key of LIMIT_FIELDS) {
      const raw = Object.hasOwn(baseSource, key) && baseSource[key] !== undefined ? baseSource[key] : LIMIT_DEFAULTS[key];
      out[key] = validateLimitField(key, raw);
    }
  }
  for (const key of LIMIT_FIELDS) {
    if (Object.hasOwn(source, key) && source[key] !== undefined) out[key] = validateLimitField(key, source[key]);
  }
  return out;
}

/** True when a limits object contains at least one active count limit. */
export function hasConfiguredLimits(limits) {
  if (!isObject(limits)) return false;
  return COUNT_FIELDS.some((key) => Number.isFinite(limits[key]) && limits[key] !== null);
}

const limitStorage = new AsyncLocalStorage();

/** Bind one admitted request reservation to the current async call chain. */
export function runWithLimitContext(reservation, fn) {
  return limitStorage.run(reservation, fn);
}

/** Count one upstream target call for the active request reservation. */
export function noteUpstreamCall() {
  const reservation = limitStorage.getStore();
  if (!reservation || typeof reservation.recordTargetCall !== 'function') return null;
  return reservation.recordTargetCall();
}

export function createLimitManager({ instance = 'default', now = Date.now, logger = null, eventLimit = 200, events = null } = {}) {
  const nowMs = () => {
    const value = Number(now());
    return Number.isFinite(value) ? value : Date.now();
  };
  const states = new Map();
  const recentEvents = [];
  const maxEvents = Number.isFinite(Number(eventLimit)) && Number(eventLimit) > 0 ? Math.trunc(Number(eventLimit)) : 200;

  const stateFor = (key) => {
    let state = states.get(key);
    if (!state) {
      state = { activeRequests: 0, runs: new Set(), bucket: null, window: null, updatedAt: nowMs() };
      states.set(key, state);
    }
    return state;
  };

  const recordEvent = (event) => {
    const entry = { at: new Date(nowMs()).toISOString(), ...event };
    recentEvents.push(entry);
    if (recentEvents.length > maxEvents) recentEvents.shift();
    try { logger?.debug?.(`[wings] scope limit ${entry.field ?? 'limit'}: ${entry.scopeKey ?? ''}`); } catch { /* optional */ }
    return entry;
  };

  const emitQuota = (data, meta = {}) => {
    if (!events) return;
    publishEvent(events, 'quota.rejected', {
      instance: String(instance),
      ...data,
    }, meta);
  };

  const ensureBucket = (state, capacity) => {
    const t = nowMs();
    if (!Number.isFinite(capacity)) {
      state.bucket = null;
      return null;
    }
    if (!state.bucket || state.bucket.capacity !== capacity) {
      state.bucket = { capacity, tokens: capacity, last: t };
    }
    const bucket = state.bucket;
    if (t > bucket.last) {
      const perMs = capacity / 60000;
      bucket.tokens = Math.min(capacity, bucket.tokens + (t - bucket.last) * perMs);
      bucket.last = t;
    }
    return bucket;
  };

  const bucketRemaining = (bucket, t) => {
    if (!bucket) return 0;
    if (bucket.capacity <= 0) return 0;
    let tokens = bucket.tokens;
    if (t > bucket.last) tokens = Math.min(bucket.capacity, tokens + (t - bucket.last) * (bucket.capacity / 60000));
    return Math.max(0, Math.floor(tokens));
  };

  const bucketRetryAfter = (bucket) => {
    if (!bucket || bucket.capacity <= 0 || bucket.tokens >= 1) {
      return bucket && bucket.capacity <= 0 ? 60 : 1;
    }
    const perMs = bucket.capacity / 60000;
    return Math.max(1, Math.ceil((1 - bucket.tokens) / perMs / 1000));
  };

  const ensureWindow = (state, windowSeconds) => {
    const t = nowMs();
    const seconds = Number.isFinite(windowSeconds) && windowSeconds >= 1 ? windowSeconds : 60;
    const windowMs = seconds * 1000;
    if (!state.window || state.window.windowMs !== windowMs || t >= state.window.resetAt) {
      state.window = { windowMs, resetAt: t + windowMs, calls: 0, bytes: 0 };
    }
    return state.window;
  };

  const windowRetryAfter = (state) => {
    const window = state.window;
    if (!window) return 1;
    return Math.max(1, Math.ceil((window.resetAt - nowMs()) / 1000));
  };

  const denyMessage = (denial) => `scope limit exceeded: ${denial.field} (${denial.scopeKey}${denial.limit !== null && denial.limit !== undefined ? `=${denial.limit}` : ''})`;

  /**
   * Admit one matched request before body transformation. Checks every
   * applicable scope rule, consumes request tokens/counters, and returns a
   * reservation whose release() frees concurrency slots (streams call it when
   * the stream ends or is cancelled).
   */
  const admitRequest = ({ scopeState = null, bytes = 0, requestId = null } = {}) => {
    const scope = scopeState?.scope ?? null;
    const context = scopeState?.context ?? null;
    const rules = Array.isArray(scopeState?.limitScopes) ? scopeState.limitScopes : [];
    const byteCount = Math.max(0, Math.trunc(Number(bytes) || 0));
    const t = nowMs();
    const denials = [];
    for (const rule of rules) {
      const limits = rule.limits;
      const state = stateFor(rule.key);
      if (Number.isFinite(limits.requestsPerMinute)) {
        const bucket = ensureBucket(state, limits.requestsPerMinute);
        if (limits.requestsPerMinute <= 0 || bucket.tokens < 1) {
          denials.push({
            field: 'requestsPerMinute', scopeKey: rule.key, level: rule.level, id: rule.id,
            limit: limits.requestsPerMinute, retryAfter: bucketRetryAfter(bucket), used: limits.requestsPerMinute - bucket.tokens,
          });
        }
      }
      if (Number.isFinite(limits.maxConcurrentRequests) && (limits.maxConcurrentRequests <= 0 || state.activeRequests >= limits.maxConcurrentRequests)) {
        denials.push({
          field: 'maxConcurrentRequests', scopeKey: rule.key, level: rule.level, id: rule.id,
          limit: limits.maxConcurrentRequests, retryAfter: 1, used: state.activeRequests,
        });
      }
      if (Number.isFinite(limits.maxTargetCallsPerWindow)) {
        const window = ensureWindow(state, limits.windowSeconds);
        if (limits.maxTargetCallsPerWindow <= 0 || window.calls + 1 > limits.maxTargetCallsPerWindow) {
          denials.push({
            field: 'maxTargetCallsPerWindow', scopeKey: rule.key, level: rule.level, id: rule.id,
            limit: limits.maxTargetCallsPerWindow, retryAfter: windowRetryAfter(state), used: window.calls,
          });
        }
      }
      if (Number.isFinite(limits.maxBytes) && windowBytesExceeds(state, limits.windowSeconds, byteCount, limits.maxBytes)) {
        denials.push({
          field: 'maxBytes', scopeKey: rule.key, level: rule.level, id: rule.id,
          limit: limits.maxBytes, retryAfter: windowRetryAfter(state),
          used: state.window?.bytes ?? 0,
        });
      }
    }
    if (denials.length) {
      const retryAfter = Math.max(1, ...denials.map((item) => item.retryAfter));
      const primary = denials.reduce((best, item) => (item.retryAfter > best.retryAfter ? item : best), denials[0]);
      const denial = { ...primary, retryAfter, violations: denials, denyMode: scopeState?.limits?.denyMode ?? 'reject' };
      denial.message = denyMessage(denial);
      recordEvent({
        kind: 'request', field: denial.field, scopeKey: denial.scopeKey, limit: denial.limit,
        retryAfter, used: denial.used, scope: scope?.auditId ?? null, scopeLevel: scope?.level ?? null,
        violations: denials.map((item) => ({ field: item.field, scopeKey: item.scopeKey, limit: item.limit })),
      });
      emitQuota({
        requestId,
        scope: scope?.auditId ?? null,
        scopeLevel: scope?.level ?? null,
        context,
        phase: 'request',
        field: denial.field,
        scopeKey: denial.scopeKey,
        limit: denial.limit,
        retryAfter,
        used: denial.used,
        denyMode: denial.denyMode,
        violations: denials.map((item) => ({ field: item.field, scopeKey: item.scopeKey, limit: item.limit, retryAfter: item.retryAfter, used: item.used })),
      }, { requestId, scope: scope?.auditId ?? null, scopeLevel: scope?.level ?? null, context });
      return { ok: false, ...denial };
    }
    const concurrencyKeys = [];
    const targetRules = [];
    const byteRules = [];
    for (const rule of rules) {
      const limits = rule.limits;
      const state = stateFor(rule.key);
      if (Number.isFinite(limits.requestsPerMinute)) {
        const bucket = ensureBucket(state, limits.requestsPerMinute);
        bucket.tokens = Math.max(0, bucket.tokens - 1);
      }
      if (Number.isFinite(limits.maxConcurrentRequests)) {
        state.activeRequests += 1;
        concurrencyKeys.push(rule.key);
      }
      if (Number.isFinite(limits.maxTargetCallsPerWindow)) {
        const window = ensureWindow(state, limits.windowSeconds);
        window.calls += 1;
        targetRules.push({ key: rule.key, limit: limits.maxTargetCallsPerWindow, windowSeconds: limits.windowSeconds });
      }
      if (Number.isFinite(limits.maxBytes)) {
        const window = ensureWindow(state, limits.windowSeconds);
        window.bytes += byteCount;
        byteRules.push({ key: rule.key, limit: limits.maxBytes, windowSeconds: limits.windowSeconds });
      }
    }
    let released = false;
    let upstreamCalls = 0;
    let chargedBytes = byteCount;
    const reservation = {
      scopeKey: scope?.auditId ?? null,
      initialTargetReserved: targetRules.length > 0,
      get bytes() { return chargedBytes; },
      release() {
        if (released) return;
        released = true;
        for (const key of concurrencyKeys) {
          const state = states.get(key);
          if (state) state.activeRequests = Math.max(0, state.activeRequests - 1);
        }
      },
      chargeBytes(extra) {
        const amount = Math.max(0, Math.trunc(Number(extra) || 0));
        if (!amount) return;
        chargedBytes += amount;
        for (const rule of byteRules) {
          const state = stateFor(rule.key);
          const window = ensureWindow(state, rule.windowSeconds);
          window.bytes += amount;
          if (Number.isFinite(rule.limit) && window.bytes > rule.limit) {
            recordEvent({
              kind: 'bytes', field: 'maxBytes', scopeKey: rule.key, limit: rule.limit, used: window.bytes,
              scope: scope?.auditId ?? null, scopeLevel: scope?.level ?? null,
            });
            emitQuota({
              requestId,
              scope: scope?.auditId ?? null,
              scopeLevel: scope?.level ?? null,
              context,
              phase: 'response-bytes',
              field: 'maxBytes',
              scopeKey: rule.key,
              limit: rule.limit,
              used: window.bytes,
              windowSeconds: rule.windowSeconds,
            }, { requestId, scope: scope?.auditId ?? null, scopeLevel: scope?.level ?? null, context });
          }
        }
      },
      recordTargetCall() {
        if (upstreamCalls === 0) {
          upstreamCalls = 1;
          // The initial upstream call is covered by the admission reservation.
          if (targetRules.length) return { ok: true };
        }
        if (!targetRules.length) {
          upstreamCalls += 1;
          return { ok: true };
        }
        const windowDenials = [];
        for (const rule of targetRules) {
          const state = stateFor(rule.key);
          const window = ensureWindow(state, rule.windowSeconds);
          if (rule.limit <= 0 || window.calls + 1 > rule.limit) {
            windowDenials.push({
              field: 'maxTargetCallsPerWindow', scopeKey: rule.key, limit: rule.limit,
              retryAfter: windowRetryAfter(state), used: window.calls,
            });
          }
        }
        if (windowDenials.length) {
          const retryAfter = Math.max(1, ...windowDenials.map((item) => item.retryAfter));
          const denial = { ...windowDenials[0], retryAfter, violations: windowDenials, denyMode: scopeState?.limits?.denyMode ?? 'reject' };
          denial.message = denyMessage(denial);
          recordEvent({
            kind: 'request', phase: 'upstream-call', field: denial.field, scopeKey: denial.scopeKey,
            limit: denial.limit, retryAfter, used: denial.used, scope: scope?.auditId ?? null,
            scopeLevel: scope?.level ?? null, violations: windowDenials,
          });
          emitQuota({
            requestId,
            scope: scope?.auditId ?? null,
            scopeLevel: scope?.level ?? null,
            context,
            phase: 'upstream-call',
            field: denial.field,
            scopeKey: denial.scopeKey,
            limit: denial.limit,
            retryAfter,
            used: denial.used,
            denyMode: denial.denyMode,
            violations: windowDenials,
          }, { requestId, scope: scope?.auditId ?? null, scopeLevel: scope?.level ?? null, context });
          return { ok: false, ...denial };
        }
        for (const rule of targetRules) {
          const state = stateFor(rule.key);
          const window = ensureWindow(state, rule.windowSeconds);
          window.calls += 1;
        }
        upstreamCalls += 1;
        return { ok: true };
      },
    };
    return { ok: true, reservation, scopeKey: scope?.auditId ?? null, denyMode: scopeState?.limits?.denyMode ?? 'reject' };
  };

  function windowBytesExceeds(state, windowSeconds, extra, limit) {
    const window = ensureWindow(state, windowSeconds);
    return window.bytes + extra > limit;
  }

  /** Reserve one concurrent run slot for a job scope (maxConcurrentRuns). */
  const reserveRun = ({ scopeState = null, runId = null, record = true, requestId = null, jobId = null, phase = 'run' } = {}) => {
    const scope = scopeState?.scope ?? null;
    const context = scopeState?.context ?? null;
    const denyMode = scopeState?.limits?.denyMode ?? 'reject';
    const rules = (scopeState?.limitScopes ?? []).filter((rule) => Number.isFinite(rule.limits.maxConcurrentRuns));
    if (!rules.length) return { ok: true, reservation: null, denyMode, scopeKey: scope?.auditId ?? null };
    const token = runId ?? Symbol('run');
    const denials = [];
    for (const rule of rules) {
      const state = stateFor(rule.key);
      if (rule.limits.maxConcurrentRuns <= 0 || state.runs.size >= rule.limits.maxConcurrentRuns) {
        denials.push({
          field: 'maxConcurrentRuns', scopeKey: rule.key, level: rule.level, id: rule.id,
          limit: rule.limits.maxConcurrentRuns, retryAfter: 1, used: state.runs.size,
        });
      }
    }
    if (denials.length) {
      const retryAfter = Math.max(1, ...denials.map((item) => item.retryAfter));
      const denial = { ...denials[0], retryAfter, violations: denials, denyMode };
      denial.message = denyMessage(denial);
      if (record) {
        recordEvent({
          kind: 'run', field: denial.field, scopeKey: denial.scopeKey, limit: denial.limit,
          retryAfter, used: denial.used, scope: scope?.auditId ?? null, scopeLevel: scope?.level ?? null,
          denyMode, runId,
        });
        emitQuota({
          requestId,
          jobId: jobId ?? runId ?? null,
          runId: runId ?? null,
          scope: scope?.auditId ?? null,
          scopeLevel: scope?.level ?? null,
          context,
          phase,
          field: denial.field,
          scopeKey: denial.scopeKey,
          limit: denial.limit,
          retryAfter,
          used: denial.used,
          denyMode,
          queued: denyMode === 'queue',
          violations: denials,
        }, { requestId, jobId: jobId ?? runId ?? null, scope: scope?.auditId ?? null, scopeLevel: scope?.level ?? null, context });
      }
      return { ok: false, ...denial };
    }
    for (const rule of rules) stateFor(rule.key).runs.add(token);
    let released = false;
    const reservation = {
      kind: 'run',
      scopeKey: scope?.auditId ?? null,
      release() {
        if (released) return;
        released = true;
        for (const rule of rules) {
          const state = states.get(rule.key);
          if (state) state.runs.delete(token);
        }
      },
    };
    return { ok: true, reservation, denyMode, scopeKey: scope?.auditId ?? null };
  };

  /** Per-rule usage for a resolved scope context. */
  const usageFor = (scopeState = null) => {
    const rules = Array.isArray(scopeState?.limitScopes) ? scopeState.limitScopes : [];
    const t = nowMs();
    return rules.map((rule) => {
      const limits = rule.limits;
      const state = states.get(rule.key);
      const usage = {};
      if (Number.isFinite(limits.requestsPerMinute)) {
        usage.requests = {
          limit: limits.requestsPerMinute,
          remaining: state?.bucket ? bucketRemaining(state.bucket, t) : limits.requestsPerMinute,
          windowSeconds: 60,
        };
      }
      if (Number.isFinite(limits.maxConcurrentRequests)) {
        usage.concurrent = { limit: limits.maxConcurrentRequests, active: state?.activeRequests ?? 0 };
      }
      if (Number.isFinite(limits.maxTargetCallsPerWindow)) {
        const window = state?.window;
        const active = window && t < window.resetAt ? window : null;
        usage.targetCalls = {
          limit: limits.maxTargetCallsPerWindow,
          used: active ? active.calls : 0,
          windowSeconds: limits.windowSeconds,
          resetsAt: active ? new Date(active.resetAt).toISOString() : null,
        };
      }
      if (Number.isFinite(limits.maxBytes)) {
        const window = state?.window;
        const active = window && t < window.resetAt ? window : null;
        usage.bytes = {
          limit: limits.maxBytes,
          used: active ? active.bytes : 0,
          windowSeconds: limits.windowSeconds,
          resetsAt: active ? new Date(active.resetAt).toISOString() : null,
        };
      }
      if (Number.isFinite(limits.maxConcurrentRuns)) {
        usage.runs = { limit: limits.maxConcurrentRuns, active: state?.runs.size ?? 0 };
      }
      return {
        key: rule.key,
        level: rule.level,
        id: rule.id,
        matchedId: rule.matchedId ?? null,
        pattern: rule.pattern === true,
        limits,
        usage,
      };
    });
  };

  /** Raw counters for every scope key seen by this manager. */
  const usageAll = () => {
    const t = nowMs();
    const rows = [];
    for (const [key, state] of states) {
      if (!state.bucket && !state.window && state.activeRequests === 0 && state.runs.size === 0) continue;
      const row = { key, activeRequests: state.activeRequests, runs: state.runs.size };
      if (state.bucket) {
        row.requests = {
          limit: state.bucket.capacity,
          remaining: bucketRemaining(state.bucket, t),
          windowSeconds: 60,
        };
      }
      if (state.window) {
        const active = t < state.window.resetAt ? state.window : null;
        row.window = {
          windowSeconds: state.window.windowMs / 1000,
          calls: active ? active.calls : 0,
          bytes: active ? active.bytes : 0,
          resetsAt: active ? new Date(active.resetAt).toISOString() : null,
        };
      }
      rows.push(row);
    }
    rows.sort((a, b) => a.key.localeCompare(b.key));
    return rows;
  };

  const recent = (limit = 50) => {
    const count = Math.max(0, Math.min(maxEvents, Math.trunc(Number(limit) || 50)));
    return recentEvents.slice(-count).reverse().map((event) => ({ ...event }));
  };

  const reset = () => {
    states.clear();
    recentEvents.length = 0;
  };

  return {
    instance: String(instance),
    admitRequest,
    reserveRun,
    usageFor,
    usageAll,
    recent,
    reset,
    get size() { return states.size; },
  };
}
