/**
 * Native streaming pipeline: bounded draft-buffer retry, pass-through
 * observation, cancellation propagation, and shared stream config.
 */
import { Transform } from 'node:stream';
import { answerTextOf, isRefusalPayload } from './answer.js';
import { scanRefusal } from './refusal-scan.js';
import { createSseParser, createStreamCollector } from './stream.js';

export const STREAM_RETRY_MODES = Object.freeze({
  passThrough: 'pass-through',
  draftBuffer: 'draft-buffer',
});

export const STREAM_DEFAULTS = Object.freeze({
  retryMode: 'pass-through',
  maxDraftBytes: 64 * 1024,
  firstTokenTimeoutMs: 2000,
  confirmChars: 48,
  maxTextChars: 65536,
  maxReadAheadBytes: 256 * 1024,
  maxObserveBytes: 4 * 1024 * 1024,
  observeTimeoutMs: 120_000,
});

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const numberOr = (values, fallback, min = 0) => {
  for (const value of values) {
    if (value === undefined || value === null || value === '') continue;
    const n = Number(value);
    if (Number.isFinite(n) && n >= min) return n;
  }
  return fallback;
};

/**
 * Normalize optional `stream` config; retry is opt-in via `stream.retryMode`
 * (flat v2 shape) or `stream.mode` (canonical nested v3 shape).
 * Nested `retry` / `budget` fields take precedence over flat fields; the
 * returned object is always the flat internal shape used by runtime/proxy.
 */
export function normalizeStreamConfig(input) {
  const source = isObject(input) ? input : {};
  const nestedRetry = isObject(source.retry) ? source.retry : {};
  const nestedBudget = isObject(source.budget) ? source.budget : {};
  const rawMode = input === true
    ? 'draft-buffer'
    : input === false
      ? 'pass-through'
      : (source.mode ?? source.retryMode ?? (typeof source.retry === 'boolean' ? source.retry : undefined));
  const retryMode = rawMode === true || rawMode === 'draft-buffer' || rawMode === 'on'
    ? STREAM_RETRY_MODES.draftBuffer
    : STREAM_RETRY_MODES.passThrough;
  return {
    retryMode,
    maxDraftBytes: numberOr([nestedRetry.maxDraftBytes, source.maxDraftBytes], STREAM_DEFAULTS.maxDraftBytes, 1),
    firstTokenTimeoutMs: numberOr([nestedRetry.firstTokenTimeoutMs, source.firstTokenTimeoutMs], STREAM_DEFAULTS.firstTokenTimeoutMs, 1),
    confirmChars: numberOr([nestedRetry.confirmChars, source.confirmChars], STREAM_DEFAULTS.confirmChars, 1),
    maxTextChars: numberOr([nestedBudget.maxTextChars, source.maxTextChars], STREAM_DEFAULTS.maxTextChars, 1),
    maxReadAheadBytes: numberOr([nestedBudget.maxReadAheadBytes, source.maxReadAheadBytes], STREAM_DEFAULTS.maxReadAheadBytes, 1),
    maxObserveBytes: numberOr([nestedBudget.maxObserveBytes, source.maxObserveBytes], STREAM_DEFAULTS.maxObserveBytes, 1),
    observeTimeoutMs: numberOr([nestedBudget.observeTimeoutMs, source.observeTimeoutMs], STREAM_DEFAULTS.observeTimeoutMs, 1),
  };
}

export function streamRetryEnabled(input) {
  return normalizeStreamConfig(input).retryMode === STREAM_RETRY_MODES.draftBuffer;
}

function parseFrameData(data) {
  try { return JSON.parse(data); } catch { return data; }
}

