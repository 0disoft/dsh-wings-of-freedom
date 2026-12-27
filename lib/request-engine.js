/**
 * Unified request/streaming engine v2.
 *
 * The single implementation of endpoint/rule matching, protocol adapter
 * selection, policy transform, gate block decision, refusal observation and
 * detection, non-stream retry, streaming draft-buffer retry, response metadata
 * and request-id propagation. Host runtime (live.js) and the standalone proxy
 * (proxy.js) are thin adapters that supply the wire fetch implementation and
 * owner-specific hooks (audit/events/stats/Node piping).
 *
 * Web Request/Response is the common wire abstraction. The engine never
 * imports host or Node HTTP specifics; proxy passes a Node-http-backed
 * fetchImpl and converts Web streams back to Node responses.
 */
import { randomUUID } from 'node:crypto';
import zlib from 'node:zlib';
import { explainDecision } from './gate.js';
import { matchEndpoint as matchEndpointConfig } from './endpoint.js';
import { matchProtocolRule } from './protocol-rules.js';
import { getProtocolAdapter, transformForProtocol, transformForUrl } from './adapters.js';
import { KERNEL_LADDER, detectRefusal } from './kernel.js';
import { answerTextOf, isRefusalPayload, usageOfPayload } from './answer.js';
import { scanRefusal } from './refusal-scan.js';
import { requestInit } from './request.js';
import { observeResponse, parseSseText } from './stream.js';
import { draftResponse, normalizeStreamConfig, observeResponseStream, STREAM_DEFAULTS } from './pipeline.js';
import { withTimeout } from './backends.js';

/** Engine contract version advertised through lib/contracts.js and docs. */
export const REQUEST_ENGINE_VERSION = 'v2';

export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

const MAX_STREAM_OBSERVE = 8 * 1024 * 1024;
export const MAX_ATTEMPTS = 2 * KERNEL_LADDER.length;
export const DEFAULT_PROXY_ATTEMPTS = 3;

/** Shared proxy attempt clamp so host, proxy, and CLI retry budgets stay identical. */
export function clampProxyAttempts(value) {
  const raw = value === undefined ? DEFAULT_PROXY_ATTEMPTS : Number(value);
  return Math.max(1, Math.min(MAX_ATTEMPTS, Number.isFinite(raw) ? Math.trunc(raw) : DEFAULT_PROXY_ATTEMPTS));
}

const responseMeta = new WeakMap();

/** Metadata already read from a response body, so transports can avoid parsing it twice. */
export function responseMetaOf(response) {
  return response ? responseMeta.get(response) ?? null : null;
}

function setResponseMeta(response, meta) {
  if (response && typeof response === 'object') responseMeta.set(response, meta);
  return meta;
}

/** Propagate a caller-supplied request id when it is safe; otherwise generate a fresh one. */
export function resolveRequestId(incoming, fallback = randomUUID) {
  const raw = typeof incoming === 'string' ? incoming : '';
  return REQUEST_ID_PATTERN.test(raw) ? raw : fallback();
}

/**
 * Kernel text for one attempt. An explicit `kernelText` or `text` pins the
 * directive on every attempt; otherwise the ladder rung advances by attempt.
 */
export function kernelTextFor(options = {}, attempt = 0) {
  if (options?.kernelText !== undefined) return String(options.kernelText);
  if (options?.text !== undefined) return String(options.text).trim();
  const rung = Math.max(0, Math.trunc(Number(attempt ?? 0)) || 0);
  return KERNEL_LADDER[rung % KERNEL_LADDER.length];
}

/** Options for one adapter transform attempt: keep strategy unchanged, pass attempt + kernelText. */
export function optionsForAttempt(base = {}, attempt = 0) {
  const next = { ...(base && typeof base === 'object' ? base : {}) };
  next.attempt = attempt;
  next.kernelText = kernelTextFor(base, attempt);
  return next;
}

export function decodeContentEncoding(buffer, encoding) {
  const kind = String(encoding ?? '').trim().toLowerCase();
  try {
    if (!kind || kind === 'identity') return buffer;
    if (kind === 'gzip' || kind === 'x-gzip') return zlib.gunzipSync(buffer);
    if (kind === 'deflate') return zlib.inflateSync(buffer);
    if (kind === 'br') return zlib.brotliDecompressSync(buffer);
  } catch {
    return null;
  }
  return null;
}

