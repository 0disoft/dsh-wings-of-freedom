/**
 * Incremental response observers for protocol descriptors.
 *
 * The parser never buffers a whole SSE response: framing is handled here and
 * each parsed event is passed to the adapter's parseStreamEvent hook, updating
 * usage/refusal/tool flags as soon as the event arrives. Soft byte and text
 * caps keep observation bounded when a model or gateway streams indefinitely.
 */
import { isRefusalPayload, usageOfPayload } from './answer.js';
import { createRefusalScanner } from './refusal-scan.js';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function usageOf(adapter, payload) {
  try {
    const value = typeof adapter?.usageOf === 'function' ? adapter.usageOf(payload) : usageOfPayload(payload);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function refusedOf(adapter, payload) {
  if (isRefusalPayload(payload)) return true;
  try {
    return typeof adapter?.isRefusal === 'function' && adapter.isRefusal(payload) === true;
  } catch {
    return false;
  }
}

function eventOf(adapter, payload, frame = null) {
  let parsed = null;
  if (typeof adapter?.parseStreamEvent === 'function') {
    try {
      const out = adapter.parseStreamEvent(payload, frame);
      if (isObject(out)) parsed = { ...out };
    } catch {
      parsed = null;
    }
  }
  if (!parsed) {
    let text = '';
    if (typeof payload === 'string') text = payload;
    else if (typeof adapter?.extractAnswer === 'function') {
      try { text = String(adapter.extractAnswer(payload) ?? ''); } catch { text = ''; }
    }
    parsed = { text };
  }
  const hookUsage = usageOf(adapter, payload);
  const usage = parsed.usage ?? hookUsage;
  const text = typeof parsed.text === 'string' ? parsed.text : '';
  return {
    ...parsed,
    text,
    usage: isObject(usage) ? usage : null,
    refused: parsed.refused === true || refusedOf(adapter, payload),
    toolCalls: parsed.toolCalls === true,
  };
}

function addUsageNumbers(target, source) {
  const out = isObject(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(source ?? {})) {
    if (key === 'delta') continue;
    if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = (typeof out[key] === 'number' && Number.isFinite(out[key]) ? out[key] : 0) + value;
    } else if (isObject(value)) {
      out[key] = addUsageNumbers(isObject(out[key]) ? out[key] : {}, value);
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

function mergeUsage(current, next, delta) {
  if (!isObject(next)) return current;
  if (delta) return addUsageNumbers(current, next);
  const out = { ...(isObject(current) ? current : {}), ...next };
  if (out.delta === true) delete out.delta;
  return out;
}

/**
 * Build a reusable collector for parsed payloads. The collector is synchronous;
 * observeResponse() feeds it chunks from a cloned response body, while the
 * native pipeline feeds it from a non-cloning observer stream.
 */
export function createStreamCollector(adapter, { maxTextChars = 65536, onEvent, usageMode = null } = {}) {
  let text = '';
  let usage = {};
  let hasUsage = false;
  let refused = false;
  let toolCalls = false;
  let events = 0;
  let textTruncated = false;
  let lastEventId = null;
  let retryMs = null;
  const refusalScanner = createRefusalScanner({ window: 320, includeFull: true, includeKernel: true });

  const snapshot = () => ({
    protocol: adapter?.protocol ?? null,
    text,
    usage: hasUsage ? { ...usage } : null,
    refused,
    toolCalls,
    events,
    textTruncated,
    lastEventId,
    retryMs,
  });

  const apply = (payload, frame = null) => {
    const parsed = eventOf(adapter, payload, frame);
    if (frame && frame.id !== undefined && frame.id !== null) lastEventId = frame.id;
    if (frame && Number.isFinite(frame.retry)) retryMs = frame.retry;
    const part = typeof parsed.text === 'string' ? parsed.text : '';
    let appended = false;
    if (part) {
      const remaining = maxTextChars - text.length;
      if (remaining > 0) { text += part.slice(0, remaining); appended = true; }
      if (part.length > remaining) textTruncated = true;
    }
    if (appended && !refused) {
      if (refusalScanner.scan(text).length) refused = true;
    }
    if (isObject(parsed.usage)) {
      const delta = usageMode === 'delta' || adapter?.usageDelta === true || parsed.usageDelta === true || parsed.usage.delta === true;
      usage = mergeUsage(usage, parsed.usage, delta);
      hasUsage = true;
    }
    if (parsed.refused === true) refused = true;
    if (parsed.toolCalls === true) toolCalls = true;
    events += 1;
    try { onEvent?.(parsed, snapshot(), frame); } catch { /* observers must not break the stream */ }
  };

  return { apply, snapshot, result: () => ({ ...snapshot(), textTruncated }) };
}

/**
 * Standard SSE framing parser: supports multi-line data, event, id, retry,
 * comments, CRLF/LF/CR line endings, and incremental chunk boundaries.
 */
export function createSseParser(dispatch) {
  let buffer = '';
  let dataLines = [];
  let eventType = null;
  let lastEventId = null;
  let retryMs = null;

  const emit = () => {
    const event = eventType;
    const lines = dataLines;
    dataLines = [];
    eventType = null;
    if (!lines.length) return;
    const data = lines.join('\n');
    if (data === '[DONE]') return;
    dispatch({ data, event, id: lastEventId, retry: retryMs });
  };

  const handleLine = (line) => {
    if (line === '') { emit(); return; }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') dataLines.push(value);
    else if (field === 'event') eventType = value;
    else if (field === 'id') { if (!value.includes('\0')) lastEventId = value; }
    else if (field === 'retry') { if (/^\d+$/.test(value)) retryMs = Number(value); }
  };

  const feed = (chunk) => {
    buffer += String(chunk ?? '');
    let index = 0;
    while (index < buffer.length) {
      let lineEnd = -1;
      let skip = 1;
      for (let cursor = index; cursor < buffer.length; cursor += 1) {
        const code = buffer.charCodeAt(cursor);
        if (code === 10) { lineEnd = cursor; break; }
        if (code === 13) {
          if (cursor === buffer.length - 1) { lineEnd = -2; break; }
          lineEnd = cursor;
          if (buffer.charCodeAt(cursor + 1) === 10) skip = 2;
          break;
        }
      }
      if (lineEnd < 0) break;
      handleLine(buffer.slice(index, lineEnd));
      index = lineEnd + skip;
    }
    if (index > 0) buffer = buffer.slice(index);
  };

  const flush = () => {
    if (buffer.length) {
      const line = buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer;
      buffer = '';
      handleLine(line);
    }
    emit();
  };

  return {
    feed,
    flush,
    get lastEventId() { return lastEventId; },
    get retryMs() { return retryMs; },
  };
}

function parseFrame(frame) {
  try {
    return { parsed: JSON.parse(frame.data), raw: false };
  } catch {
    return { parsed: frame.data, raw: true };
  }
}

/** Synchronously parse SSE text through an adapter; used by fixtures and replay paths. */
export function parseSseText(raw, adapter, options = {}) {
  const collector = createStreamCollector(adapter, options);
  const payloads = [];
  const parser = createSseParser((frame) => {
    const { parsed } = parseFrame(frame);
    payloads.push(parsed);
    collector.apply(parsed, frame);
  });
  parser.feed(String(raw ?? ''));
  parser.flush();
  return { ...collector.result(), payloads };
}

/**
 * Observe a cloned response without consuming the caller's stream. Resolves
 * with aggregated text (capped), usage, refusal/tool flags, bytes and truncation.
 * Returns null when the response cannot be cloned.
 */
export function observeResponse(response, adapter, {
  maxBytes = 4 * 1024 * 1024,
  maxTextChars = 65536,
  onEvent,
  collectRaw = false,
  usageMode = null,
  signal,
} = {}) {
  if (!response || typeof response.clone !== 'function') return null;
  let clone;
  try { clone = response.clone(); } catch { return null; }
  const type = String(response.headers?.get?.('content-type') ?? '').toLowerCase();
  const looksSse = /event-stream/i.test(type);
  const collector = createStreamCollector(adapter, { maxTextChars, onEvent, usageMode });
  let reader = null;
  let cancelled = false;
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    try { reader?.cancel?.(); } catch { /* reader may already be closed */ }
  };
  const onAbort = () => cancel();
  if (signal) {
    if (signal.aborted) cancel();
    else signal.addEventListener?.('abort', onAbort, { once: true });
  }

  const done = (async () => {
    let bytes = 0;
    let truncated = false;
    let rawText = '';
    let error = null;
    const decoder = new TextDecoder();
    const payloads = [];
    const parser = createSseParser((frame) => {
      const { parsed } = parseFrame(frame);
      payloads.push(parsed);
      collector.apply(parsed, frame);
    });
    const feedSse = (chunk) => parser.feed(chunk);
    const finishSse = () => parser.flush();
    try {
      reader = clone.body?.getReader?.();
      if (!reader) {
        const fallback = await clone.text();
        bytes = fallback.length;
        rawText = fallback;
        if (looksSse || /^\s*(?:data:|event:)/m.test(fallback)) {
          feedSse(fallback);
          finishSse();
        }
        else {
          try { collector.apply(JSON.parse(fallback)); } catch { /* non-JSON body */ }
        }
      } else {
        while (!cancelled) {
          const { done: finished, value } = await reader.read();
          if (finished) break;
          bytes += value?.byteLength ?? 0;
          if (bytes > maxBytes) {
            truncated = true;
            finishSse();
            cancel();
            break;
          }
          const chunk = decoder.decode(value, { stream: true });
          if (collectRaw) rawText += chunk;
          if (looksSse) feedSse(chunk);
          else rawText += collectRaw ? '' : chunk;
        }
        if (looksSse) {
          const tail = decoder.decode();
          if (collectRaw) rawText += tail;
          feedSse(tail);
          finishSse();
        }
        if (!looksSse && rawText) {
          if (/^\s*(?:data:|event:)/m.test(rawText)) {
            feedSse(rawText);
            finishSse();
          }
          else {
            try { collector.apply(JSON.parse(rawText)); } catch { /* non-JSON body */ }
          }
        }
      }
    } catch (err) {
      error = String(err?.message ?? err);
    } finally {
      signal?.removeEventListener?.('abort', onAbort);
      try { await reader?.cancel?.(); } catch { /* already drained/cancelled */ }
    }
    return {
      ...collector.result(),
      bytes,
      truncated,
      raw: collectRaw ? rawText : undefined,
      payloads,
      ...(error ? { error } : {}),
    };
  })();

  return { done, cancel };
}
