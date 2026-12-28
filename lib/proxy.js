import http from 'node:http';
import https from 'node:https';
import { KERNEL_VERSION } from './kernel.js';
import { createRequestEngine, resolveRequestId, MAX_ATTEMPTS, DEFAULT_PROXY_ATTEMPTS, clampProxyAttempts } from './request-engine.js';
import { publishEvent } from './events.js';

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
export { DEFAULT_PROXY_ATTEMPTS as DEFAULT_ATTEMPTS };

function headersWithoutHopByHop(headers) {
  const out = {};
  const connection = String(headers?.connection ?? '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
  for (const [name, value] of Object.entries(headers ?? {})) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || connection.includes(lower) || lower === 'x-wings-request-id' || value === undefined) continue;
    out[name] = value;
  }
  return out;
}

function nodeHeadersFromWeb(headers) {
  const out = {};
  const cookies = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : null;
  for (const [name, value] of headers) {
    if (name === 'set-cookie' && cookies?.length) { out[name] = cookies; continue; }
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

/** Minimal fetch-compatible transport over node:http(s), returning Web Responses. */
function createNodeFetch(transport, { requestTimeoutMs }) {
  return async function nodeFetch(request) {
    const url = new URL(request.url);
    const headers = {};
    for (const [name, value] of request.headers) headers[name] = value;
    let body = null;
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      body = Buffer.from(await request.arrayBuffer());
    }
    return await new Promise((resolve, reject) => {
      let settled = false;
      const rejectOnce = (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      const req = transport.request(url, { method: request.method || 'POST', headers, signal: request.signal }, (res) => {
        const status = res.statusCode ?? 502;
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          if (Array.isArray(value)) {
            for (const item of value) responseHeaders.append(name, String(item));
          } else {
            responseHeaders.set(name, String(value));
          }
        }
        const nullBody = status === 204 || status === 205 || status === 304;
        let stream = null;
        let resumeUpstream = () => {};
        if (nullBody) {
          res.resume();
        } else {
          stream = new ReadableStream({
            start(controller) {
              let closed = false;
              let paused = false;
              let cleanup = () => {};
              const fail = (error) => {
                if (closed) return;
                closed = true;
                cleanup();
                try { controller.error(error); } catch { /* already closed */ }
              };
              const onData = (chunk) => {
                if (closed) return;
                try { controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)); } catch { /* ignore */ }
                if (controller.desiredSize !== null && controller.desiredSize <= 0) {
                  paused = true;
                  try { res.pause(); } catch { /* ignore */ }
                }
              };
              resumeUpstream = () => {
                if (!paused) return;
                paused = false;
                try { res.resume(); } catch { /* ignore */ }
              };
              const onEnd = () => {
                if (closed) return;
                closed = true;
                cleanup();
                try { controller.close(); } catch { /* ignore */ }
              };
              const onAborted = () => fail(new Error('upstream stream aborted'));
              const onError = (error) => fail(error ?? new Error('upstream stream aborted'));
              cleanup = () => {
                res.off('data', onData);
                res.off('end', onEnd);
                res.off('error', onError);
                res.off('aborted', onAborted);
              };
              res.on('data', onData);
              res.once('end', onEnd);
              res.once('error', onError);
              res.once('aborted', onAborted);
            },
            pull() {
              resumeUpstream();
            },
            cancel(reason) {
              try { res.destroy(reason instanceof Error ? reason : undefined); } catch { /* ignore */ }
            },
          });
        }
        if (settled) {
          try { res.destroy(); } catch { /* ignore */ }
          return;
        }
        settled = true;
        resolve(new Response(stream, { status, statusText: res.statusMessage ?? '', headers: responseHeaders }));
      });
      req.setTimeout(requestTimeoutMs, () => req.destroy(new Error('upstream request timed out')));
      req.once('error', (error) => rejectOnce(error));
      if (body && body.length) req.end(body);
      else req.end();
    });
  };
}