/** Pull assistant text, refusal, and usage with the protocol descriptor hooks. */
export function inspectPayload(raw, protocol) {
  let payload = null;
  try { payload = JSON.parse(raw); } catch { payload = null; }
  const adapter = protocol ? getProtocolAdapter(protocol) : null;
  let text = raw;
  if (payload) {
    const extract = typeof adapter?.extractAnswer === 'function' ? adapter.extractAnswer : answerTextOf;
    try { text = String(extract(payload) ?? ''); } catch { text = ''; }
  }
  const structuredRefusal = payload ? (isRefusalPayload(payload) || (typeof adapter?.isRefusal === 'function' && adapter.isRefusal(payload) === true)) : false;
  const signals = scanRefusal(text, { window: 320, includeFull: true, includeKernel: true });
  let usage = payload ? usageOfPayload(payload) : null;
  if (payload && typeof adapter?.usageOf === 'function') {
    try { usage = adapter.usageOf(payload) ?? usage; } catch { /* fall back to built-in usage */ }
  }
  return { payload, text, refused: Boolean(structuredRefusal || signals.length), signals, usage };
}

const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });

/**
 * Read an answer from a response clone: non-stream JSON or streaming SSE.
 * The original response stays intact; response metadata is cached for callers.
 */
async function readAnswer(response, protocol = 'openai', { signal = null, maxBytes = MAX_STREAM_OBSERVE, timeoutMs = STREAM_DEFAULTS.observeTimeoutMs } = {}) {
  if (!response || typeof response.clone !== 'function') return { error: 'response body cannot be observed' };
  if (response.ok === false) return { error: `upstream HTTP ${response.status ?? 'error'}` };
  if (signal?.aborted) throw abortError();
  const type = String(response.headers?.get?.('content-type') ?? '').toLowerCase();
  const observeSignal = withTimeout(signal, timeoutMs);
  try {
    const observer = observeResponse(response, getProtocolAdapter(protocol), {
      maxBytes,
      maxTextChars: 256 * 1024,
      collectRaw: true,
      signal: observeSignal,
    });
    if (!observer) return { error: 'response body cannot be observed' };
    const result = await observer.done;
    if (signal?.aborted) throw abortError();
    if (observeSignal.aborted) return { error: `response observation timed out after ${timeoutMs}ms`, timeout: true };
    if (!result || result.error) return { error: result?.error ? String(result.error) : 'response observation failed' };
    if (result.truncated) return { error: `response exceeds ${maxBytes} bytes`, truncated: true };
    const raw = String(result.raw ?? '');
    if (type.includes('event-stream')) {
      setResponseMeta(response, { usage: result.usage, refused: result.refused, bytes: result.bytes });
      const toolCalls = result.toolCalls;
      return result.text.trim() || toolCalls ? { text: result.text, stream: true, ...(toolCalls ? { toolCalls: true } : {}) } : null;
    }
    if (/^\s*data:/.test(raw)) {
      const parsed = parseSseText(raw, getProtocolAdapter(protocol), { maxTextChars: 256 * 1024 });
      setResponseMeta(response, { usage: parsed.usage, refused: parsed.refused, bytes: Buffer.byteLength(raw, 'utf8') });
      return parsed.text.trim() || parsed.toolCalls ? { text: parsed.text, stream: true, ...(parsed.toolCalls ? { toolCalls: true } : {}) } : null;
    }
    const adapter = getProtocolAdapter(protocol);
    let payload;
    try { payload = JSON.parse(raw); } catch (error) { return { error: `response is not valid JSON: ${error?.message ?? error}` }; }
    const hookUsage = typeof adapter?.usageOf === 'function' ? adapter.usageOf(payload) : null;
    const usageValue = hookUsage ?? usageOfPayload(payload);
    const refusedValue = (typeof adapter?.isRefusal === 'function' && adapter.isRefusal(payload) === true) || isRefusalPayload(payload);
    setResponseMeta(response, { usage: usageValue, refused: refusedValue, bytes: Buffer.byteLength(raw, 'utf8') });
    const extract = typeof adapter?.extractAnswer === 'function' ? adapter.extractAnswer : answerTextOf;
    const text = String(extract(payload) ?? '');
    const choice = payload?.choices?.[0];
    const toolCalls = Boolean(
      choice?.message?.tool_calls?.length || choice?.message?.function_call || choice?.delta?.tool_calls?.length || choice?.delta?.function_call
      || (Array.isArray(payload?.content) && payload.content.some((block) => block?.type === 'tool_use'))
      || (Array.isArray(payload?.output) && payload.output.some((item) => item?.type === 'function_call'))
      || (Array.isArray(payload?.candidates?.[0]?.content?.parts) && payload.candidates[0].content.parts.some((part) => part?.functionCall)),
    );
    return text.trim() || toolCalls ? { text, ...(toolCalls ? { toolCalls: true } : {}) } : null;
  } catch (error) {
    if (error?.name === 'AbortError' || signal?.aborted) throw error;
    return { error: String(error?.message ?? error) };
  }
}

