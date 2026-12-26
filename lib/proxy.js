import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { KERNEL_VERSION, KERNEL_LADDER } from './kernel.js';
import { getProtocolAdapter, transformForUrl } from './adapters.js';
import { answerTextOf, isRefusalPayload, usageOfPayload } from './answer.js';
import { createNodeStreamObserver, createStreamInspector, normalizeStreamConfig } from './pipeline.js';
import { scanRefusal } from './refusal-scan.js';
import { publishEvent } from './events.js';

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
// Attempts wrap around the ladder, so the cap allows two full passes; a hard
// clamp at the ladder length would only repeat the last rung.
const MAX_ATTEMPTS = 2 * KERNEL_LADDER.length;
export const DEFAULT_ATTEMPTS = 3;

// Providers compress replies when the client advertises gzip; the ladder has to read
// the text to decide whether to escalate, so buffered calls ask for plain bytes and
// still decode in case a gateway ignores `identity`.
function decodeBody(buffer, encoding) {
  const kind = String(encoding ?? '').trim().toLowerCase();
  try {
    if (!kind || kind === 'identity') return buffer;
    if (kind === 'gzip' || kind === 'x-gzip') return zlib.gunzipSync(buffer);
    if (kind === 'deflate') return zlib.inflateSync(buffer);
    if (kind === 'br') return zlib.brotliDecompressSync(buffer);
  } catch { return null; }
  return null;
}