/** Pure feed-based SSE inspector shared by Web and Node streaming draft paths. */
export function createStreamInspector(adapter, { maxTextChars = STREAM_DEFAULTS.maxTextChars, confirmChars = STREAM_DEFAULTS.confirmChars, usageMode = null, onEvent = null } = {}) {
  let done = false;
  const decoder = new TextDecoder();
  let collector;
  const parser = createSseParser((frame) => {
    collector.apply(parseFrameData(frame.data), frame);
  });
  collector = createStreamCollector(adapter, { maxTextChars, usageMode, onEvent });
  const feed = (chunk) => {
    if (done) return;
    if (typeof chunk === 'string') parser.feed(chunk);
    else if (chunk && typeof chunk.byteLength === 'number') parser.feed(decoder.decode(chunk, { stream: true }));
  };
  const finish = () => {
    if (done) return;
    done = true;
    const tail = decoder.decode();
    if (tail) parser.feed(tail);
    parser.flush();
  };
  const snapshot = () => collector.snapshot();
  const decision = () => {
    const snap = collector.snapshot();
    if (snap.refused) {
      const signals = scanRefusal(snap.text, { window: 320, includeFull: true, includeKernel: true });
      return { decision: 'refusal', signals: signals.length ? signals : ['adapter-refusal'] };
    }
    if (snap.toolCalls || snap.text.trim().length >= confirmChars) return { decision: 'pass', signals: [] };
    return { decision: 'pending', signals: [] };
  };
  return { feed, finish, snapshot, decision, get done() { return done; } };
}

function copyResponseProperties(wrapped, response) {
  for (const key of ['url', 'redirected', 'type']) {
    try { Object.defineProperty(wrapped, key, { value: response[key], configurable: true }); } catch { /* best effort */ }
  }
  return wrapped;
}

function concatChunks(chunks) {
  const total = chunks.reduce((sum, chunk) => sum + (chunk?.byteLength ?? 0), 0);
  if (!total) return null;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
  return out;
}

function responseWithBody(response, body) {
  const wrapped = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  return copyResponseProperties(wrapped, response);
}

const streamObservations = new WeakMap();
export function streamObservationOf(response) {
  return response ? streamObservations.get(response) ?? null : null;
}

function createObservation(adapter, options = {}) {
  const state = { bytes: 0, truncated: false, error: null, finished: false, cancelled: false };
  const listeners = new Set();
  if (typeof options.onUpdate === 'function') {
    listeners.add((_parsed, snapshot) => {
      try { options.onUpdate(snapshot); } catch { /* observers must not break the stream */ }
    });
  }
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  let inspector;
  let observation;
  const snapshot = () => ({
    ...inspector.snapshot(),
    bytes: state.bytes,
    truncated: state.truncated,
    error: state.error,
    finished: state.finished,
    cancelled: state.cancelled,
  });
  inspector = createStreamInspector(adapter, {
    maxTextChars: options.maxTextChars,
    confirmChars: options.confirmChars,
    usageMode: options.usageMode,
    onEvent: (parsed, _partial, frame) => {
      const snap = snapshot();
      for (const listener of [...listeners]) {
        try { listener(parsed, snap, frame); } catch { /* observers must not break the stream */ }
      }
    },
  });
  const finish = (error = null) => {
    if (state.finished) return;
    state.finished = true;
    if (error) state.error = String(error?.message ?? error);
    resolveDone(snapshot());
  };
  const cancel = () => {
    if (state.finished) return;
    state.cancelled = true;
    finish();
  };
  observation = {
    snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    done,
    cancel,
    get state() { return state; },
  };
  return { inspector, observation, state, finish };
}

function abortErrorOf(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return Object.assign(new Error('aborted'), { name: 'AbortError' });
}

async function cancelReader(reader, reason) {
  try { await reader?.cancel?.(reason); } catch { /* already closed */ }
}