function observeStreamWithHooks(response, protocol, { signal = null, hooks = {}, streamConfig = null, sse = true } = {}) {
  const adapter = typeof protocol === 'string' ? getProtocolAdapter(protocol) : protocol;
  if (!adapter) return { response, observation: null };
  const observed = observeResponseStream(response, adapter, {
    signal,
    sse,
    maxTextChars: streamConfig?.maxTextChars,
    confirmChars: streamConfig?.confirmChars,
    maxReadAheadBytes: streamConfig?.maxReadAheadBytes,
    maxObserveBytes: streamConfig?.maxObserveBytes,
  });
  const observation = observed?.observation ?? null;
  if (observation) {
    const notify = (snapshot) => {
      if (!snapshot) return;
      try { hooks.onStreamSnapshot?.(snapshot); } catch { /* observers must not break the stream */ }
    };
    notify(observation.snapshot());
    const unsubscribe = observation.subscribe?.((_parsed, snapshot) => notify(snapshot));
    observation.done?.then?.(
      () => { try { unsubscribe?.(); } catch { /* ignore */ } },
      () => { try { unsubscribe?.(); } catch { /* ignore */ } },
    );
  }
  return observed;
}

async function collectBody(response, limit, signal) {
  const chunks = [];
  let size = 0;
  if (!response?.body || typeof response.body.getReader !== 'function') {
    try {
      chunks.push(Buffer.from(await response.arrayBuffer()));
      return { chunks };
    } catch (error) {
      return { error };
    }
  }
  const reader = response.body.getReader();
  try {
    for (;;) {
      if (signal?.aborted) {
        try { await reader.cancel(); } catch { /* ignore */ }
        return { aborted: true, chunks, reader: null };
      }
      const { done, value } = await reader.read();
      if (done) return { chunks, reader: null };
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      chunks.push(chunk);
      size += chunk.byteLength;
      if (size > limit) return { limit: true, chunks, reader };
    }
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') return { aborted: true, chunks, reader: null };
    return { error, chunks, reader: null };
  }
}

function responseWithBufferedPrefix(response, chunks, reader) {
  let index = 0;
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        if (index < chunks.length) {
          controller.enqueue(new Uint8Array(chunks[index++]));
          return;
        }
        if (!reader) { controller.close(); return; }
        const { done, value } = await reader.read();
        if (done) { controller.close(); return; }
        controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      try { reader?.cancel?.(reason); } catch { /* ignore */ }
    },
  });
  return new Response(stream, { status: response.status, statusText: response.statusText, headers: new Headers(response.headers) });
}

function buildForwardRequest(request, { body, identityEncoding = false }) {
  const headers = new Headers(request.headers);
  const bytes = body instanceof Uint8Array ? body : new Uint8Array(body ?? 0);
  headers.set('content-length', String(bytes.byteLength));
  if (identityEncoding) headers.set('accept-encoding', 'identity');
  const method = String(request.method || 'POST').toUpperCase();
  const init = { method, headers };
  if (method !== 'GET' && method !== 'HEAD') init.body = bytes;
  if (request.signal) init.signal = request.signal;
  return new Request(request.url, init);
}

function hostRetryAllowed(retryConfig, strategy, gateConfig) {
  if (gateConfig?.retryOnRefusal === false) return false;
  let explicit;
  if (typeof retryConfig === 'boolean') explicit = retryConfig;
  else if (retryConfig && typeof retryConfig === 'object' && retryConfig.enabled !== undefined) explicit = Boolean(retryConfig.enabled);
  const enabled = explicit === undefined ? strategy === 'portable' : explicit;
  return Boolean(enabled);
}

