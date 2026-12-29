import { bad, ok, sendJson } from './http.js';
import { formatEventSse, normalizeSlowConsumer, renderPrometheusMetrics } from '../events.js';
import { buildOtlpPayload, renderObservabilityPrometheus } from '../observability.js';

/** SSE event stream and operational metrics routes. */
export function eventRoutes({ transport, hub, bus, instanceId, logger }) {
  const resolveBus = () => bus ?? transport?.events ?? transport?.eventBus ?? hub?.events ?? null;

  const sseHandler = async (req, res, url) => {
    if (req?.aborted || res.destroyed || res.closed || res.writableEnded) return;
    const activeBus = resolveBus();
    if (!activeBus || activeBus.closed === true) {
      bad(res, 503, 'event bus unavailable', 'EVENTS_UNAVAILABLE');
      return;
    }
    if (typeof res.write !== 'function') {
      bad(res, 500, 'streaming response unavailable');
      return;
    }
    const requestHeaders = req?.headers && typeof req.headers === 'object' ? req.headers : {};
    const queryCursor = url.searchParams.get('cursor');
    const headerCursor = requestHeaders['last-event-id'] ?? requestHeaders['Last-Event-ID'];
    const hasHeaderCursor = headerCursor !== undefined && headerCursor !== null && String(headerCursor).trim() !== '';
    const hasQueryCursor = queryCursor !== null && String(queryCursor).trim() !== '';
    const rawCursor = hasHeaderCursor ? headerCursor : (hasQueryCursor ? queryCursor : 0);
    const cursorNumber = Number(rawCursor);
    const cursor = Number.isFinite(cursorNumber) && cursorNumber > 0 ? Math.trunc(cursorNumber) : 0;
    const scope = url.searchParams.get('scope') ?? '';
    const types = url.searchParams.get('types') ?? url.searchParams.get('type') ?? '';
    const requestId = url.searchParams.get('requestId') ?? '';
    const jobId = url.searchParams.get('jobId') ?? '';
    const policy = normalizeSlowConsumer(
      url.searchParams.get('slowConsumer')
        ?? url.searchParams.get('slow')
        ?? url.searchParams.get('overflow')
        ?? url.searchParams.get('policy')
        ?? activeBus.slowConsumer
        ?? 'disconnect',
      'disconnect',
    );
    const maxQueue = Number.isFinite(Number(activeBus.maxQueue)) && Number(activeBus.maxQueue) > 0 ? Math.trunc(Number(activeBus.maxQueue)) : 256;
    const maxBufferedBytes = Number.isFinite(Number(activeBus.maxBufferedBytes)) && Number(activeBus.maxBufferedBytes) > 0 ? Math.trunc(Number(activeBus.maxBufferedBytes)) : 64 * 1024;
    const filterOptions = { scope, types, requestId, jobId };
    const replay = activeBus.replay(cursor, filterOptions);

    let closed = false;
    let waitingDrain = false;
    let off = null;
    let heartbeat = null;
    const pending = [];
    let dropped = 0;

    const cleanup = () => {
      if (off) {
        try { off(); } catch { /* ignore */ }
        off = null;
      }
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      res.off?.('close', onClientClose);
      res.off?.('error', onResponseError);
      res.off?.('drain', onDrain);
      req?.off?.('aborted', onClientClose);
    };

    const stop = (reason, { end = true } = {}) => {
      if (closed) return;
      closed = true;
      cleanup();
      if (dropped > 0) {
        try { logger?.debug?.(`[wings] SSE stream closed (${reason}); dropped ${dropped} event(s)`); } catch { /* optional logging */ }
      }
      if (!end) return;
      try {
        if (!res.writableEnded) res.end?.();
      } catch { /* already gone */ }
    };

    const writeChunk = (chunk) => {
      try {
        return res.write(chunk);
      } catch {
        stop('write-error', { end: false });
        return false;
      }
    };

    function onClientClose() {
      stop('client-close', { end: false });
    }

    function onResponseError() {
      stop('response-error', { end: false });
    }

    const flushPending = () => {
      if (closed) return;
      while (pending.length && !closed) {
        const chunk = pending.shift();
        const writable = writeChunk(chunk);
        if (!writable) {
          waitingDrain = true;
          return;
        }
      }
      waitingDrain = false;
    };

    function onDrain() {
      if (closed) return;
      waitingDrain = false;
      flushPending();
    }

    const send = (chunk) => {
      if (closed) return false;
      if (pending.length || waitingDrain) {
        pending.push(chunk);
      } else {
        const writable = writeChunk(chunk);
        if (!writable) waitingDrain = true;
      }
      if (closed) return false;
      const buffered = Number(res.writableLength ?? 0);
      if (policy === 'disconnect') {
        if (pending.length > maxQueue || buffered > maxBufferedBytes) {
          stop('slow-consumer', { end: true });
          return false;
        }
      } else if (pending.length > maxQueue) {
        while (pending.length > maxQueue) {
          pending.shift();
          dropped += 1;
          activeBus.recordDropped?.(1);
        }
      }
      return true;
    };

    res.on?.('close', onClientClose);
    res.on?.('error', onResponseError);
    res.on?.('drain', onDrain);
    req?.on?.('aborted', onClientClose);

    res.statusCode = 200;
    res.setHeader?.('content-type', 'text/event-stream; charset=utf-8');
    res.setHeader?.('cache-control', 'no-cache, no-transform');
    res.setHeader?.('connection', 'keep-alive');
    res.setHeader?.('x-accel-buffering', 'no');
    res.setHeader?.('x-wings-instance', activeBus.instance ?? instanceId ?? 'default');
    res.setHeader?.('x-wings-slow-consumer', policy);
    res.setHeader?.('x-wings-cursor', String(replay.nextCursor));
    const stateMeta = replay.state ?? activeBus.state ?? null;
    res.setHeader?.('x-wings-durable', String(Boolean(replay.durable ?? activeBus.durable ?? stateMeta?.durable ?? false)));
    res.setHeader?.('x-wings-state-schema', String(replay.stateSchema ?? stateMeta?.schema ?? 'wings-state/v2'));
    res.setHeader?.('x-wings-event-schema', String(replay.schema ?? 'wings-event/v2'));
    if (replay.truncated) res.setHeader?.('x-wings-events-truncated', 'true');
    try { res.flushHeaders?.(); } catch { /* optional */ }
    try { res.socket?.setNoDelay?.(true); } catch { /* optional */ }

    for (const event of replay.events) {
      if (closed) break;
      if (!send(formatEventSse(event))) break;
    }
    if (closed) {
      cleanup();
      return;
    }

    off = activeBus.subscribe((event) => {
      if (closed) return;
      send(formatEventSse(event));
    }, { ...filterOptions, onClose: () => stop('bus-disposed', { end: true }) });
    if (closed) {
      cleanup();
      return;
    }

    const keepaliveMs = Number(activeBus.keepaliveMs);
    if (Number.isFinite(keepaliveMs) && keepaliveMs > 0) {
      heartbeat = setInterval(() => {
        if (closed || waitingDrain || pending.length) return;
        send(': keepalive\n\n');
      }, Math.max(100, Math.trunc(keepaliveMs)));
      heartbeat.unref?.();
    }
  };

  const metricsHandler = async (req, res, url) => {
    const activeBus = resolveBus();
    if (!activeBus) {
      bad(res, 503, 'event bus unavailable', 'EVENTS_UNAVAILABLE');
      return;
    }
    const metrics = typeof activeBus.metrics === 'function' ? activeBus.metrics() : null;
    if (!metrics) {
      bad(res, 503, 'metrics unavailable', 'METRICS_UNAVAILABLE');
      return;
    }
    const format = String(url.searchParams.get('format') ?? '').trim().toLowerCase();
    const accept = String(req?.headers?.accept ?? '').toLowerCase();
    if (format === 'json' || (!format && accept.includes('application/json'))) {
      sendJson(res, 200, { ok: true, value: metrics, ...metrics });
      return;
    }
    if (format === 'otlp') {
      let forecast = null;
      try {
        if (typeof transport?.observability === 'function') forecast = transport.observability({})?.forecast ?? null;
      } catch { /* forecast is optional for OTLP */ }
      const payload = buildOtlpPayload({ metrics, forecast, instance: activeBus.instance ?? instanceId ?? 'default', now: Date.now() });
      res.statusCode = 200;
      res.setHeader?.('content-type', 'application/json; charset=utf-8');
      res.setHeader?.('cache-control', 'no-store');
      res.end(JSON.stringify(payload));
      return;
    }
    if (format && !['prometheus', 'prom', 'text', 'text/plain', 'openmetrics'].includes(format)) {
      bad(res, 400, 'unsupported metrics format', 'BAD_REQUEST');
      return;
    }
    let view = null;
    try {
      if (typeof transport?.observability === 'function') view = transport.observability({});
    } catch { view = null; }
    const body = view ? renderObservabilityPrometheus({ metrics, view }) : renderPrometheusMetrics(metrics);
    res.statusCode = 200;
    res.setHeader?.('content-type', 'text/plain; version=0.0.4; charset=utf-8');
    res.setHeader?.('cache-control', 'no-store');
    res.end(body);
  };

  return [
    { method: 'GET', path: '/events', handler: sseHandler },
    { method: 'GET', path: '/metrics', handler: metricsHandler },
  ];
}