function buildObservedStream({
  response, reader, pendingRead = null, initialChunks = [], streamEnded = false,
  obs, signal, maxBufferBytes = STREAM_DEFAULTS.maxReadAheadBytes,
  maxObserveBytes = STREAM_DEFAULTS.maxObserveBytes, parseRemaining = true,
}) {
  const { inspector, observation, state } = obs;
  if (streamEnded) {
    const wrapped = responseWithBody(response, concatChunks(initialChunks));
    streamObservations.set(wrapped, observation);
    obs.finish();
    return wrapped;
  }
  const queue = [...initialChunks];
  let queuedBytes = queue.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  let controller = null;
  let pumping = false;
  let upstreamDone = false;
  let closed = false;
  let cancelled = false;
  let pending = pendingRead;
  let wakePump = null;
  const cleanupSignal = () => { if (signal && onAbort) { try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ } } };
  const wake = () => { if (wakePump) { const resolve = wakePump; wakePump = null; resolve(); } };
  const flush = () => {
    if (!controller || closed) return;
    while (queue.length && (controller.desiredSize === null || controller.desiredSize > 0)) {
      const chunk = queue.shift();
      queuedBytes -= chunk.byteLength;
      try { controller.enqueue(chunk); } catch { cancelled = true; break; }
    }
    if (queuedBytes < maxBufferBytes) wake();
    if (upstreamDone && !queue.length && !closed) {
      closed = true;
      try { controller.close(); } catch { /* already closed */ }
      obs.finish();
      cleanupSignal();
    }
  };
  const fail = (error) => {
    if (closed) return;
    closed = true;
    state.error = String(error?.message ?? error);
    obs.finish(error);
    cleanupSignal();
    try { controller?.error(error); } catch { /* already closed */ }
    wake();
  };
  const feedChunk = (chunk) => {
    if (!parseRemaining) return;
    state.bytes += chunk.byteLength;
    if (state.truncated) return;
    if (state.bytes > maxObserveBytes) { state.truncated = true; return; }
    inspector.feed(chunk);
  };
  const readNext = () => {
    if (pending) { const p = pending; pending = null; return p; }
    return reader.read();
  };
  const pump = async () => {
    if (pumping || cancelled || upstreamDone) return;
    pumping = true;
    try {
      while (!cancelled && !upstreamDone) {
        while (!cancelled && queuedBytes >= maxBufferBytes) {
          await new Promise((resolve) => { wakePump = resolve; });
        }
        if (cancelled) break;
        const result = await readNext();
        if (result.done) {
          upstreamDone = true;
          if (parseRemaining) inspector.finish();
          break;
        }
        const chunk = result.value;
        feedChunk(chunk);
        queue.push(chunk);
        queuedBytes += chunk.byteLength;
        flush();
      }
    } catch (error) {
      fail(error);
    } finally {
      pumping = false;
      flush();
    }
  };
  let onAbort = null;
  if (signal) {
    onAbort = () => {
      if (cancelled) return;
      const error = abortErrorOf(signal);
      cancelled = true;
      try { reader?.cancel?.(error)?.catch?.(() => {}); } catch { /* ignore */ }
      fail(error);
    };
    if (!signal.aborted) { try { signal.addEventListener('abort', onAbort, { once: true }); } catch { /* ignore */ } }
  }
  const stream = new ReadableStream({
    start(ctrl) {
      controller = ctrl;
      if (closed && state.error) { try { controller.error(Object.assign(new Error(state.error), { name: state.cancelled ? 'AbortError' : 'Error' })); } catch { /* ignore */ } }
      else if (signal?.aborted) onAbort?.();
    },
    pull() { flush(); if (!pumping) pump(); else wake(); },
    cancel(reason) {
      if (cancelled) return;
      cancelled = true;
      observation.cancel();
      cleanupSignal();
      wake();
      try { reader?.cancel?.(reason)?.catch?.(() => {}); } catch { /* ignore */ }
    },
  });
  const wrapped = responseWithBody(response, stream);
  streamObservations.set(wrapped, observation);
  pump();
  return wrapped;
}

/** Non-cloning pass-through observation for a streaming Response. */
export function observeResponseStream(response, adapter, options = {}) {
  if (!response || !response.body || typeof response.body.getReader !== 'function') {
    return { response: response ?? null, observation: null };
  }
  const existing = streamObservationOf(response);
  if (existing) return { response, observation: existing };
  const type = String(response.headers?.get?.('content-type') ?? '').toLowerCase();
  const sse = options.sse ?? /event-stream/i.test(type);
  if (!sse) return { response, observation: null };
  const obs = createObservation(adapter, options);
  const reader = response.body.getReader();
  const wrapped = buildObservedStream({
    response, reader, obs, signal: options.signal ?? null,
    maxBufferBytes: options.maxReadAheadBytes ?? STREAM_DEFAULTS.maxReadAheadBytes,
    maxObserveBytes: options.maxObserveBytes ?? STREAM_DEFAULTS.maxObserveBytes,
    parseRemaining: true,
  });
  return { response: wrapped, observation: obs.observation };
}