async function pipeWebBody(body, res) {
  const reader = body.getReader();
  let clientClosed = false;
  const onClose = () => {
    clientClosed = true;
    try { reader.cancel('client disconnected')?.catch?.(() => {}); } catch { /* ignore */ }
  };
  res.once('close', onClose);
  try {
    for (;;) {
      if (clientClosed || res.destroyed || res.writableEnded) {
        try { await reader.cancel(); } catch { /* ignore */ }
        return;
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (clientClosed || res.destroyed || res.writableEnded) {
        try { await reader.cancel(); } catch { /* ignore */ }
        return;
      }
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      if (!res.write(chunk)) {
        await new Promise((resolve) => {
          const finish = () => {
            res.off('drain', finish);
            res.off('close', finish);
            res.off('error', finish);
            resolve();
          };
          res.once('drain', finish);
          res.once('close', finish);
          res.once('error', finish);
        });
      }
    }
    if (!clientClosed && !res.writableEnded) res.end();
  } catch (error) {
    if (clientClosed || res.destroyed) return;
    throw error;
  } finally {
    res.off('close', onClose);
  }
}

async function writeWebResponse(res, response, meta) {
  if (!response) return;
  if (res.destroyed || res.writableEnded) {
    try { await response.body?.cancel?.(); } catch { /* ignore */ }
    return;
  }
  if (meta?.explicitRung || (Number.isFinite(meta?.attempt) && meta.attempt > 0)) {
    res.setHeader('x-kernel-rung', String(meta.attempt));
  }
  const outHeaders = headersWithoutHopByHop(nodeHeadersFromWeb(response.headers));
  res.writeHead(response.status ?? 502, response.statusText || undefined, outHeaders);
  if (!response.body) {
    res.end();
    return;
  }
  await pipeWebBody(response.body, res);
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
  authorize = null,
  instance = 'proxy',
  control = null,
} = {}) {
  if (!upstream) throw new Error('upstream is required');
  const target = new URL(upstream);
  if (!['http:', 'https:'].includes(target.protocol)) throw new Error('upstream must be HTTP(S)');
  const transport = target.protocol === 'https:' ? https : http;
  const stats = { requests: 0, transformed: 0, passthrough: 0, errors: 0, retried: 0, streams: 0, refusedStreams: 0, streamEvents: 0, lastStreamUsage: null };
  const log = (message) => { try { logger?.info?.(message); } catch { /* diagnostics are optional */ } };
  const recordError = (stage, error) => {
    stats.errors += 1;
    const message = String(error?.message ?? error ?? 'unknown error').slice(0, 300);
    stats.lastError = { at: new Date().toISOString(), stage, message };
    log(`[kernel] ${stage} error: ${message}`);
  };
  const engine = createRequestEngine({
    fetchImpl: createNodeFetch(transport, { requestTimeoutMs }),
    logger,
  });

  const server = http.createServer(async (req, res) => {
    const incomingRequestId = String(req.headers['x-wings-request-id'] ?? '');
    const requestId = resolveRequestId(incomingRequestId);
    res.setHeader('x-wings-request-id', requestId);
    if (typeof control === 'function') {
      try {
        if (await control(req, res) === true) return;
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { type: 'worker_control_error', message: String(error?.message ?? error).slice(0, 200) } }));
        } else if (!res.writableEnded) res.destroy();
        return;
      }
    }
    const publish = (type, data = {}) => publishEvent(events, type, {
      requestId,
      instance,
      ...data,
    }, { requestId });
    if (typeof authorize === 'function') {
      let allowed = false;
      try { allowed = authorize(req) === true; } catch { allowed = false; }
      if (!allowed) {
        try { req.resume?.(); } catch { /* drain the rejected body */ }
        const payload = JSON.stringify({ error: { type: 'worker_auth_error', message: 'worker token required' } });
        res.writeHead(401, {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          'www-authenticate': 'Bearer realm="wings-worker"',
          'x-wings-request-id': requestId,
        });
        res.end(payload);
        return;
      }
    }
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
    let streamRefused = false;
    let lastStreamEvents = 0;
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
      const url = new URL(target.href);
      url.pathname = `${basePath}${incoming.pathname}`;
      url.search = search;
      const headers = headersWithoutHopByHop(req.headers);
      headers.host = target.host;
      headers['x-wings-request-id'] = requestId;
      // Convert the Node request to a Web Request; the shared engine parses/transforms it.
      const webRequest = new Request(url, {
        method: req.method || 'POST',
        headers,
        ...(raw.length ? { body: raw } : {}),
        signal: upstreamAbort.signal,
      });
      const attempts = clampProxyAttempts(kernel.attempts);
      const result = await engine.forward({
        request: webRequest,
        rawBody: raw,
        url: url.href,
        kernel,
        attempts,
        attemptBudgetMs,
        maxRetryBytes,
        stream,
        hooks: {
          onTransform: ({ attempt, transformed, changed, protocol, addedChars }) => {
            if (changed) {
              stats.transformed += 1;
              log(`[kernel] ${protocol ?? 'custom'} system +${addedChars ?? '?'} chars${attempt ? ` (rung ${attempt})` : ''}`);
            } else {
              stats.passthrough += 1;
            }
          },
          onRetry: (info) => {
            stats.retried += 1;
            publish('retry', info);
            const rung = Math.max(0, Number(info?.attempt ?? 2) - 2);
            if (info?.kind === 'buffered') {
              log(`[kernel] refusal-shaped reply on rung ${rung}, escalating to rung ${rung + 1}`);
            } else if (info?.kind === 'stream-draft' || info?.kind === 'stream-json') {
              log(`[kernel] streaming refusal-shaped reply on rung ${rung}, escalating to rung ${rung + 1}`);
            }
          },
          onAttemptBudget: ({ attempt, budgetMs }) => {
            log(`[kernel] attempt budget ${budgetMs}ms spent after rung ${attempt}, returning that reply`);
          },
          onStreamAttempt: () => { stats.streams += 1; },
          onStreamSnapshot: noteStreamSnapshot,
          onJsonStream: ({ info, bytes }) => {
            if (info.usage) stats.lastStreamUsage = info.usage;
            if (info.refused && !streamRefused) {
              streamRefused = true;
              stats.refusedStreams += 1;
            }
            noteStreamSnapshot({ usage: info.usage, refused: info.refused, bytes });
            publish('stream.usage', { stream: true, usage: info.usage ?? null, refused: Boolean(info.refused) });
          },
        },
      });
      if (!result?.response) {
        if (result?.meta?.aborted || clientGone) {
          if (!res.writableEnded && !res.destroyed) res.destroy();
          return;
        }
        throw new Error('upstream response unavailable');
      }
      try {
        await writeWebResponse(res, result.response, result.meta);
      } catch (error) {
        if (!error.stage) error.stage = 'stream';
        throw error;
      }
    } catch (error) {
      const stage = error?.stage ?? 'proxy';
      recordError(stage, error);
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const status = error.statusCode ?? (String(error?.message ?? '').includes('timed out') ? 504 : 502);
      res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ error: { type: 'kernel_proxy_error', message: error.message } }));
    }
  });

  // Node closes idle keep-alive sockets after 5 s. Match the socket lifetime
  // to the upstream timeout so escalated calls can reuse one connection.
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
    async close({ timeoutMs = 1000 } = {}) {
      if (!server.listening) return;
      server.closeIdleConnections?.();
      const closing = new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      let timer = null;
      const force = new Promise((resolve) => {
        timer = setTimeout(() => {
          server.closeAllConnections?.();
          resolve();
        }, Math.max(0, Number(timeoutMs) || 0));
        timer.unref?.();
      });
      try {
        await Promise.race([closing, force]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  };
}