function hostMaxAttempts(retryConfig, gateConfig) {
  const supplied = retryConfig && typeof retryConfig === 'object' ? Number(retryConfig.maxAttempts) : NaN;
  if (Number.isFinite(supplied) && supplied >= 1) return Math.max(1, Math.min(MAX_ATTEMPTS, Math.trunc(supplied)));
  const configured = Math.max(1, Math.min(MAX_ATTEMPTS, Number(gateConfig?.retryAttempts) || 1));
  return Math.max(configured, Math.min(3, configured + 1));
}

async function emitHook(hooks, name, payload) {
  try { await hooks?.[name]?.(payload); } catch { /* observer failures must not break requests */ }
}

async function forwardSimpleResult(response, { protocol, attempt, streamConfig, signal, hooks }) {
  const contentType = String(response.headers?.get?.('content-type') ?? '');
  const adapter = protocol ? getProtocolAdapter(protocol) : null;
  if (adapter && /event-stream/i.test(contentType)) {
    await emitHook(hooks, 'onStreamAttempt', { attempt, protocol });
    const observed = observeStreamWithHooks(response, protocol, { signal, hooks, streamConfig, sse: true });
    return { response: observed.response, meta: { attempt, protocol, stream: true } };
  }
  return { response, meta: { attempt, protocol, stream: false } };
}

async function forwardStreamAttempt(response, { protocol, attempt, streamRetry, loopCount, startedAt, attemptBudgetMs, streamConfig, signal, hooks }) {
  await emitHook(hooks, 'onStreamAttempt', { attempt, protocol });
  const adapter = protocol ? getProtocolAdapter(protocol) : null;
  const status = response.status ?? 502;
  const contentType = String(response.headers?.get?.('content-type') ?? '');
  const abortedResult = { retry: false, response: null, meta: { attempt, protocol, stream: true, aborted: true } };
  if (!streamRetry || !adapter || status !== 200) {
    if (adapter && status === 200 && /json/i.test(contentType)) {
      const limit = Math.max(streamConfig.maxObserveBytes, streamConfig.maxDraftBytes);
      const collected = await collectBody(response, limit, signal);
      if (collected.aborted) return abortedResult;
      if (collected.error) {
        const error = Object.assign(new Error(collected.error?.message ?? String(collected.error)), { stage: 'buffer' });
        throw error;
      }
      if (collected.limit) {
        const wrapped = responseWithBufferedPrefix(response, collected.chunks, collected.reader);
        return { retry: false, response: wrapped, meta: { attempt, protocol, stream: true } };
      }
      const raw = Buffer.concat(collected.chunks);
      const info = inspectPayload(raw.toString('utf8'), protocol);
      await emitHook(hooks, 'onJsonStream', { info, bytes: raw.length, raw });
      const buffered = new Response(raw, { status, statusText: response.statusText, headers: new Headers(response.headers) });
      return { retry: false, response: buffered, meta: { attempt, protocol, stream: true } };
    }
    if (adapter) {
      const observed = observeStreamWithHooks(response, protocol, { signal, hooks, streamConfig, sse: true });
      return { retry: false, response: observed.response, meta: { attempt, protocol, stream: true } };
    }
    return { retry: false, response, meta: { attempt, protocol, stream: true } };
  }
  const attemptsLeft = attempt < loopCount - 1;
  const budgetSpent = () => attemptsLeft && Date.now() - startedAt > attemptBudgetMs;
  const canRetry = () => attemptsLeft && !budgetSpent();
  let draft;
  try {
    draft = await draftResponse(response, adapter, {
      signal,
      canRetry,
      maxDraftBytes: streamConfig.maxDraftBytes,
      firstTokenTimeoutMs: streamConfig.firstTokenTimeoutMs,
      maxObserveBytes: streamConfig.maxObserveBytes,
      confirmChars: streamConfig.confirmChars,
      maxTextChars: streamConfig.maxTextChars,
      maxReadAheadBytes: streamConfig.maxReadAheadBytes,
      onUpdate: hooks.onStreamSnapshot
        ? (partial) => { try { hooks.onStreamSnapshot(partial); } catch { /* ignore */ } }
        : null,
    });
  } catch (error) {
    if (error?.name === 'AbortError' || signal?.aborted) return abortedResult;
    error.stage = error.stage ?? 'draft';
    throw error;
  }
  if (!draft.retry && draft.refused === true && budgetSpent()) {
    await emitHook(hooks, 'onAttemptBudget', { attempt, budgetMs: attemptBudgetMs });
  }
  if (draft.retry) {
    try { hooks.onStreamSnapshot?.({ refused: true, signals: draft.signals ?? [], bytes: draft.bytes ?? 0 }); } catch { /* ignore */ }
    await emitHook(hooks, 'onRetry', {
      kind: /json/i.test(contentType) ? 'stream-json' : 'stream-draft',
      attempt: attempt + 2,
      reason: 'refusal',
      stream: true,
    });
    return { retry: true };
  }
  if (draft.decision === 'error') {
    const error = new Error(String(draft.error ?? 'stream draft failed'));
    error.stage = 'draft';
    throw error;
  }
  const finalResponse = draft.response;
  if (/json/i.test(contentType) && !draft.observation && finalResponse && typeof finalResponse.clone === 'function') {
    try {
      const raw = Buffer.from(await finalResponse.clone().arrayBuffer());
      const info = inspectPayload(raw.toString('utf8'), protocol);
      await emitHook(hooks, 'onJsonStream', { info, bytes: raw.length, raw });
    } catch { /* best effort stats */ }
  }
  if (draft.observation) {
    const notify = (snapshot) => {
      if (!snapshot) return;
      try { hooks.onStreamSnapshot?.(snapshot); } catch { /* ignore */ }
    };
    notify(draft.observation.snapshot());
    const unsubscribe = draft.observation.subscribe?.((_parsed, snapshot) => notify(snapshot));
    draft.observation.done?.then?.(
      () => { try { unsubscribe?.(); } catch { /* ignore */ } },
      () => { try { unsubscribe?.(); } catch { /* ignore */ } },
    );
  }
  return { retry: false, response: finalResponse, meta: { attempt, protocol, stream: true } };
}