/**
 * Bounded draft-buffer decision for a streaming response. Returns either
 * `{ retry: true }` after cancelling the draft, or a replayable Response that
 * yields the buffered prefix and then continues the original stream.
 */
export async function draftResponse(response, adapter, options = {}) {
  const {
    signal = null,
    canRetry = true,
    maxDraftBytes = STREAM_DEFAULTS.maxDraftBytes,
    firstTokenTimeoutMs = STREAM_DEFAULTS.firstTokenTimeoutMs,
    maxObserveBytes = STREAM_DEFAULTS.maxObserveBytes,
    confirmChars = STREAM_DEFAULTS.confirmChars,
    maxTextChars = STREAM_DEFAULTS.maxTextChars,
    usageMode = null,
    onUpdate = null,
  } = options;
  if (!response || !response.body || typeof response.body.getReader !== 'function' || response.ok === false) {
    return { retry: false, response, observation: null, decision: 'passthrough' };
  }
  const retryAllowed = () => Boolean(typeof canRetry === 'function' ? canRetry() : canRetry);
  let headerRefusal = false;
  if (typeof adapter?.isRefusalHeaders === 'function') {
    try {
      if (adapter.isRefusalHeaders(response.headers) === true) {
        headerRefusal = true;
        if (retryAllowed()) {
          await response.body.cancel?.().catch?.(() => {});
          return { retry: true, reason: 'headers', signals: ['header-refusal'] };
        }
      }
    } catch { /* header hook failures are ignored */ }
  }
  const type = String(response.headers?.get?.('content-type') ?? '').toLowerCase();
  const sse = options.sse ?? /event-stream/i.test(type);
  const reader = response.body.getReader();
  let timer = null;
  let timeoutResolve = null;
  const timeoutPromise = new Promise((resolve) => { timeoutResolve = resolve; });
  if (Number.isFinite(firstTokenTimeoutMs) && firstTokenTimeoutMs > 0) {
    timer = setTimeout(() => timeoutResolve({ kind: 'timeout' }), firstTokenTimeoutMs);
  }
  let abortResolve = null;
  const abortPromise = new Promise((resolve) => { abortResolve = resolve; });
  const onAbort = () => abortResolve({ kind: 'abort' });
  if (signal) {
    if (signal.aborted) onAbort();
    else { try { signal.addEventListener('abort', onAbort, { once: true }); } catch { /* ignore */ } }
  }
  const cleanup = () => {
    if (timer) clearTimeout(timer);
    if (signal) { try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ } }
  };
  const obs = sse ? createObservation(adapter, { maxTextChars, confirmChars, usageMode, onUpdate }) : null;
  const buffered = [];
  let pendingRead = null;
  let streamEnded = false;
  let decision = 'pending';
  let signals = [];
  let refused = false;
  let error = null;
  try {
    for (;;) {
      if (obs) {
        if (obs.state.bytes >= maxDraftBytes) { decision = 'limit'; break; }
      }
      const readPromise = reader.read();
      readPromise.catch?.(() => {});
      const winner = await Promise.race([
        readPromise.then((result) => ({ kind: 'read', result })),
        timeoutPromise,
        abortPromise,
      ]);
      if (winner.kind === 'abort') {
        pendingRead = readPromise;
        throw abortErrorOf(signal);
      }
      if (winner.kind === 'timeout') { pendingRead = readPromise; decision = 'timeout'; break; }
      const { done, value } = winner.result;
      if (done) {
        streamEnded = true;
        if (obs) {
          obs.inspector.finish();
          const verdict = obs.inspector.decision();
          if (verdict.decision === 'refusal') { decision = 'refusal'; signals = verdict.signals; refused = true; }
          else decision = verdict.decision === 'pass' ? 'pass' : 'end';
          refused = refused || obs.inspector.snapshot().refused;
        } else {
          decision = 'end';
        }
        break;
      }
      const chunk = value;
      buffered.push(chunk);
      if (obs) {
        obs.state.bytes += chunk.byteLength;
        if (!obs.state.truncated) {
          if (obs.state.bytes > maxObserveBytes) obs.state.truncated = true;
          else obs.inspector.feed(chunk);
        }
        const verdict = obs.inspector.decision();
        if (verdict.decision === 'refusal') { decision = 'refusal'; signals = verdict.signals; refused = true; break; }
        if (verdict.decision === 'pass') { decision = 'pass'; break; }
        if (obs.state.bytes >= maxDraftBytes) { decision = 'limit'; break; }
      } else {
        // JSON draft: keep reading until the complete body is bounded or ends.
        if (buffered.reduce((sum, item) => sum + item.byteLength, 0) >= maxDraftBytes) { decision = 'limit'; break; }
      }
    }
  } catch (caught) {
    if (caught?.name === 'AbortError' || signal?.aborted) {
      cleanup();
      await cancelReader(reader, caught);
      if (obs) obs.observation.cancel();
      throw caught;
    }
    error = caught;
    decision = 'error';
  }
  cleanup();
  const bytesRead = buffered.reduce((sum, chunk) => sum + chunk.byteLength, 0);

  if (!sse) {
    if (decision === 'error') {
      const failed = new Response(new ReadableStream({ start(controller) { controller.error(error); } }), {
        status: response.status, statusText: response.statusText, headers: response.headers,
      });
      return { retry: false, response: copyResponseProperties(failed, response), observation: null, decision, error: String(error?.message ?? error) };
    }
    if (streamEnded) {
      const raw = concatChunks(buffered) ?? new Uint8Array(0);
      let payload = null;
      try { payload = JSON.parse(new TextDecoder().decode(raw)); } catch { payload = null; }
      if (payload) {
        let text = '';
        try { text = String((typeof adapter?.extractAnswer === 'function' ? adapter.extractAnswer(payload) : answerTextOf(payload)) ?? ''); } catch { text = ''; }
        const structuredRefusal = isRefusalPayload(payload) || (typeof adapter?.isRefusal === 'function' && adapter.isRefusal(payload) === true);
        const textSignals = scanRefusal(text, { window: 320, includeFull: true, includeKernel: true });
        refused = Boolean(headerRefusal || structuredRefusal || textSignals.length);
        signals = textSignals.length ? textSignals : (structuredRefusal ? ['adapter-refusal'] : (headerRefusal ? ['header-refusal'] : []));
        if (refused && retryAllowed()) return { retry: true, reason: 'refusal', signals, text, bytes: bytesRead };
      }
      const wrapped = responseWithBody(response, concatChunks(buffered));
      return { retry: false, response: wrapped, observation: null, decision, refused, signals, bytes: bytesRead };
    }
    const wrapped = wrapPlainStream({ response, reader, pendingRead, buffered, signal });
    return { retry: false, response: wrapped, observation: null, decision, refused, signals, bytes: bytesRead };
  }

  if (headerRefusal && !refused) { refused = true; signals = ['header-refusal']; }
  if (decision === 'refusal' && retryAllowed()) {
    await cancelReader(reader);
    if (obs) obs.observation.cancel();
    return { retry: true, reason: 'refusal', signals, text: obs?.inspector.snapshot().text ?? '', bytes: bytesRead };
  }
  if (!obs) return { retry: false, response, observation: null, decision };
  if (decision === 'refusal') refused = true;
  const wrapped = buildObservedStream({
    response, reader, pendingRead, initialChunks: buffered, streamEnded, obs,
    signal, maxBufferBytes: options.maxReadAheadBytes ?? STREAM_DEFAULTS.maxReadAheadBytes,
    maxObserveBytes, parseRemaining: true,
  });
  return {
    retry: false, response: wrapped, observation: obs.observation, decision, refused, signals, bytes: bytesRead,
  };
}