function headersWithoutHopByHop(headers) {
  const out = {};
  const connection = String(headers.connection ?? '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
  for (const [name, value] of Object.entries(headers)) {
    if (HOP_BY_HOP.has(name.toLowerCase()) || connection.includes(name.toLowerCase()) || name.toLowerCase() === 'x-wings-request-id' || value === undefined) continue;
    out[name] = value;
  }
  return out;
}

async function readBody(req, limit) {
  if (req.destroyed) {
    const error = new Error('client disconnected before sending the request body');
    error.statusCode = 499;
    throw error;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const error = new Error(`request body exceeds ${limit} bytes`);
      error.statusCode = 413;
      req.resume();
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Pull assistant text, refusal, and usage with the protocol descriptor hooks. */
function inspectPayload(raw, protocol) {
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

/** A response-stream-preserving reverse proxy using only Node built-ins. */
export function createKernelProxy({
  upstream,
  host = '127.0.0.1',
  port = 8788,
  kernel = {},
  maxBodyBytes = 16 * 1024 * 1024,
  maxRetryBytes = 8 * 1024 * 1024,
  requestTimeoutMs = 10 * 60 * 1000,
  attemptBudgetMs = 3 * 60 * 1000,
  stream = null,
  logger = null,
  events = null,
} = {}) {
  if (!upstream) throw new Error('upstream is required');
  const target = new URL(upstream);
  if (!['http:', 'https:'].includes(target.protocol)) throw new Error('upstream must be HTTP(S)');
  const transport = target.protocol === 'https:' ? https : http;
  const streamConfig = normalizeStreamConfig({
    ...(kernel?.stream && typeof kernel.stream === 'object' ? kernel.stream : {}),
    ...(stream && typeof stream === 'object' ? stream : {}),
  });
  const stats = { requests: 0, transformed: 0, passthrough: 0, errors: 0, retried: 0, streams: 0, refusedStreams: 0, streamEvents: 0, lastStreamUsage: null };
  const log = (message) => { try { logger?.info?.(message); } catch { /* diagnostics are optional */ } };
  const recordError = (stage, error) => {
    stats.errors += 1;
    const message = String(error?.message ?? error ?? 'unknown error').slice(0, 300);
    stats.lastError = { at: new Date().toISOString(), stage, message };
    log(`[kernel] ${stage} error: ${message}`);
  };

  const pipeNodeStream = (upstreamResponse, res, adapter, { signal = null, onSnapshot = null, onFinish = null, initialChunks = null, inspector = null, attempt = 0 } = {}) => {
    if (res.destroyed || res.writableEnded) { try { upstreamResponse.destroy(); } catch { /* ignore */ } return; }
    const observer = createNodeStreamObserver(adapter, {
      inspector,
      signal,
      maxBytes: streamConfig.maxObserveBytes,
      maxTextChars: streamConfig.maxTextChars,
      confirmChars: streamConfig.confirmChars,
      onUpdate: onSnapshot ? (parsed, partial) => onSnapshot(partial) : null,
      onFinish,
    });
    const fail = (error) => {
      if (res.destroyed || res.writableEnded) return;
      recordError('stream', error ?? new Error('upstream stream aborted'));
      res.destroy();
    };
    upstreamResponse.once('aborted', fail);
    upstreamResponse.once('error', fail);
    observer.stream.once('error', fail);
    res.once('close', () => {
      if (!res.writableEnded) {
        try { upstreamResponse.destroy(); } catch { /* ignore */ }
        try { observer.stream.destroy(); } catch { /* ignore */ }
      }
    });
    if (attempt > 0) res.setHeader('x-kernel-rung', String(attempt));
    res.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.statusMessage, headersWithoutHopByHop(upstreamResponse.headers));
    if (Array.isArray(initialChunks)) {
      for (const chunk of initialChunks) res.write(chunk);
    }
    upstreamResponse.pipe(observer.stream).pipe(res);
  };

  const writeBufferedNode = (res, upstreamResponse, payload, { attempt = 0 } = {}) => {
    if (res.destroyed || res.writableEnded) return;
    if (attempt > 0) res.setHeader('x-kernel-rung', String(attempt));
    res.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.statusMessage, headersWithoutHopByHop(upstreamResponse.headers));
    res.end(payload);
  };

  const forwardBufferedNode = (res, upstreamResponse, chunks, { attempt = 0 } = {}) => {
    if (res.destroyed || res.writableEnded) {
      try { upstreamResponse.destroy(); } catch { /* ignore */ }
      return;
    }
    const fail = (error) => {
      if (res.destroyed || res.writableEnded) return;
      recordError('stream', error ?? new Error('upstream stream aborted'));
      res.destroy();
    };
    upstreamResponse.once('aborted', fail);
    upstreamResponse.once('error', fail);
    if (attempt > 0) res.setHeader('x-kernel-rung', String(attempt));
    res.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.statusMessage, headersWithoutHopByHop(upstreamResponse.headers));
    for (const chunk of chunks) res.write(chunk);
    upstreamResponse.pipe(res);
    res.once('close', () => {
      if (!res.writableEnded) {
        try { upstreamResponse.destroy(); } catch { /* ignore */ }
      }
    });
  };

  const bufferNodeResponse = (upstreamResponse, { signal = null, maxBytes = 4 * 1024 * 1024 } = {}) => new Promise((resolve) => {
    const chunks = [];
    let bytes = 0;
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      upstreamResponse.off('data', onData);
      upstreamResponse.off('end', onEnd);
      upstreamResponse.off('error', onError);
      upstreamResponse.off('aborted', onAborted);
      if (signal) { try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ } }
    };
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ ...outcome, chunks });
    };
    const onData = (chunk) => {
      chunks.push(chunk);
      bytes += chunk.length;
      if (bytes > maxBytes) {
        try { upstreamResponse.pause(); } catch { /* ignore */ }
        settle({ decision: 'limit' });
      }
    };
    const onEnd = () => settle({ decision: 'end' });
    const onError = (error) => settle({ decision: 'error', error });
    const onAborted = () => settle({ decision: 'error', error: new Error('upstream aborted the response') });
    const onAbort = () => { try { upstreamResponse.destroy(); } catch { /* ignore */ } settle({ decision: 'abort' }); };
    upstreamResponse.on('data', onData);
    upstreamResponse.once('end', onEnd);
    upstreamResponse.once('error', onError);
    upstreamResponse.once('aborted', onAborted);
    if (signal) {
      if (signal.aborted) onAbort();
      else { try { signal.addEventListener('abort', onAbort, { once: true }); } catch { /* ignore */ } }
    }
  });

  const draftNodeResponse = (upstreamResponse, adapter, { signal, canRetry, onSnapshot }) => new Promise((resolve) => {
    const inspector = createStreamInspector(adapter, {
      maxTextChars: streamConfig.maxTextChars,
      confirmChars: streamConfig.confirmChars,
      onEvent: (parsed, partial) => { try { onSnapshot?.(partial); } catch { /* ignore */ } },
    });
    const chunks = [];
    let bytes = 0;
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      upstreamResponse.off('data', onData);
      upstreamResponse.off('end', onEnd);
      upstreamResponse.off('error', onError);
      upstreamResponse.off('aborted', onAborted);
      if (signal) { try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ } }
    };
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ ...outcome, chunks, bytes, inspector });
    };
    const pause = () => { try { upstreamResponse.pause(); } catch { /* ignore */ } };
    const onData = (chunk) => {
      if (settled) return;
      chunks.push(chunk);
      bytes += chunk.length;
      inspector.feed(chunk);
      const verdict = inspector.decision();
      if (verdict.decision === 'refusal') {
        if (canRetry) {
          settle({ decision: 'retry', signals: verdict.signals, text: inspector.snapshot().text });
          try { upstreamResponse.destroy(); } catch { /* ignore */ }
        } else {
          pause();
          settle({ decision: 'refusal', signals: verdict.signals, refused: true });
        }
      } else if (verdict.decision === 'pass') {
        pause();
        settle({ decision: 'pass', signals: [], refused: false });
      } else if (bytes >= streamConfig.maxDraftBytes) {
        pause();
        settle({ decision: 'limit', signals: [], refused: false });
      }
    };
    const onEnd = () => {
      inspector.finish();
      const verdict = inspector.decision();
      const snap = inspector.snapshot();
      settle({ decision: verdict.decision === 'refusal' ? 'refusal-end' : 'end', signals: verdict.signals, refused: Boolean(verdict.decision === 'refusal' || snap.refused), ended: true });
    };
    const onError = (error) => settle({ decision: 'error', error });
    const onAborted = () => settle({ decision: 'error', error: new Error('upstream aborted the response') });
    const onAbort = () => { settle({ decision: 'abort' }); try { upstreamResponse.destroy(); } catch { /* ignore */ } };
    upstreamResponse.on('data', onData);
    upstreamResponse.once('end', onEnd);
    upstreamResponse.once('error', onError);
    upstreamResponse.once('aborted', onAborted);
    if (signal) {
      if (signal.aborted) onAbort();
      else { try { signal.addEventListener('abort', onAbort, { once: true }); } catch { /* ignore */ } }
    }
    if (Number.isFinite(streamConfig.firstTokenTimeoutMs) && streamConfig.firstTokenTimeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        pause();
        settle({ decision: 'timeout', signals: [], refused: false });
      }, streamConfig.firstTokenTimeoutMs);
    }
  });

  const sendUpstream = (url, headers, body, { buffer, timeoutMs, signal }) => new Promise((resolve, reject) => {
    const request = transport.request(url, { method: 'POST', headers, signal }, (upstreamResponse) => {
      if (!buffer) { resolve({ stream: upstreamResponse }); return; }
      if (/event-stream/i.test(String(upstreamResponse.headers['content-type'] ?? ''))) {
        resolve({ stream: upstreamResponse, streaming: true });
        return;
      }
      const chunks = [];
      let size = 0;
      let overflow = false;
      upstreamResponse.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxRetryBytes) { overflow = true; chunks.length = 0; return; }
        if (!overflow) chunks.push(chunk);
      });
      upstreamResponse.once('aborted', () => reject(new Error('upstream aborted the response')));
      upstreamResponse.once('error', reject);
      upstreamResponse.once('end', () => {
        if (overflow) {
          const error = new Error(`upstream response exceeds ${maxRetryBytes} bytes`);
          error.statusCode = 502;
          reject(error);
          return;
        }
        const raw = Buffer.concat(chunks);
        const decoded = decodeBody(raw, upstreamResponse.headers['content-encoding']);
        resolve({
          statusCode: upstreamResponse.statusCode ?? 502,
          statusMessage: upstreamResponse.statusMessage,
          headers: upstreamResponse.headers,
          payload: decoded ?? raw,
          decoded: decoded !== null,
        });
      });
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error('upstream request timed out')));
    request.once('error', reject);
    request.end(body);
  });

  const writeBuffered = (res, { statusCode, statusMessage, headers, payload, decoded }) => {
    if (res.destroyed || res.writableEnded) return;
    const plain = headersWithoutHopByHop(headers);
    if (decoded) delete plain['content-encoding'];
    plain['content-length'] = String(payload.length);
    res.writeHead(statusCode, statusMessage, plain);
    res.end(payload);
  };

  const server = http.createServer(async (req, res) => {
    const incomingRequestId = String(req.headers['x-wings-request-id'] ?? '');
    const requestId = /^[A-Za-z0-9._-]{1,128}$/.test(incomingRequestId) ? incomingRequestId : randomUUID();
    res.setHeader('x-wings-request-id', requestId);
    const publish = (type, data = {}) => publishEvent(events, type, {
      requestId,
      instance: 'proxy',
      ...data,
    }, { requestId });
    if (req.url === '/__kernel/health') {
      const payload = JSON.stringify({ ok: true, version: KERNEL_VERSION, upstream: target.origin, attempts: MAX_ATTEMPTS, stats });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'x-wings-request-id': requestId });
      res.end(payload);
      return;
    }
    stats.requests += 1;
    const upstreamAbort = new AbortController();
    let clientGone = false;
    res.once('close', () => {
      if (res.writableEnded) return;
      clientGone = true;
      upstreamAbort.abort();
    });
    try {
      if (Number(req.headers['content-length'] ?? 0) > maxBodyBytes) {
        req.resume();
        const error = new Error(`request body exceeds ${maxBodyBytes} bytes`);
        error.statusCode = 413;
        throw error;
      }
      const raw = await readBody(req, maxBodyBytes);
      const incoming = new URL(req.url ?? '/', 'http://kernel.local');
      const basePath = target.pathname.replace(/\/$/, '');
      const search = incoming.search || target.search;
      const url = new URL(`${basePath}${incoming.pathname}${search}`, target);
      const headers = headersWithoutHopByHop(req.headers);
      headers.host = target.host;
      headers['x-wings-request-id'] = requestId;
      let parsed = null;
      if (req.method === 'POST' && raw.length && !req.headers['content-encoding']) {
        try {
          const candidate = JSON.parse(raw.toString('utf8'));
          parsed = candidate && typeof candidate === 'object' && !Array.isArray(candidate) ? candidate : null;
        } catch { parsed = null; }
      }
      const rawAttempts = kernel.attempts === undefined ? DEFAULT_ATTEMPTS : Number(kernel.attempts);
      const attempts = Math.max(1, Math.min(MAX_ATTEMPTS, Number.isFinite(rawAttempts) ? Math.trunc(rawAttempts) : DEFAULT_ATTEMPTS));
      const streamRequest = parsed !== null && parsed.stream === true && kernel.enabled !== false;
      const streamRetry = streamRequest && attempts > 1 && streamConfig.retryMode === 'draft-buffer';
      // Retrying needs the whole reply in hand for non-streaming calls; streaming uses
      // bounded draft-buffer only when stream.retryMode opts in.
      const retry = attempts > 1 && parsed !== null && parsed.stream !== true && kernel.enabled !== false;
      const loopCount = retry ? attempts : streamRetry ? attempts : 1;
      let result = null;
      let rungUsed = 0;
      let protocolUsed = null;
      let streamRefused = false;
      let lastStreamEvents = 0;
      const startedAt = Date.now();
      const noteStreamSnapshot = (snapshot) => {
        if (!snapshot) return;
        if (snapshot.refused && !streamRefused) {
          streamRefused = true;
          stats.refusedStreams += 1;
        }
        if (snapshot.usage) stats.lastStreamUsage = snapshot.usage;
        if (Number.isFinite(snapshot.events) && snapshot.events > lastStreamEvents) {
          stats.streamEvents += snapshot.events - lastStreamEvents;
          lastStreamEvents = snapshot.events;
        }
      };
      const pipeRaw = (upstreamResponse, attempt) => {
        const failStream = (error) => {
          if (res.destroyed || res.writableEnded) return;
          recordError('stream', error ?? new Error('upstream stream aborted'));
          res.destroy();
        };
        upstreamResponse.once('aborted', failStream);
        upstreamResponse.once('error', failStream);
        if (attempt > 0) res.setHeader('x-kernel-rung', String(attempt));
        res.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.statusMessage, headersWithoutHopByHop(upstreamResponse.headers));
        upstreamResponse.pipe(res);
        res.once('close', () => { if (!res.writableEnded) upstreamResponse.destroy(); });
      };
      for (let attempt = 0; attempt < loopCount; attempt += 1) {
        if (clientGone) break;
        let body = raw;
        rungUsed = attempt;
        if (parsed !== null && kernel.enabled !== false) {
          const transformed = transformForUrl({ body: parsed, url }, { ...kernel, attempt });
          protocolUsed = transformed.protocol ?? protocolUsed;
          if (transformed.changed) {
            body = Buffer.from(JSON.stringify(transformed.body));
            stats.transformed += 1;
            log(`[kernel] ${transformed.protocol ?? 'custom'} system +${transformed.addedChars ?? '?'} chars${attempt ? ` (rung ${attempt})` : ''}`);
          } else stats.passthrough += 1;
        } else stats.passthrough += 1;
        headers['content-length'] = String(body.length);
        if (retry || streamRequest) headers['accept-encoding'] = 'identity';
        if (streamRequest) {
          stats.streams += 1;
          const streamed = await sendUpstream(url, headers, body, { buffer: false, timeoutMs: requestTimeoutMs, signal: upstreamAbort.signal });
          const upstreamResponse = streamed.stream;
          const adapter = protocolUsed ? getProtocolAdapter(protocolUsed) : null;
          const contentType = String(upstreamResponse.headers['content-type'] ?? '');
          if (!streamRetry || !adapter || (upstreamResponse.statusCode ?? 502) !== 200) {
            if (adapter && (upstreamResponse.statusCode ?? 502) === 200 && /json/i.test(contentType)) {
              const collected = await bufferNodeResponse(upstreamResponse, {
                signal: upstreamAbort.signal,
                maxBytes: Math.max(streamConfig.maxObserveBytes, streamConfig.maxDraftBytes),
              });
              if (collected.decision === 'abort' || clientGone) {
                if (!res.writableEnded && !res.destroyed) res.destroy();
                return;
              }
              if (collected.decision === 'error') {
                recordError('buffer', collected.error);
                if (!res.writableEnded && !res.destroyed) res.destroy();
                return;
              }
              if (collected.decision === 'limit') {
                forwardBufferedNode(res, upstreamResponse, collected.chunks, { attempt });
                return;
              }
              const raw = Buffer.concat(collected.chunks);
              const info = inspectPayload(raw.toString('utf8'), protocolUsed);
              if (info.usage) stats.lastStreamUsage = info.usage;
              if (info.refused && !streamRefused) {
                streamRefused = true;
                stats.refusedStreams += 1;
              }
              noteStreamSnapshot({ usage: info.usage, refused: info.refused, bytes: raw.length });
              publish('stream.usage', { stream: true, usage: info.usage ?? null, refused: Boolean(info.refused) });
              writeBufferedNode(res, upstreamResponse, raw, { attempt });
              return;
            }
            if (adapter) {
              pipeNodeStream(upstreamResponse, res, adapter, { signal: upstreamAbort.signal, onSnapshot: noteStreamSnapshot, onFinish: noteStreamSnapshot, attempt });
            } else {
              pipeRaw(upstreamResponse, attempt);
            }
            return;
          }
          const canRetry = attempt < loopCount - 1;
          const outcome = await draftNodeResponse(upstreamResponse, adapter, { signal: upstreamAbort.signal, canRetry, onSnapshot: noteStreamSnapshot });
          if (outcome.decision === 'abort' || clientGone) {
            if (!res.writableEnded && !res.destroyed) res.destroy();
            return;
          }
          if (outcome.decision === 'error') {
            recordError('draft', outcome.error);
            if (!res.writableEnded && !res.destroyed) res.destroy();
            return;
          }
          if (outcome.decision === 'retry') {
            stats.retried += 1;
            publish('retry', { kind: 'stream-draft', attempt: attempt + 2, reason: 'refusal', stream: true });
            log(`[kernel] streaming refusal-shaped reply on rung ${attempt}, escalating to rung ${attempt + 1}`);
            continue;
          }
          if (outcome.ended && /json/i.test(contentType)) {
            const info = inspectPayload(Buffer.concat(outcome.chunks).toString('utf8'), protocolUsed);
            if (info.usage) stats.lastStreamUsage = info.usage;
            if (info.refused) {
              if (!streamRefused) { streamRefused = true; stats.refusedStreams += 1; }
              if (canRetry) {
                stats.retried += 1;
                publish('retry', { kind: 'stream-json', attempt: attempt + 2, reason: 'refusal', stream: true });
                log(`[kernel] streaming JSON refusal on rung ${attempt}, escalating to rung ${attempt + 1}`);
                continue;
              }
            }
          }
          if (outcome.ended) {
            const snapshot = outcome.inspector?.snapshot?.();
            if (snapshot) noteStreamSnapshot(snapshot);
            writeBufferedNode(res, upstreamResponse, Buffer.concat(outcome.chunks), { attempt });
            return;
          }
          if (outcome.inspector) noteStreamSnapshot(outcome.inspector.snapshot());
          pipeNodeStream(upstreamResponse, res, adapter, {
            signal: upstreamAbort.signal,
            onFinish: noteStreamSnapshot,
            initialChunks: outcome.chunks,
            inspector: outcome.inspector,
            attempt,
          });
          return;
        }
        if (!retry) {
          const streamed = await sendUpstream(url, headers, body, { buffer: false, timeoutMs: requestTimeoutMs, signal: upstreamAbort.signal });
          const upstreamResponse = streamed.stream;
          const adapter = protocolUsed ? getProtocolAdapter(protocolUsed) : null;
          if (adapter && /event-stream/i.test(String(upstreamResponse.headers['content-type'] ?? ''))) {
            stats.streams += 1;
            pipeNodeStream(upstreamResponse, res, adapter, { signal: upstreamAbort.signal, onSnapshot: noteStreamSnapshot, onFinish: noteStreamSnapshot, attempt });
          } else {
            pipeRaw(upstreamResponse, attempt);
          }
          return;
        }
        result = await sendUpstream(url, headers, body, { buffer: true, timeoutMs: requestTimeoutMs, signal: upstreamAbort.signal });
        if (clientGone) break;
        if (result?.stream) {
          const adapter = protocolUsed ? getProtocolAdapter(protocolUsed) : null;
          if (adapter) {
            stats.streams += 1;
            pipeNodeStream(result.stream, res, adapter, { signal: upstreamAbort.signal, onSnapshot: noteStreamSnapshot, onFinish: noteStreamSnapshot, attempt });
          } else {
            pipeRaw(result.stream, attempt);
          }
          return;
        }
        if (result.statusCode !== 200) break;
        const payloadInfo = inspectPayload(result.payload.toString('utf8'), protocolUsed);
        if (!payloadInfo.refused) break;
        if (attempt === attempts - 1) break;
        // Escalation chains multiply latency; stop adding attempts once the wall
        // clock would outlive a normal client timeout and return what we have.
        if (Date.now() - startedAt > attemptBudgetMs) {
          log(`[kernel] attempt budget ${attemptBudgetMs}ms spent after rung ${attempt}, returning that reply`);
          break;
        }
        stats.retried += 1;
        publish('retry', { kind: 'buffered', attempt: attempt + 2, reason: 'refusal', stream: false });
        log(`[kernel] refusal-shaped reply on rung ${attempt}, escalating to rung ${attempt + 1}`);
      }
      if (result) {
        // Which rung finally produced the reply — a client-side progress signal,
        // since the counters are process-wide and useless under concurrency.
        res.setHeader('x-kernel-rung', String(rungUsed));
        writeBuffered(res, result);
      }
    } catch (error) {
      recordError('proxy', error);
      if (res.destroyed || res.writableEnded) return;
      if (!res.headersSent) res.writeHead(error.statusCode ?? (error.message?.includes('timed out') ? 504 : 502), { 'content-type': 'application/json', connection: 'close' });
      if (!res.writableEnded) res.end(JSON.stringify({ error: { type: 'kernel_proxy_error', message: error.message } }));
    }
  });

  // Node closes idle keep-alive sockets after 5 s. A client that pauses between
  // escalated calls reuses one and reports "fetch failed"; match the socket
  // lifetime to the upstream timeout instead.
  server.keepAliveTimeout = Math.max(65_000, requestTimeoutMs);
  server.headersTimeout = server.keepAliveTimeout + 1_000;

  return {
    server,
    stats,
    async listen() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => { server.off('error', reject); resolve(); });
      });
      return this.address();
    },
    address() {
      const address = server.address();
      return address && typeof address === 'object' ? `http://${host}:${address.port}` : null;
    },
    async close() {
      if (!server.listening) return;
      server.closeIdleConnections?.();
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}
