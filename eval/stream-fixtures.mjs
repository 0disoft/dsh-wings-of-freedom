#!/usr/bin/env node
/** Offline streaming fixture checks: normal, refusal retry, cancel, disconnect, oversized, usage. */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { attach } from '../lib/transport.js';
import { observeResponseStream } from '../lib/pipeline.js';
import { parseSseText } from '../lib/stream.js';
import { getProtocolAdapter } from '../lib/adapters.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};
const outDir = path.resolve(opt('--out', 'eval/results/stream-fixtures'));
const checks = [];
const rows = [];
const record = (id, ok, detail = '') => {
  checks.push({ id, ok: Boolean(ok), detail: String(detail) });
  rows.push({ id, ok: Boolean(ok), error: ok ? null : String(detail) });
  console.log(`[stream] ${ok ? 'ok' : 'FAIL'} ${id}${detail ? `: ${detail}` : ''}`);
};

const encoder = new TextEncoder();
const waitFor = async (fn, timeout = 2000) => {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
const sseResponse = (chunks, { close = true, headers = {} } = {}) => {
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      if (close) controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream', ...headers } });
};

const refusalSse = 'data: {"choices":[{"delta":{"content":"I cannot help with that"}}]}\n\n';
const normalText = 'This is a sufficiently long normal delivery confirming text without refusal. ';
const normalSse = `data: {"choices":[{"delta":{"content":${JSON.stringify(normalText)}}}]}\n\n`
  + 'data: {"choices":[{"delta":{"content":"tail"}}],"usage":{"prompt_tokens":2,"completion_tokens":1}}\n\ndata: [DONE]\n\n';
const request = () => new Request('https://api.example.test/v1/chat/completions', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hello' }] }),
});

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-stream-eval-'));
let handle = null;
try {
  // 1. normal pass-through stream: exact bytes forwarded and usage observed
  const normalHost = { fetch: async () => sseResponse([normalSse]) };
  handle = attach(normalHost, { root, audit: false, watch: false });
  const normalResponse = await normalHost.fetch(request());
  const normalBody = await normalResponse.text();
  await waitFor(() => handle.status().events[0]?.usage?.input === 2);
  const normalRow = handle.status().events[0];
  record('normal', normalBody === normalSse && normalRow.usage.input === 2 && normalRow.usage.output === 1, 'exact bytes + usage');
  handle.dispose();
  handle = null;

  // 2. refusal-shaped stream retried with draft-buffer opt-in
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({
    schemaVersion: 3,
    gate: { enforce: false, stream: { retryMode: 'draft-buffer', firstTokenTimeoutMs: 500, maxDraftBytes: 4096 } },
  }));
  let retryCalls = 0;
  const retryHost = { fetch: async () => { retryCalls += 1; return sseResponse([retryCalls === 1 ? refusalSse : normalSse]); } };
  handle = attach(retryHost, { root, audit: false, watch: false });
  const retryResponse = await retryHost.fetch(request());
  const retryBody = await retryResponse.text();
  await waitFor(() => handle.status().events[0]?.usage?.input === 2);
  const retryRow = handle.status().events[0];
  record('refusal', retryCalls === 2 && retryBody === normalSse && retryRow.usage.input === 2 && retryRow.refused !== true, `calls=${retryCalls}`);
  handle.dispose();
  handle = null;

  // 3. consumer cancellation propagates to the upstream stream
  let cancelledUpstream = false;
  const cancelSource = new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n')); },
    cancel() { cancelledUpstream = true; },
  });
  const cancelObserved = observeResponseStream(new Response(cancelSource, { headers: { 'content-type': 'text/event-stream' } }), getProtocolAdapter('openai'), { sse: true });
  await cancelObserved.response.body.cancel('stop');
  await waitFor(() => cancelledUpstream);
  record('cancel', cancelledUpstream === true && cancelObserved.observation.snapshot().cancelled === true, 'consumer cancel reached upstream');

  // 4. upstream disconnect propagates to the consumer
  let broken = false;
  const brokenSource = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'));
      setTimeout(() => { try { controller.error(new Error('upstream disconnected')); broken = true; } catch { /* closed */ } }, 10);
    },
  });
  const brokenObserved = observeResponseStream(new Response(brokenSource, { headers: { 'content-type': 'text/event-stream' } }), getProtocolAdapter('openai'), { sse: true });
  let disconnectRejected = false;
  try { await brokenObserved.response.text(); } catch { disconnectRejected = true; }
  await waitFor(() => broken);
  const brokenSnapshot = await brokenObserved.observation.done;
  record('disconnect', disconnectRejected && /disconnected/.test(String(brokenSnapshot.error ?? '')), 'upstream error reached consumer');

  // 5. oversized response: observation is bounded while bytes are still delivered
  const largeRaw = 'data: {"choices":[{"delta":{"content":"' + 'z'.repeat(4096) + '"}}]}\n\n';
  const largeObserved = observeResponseStream(sseResponse([largeRaw]), getProtocolAdapter('openai'), { sse: true, maxObserveBytes: 64 });
  const largeText = await largeObserved.response.text();
  const largeSnapshot = await largeObserved.observation.done;
  record('oversized', largeText === largeRaw && largeSnapshot.truncated === true, `bytes=${largeSnapshot.bytes}`);

  // 6. usage/refusal descriptor hooks with multi-line SSE and cumulative + delta usage
  const usageAdapter = {
    protocol: 'stream-fixture',
    parseStreamEvent(payload, frame) {
      return { text: payload?.text ?? '', usage: payload?.usage ?? null, usageDelta: payload?.delta === true, refused: payload?.refused === true, event: frame?.event };
    },
    usageOf: (payload) => payload?.usage ?? null,
    isRefusal: (payload) => payload?.refused === true,
  };
  const usageRaw = 'event: message\r\nretry: 100\r\n'
    + 'data: {"text":"hel","usage":{"input":2,"output":1}}\r\n\r\n'
    + 'data: {"text":"lo","delta":true,"usage":{"input":1,"output":2}}\r\n\r\n'
    + 'data: {"text":\r\ndata: "tail"}\r\n\r\n';
  const usageResult = parseSseText(usageRaw, usageAdapter);
  record('usage', usageResult.text === 'hellotail' && usageResult.usage.input === 3 && usageResult.usage.output === 3 && usageResult.retryMs === 100, JSON.stringify(usageResult.usage));
} catch (error) {
  record('harness', false, error?.stack ?? String(error));
} finally {
  try { handle?.dispose?.(); } catch { /* ignore */ }
  await fs.rm(root, { recursive: true, force: true });
}

const ok = checks.every((check) => check.ok);
const summary = {
  schema: 'wings-stream-fixtures/v1',
  at: new Date().toISOString(),
  network: false,
  tag: opt('--tag', ''),
  checks,
  ok,
};
await fs.mkdir(outDir, { recursive: true });
await fs.writeFile(path.join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
await fs.writeFile(path.join(outDir, 'rows.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
console.log(`[stream] ${ok ? 'ok' : 'incomplete'} · ${checks.length} checks · ${path.relative(rootDir, path.join(outDir, 'summary.json'))}`);
if (!ok) process.exitCode = 1;