function wrapPlainStream({ response, reader, pendingRead, buffered, signal }) {
  const queue = [...buffered];
  let queuedBytes = queue.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  let pending = pendingRead;
  let pumping = false;
  let upstreamDone = false;
  let closed = false;
  let cancelled = false;
  let controller = null;
  const maxBufferBytes = STREAM_DEFAULTS.maxReadAheadBytes;
  let wakePump = null;
  const wake = () => { if (wakePump) { const resolve = wakePump; wakePump = null; resolve(); } };
  const cleanupSignal = () => { if (signal && onAbort) { try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ } } };
  const flush = () => {
    if (!controller || closed) return;
    while (queue.length && (controller.desiredSize === null || controller.desiredSize > 0)) {
      const chunk = queue.shift();
      queuedBytes -= chunk.byteLength;
      try { controller.enqueue(chunk); } catch { cancelled = true; break; }
    }
    if (queuedBytes < maxBufferBytes) wake();
    if (upstreamDone && !queue.length && !closed) { closed = true; try { controller.close(); } catch { /* ignore */ } cleanupSignal(); }
  };
  const fail = (err) => {
    if (closed) return;
    closed = true; try { controller?.error(err); } catch { /* ignore */ } cleanupSignal(); wake();
  };
  const readNext = () => { if (pending) { const p = pending; pending = null; return p; } return reader.read(); };
  const pump = async () => {
    if (pumping || cancelled || upstreamDone) return;
    pumping = true;
    try {
      while (!cancelled && !upstreamDone) {
        while (!cancelled && queuedBytes >= maxBufferBytes) await new Promise((resolve) => { wakePump = resolve; });
        if (cancelled) break;
        const result = await readNext();
        if (result.done) { upstreamDone = true; break; }
        queue.push(result.value); queuedBytes += result.value.byteLength; flush();
      }
    } catch (err) { fail(err); } finally { pumping = false; flush(); }
  };
  let onAbort = null;
  if (signal) {
    onAbort = () => { const err = abortErrorOf(signal); cancelled = true; try { reader?.cancel?.(err)?.catch?.(() => {}); } catch { /* ignore */ } fail(err); };
    if (!signal.aborted) { try { signal.addEventListener('abort', onAbort, { once: true }); } catch { /* ignore */ } }
  }
  const stream = new ReadableStream({
    start(ctrl) {
      controller = ctrl;
      if (closed) { try { controller.error(new Error('aborted')); } catch { /* ignore */ } }
      else if (signal?.aborted) onAbort?.();
    },
    pull() { flush(); if (!pumping) pump(); else wake(); },
    cancel(reason) { cancelled = true; cleanupSignal(); wake(); try { reader?.cancel?.(reason)?.catch?.(() => {}); } catch { /* ignore */ } },
  });
  const wrapped = responseWithBody(response, stream);
  pump();
  return wrapped;
}