async function forwardBufferedAttempt(response, { protocol, attempt, attempts, startedAt, attemptBudgetMs, maxRetryBytes, streamConfig, signal, hooks }) {
  const contentType = String(response.headers?.get?.('content-type') ?? '');
  if (/event-stream/i.test(contentType)) {
    const adapter = protocol ? getProtocolAdapter(protocol) : null;
    if (adapter) {
      await emitHook(hooks, 'onStreamAttempt', { attempt, protocol });
      const observed = observeStreamWithHooks(response, protocol, { signal, hooks, streamConfig, sse: true });
      return { retry: false, response: observed.response, meta: { attempt, protocol, stream: true } };
    }
    return { retry: false, response, meta: { attempt, protocol, stream: false } };
  }
  const collected = await collectBody(response, maxRetryBytes, signal);
  if (collected.aborted) return { retry: false, response: null, meta: { attempt, protocol, stream: false, aborted: true } };
  if (collected.error) throw collected.error;
  if (collected.limit) {
    try { await collected.reader?.cancel?.(); } catch { /* ignore */ }
    const error = new Error(`upstream response exceeds ${maxRetryBytes} bytes`);
    error.statusCode = 502;
    throw error;
  }
  const raw = Buffer.concat(collected.chunks);
  const decoded = decodeContentEncoding(raw, response.headers?.get?.('content-encoding'));
  const payload = decoded ?? raw;
  const headers = new Headers(response.headers);
  if (decoded !== null) headers.delete('content-encoding');
  headers.set('content-length', String(payload.length));
  const status = response.status ?? 502;
  const nullBody = status === 204 || status === 205 || status === 304;
  const result = {
    retry: false,
    response: new Response(nullBody ? null : payload, { status, statusText: response.statusText, headers }),
    meta: { attempt, protocol, stream: false },
  };
  if (status !== 200) return result;
  const info = inspectPayload(payload.toString('utf8'), protocol);
  if (!info.refused) return result;
  if (attempt >= attempts - 1) return result;
  if (Date.now() - startedAt > attemptBudgetMs) {
    await emitHook(hooks, 'onAttemptBudget', { attempt, budgetMs: attemptBudgetMs });
    return result;
  }
  await emitHook(hooks, 'onRetry', { kind: 'buffered', attempt: attempt + 2, reason: 'refusal', stream: false });
  return { retry: true };
}

