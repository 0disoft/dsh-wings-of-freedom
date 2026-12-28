/**
 * Admission control for scope limits.
 *
 * Limits come from policy packs (instance-wide defaults) and scope patches
 * (instance/workspace/agent/session). Each applicable scope rule keeps its own
 * token bucket (requestsPerMinute), concurrency reservations
 * (maxConcurrentRequests/maxConcurrentRuns), and fixed window counters
 * (maxTargetCallsPerWindow/maxBytes over windowSeconds).
 *
 * Without a root the manager is process-memory only (the 1.5 behavior). With
 * a root, state is persisted to
 * <root>/store/v2/state/limits/<safeInstance>.json (schema wings-limits/v2)
 * and every operation reads and writes it under the Store v2 state lock, so
 * counters and reservations are shared across managers/processes and survive
 * restart. Dead-pid and expired reservations are pruned on access.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { publishEvent } from './events.js';
import {
  ensureStateManifestSync,
  pidAlive,
  readStateJsonSync,
  sha256,
  statePath as stateFilePath,
  withStateLockSync,
  writeStateJsonSync,
} from './state/core.js';

export const LIMIT_FIELDS = Object.freeze([
  'requestsPerMinute',
  'maxConcurrentRequests',
  'maxTargetCallsPerWindow',
  'windowSeconds',
  'maxBytes',
  'maxConcurrentRuns',
  'maxCostUsdPerWindow',
  'budgetStatus',
  'denyMode',
]);
export const DENY_MODES = Object.freeze(['reject', 'queue']);
export const BUDGET_STATUSES = Object.freeze([402, 429]);
export const LIMIT_DEFAULTS = Object.freeze({
  requestsPerMinute: null,
  maxConcurrentRequests: null,
  maxTargetCallsPerWindow: null,
  windowSeconds: 60,
  maxBytes: null,
  maxConcurrentRuns: null,
  denyMode: 'reject',
});
export const LIMITS_SCHEMA = 'wings-limits/v2';
export const LIMITS_STATE_VERSION = 2;
export const LIMITS_STATE_SCHEMA = LIMITS_SCHEMA;
export const REQUEST_RESERVATION_TTL_MS = 5 * 60 * 1000;
export const RUN_RESERVATION_TTL_MS = 24 * 60 * 60 * 1000;
const LOCAL_HOST = os.hostname();
const COUNT_FIELDS = Object.freeze(['requestsPerMinute', 'maxConcurrentRequests', 'maxTargetCallsPerWindow', 'maxBytes', 'maxConcurrentRuns', 'maxCostUsdPerWindow']);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const round = (value, digits = 9) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
};

function validateLimitField(key, value) {
  if (key === 'denyMode') {
    if (!DENY_MODES.includes(value)) throw new Error('limits.denyMode must be reject or queue');
    return value;
  }
  if (key === 'budgetStatus') {
    if (value === null) return null;
    if (!BUDGET_STATUSES.includes(value)) throw new Error('limits.budgetStatus must be 402 or 429');
    return value;
  }
  if (key === 'maxCostUsdPerWindow') {
    if (value === null) return null;
    if (!Number.isFinite(value) || value < 0) throw new Error('limits.maxCostUsdPerWindow must be a number >= 0 or null');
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
      const hasBase = Object.hasOwn(baseSource, key) && baseSource[key] !== undefined;
      const hasSource = Object.hasOwn(source, key) && source[key] !== undefined;
      const hasDefault = Object.hasOwn(LIMIT_DEFAULTS, key);
      if (!hasBase && !hasSource && !hasDefault) continue;
      const raw = hasBase ? baseSource[key] : (hasSource ? source[key] : LIMIT_DEFAULTS[key]);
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

function safeInstanceName(value) {
  const raw = String(value ?? 'default');
  let safe = raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
  if (!safe || safe === '.' || safe === '..') safe = `instance-${sha256(raw).slice(0, 12)}`;
  else if (safe !== raw) safe = `${safe}-${sha256(raw).slice(0, 12)}`;
  return safe;
}

function resolveTtl(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (value === Infinity) return Infinity;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function toMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function normalizePid(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function normalizeBucket(raw) {
  if (!isObject(raw)) return null;
  const capacity = Number(raw.capacity);
  const tokens = Number(raw.tokens);
  const last = toMs(raw.last);
  if (!Number.isFinite(capacity) || !Number.isFinite(tokens) || last === null) return null;
  return { capacity, tokens, last };
}

function normalizeWindow(raw) {
  if (!isObject(raw)) return null;
  const windowMs = Number(raw.windowMs);
  const resetAt = toMs(raw.resetAt);
  const calls = Number(raw.calls);
  const bytes = Number(raw.bytes);
  if (!Number.isFinite(windowMs) || resetAt === null || !Number.isFinite(calls) || !Number.isFinite(bytes)) return null;
  const costUsd = raw.costUsd === undefined || raw.costUsd === null ? 0 : Number(raw.costUsd);
  return { windowMs, resetAt, calls, bytes, costUsd: Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : 0 };
}

function normalizeRequestReservations(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (!isObject(entry) || entry.id === null || entry.id === undefined) continue;
    out.push({
      id: String(entry.id),
      pid: normalizePid(entry.pid),
      at: toMs(entry.at),
      host: typeof entry.host === 'string' && entry.host ? entry.host : null,
    });
  }
  return out;
}

function normalizeRunReservations(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (typeof entry === 'string' && entry) {
      out.push({ token: entry, id: entry, pid: null, at: null });
      continue;
    }
    if (!isObject(entry)) continue;
    const token = entry.token !== null && entry.token !== undefined
      ? String(entry.token)
      : (entry.id !== null && entry.id !== undefined ? String(entry.id) : null);
    if (!token) continue;
    out.push({
      token,
      id: entry.id !== null && entry.id !== undefined ? String(entry.id) : null,
      pid: normalizePid(entry.pid),
      at: toMs(entry.at),
      host: typeof entry.host === 'string' && entry.host ? entry.host : null,
    });
  }
  return out;
}

export function createLimitManager({
  instance = 'default',
  now = Date.now,
  logger = null,
  eventLimit = 200,
  events = null,
  root = null,
  durable = true,
  reservationTtlMs = null,
  requestReservationTtlMs = null,
  runReservationTtlMs = null,
} = {}) {
  const instanceId = String(instance);
  const nowMs = () => {
    const value = Number(now());
    return Number.isFinite(value) ? value : Date.now();
  };
  const states = new Map();
  const recentEvents = [];
  const maxEvents = Number.isFinite(Number(eventLimit)) && Number(eventLimit) > 0 ? Math.trunc(Number(eventLimit)) : 200;
  const durableEnabled = Boolean(root) && durable !== false;
  if (durableEnabled) { try { ensureStateManifestSync(root); } catch { /* state init is best effort */ } }
  const requestTtlMs = resolveTtl(requestReservationTtlMs ?? reservationTtlMs, REQUEST_RESERVATION_TTL_MS);
  const runTtlMs = resolveTtl(runReservationTtlMs ?? reservationTtlMs, RUN_RESERVATION_TTL_MS);
  const safeInstance = safeInstanceName(instanceId);
  const stateRel = durableEnabled ? `limits/${safeInstance}.json` : null;
  const stateFile = durableEnabled ? stateFilePath(root, stateRel) : null;
  const lockName = `limits-${safeInstance}`;
  let reservationSeq = 0;

  const newReservationId = (prefix) => `${prefix}-${process.pid}-${Date.now().toString(36)}-${++reservationSeq}-${randomBytes(3).toString('hex')}`;

  const emptyStateRecord = () => ({
    bucket: null,
    window: null,
    activeRequests: [],
    runs: [],
    updatedAt: nowMs(),
  });

  const hasStateContent = (state) => Boolean(state && (
    state.bucket
    || state.window
    || (Array.isArray(state.activeRequests) && state.activeRequests.length > 0)
    || (Array.isArray(state.runs) && state.runs.length > 0)
  ));

  const freshDoc = () => ({
    schema: LIMITS_SCHEMA,
    version: LIMITS_STATE_VERSION,
    instance: instanceId,
    updatedAt: new Date(nowMs()).toISOString(),
    states: new Map(),
    recent: [],
  });

  const parseDoc = (raw) => {
    const doc = freshDoc();
    if (!isObject(raw)) return doc;
    if (isObject(raw.states)) {
      for (const [key, rawState] of Object.entries(raw.states)) {
        if (!isObject(rawState)) continue;
        doc.states.set(String(key), {
          bucket: normalizeBucket(rawState.bucket),
          window: normalizeWindow(rawState.window),
          activeRequests: normalizeRequestReservations(rawState.activeRequests),
          runs: normalizeRunReservations(rawState.runs),
          updatedAt: toMs(rawState.updatedAt) ?? nowMs(),
        });
      }
    }
    if (Array.isArray(raw.recent)) {
      doc.recent = raw.recent.filter(isObject).slice(-maxEvents).map((entry) => ({ ...entry }));
    }
    if (typeof raw.updatedAt === 'string') doc.updatedAt = raw.updatedAt;
    return doc;
  };

  const loadDoc = () => parseDoc(readStateJsonSync(root, stateRel, null));

  const serializeDoc = (doc) => {
    const statesOut = {};
    for (const [key, state] of doc.states) {
      if (!hasStateContent(state)) continue;
      statesOut[key] = {
        bucket: state.bucket
          ? { capacity: state.bucket.capacity, tokens: state.bucket.tokens, last: state.bucket.last }
          : null,
        window: state.window
          ? { windowMs: state.window.windowMs, resetAt: state.window.resetAt, calls: state.window.calls, bytes: state.window.bytes, costUsd: state.window.costUsd ?? 0 }
          : null,
        activeRequests: state.activeRequests.map((entry) => ({ id: entry.id, pid: entry.pid, at: entry.at, ...(entry.host ? { host: entry.host } : {}) })),
        runs: state.runs.map((entry) => ({ token: entry.token, id: entry.id, pid: entry.pid, at: entry.at, ...(entry.host ? { host: entry.host } : {}) })),
        updatedAt: Number.isFinite(Number(state.updatedAt)) ? Number(state.updatedAt) : nowMs(),
      };
    }
    return {
      schema: LIMITS_SCHEMA,
      version: LIMITS_STATE_VERSION,
      instance: instanceId,
      updatedAt: doc.updatedAt ?? new Date(nowMs()).toISOString(),
      states: statesOut,
      recent: doc.recent.slice(-maxEvents),
    };
  };

  const syncCache = (doc) => {
    states.clear();
    for (const [key, state] of doc.states) states.set(key, state);
  };

  const stateInfo = () => (durableEnabled
    ? { durable: true, schema: LIMITS_SCHEMA, version: LIMITS_STATE_VERSION, path: stateFile }
    : { durable: false, schema: null, version: null, path: null });

  const logRecordedEvent = (entry) => {
    try { logger?.debug?.(`[wings] scope limit ${entry.field ?? 'limit'}: ${entry.scopeKey ?? ''}`); } catch { /* optional */ }
  };

  const createContext = ({ stateMap, recent, emits }) => {
    const ctx = {
      states: stateMap,
      recent,
      changed: false,
      stateFor(key) {
        let state = stateMap.get(key);
        if (!state) {
          state = emptyStateRecord();
          stateMap.set(key, state);
        }
        return state;
      },
      recordEvent(event) {
        const entry = { at: new Date(nowMs()).toISOString(), ...event };
        recent.push(entry);
        if (recent.length > maxEvents) recent.splice(0, recent.length - maxEvents);
        logRecordedEvent(entry);
        ctx.changed = true;
        return entry;
      },
      emitQuota(data, meta = {}) {
        if (!events) return;
        emits.push({ data, meta });
      },
    };
    return ctx;
  };

  const flushEmits = (emits) => {
    for (const item of emits) {
      publishEvent(events, 'quota.rejected', { instance: instanceId, ...item.data }, item.meta);
    }
  };

  const pruneState = (ctx, state, t) => {
    const activeRequests = state.activeRequests.filter((entry) => {
      if (!entry.id) return false;
      const localOwner = !entry.host || entry.host === LOCAL_HOST;
      if (localOwner && entry.pid !== null && !pidAlive(entry.pid)) return false;
      if (entry.at !== null && t - entry.at > requestTtlMs) return false;
      return true;
    });
    if (activeRequests.length !== state.activeRequests.length) {
      state.activeRequests = activeRequests;
      ctx.changed = true;
    }
    const runs = state.runs.filter((entry) => {
      if (!entry.token) return false;
      const localOwner = !entry.host || entry.host === LOCAL_HOST;
      if (localOwner && entry.pid !== null && !pidAlive(entry.pid)) return false;
      if (entry.at !== null && t - entry.at > runTtlMs) return false;
      return true;
    });
    if (runs.length !== state.runs.length) {
      state.runs = runs;
      ctx.changed = true;
    }
  };

  const pruneDoc = (ctx, doc, t) => {
    for (const key of [...doc.states.keys()]) {
      const state = doc.states.get(key);
      if (!state) continue;
      pruneState(ctx, state, t);
      if (!hasStateContent(state)) doc.states.delete(key);
    }
  };

  const runOperation = (fn) => {
    const emits = [];
    if (!durableEnabled) {
      const ctx = createContext({ stateMap: states, recent: recentEvents, emits });
      pruneDoc(ctx, { states }, nowMs());
      const result = fn(ctx, null);
      flushEmits(emits);
      return result;
    }
    let result;
    withStateLockSync(root, lockName, () => {
      const doc = loadDoc();
      const ctx = createContext({ stateMap: doc.states, recent: doc.recent, emits });
      pruneDoc(ctx, doc, nowMs());
      result = fn(ctx, doc);
      if (ctx.changed) {
        doc.updatedAt = new Date(nowMs()).toISOString();
        writeStateJsonSync(root, stateRel, serializeDoc(doc));
      }
      syncCache(doc);
    });
    flushEmits(emits);
    return result;
  };

  if (durableEnabled) {
    withStateLockSync(root, lockName, () => {
      const raw = readStateJsonSync(root, stateRel, null);
      const doc = parseDoc(raw);
      const ctx = createContext({ stateMap: doc.states, recent: doc.recent, emits: [] });
      pruneDoc(ctx, doc, nowMs());
      const missingSchema = !isObject(raw) || raw.schema !== LIMITS_SCHEMA || raw.version !== LIMITS_STATE_VERSION || !isObject(raw.states) || !Array.isArray(raw.recent);
      if (missingSchema || ctx.changed) writeStateJsonSync(root, stateRel, serializeDoc(doc));
      syncCache(doc);
    });
  }

  const ensureBucket = (ctx, state, capacity, t) => {
    if (!Number.isFinite(capacity)) {
      if (state.bucket !== null) {
        state.bucket = null;
        ctx.changed = true;
      }
      return null;
    }
    if (!state.bucket || state.bucket.capacity !== capacity) {
      state.bucket = { capacity, tokens: capacity, last: t };
      ctx.changed = true;
    }
    const bucket = state.bucket;
    if (t > bucket.last) {
      const perMs = capacity / 60000;
      bucket.tokens = Math.min(capacity, bucket.tokens + (t - bucket.last) * perMs);
      bucket.last = t;
      ctx.changed = true;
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

  const ensureWindow = (ctx, state, windowSeconds, t) => {
    const seconds = Number.isFinite(windowSeconds) && windowSeconds >= 1 ? windowSeconds : 60;
    const windowMs = seconds * 1000;
    if (!state.window || state.window.windowMs !== windowMs || t >= state.window.resetAt) {
      state.window = { windowMs, resetAt: t + windowMs, calls: 0, bytes: 0, costUsd: 0 };
      ctx.changed = true;
    }
    if (!Number.isFinite(Number(state.window.costUsd))) state.window.costUsd = 0;
    return state.window;
  };

  const windowRetryAfter = (state, t) => {
    const window = state.window;
    if (!window) return 1;
    return Math.max(1, Math.ceil((window.resetAt - t) / 1000));
  };

  const denyMessage = (denial) => `scope limit exceeded: ${denial.field} (${denial.scopeKey}${denial.limit !== null && denial.limit !== undefined ? `=${denial.limit}` : ''})`;

  const windowBytesExceeds = (ctx, state, windowSeconds, extra, limit, t) => {
    const window = ensureWindow(ctx, state, windowSeconds, t);
    return window.bytes + extra > limit;
  };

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
    if (!rules.length) {
      let chargedBytes = byteCount;
      const reservation = {
        id: null,
        scopeKey: scope?.auditId ?? null,
        initialTargetReserved: false,
        get bytes() { return chargedBytes; },
        release() {},
        chargeBytes(extra) {
          const amount = Math.max(0, Math.trunc(Number(extra) || 0));
          chargedBytes += amount;
        },
        chargeCost() { return { ok: true, exceeded: false, violations: [] }; },
        recordTargetCall() { return { ok: true }; },
      };
      return { ok: true, reservation, scopeKey: scope?.auditId ?? null, denyMode: scopeState?.limits?.denyMode ?? 'reject' };
    }
    return runOperation((ctx) => {
      const t = nowMs();
      const denials = [];
      for (const rule of rules) {
        const limits = rule.limits;
        const state = ctx.stateFor(rule.key);
        if (Number.isFinite(limits.requestsPerMinute)) {
          const bucket = ensureBucket(ctx, state, limits.requestsPerMinute, t);
          if (limits.requestsPerMinute <= 0 || bucket.tokens < 1) {
            denials.push({
              field: 'requestsPerMinute', scopeKey: rule.key, level: rule.level, id: rule.id,
              limit: limits.requestsPerMinute, retryAfter: bucketRetryAfter(bucket), used: limits.requestsPerMinute - bucket.tokens,
            });
          }
        }
        if (Number.isFinite(limits.maxConcurrentRequests) && (limits.maxConcurrentRequests <= 0 || state.activeRequests.length >= limits.maxConcurrentRequests)) {
          denials.push({
            field: 'maxConcurrentRequests', scopeKey: rule.key, level: rule.level, id: rule.id,
            limit: limits.maxConcurrentRequests, retryAfter: 1, used: state.activeRequests.length,
          });
        }
        if (Number.isFinite(limits.maxTargetCallsPerWindow)) {
          const window = ensureWindow(ctx, state, limits.windowSeconds, t);
          if (limits.maxTargetCallsPerWindow <= 0 || window.calls + 1 > limits.maxTargetCallsPerWindow) {
            denials.push({
              field: 'maxTargetCallsPerWindow', scopeKey: rule.key, level: rule.level, id: rule.id,
              limit: limits.maxTargetCallsPerWindow, retryAfter: windowRetryAfter(state, t), used: window.calls,
            });
          }
        }
        if (Number.isFinite(limits.maxBytes) && windowBytesExceeds(ctx, state, limits.windowSeconds, byteCount, limits.maxBytes, t)) {
          denials.push({
            field: 'maxBytes', scopeKey: rule.key, level: rule.level, id: rule.id,
            limit: limits.maxBytes, retryAfter: windowRetryAfter(state, t),
            used: state.window?.bytes ?? 0,
          });
        }
        if (Number.isFinite(limits.maxCostUsdPerWindow)) {
          const window = ensureWindow(ctx, state, limits.windowSeconds, t);
          if (limits.maxCostUsdPerWindow <= 0 || window.costUsd >= limits.maxCostUsdPerWindow) {
            denials.push({
              field: 'maxCostUsdPerWindow', scopeKey: rule.key, level: rule.level, id: rule.id,
              limit: limits.maxCostUsdPerWindow, retryAfter: windowRetryAfter(state, t),
              used: round(window.costUsd), budgetStatus: limits.budgetStatus === 429 ? 429 : 402,
            });
          }
        }
      }
      if (denials.length) {
        const retryAfter = Math.max(1, ...denials.map((item) => item.retryAfter));
        const primary = denials.reduce((best, item) => (item.retryAfter > best.retryAfter ? item : best), denials[0]);
        const budgetDenied = primary.field === 'maxCostUsdPerWindow';
        const status = budgetDenied ? (primary.budgetStatus === 429 ? 429 : 402) : 429;
        const code = status === 402 ? 'BUDGET_EXCEEDED' : 'SCOPE_LIMIT';
        const denial = { ...primary, retryAfter, violations: denials, denyMode: scopeState?.limits?.denyMode ?? 'reject', status, code };
        denial.message = denyMessage(denial);
        ctx.recordEvent({
          kind: 'request', field: denial.field, scopeKey: denial.scopeKey, limit: denial.limit,
          retryAfter, used: denial.used, scope: scope?.auditId ?? null, scopeLevel: scope?.level ?? null,
          violations: denials.map((item) => ({ field: item.field, scopeKey: item.scopeKey, limit: item.limit })),
        });
        ctx.emitQuota({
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
      const reservationId = newReservationId('req');
      const concurrencyKeys = [];
      const targetRules = [];
      const byteRules = [];
      const costRules = [];
      for (const rule of rules) {
        const limits = rule.limits;
        const state = ctx.stateFor(rule.key);
        if (Number.isFinite(limits.requestsPerMinute)) {
          const bucket = ensureBucket(ctx, state, limits.requestsPerMinute, t);
          bucket.tokens = Math.max(0, bucket.tokens - 1);
          ctx.changed = true;
        }
        if (Number.isFinite(limits.maxConcurrentRequests)) {
          state.activeRequests.push({ id: reservationId, pid: process.pid, at: t, host: LOCAL_HOST });
          concurrencyKeys.push(rule.key);
          ctx.changed = true;
        }
        if (Number.isFinite(limits.maxTargetCallsPerWindow)) {
          const window = ensureWindow(ctx, state, limits.windowSeconds, t);
          window.calls += 1;
          ctx.changed = true;
          targetRules.push({ key: rule.key, limit: limits.maxTargetCallsPerWindow, windowSeconds: limits.windowSeconds });
        }
        if (Number.isFinite(limits.maxBytes)) {
          const window = ensureWindow(ctx, state, limits.windowSeconds, t);
          window.bytes += byteCount;
          ctx.changed = true;
          byteRules.push({ key: rule.key, limit: limits.maxBytes, windowSeconds: limits.windowSeconds });
        }
        if (Number.isFinite(limits.maxCostUsdPerWindow)) {
          ensureWindow(ctx, state, limits.windowSeconds, t);
          costRules.push({ key: rule.key, id: rule.id, level: rule.level, limit: limits.maxCostUsdPerWindow, windowSeconds: limits.windowSeconds, budgetStatus: limits.budgetStatus === 429 ? 429 : 402 });
        }
      }
      let released = false;
      let upstreamCalls = 0;
      let chargedBytes = byteCount;
      const reservation = {
        id: reservationId,
        scopeKey: scope?.auditId ?? null,
        initialTargetReserved: targetRules.length > 0,
        get bytes() { return chargedBytes; },
        release() {
          if (released) return;
          released = true;
          if (!concurrencyKeys.length) return;
          runOperation((innerCtx) => {
            for (const key of concurrencyKeys) {
              const state = innerCtx.states.get(key);
              if (!state) continue;
              const before = state.activeRequests.length;
              state.activeRequests = state.activeRequests.filter((entry) => entry.id !== reservationId);
              if (state.activeRequests.length !== before) innerCtx.changed = true;
              if (!hasStateContent(state)) innerCtx.states.delete(key);
            }
          });
        },
        chargeBytes(extra) {
          const amount = Math.max(0, Math.trunc(Number(extra) || 0));
          if (!amount) return;
          chargedBytes += amount;
          if (!byteRules.length) return;
          runOperation((innerCtx) => {
            const t = nowMs();
            for (const rule of byteRules) {
              const state = innerCtx.stateFor(rule.key);
              const window = ensureWindow(innerCtx, state, rule.windowSeconds, t);
              window.bytes += amount;
              innerCtx.changed = true;
              if (Number.isFinite(rule.limit) && window.bytes > rule.limit) {
                innerCtx.recordEvent({
                  kind: 'bytes', field: 'maxBytes', scopeKey: rule.key, limit: rule.limit, used: window.bytes,
                  scope: scope?.auditId ?? null, scopeLevel: scope?.level ?? null,
                });
                innerCtx.emitQuota({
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
          });
        },
        chargeCost(amount) {
          const usd = Number(amount);
          if (!costRules.length || !Number.isFinite(usd) || usd <= 0) return { ok: true, exceeded: false, violations: [] };
          return runOperation((innerCtx) => {
            const t = nowMs();
            const violations = [];
            for (const rule of costRules) {
              const state = innerCtx.stateFor(rule.key);
              const window = ensureWindow(innerCtx, state, rule.windowSeconds, t);
              window.costUsd = round((window.costUsd ?? 0) + usd);
              innerCtx.changed = true;
              if (window.costUsd > rule.limit) {
                const violation = {
                  field: 'maxCostUsdPerWindow',
                  scopeKey: rule.key,
                  level: rule.level,
                  id: rule.id,
                  limit: rule.limit,
                  used: round(window.costUsd),
                  windowSeconds: rule.windowSeconds,
                  budgetStatus: rule.budgetStatus,
                  retryAfter: windowRetryAfter(state, t),
                };
                violations.push(violation);
                innerCtx.recordEvent({
                  kind: 'cost', field: 'maxCostUsdPerWindow', scopeKey: rule.key, limit: rule.limit, used: round(window.costUsd),
                  scope: scope?.auditId ?? null, scopeLevel: scope?.level ?? null,
                });
              }
            }
            return { ok: violations.length === 0, exceeded: violations.length > 0, violations, status: violations[0]?.budgetStatus ?? null };
          });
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
          return runOperation((innerCtx) => {
            const t = nowMs();
            const windowDenials = [];
            for (const rule of targetRules) {
              const state = innerCtx.stateFor(rule.key);
              const window = ensureWindow(innerCtx, state, rule.windowSeconds, t);
              if (rule.limit <= 0 || window.calls + 1 > rule.limit) {
                windowDenials.push({
                  field: 'maxTargetCallsPerWindow', scopeKey: rule.key, limit: rule.limit,
                  retryAfter: windowRetryAfter(state, t), used: window.calls,
                });
              }
            }
            if (windowDenials.length) {
              const retryAfter = Math.max(1, ...windowDenials.map((item) => item.retryAfter));
              const denial = { ...windowDenials[0], retryAfter, violations: windowDenials, denyMode: scopeState?.limits?.denyMode ?? 'reject' };
              denial.message = denyMessage(denial);
              innerCtx.recordEvent({
                kind: 'request', phase: 'upstream-call', field: denial.field, scopeKey: denial.scopeKey,
                limit: denial.limit, retryAfter, used: denial.used, scope: scope?.auditId ?? null,
                scopeLevel: scope?.level ?? null, violations: windowDenials,
              });
              innerCtx.emitQuota({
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
              const state = innerCtx.stateFor(rule.key);
              const window = ensureWindow(innerCtx, state, rule.windowSeconds, t);
              window.calls += 1;
              innerCtx.changed = true;
            }
            upstreamCalls += 1;
            return { ok: true };
          });
        },
      };
      return { ok: true, reservation, scopeKey: scope?.auditId ?? null, denyMode: scopeState?.limits?.denyMode ?? 'reject' };
    });
  };

  /** Reserve one concurrent run slot for a job scope (maxConcurrentRuns). */
  const reserveRun = ({ scopeState = null, runId = null, record = true, requestId = null, jobId = null, phase = 'run' } = {}) => {
    const scope = scopeState?.scope ?? null;
    const context = scopeState?.context ?? null;
    const denyMode = scopeState?.limits?.denyMode ?? 'reject';
    const rules = (scopeState?.limitScopes ?? []).filter((rule) => Number.isFinite(rule.limits.maxConcurrentRuns));
    if (!rules.length) return { ok: true, reservation: null, denyMode, scopeKey: scope?.auditId ?? null };
    const token = runId !== null && runId !== undefined ? String(runId) : newReservationId('run');
    const runIdValue = runId !== null && runId !== undefined ? String(runId) : null;
    return runOperation((ctx) => {
      const t = nowMs();
      const denials = [];
      for (const rule of rules) {
        const state = ctx.stateFor(rule.key);
        const alreadyHeld = state.runs.some((entry) => entry.token === token);
        if (rule.limits.maxConcurrentRuns <= 0 || (!alreadyHeld && state.runs.length >= rule.limits.maxConcurrentRuns)) {
          denials.push({
            field: 'maxConcurrentRuns', scopeKey: rule.key, level: rule.level, id: rule.id,
            limit: rule.limits.maxConcurrentRuns, retryAfter: 1, used: state.runs.length,
          });
        }
      }
      if (denials.length) {
        const retryAfter = Math.max(1, ...denials.map((item) => item.retryAfter));
        const denial = { ...denials[0], retryAfter, violations: denials, denyMode };
        denial.message = denyMessage(denial);
        if (record) {
          ctx.recordEvent({
            kind: 'run', field: denial.field, scopeKey: denial.scopeKey, limit: denial.limit,
            retryAfter, used: denial.used, scope: scope?.auditId ?? null, scopeLevel: scope?.level ?? null,
            denyMode, runId,
          });
          ctx.emitQuota({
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
      for (const rule of rules) {
        const state = ctx.stateFor(rule.key);
        const existing = state.runs.find((entry) => entry.token === token);
        if (existing) {
          if (existing.pid !== process.pid || existing.at !== t || existing.host !== LOCAL_HOST) {
            existing.pid = process.pid;
            existing.at = t;
            existing.host = LOCAL_HOST;
            ctx.changed = true;
          }
        } else {
          state.runs.push({ token, id: runIdValue, pid: process.pid, at: t, host: LOCAL_HOST });
          ctx.changed = true;
        }
      }
      let released = false;
      const reservation = {
        kind: 'run',
        token,
        id: runIdValue ?? token,
        scopeKey: scope?.auditId ?? null,
        release() {
          if (released) return;
          released = true;
          runOperation((innerCtx) => {
            for (const rule of rules) {
              const state = innerCtx.states.get(rule.key);
              if (!state) continue;
              const before = state.runs.length;
              state.runs = state.runs.filter((entry) => entry.token !== token);
              if (state.runs.length !== before) innerCtx.changed = true;
              if (!hasStateContent(state)) innerCtx.states.delete(rule.key);
            }
          });
        },
      };
      return { ok: true, reservation, denyMode, scopeKey: scope?.auditId ?? null };
    });
  };

  const usageForState = (ctx, scopeState, t) => {
    const rules = Array.isArray(scopeState?.limitScopes) ? scopeState.limitScopes : [];
    return rules.map((rule) => {
      const limits = rule.limits;
      const state = ctx.states.get(rule.key);
      const usage = {};
      if (Number.isFinite(limits.requestsPerMinute)) {
        usage.requests = {
          limit: limits.requestsPerMinute,
          remaining: state?.bucket ? bucketRemaining(state.bucket, t) : limits.requestsPerMinute,
          windowSeconds: 60,
        };
      }
      if (Number.isFinite(limits.maxConcurrentRequests)) {
        usage.concurrent = { limit: limits.maxConcurrentRequests, active: state?.activeRequests.length ?? 0 };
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
      if (Number.isFinite(limits.maxCostUsdPerWindow)) {
        const window = state?.window;
        const active = window && t < window.resetAt ? window : null;
        const used = active ? round(active.costUsd ?? 0) : 0;
        usage.cost = {
          limit: limits.maxCostUsdPerWindow,
          used,
          remaining: round(Math.max(0, limits.maxCostUsdPerWindow - used)),
          windowSeconds: limits.windowSeconds,
          resetsAt: active ? new Date(active.resetAt).toISOString() : null,
          budgetStatus: limits.budgetStatus === 429 ? 429 : 402,
        };
      }
      if (Number.isFinite(limits.maxConcurrentRuns)) {
        usage.runs = { limit: limits.maxConcurrentRuns, active: state?.runs.length ?? 0 };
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

  /** Per-rule usage for a resolved scope context. */
  const usageFor = (scopeState = null) => runOperation((ctx) => usageForState(ctx, scopeState, nowMs()));

  const trackedRows = (ctx, t) => {
    const rows = [];
    for (const [key, state] of ctx.states) {
      if (!state.bucket && !state.window && state.activeRequests.length === 0 && state.runs.length === 0) continue;
      const row = { key, activeRequests: state.activeRequests.length, runs: state.runs.length };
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
          costUsd: active ? round(active.costUsd ?? 0) : 0,
          resetsAt: active ? new Date(active.resetAt).toISOString() : null,
        };
      }
      rows.push(row);
    }
    rows.sort((a, b) => a.key.localeCompare(b.key));
    return rows;
  };

  /** Raw counters for every scope key seen by this manager. */
  const usageAll = () => runOperation((ctx) => trackedRows(ctx, nowMs()));

  const recentRows = (ctx, count) => ctx.recent.slice(-count).reverse().map((event) => ({ ...event }));

  const recent = (limit = 50) => {
    const parsed = limit === null || limit === '' ? 50 : Number(limit);
    const count = Math.max(0, Math.min(maxEvents, Number.isNaN(parsed) ? 50 : Math.trunc(parsed)));
    if (count === 0) return [];
    return runOperation((ctx) => recentRows(ctx, count));
  };

  /** Batch every usage view read under one durable state lock. */
  const usageView = ({ scopeStates = [], recent: recentLimit = 20 } = {}) => {
    const states = Array.isArray(scopeStates) ? scopeStates : [];
    const parsed = recentLimit === null || recentLimit === '' ? 50 : Number(recentLimit);
    const count = Math.max(0, Math.min(maxEvents, Number.isNaN(parsed) ? 50 : Math.trunc(parsed)));
    return runOperation((ctx) => {
      const t = nowMs();
      return {
        scopes: states.map((scopeState) => usageForState(ctx, scopeState, t)),
        tracked: trackedRows(ctx, t),
        recent: count ? recentRows(ctx, count) : [],
      };
    });
  };

  const reset = () => runOperation((ctx) => {
    ctx.states.clear();
    ctx.recent.length = 0;
    ctx.changed = true;
  });

  const refresh = () => runOperation((ctx, doc) => ({
    ...stateInfo(),
    instance: instanceId,
    keys: ctx.states.size,
    recent: ctx.recent.length,
    updatedAt: doc?.updatedAt ?? null,
  }));

  return {
    instance: instanceId,
    durable: durableEnabled,
    statePath: stateFile,
    stateSchema: durableEnabled ? LIMITS_SCHEMA : null,
    stateInfo,
    refresh,
    admitRequest,
    reserveRun,
    usageFor,
    usageAll,
    usageView,
    recent,
    reset,
    get size() {
      if (!durableEnabled) return states.size;
      try { return loadDoc().states.size; } catch { return states.size; }
    },
  };
}