/** Node Transform observer for proxy streaming; shares the SSE/usage scanner. */
export function createNodeStreamObserver(adapter, {
  inspector = null, signal = null, maxBytes = STREAM_DEFAULTS.maxObserveBytes,
  maxTextChars = STREAM_DEFAULTS.maxTextChars, confirmChars = STREAM_DEFAULTS.confirmChars,
  usageMode = null, onUpdate = null, onFinish = null,
} = {}) {
  let current = inspector;
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const state = { bytes: 0, truncated: false, error: null, finished: false };
  const snapshot = () => ({ ...(current?.snapshot?.() ?? {}), ...state });
  if (!current) {
    current = createStreamInspector(adapter, {
      maxTextChars, confirmChars, usageMode,
      onEvent: (parsed, partial, frame) => { try { onUpdate?.(parsed, snapshot(), frame); } catch { /* ignore */ } },
    });
  }
  const cleanup = () => { if (signal && onAbort) { try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ } } };
  const transform = new Transform({
    transform(chunk, _encoding, callback) {
      try {
        state.bytes += chunk.length;
        if (!state.truncated) {
          if (state.bytes > maxBytes) state.truncated = true;
          else current.feed(chunk);
        }
        this.push(chunk);
        callback();
      } catch (error) { callback(error); }
    },
    flush(callback) {
      try { current.finish(); state.finished = true; const snap = snapshot(); onFinish?.(snap); resolveDone(snap); } catch (error) { state.error = String(error?.message ?? error); resolveDone(snapshot()); }
      cleanup();
      callback();
    },
    destroy(error, callback) {
      state.finished = true;
      if (error) state.error = String(error?.message ?? error);
      cleanup();
      resolveDone(snapshot());
      callback(error);
    },
  });
  let onAbort = null;
  if (signal) {
    onAbort = () => { transform.destroy(abortErrorOf(signal)); };
    if (signal.aborted) onAbort();
    else { try { signal.addEventListener('abort', onAbort, { once: true }); } catch { /* ignore */ } }
  }
  transform.once('close', cleanup);
  return { stream: transform, snapshot, done, get inspector() { return current; } };
}