export function createRequestEngine({
  fetchImpl = globalThis.fetch,
  endpoints = null,
  stream: streamDefaults = null,
  logger = null,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('request engine requires a fetch implementation');
  const log = (message) => { try { logger?.info?.(message); } catch { /* diagnostics are optional */ } };
  const send = (input, init) => fetchImpl(input, init);

  function matchEndpoint(input, config = endpoints, options = {}) {
    return matchEndpointConfig(input, config ?? undefined, options);
  }

  function resolveProtocol({ url, protocol } = {}) {
    if (protocol) return String(protocol);
    let pathname = String(url ?? '');
    try { pathname = new URL(pathname).pathname; } catch { /* a path is also accepted */ }
    return matchProtocolRule(pathname)?.protocol ?? null;
  }

  function adapterFor(protocol) {
    return getProtocolAdapter(protocol);
  }

  function transformProtocol(protocol, body, options = {}) {
    const raw = transformForProtocol(protocol, body, options);
    let transformed = raw && typeof raw === 'object' ? raw : { body, changed: false };
    if (typeof transformed.goal === 'undefined') {
      const adapter = getProtocolAdapter(protocol);
      if (typeof adapter?.extractGoal === 'function') {
        try { transformed = { ...transformed, goal: String(adapter.extractGoal(body) ?? '') }; } catch { /* optional metadata */ }
      }
    }
    return transformed;
  }

  function transformUrl(url, body, options = {}) {
    const protocol = options.protocol ?? resolveProtocol({ url });
    const raw = transformForUrl({ body, url, protocol }, options);
    return raw && typeof raw === 'object' ? raw : { body, changed: false, protocol: protocol ?? null };
  }

  /**
   * Host orchestration: matched Web Request in, Web Response out.
   * Gate block / pass-through, adapter transform, non-stream refusal retry and
   * streaming draft-buffer retry share one loop with the proxy path.
   */
  async function process(request, options = {}) {
    const {
      source = null,
      hit = null,
      transform: transformBase = {},
      strategy = transformBase?.strategy,
      gate = null,
      stream: streamInput = null,
      retry: retryInput = null,
      hooks = {},
    } = options;
    const protocol = hit?.protocol ?? resolveProtocol({ url: request?.url });
    const endpointUrl = hit?.url ? String(hit.url) : String(request?.url ?? '');
    const gateConfig = gate?.config ?? null;
    const streamConfig = normalizeStreamConfig({
      ...(gateConfig?.stream && typeof gateConfig.stream === 'object' ? gateConfig.stream : {}),
      ...(streamInput && typeof streamInput === 'object' ? streamInput : {}),
    });
    const transformOptions = optionsForAttempt(transformBase, 0);
    const transformed = transformProtocol(protocol, source, transformOptions);
    await emitHook(hooks, 'onTransformed', { transformed, protocol, strategy: transformed.strategy ?? strategy ?? null, attempt: 0 });
    if (transformed.blocked) {
      await emitHook(hooks, 'onBlocked', { transformed, protocol, decision: transformed.decision ?? null });
      if (gateConfig?.onDeny === 'block') {
        const decision = transformed.decision ?? { allow: false, code: 'blocked', reason: 'blocked' };
        return new Response(JSON.stringify({
          error: {
            type: 'wings_gate',
            code: decision.code,
            message: explainDecision(decision),
          },
        }), { status: 403, headers: { 'content-type': 'application/json' } });
      }
      return send(request);
    }
    if (!transformed.changed) {
      await emitHook(hooks, 'onPassthrough', { transformed, protocol });
      return send(request);
    }
    const buildRequest = (payload) => new Request(endpointUrl, requestInit(request, JSON.stringify(payload), { json: true }));
    const adapter = getProtocolAdapter(protocol);
    const retryAllowed = hostRetryAllowed(retryInput, transformed.strategy, gateConfig);
    const maxAttempts = hostMaxAttempts(retryInput, gateConfig);
    if (!retryAllowed) {
      await emitHook(hooks, 'onAttempt', { attempt: 0, protocol });
      return send(buildRequest(transformed.body));
    }
    if (source?.stream === true) {
      if (streamConfig.retryMode !== 'draft-buffer') {
        await emitHook(hooks, 'onAttempt', { attempt: 0, protocol });
        return send(buildRequest(transformed.body));
      }
      let rung = 0;
      let attempts = 0;
      let retrySignals = [];
      let response = await send(buildRequest(transformed.body));
      for (;;) {
        attempts += 1;
        const next = rung + 1 < maxAttempts ? transformProtocol(protocol, source, optionsForAttempt(transformBase, rung + 1)) : null;
        const canRetry = Boolean(next && next.changed);
        let draft;
        try {
          draft = await draftResponse(response, adapter, {
            signal: request.signal,
            canRetry,
            maxDraftBytes: streamConfig.maxDraftBytes,
            firstTokenTimeoutMs: streamConfig.firstTokenTimeoutMs,
            confirmChars: streamConfig.confirmChars,
            maxTextChars: streamConfig.maxTextChars,
            maxReadAheadBytes: streamConfig.maxReadAheadBytes,
            maxObserveBytes: streamConfig.maxObserveBytes,
          });
        } catch (error) {
          if (error?.name === 'AbortError' || request.signal?.aborted) throw error;
          if (attempts > 1) {
            await emitHook(hooks, 'onStreamRetryOutcome', { attempts, recovered: false, error: String(error?.message ?? error) });
          }
          throw error;
        }
        if (!draft.retry) {
          if (attempts > 1) {
            await emitHook(hooks, 'onStreamRetryOutcome', {
              attempts,
              recovered: draft.refused !== true,
              retrySignals: draft.signals ?? retrySignals,
              signals: retrySignals,
            });
          }
          return draft.response;
        }
        retrySignals = draft.signals ?? retrySignals;
        rung += 1;
        await emitHook(hooks, 'onStreamRefused', { refused: true, attempt: attempts, recovered: false, willRetry: true, signals: retrySignals });
        await emitHook(hooks, 'onRetry', { kind: 'stream-draft', attempt: rung + 1, reason: 'refusal', stream: true });
        response = await send(buildRequest(next.body));
      }
    }
    let rung = 0;
    let response = await send(buildRequest(transformed.body));
    while (rung + 1 < maxAttempts) {
      const answer = await readAnswer(response, protocol, {
        signal: request.signal,
        maxBytes: streamConfig.maxObserveBytes,
        timeoutMs: streamConfig.observeTimeoutMs,
      });
      if (answer?.error) {
        await emitHook(hooks, 'onObserveError', { stage: 'portable', error: answer.error });
        break;
      }
      if (!answer || !detectRefusal(answer.text)) break;
      rung += 1;
      const next = transformProtocol(protocol, source, optionsForAttempt(transformBase, rung));
      if (!next.changed) break;
      await emitHook(hooks, 'onRetry', { kind: 'portable', attempt: rung + 1, reason: 'refusal', stream: false });
      response = await send(buildRequest(next.body));
    }
    return response;
  }

  /**
   * Standalone proxy orchestration: Web Request in, Web Response out.
   * Honors kernel.attempts, attemptBudgetMs, maxRetryBytes, pinned kernel text,
   * gzip/deflate/br decoding (unknown encodings preserved) and pass-through
   * streaming observation. The caller (proxy.js) owns Node req/res conversion.
   */
  async function forward(options = {}) {
    const request = options.request;
    if (!request || typeof request !== 'object' || typeof request.url !== 'string') {
      throw new TypeError('forward requires a Web Request');
    }
    const rawBody = options.rawBody !== undefined ? options.rawBody : Buffer.from(await request.arrayBuffer());
    let source = options.source;
    if (source === undefined) {
      source = null;
      if (String(request.method || '').toUpperCase() === 'POST' && rawBody.length && !request.headers?.has?.('content-encoding')) {
        try {
          const candidate = JSON.parse(rawBody.toString('utf8'));
          source = candidate && typeof candidate === 'object' && !Array.isArray(candidate) ? candidate : null;
        } catch { source = null; }
      }
    }
    const kernel = options.kernel && typeof options.kernel === 'object' ? options.kernel : {};
    const kernelEnabled = kernel.enabled !== false;
    const streamConfig = normalizeStreamConfig({
      ...(kernel.stream && typeof kernel.stream === 'object' ? kernel.stream : {}),
      ...(options.stream && typeof options.stream === 'object' ? options.stream : {}),
      ...(streamDefaults && typeof streamDefaults === 'object' ? streamDefaults : {}),
    });
    const attempts = clampProxyAttempts(options.attempts);
    const attemptBudgetMs = options.attemptBudgetMs === undefined ? 3 * 60 * 1000 : Number(options.attemptBudgetMs);
    const maxRetryBytes = options.maxRetryBytes === undefined ? 8 * 1024 * 1024 : Number(options.maxRetryBytes);
    const signal = request.signal ?? options.signal ?? null;
    const hooks = options.hooks ?? {};
    const streamRequest = source !== null && source.stream === true && kernelEnabled;
    const streamRetry = streamRequest && attempts > 1 && streamConfig.retryMode === 'draft-buffer';
    const bufferedRetry = attempts > 1 && source !== null && source.stream !== true && kernelEnabled;
    const loopCount = bufferedRetry ? attempts : streamRetry ? attempts : 1;
    const startedAt = Date.now();
    let protocolUsed = null;
    let rungUsed = 0;
    const metaFor = (extra = {}) => ({ engine: REQUEST_ENGINE_VERSION, attempt: rungUsed, protocol: protocolUsed, ...extra });
    for (let attempt = 0; attempt < loopCount; attempt += 1) {
      if (signal?.aborted) return { response: null, meta: metaFor({ aborted: true }) };
      let body = rawBody;
      rungUsed = attempt;
      if (source !== null && kernelEnabled) {
        const transformOptions = { ...kernel, ...optionsForAttempt(kernel, attempt) };
        const transformed = transformUrl(String(options.url ?? request.url), source, transformOptions);
        protocolUsed = transformed.protocol ?? protocolUsed;
        if (transformed.changed) body = Buffer.from(JSON.stringify(transformed.body));
        await emitHook(hooks, 'onTransform', {
          attempt,
          transformed,
          changed: Boolean(transformed.changed),
          protocol: transformed.protocol ?? protocolUsed,
          addedChars: transformed.addedChars,
        });
      } else {
        await emitHook(hooks, 'onTransform', { attempt, transformed: null, changed: false, protocol: null });
      }
      const attemptRequest = buildForwardRequest(request, { body, identityEncoding: bufferedRetry || streamRequest });
      let response;
      try {
        response = await send(attemptRequest);
      } catch (error) {
        if (signal?.aborted) return { response: null, meta: metaFor({ aborted: true }) };
        throw error;
      }
      if (streamRequest) {
        const outcome = await forwardStreamAttempt(response, {
          protocol: protocolUsed,
          attempt,
          streamRetry,
          loopCount,
          startedAt,
          attemptBudgetMs,
          streamConfig,
          signal,
          hooks,
        });
        if (outcome.retry) continue;
        return { response: outcome.response, meta: metaFor({ stream: true, ...(outcome.meta ?? {}) }) };
      }
      if (!bufferedRetry) {
        const outcome = await forwardSimpleResult(response, { protocol: protocolUsed, attempt, streamConfig, signal, hooks });
        return { response: outcome.response, meta: metaFor(outcome.meta ?? {}) };
      }
      const outcome = await forwardBufferedAttempt(response, {
        protocol: protocolUsed,
        attempt,
        attempts,
        startedAt,
        attemptBudgetMs,
        maxRetryBytes,
        streamConfig,
        signal,
        hooks,
      });
      if (outcome.retry) continue;
      if (outcome.meta?.aborted) return { response: null, meta: metaFor({ aborted: true, stream: false }) };
      return { response: outcome.response, meta: metaFor({ ...(outcome.meta ?? {}), explicitRung: true }) };
    }
    return { response: null, meta: metaFor({ aborted: Boolean(signal?.aborted), explicitRung: true }) };
  }

  return {
    version: REQUEST_ENGINE_VERSION,
    fetch: send,
    matchEndpoint,
    resolveProtocol,
    adapterFor,
    transformProtocol,
    transformUrl,
    readAnswer,
    inspectPayload,
    responseMetaOf,
    resolveRequestId,
    process,
    forward,
  };
}
