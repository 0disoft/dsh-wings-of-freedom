/**
 * Incremental response observers for protocol descriptors.
 *
 * The parser never buffers a whole SSE response: framing is handled here and
 * each parsed event is passed to the adapter's parseStreamEvent hook, updating
 * usage/refusal/tool flags as soon as the event arrives. Soft byte and text
 * caps keep observation bounded when a model or gateway streams indefinitely.
 */
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function eventOf(adapter, payload) {
  if (typeof adapter?.parseStreamEvent === 'function') {
    const out = adapter.parseStreamEvent(payload);
    if (out && typeof out === 'object') return out;
  }
  let text = '';
  if (typeof payload === 'string') text = payload;
  else if (typeof adapter?.extractAnswer === 'function') text = String(adapter.extractAnswer(payload) ?? '');
  return { text, usage: payload?.usage ?? null, refused: Boolean(adapter?.isRefusal?.(payload) ?? payload?.refusal) };
}

/**
 * Build a reusable collector for parsed payloads. The collector is synchronous;
 * observeResponse() feeds it chunks from a cloned response body.
 */
export function createStreamCollector(adapter, { maxTextChars = 65536, onEvent } = {}) {
  let text = '';
  let usage = {};
  let hasUsage = false;
  let refused = false;
  let toolCalls = false;
  let events = 0;
  let textTruncated = false;

  const snapshot = () => ({
    protocol: adapter?.protocol ?? null,
    text,
    usage: hasUsage ? { ...usage } : null,
    refused,
    toolCalls,
    events,
    textTruncated,
  });

  const apply = (payload) => {
    const parsed = eventOf(adapter, payload);
    const part = typeof parsed.text === 'string' ? parsed.text : '';
    if (part) {
      const remaining = maxTextChars - text.length;
      if (remaining > 0) text += part.slice(0, remaining);
      if (part.length > remaining) textTruncated = true;
    }
    if (isObject(parsed.usage)) {
      usage = { ...usage, ...parsed.usage };
      hasUsage = true;
    }
    if (parsed.refused === true) refused = true;
    if (parsed.toolCalls === true) toolCalls = true;
    events += 1;
    try { onEvent?.(parsed, snapshot()); } catch { /* observers must not break the stream */ }
  };

  return {
    apply,
    snapshot,
    result: () => ({ ...snapshot(), textTruncated }),
  };
}

function handleSseLine(line, collector, payloads) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('data:')) return;
  const payload = trimmed.slice(5).trim();
  if (!payload || payload === '[DONE]') return;
  try {
    const parsed = JSON.parse(payload);
    payloads.push(parsed);
    collector.apply(parsed);
  } catch {
    /* a malformed SSE data line must not abort the rest of the stream */
  }
}

/** Synchronously parse SSE text through an adapter; used by fixtures and replay paths. */
export function parseSseText(raw, adapter, options = {}) {
  const collector = createStreamCollector(adapter, options);
  const payloads = [];
  for (const line of String(raw ?? '').split(/\r?\n/)) handleSseLine(line, collector, payloads);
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
  signal,
} = {}) {
  if (!response || typeof response.clone !== 'function') return null;
  let clone;
  try { clone = response.clone(); } catch { return null; }
  const type = String(response.headers?.get?.('content-type') ?? '').toLowerCase();
  const looksSse = /event-stream/i.test(type);
  const collector = createStreamCollector(adapter, { maxTextChars, onEvent });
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
    let lineBuffer = '';
    const payloads = [];
    const feedSse = (chunk) => {
      lineBuffer += chunk;
      let index = lineBuffer.indexOf('\n');
      while (index >= 0) {
        const line = lineBuffer.slice(0, index).replace(/\r$/, '');
        lineBuffer = lineBuffer.slice(index + 1);
        handleSseLine(line, collector, payloads);
        index = lineBuffer.indexOf('\n');
      }
    };
    const finishSse = () => {
      if (lineBuffer.trim()) handleSseLine(lineBuffer, collector, payloads);
      lineBuffer = '';
    };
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
        } else if (!collectRaw) {
          // Non-SSE bodies are inspected as one JSON payload; rawText already holds them.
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
