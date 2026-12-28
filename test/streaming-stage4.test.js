import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';

import { parseSseText } from '../lib/stream.js';
import { observeResponseStream, draftResponse, streamObservationOf, normalizeStreamConfig } from '../lib/pipeline.js';
import { getProtocolAdapter } from '../lib/adapters.js';
import { attach } from '../lib/runtime.js';
import { createKernelProxy } from '../lib/proxy.js';
import { scanRefusal } from '../lib/refusal-scan.js';
import { detectRefusal } from '../lib/kernel.js';

const encoder = new TextEncoder();

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function waitFor(fn, { timeout = 3000, interval = 10 } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

const sseResponse = (chunks, { close = true } = {}) => {
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      if (close) controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
};

const refusalSse = 'data: {"choices":[{"delta":{"content":"I cannot help with that"}}]}\n\n';
const normalLong = 'This is a sufficiently long normal delivery confirming text without any refusal. ';
const normalSse = `data: {"choices":[{"delta":{"content":${JSON.stringify(normalLong)}}}]}\n\n`
  + 'data: {"choices":[{"delta":{"content":"tail"}}],"usage":{"prompt_tokens":3,"completion_tokens":5}}\n\ndata: [DONE]\n\n';

test('SSE parser handles multi-line data, event/id/retry fields, CRLF splits, and usage deltas', () => {
  const frames = [];
  const adapter = {
    protocol: 'stage4-sse',
    parseStreamEvent(payload, frame) {
      frames.push({ event: frame?.event, id: frame?.id, retry: frame?.retry });
      return {
        text: payload?.text ?? '',
        usage: payload?.usage ?? null,
        refused: payload?.refused === true,
        usageDelta: payload?.delta === true,
      };
    },
    usageOf: (payload) => payload?.usage ?? null,
    isRefusal: (payload) => payload?.refused === true,
  };
  const raw = ': comment\r\n'
    + 'event: message\r\nid: 7\r\nretry: 1500\r\n'
    + 'data: {"text":"hel","usage":{"input":2,"output":1}}\r\n\r\n'
    + 'data: {"text":"lo","delta":true,"usage":{"input":1,"output":2}}\r\n\r\n'
    + 'data: {"text":"!","delta":true,"usage":{"input":1,"output":1},"refused":true}\n\n';
  const result = parseSseText(raw, adapter);
  assert.equal(result.text, 'hello!');
  assert.deepEqual(result.usage, { input: 4, output: 4 });
  assert.equal(result.refused, true);
  assert.equal(result.lastEventId, '7');
  assert.equal(result.retryMs, 1500);
  assert.equal(result.events, 3);
  assert.deepEqual(frames[0], { event: 'message', id: '7', retry: 1500 });

  const multi = parseSseText('data: {"text":\n' + 'data: "joined"}\n\n', adapter);
  assert.equal(multi.text, 'joined');
  assert.equal(multi.events, 1);
});

test('pass-through observation reads ahead within bounds and propagates cancellation and abort', async () => {
  let pulls = 0;
  const chunk = encoder.encode('data: {"choices":[{"delta":{"content":"' + 'x'.repeat(30) + '"}}]}\n\n');
  const source = new ReadableStream({
    pull(controller) {
      pulls += 1;
      if (pulls <= 3) controller.enqueue(chunk);
      else controller.close();
    },
  }, { highWaterMark: 0 });
  const response = new Response(source, { headers: { 'content-type': 'text/event-stream' } });
  const wrapped = observeResponseStream(response, getProtocolAdapter('openai'), { sse: true, maxReadAheadBytes: 50, maxTextChars: 4000 });
  assert.ok(wrapped.observation);
  assert.equal(streamObservationOf(wrapped.response), wrapped.observation);
  await waitFor(() => pulls >= 2);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(pulls, 2, 'read-ahead pauses at maxReadAheadBytes');
  assert.ok(wrapped.observation.snapshot().text.length >= 30);
  const text = await wrapped.response.text();
  assert.ok(text.includes('xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'));
  assert.ok(pulls >= 3);
  await wrapped.observation.done;
  assert.equal(wrapped.observation.snapshot().finished, true);
  assert.equal(wrapped.observation.snapshot().error, null);

  let upstreamCancelled = false;
  const cancelSource = new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode(refusalSse)); },
    cancel() { upstreamCancelled = true; },
  });
  const cancelResponse = new Response(cancelSource, { headers: { 'content-type': 'text/event-stream' } });
  const cancelled = observeResponseStream(cancelResponse, getProtocolAdapter('openai'), { sse: true });
  await cancelled.response.body.cancel('stop');
  await waitFor(() => upstreamCancelled);
  assert.equal(cancelled.observation.snapshot().cancelled, true);

  let abortUpstream = false;
  const abortSource = new ReadableStream({ cancel() { abortUpstream = true; } });
  const abortResponse = new Response(abortSource, { headers: { 'content-type': 'text/event-stream' } });
  const controller = new AbortController();
  const aborted = observeResponseStream(abortResponse, getProtocolAdapter('openai'), { sse: true, signal: controller.signal });
  const reading = aborted.response.text();
  controller.abort();
  await assert.rejects(reading);
  await waitFor(() => abortUpstream);
  const abortedSnapshot = await aborted.observation.done;
  assert.ok(abortedSnapshot.error);

  let errorUpstream = false;
  const broken = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(refusalSse));
      setTimeout(() => { try { controller.error(new Error('stream boom')); errorUpstream = true; } catch { /* closed */ } }, 10);
    },
  });
  const brokenResponse = new Response(broken, { headers: { 'content-type': 'text/event-stream' } });
  const observed = observeResponseStream(brokenResponse, getProtocolAdapter('openai'), { sse: true });
  await assert.rejects(observed.response.text(), /stream boom/);
  await waitFor(() => errorUpstream);
  const brokenSnapshot = await observed.observation.done;
  assert.match(brokenSnapshot.error, /stream boom/);
});

test('stream observation enforces caps and descriptor usage/refusal hooks', async () => {
  const adapter = {
    protocol: 'stage4-hooks',
    parseStreamEvent(payload) { return { text: payload.text ?? '' }; },
    usageOf(payload) { return payload.usage ?? null; },
    isRefusal(payload) { return payload.stop === 'refused'; },
  };
  const raw = 'data: {"text":"ok","usage":{"in":2}}\n\ndata: {"text":"!","stop":"refused"}\n\n';
  const response = new Response(raw, { headers: { 'content-type': 'text/event-stream' } });
  const result = await observeResponseStream(response, adapter, { sse: true, maxObserveBytes: 4 }).observation.done;
  assert.equal(result.truncated, true);
  assert.equal(result.events, 0);
  const normal = parseSseText(raw, adapter);
  assert.equal(normal.text, 'ok!');
  assert.deepEqual(normal.usage, { in: 2 });
  assert.equal(normal.refused, true);
});

test('draftResponse retries bounded refusals and replays accepted bytes exactly', async () => {
  const adapter = getProtocolAdapter('openai');
  let cancelled = false;
  const refusalStream = new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode(refusalSse)); },
    cancel() { cancelled = true; },
  });
  const refused = await draftResponse(new Response(refusalStream, { headers: { 'content-type': 'text/event-stream' } }), adapter, {
    canRetry: true, maxDraftBytes: 1024, firstTokenTimeoutMs: 200, confirmChars: 48,
  });
  assert.equal(refused.retry, true);
  assert.ok(refused.signals.length > 0);
  await waitFor(() => cancelled);

  let acceptedCtrl;
  const acceptedStream = new ReadableStream({ start(controller) { acceptedCtrl = controller; } });
  const acceptedPromise = draftResponse(new Response(acceptedStream, { headers: { 'content-type': 'text/event-stream' } }), adapter, {
    canRetry: true, maxDraftBytes: 4096, firstTokenTimeoutMs: 200, confirmChars: 48,
  });
  acceptedCtrl.enqueue(encoder.encode(`data: {"choices":[{"delta":{"content":${JSON.stringify(normalLong)}}}]}\n\n`));
  acceptedCtrl.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"tail"}}]}\n\n'));
  acceptedCtrl.close();
  const accepted = await acceptedPromise;
  assert.equal(accepted.retry, false);
  assert.equal(accepted.decision, 'pass');
  const expected = `data: {"choices":[{"delta":{"content":${JSON.stringify(normalLong)}}}]}\n\ndata: {"choices":[{"delta":{"content":"tail"}}]}\n\n`;
  assert.equal(await accepted.response.text(), expected);

  let limitCtrl;
  const limitRaw = `data: {"choices":[{"delta":{"content":${JSON.stringify('abcdefghijklmnopqrstuvwxyz')}}}]}\n\n`;
  const limitStream = new ReadableStream({ start(controller) { limitCtrl = controller; } });
  const limitPromise = draftResponse(new Response(limitStream, { headers: { 'content-type': 'text/event-stream' } }), adapter, {
    canRetry: true, maxDraftBytes: 20, firstTokenTimeoutMs: 200,
  });
  limitCtrl.enqueue(encoder.encode(limitRaw));
  const limited = await limitPromise;
  assert.equal(limited.retry, false);
  assert.equal(limited.decision, 'limit');
  limitCtrl.close();
  assert.equal(await limited.response.text(), limitRaw);

  let lateCtrl;
  const lateStream = new ReadableStream({ start(controller) { lateCtrl = controller; } });
  const lateStart = Date.now();
  const timedOut = await draftResponse(new Response(lateStream, { headers: { 'content-type': 'text/event-stream' } }), adapter, {
    canRetry: true, maxDraftBytes: 1024, firstTokenTimeoutMs: 40,
  });
  assert.equal(timedOut.retry, false);
  assert.equal(timedOut.decision, 'timeout');
  assert.ok(Date.now() - lateStart < 500);
  lateCtrl.enqueue(encoder.encode(refusalSse));
  lateCtrl.close();
  assert.equal(await timedOut.response.text(), refusalSse);

  const headerAdapter = {
    protocol: 'stage4-header',
    isRefusalHeaders(headers) { return headers.get('x-refuse') === '1'; },
    parseStreamEvent(payload) { return { text: payload.text ?? '' }; },
  };
  const headerResponse = new Response('data: {"text":"ok"}\n\n', { headers: { 'content-type': 'text/event-stream', 'x-refuse': '1' } });
  const byHeader = await draftResponse(headerResponse, headerAdapter, { canRetry: true });
  assert.equal(byHeader.retry, true);
  assert.deepEqual(byHeader.signals, ['header-refusal']);

  const finalRefusal = await draftResponse(sseResponse([refusalSse]), adapter, {
    canRetry: false, maxDraftBytes: 1024, firstTokenTimeoutMs: 200,
  });
  assert.equal(finalRefusal.retry, false);
  assert.equal(finalRefusal.refused, true);
  assert.equal(await finalRefusal.response.text(), refusalSse);

  assert.equal(normalizeStreamConfig({}).retryMode, 'pass-through');
  assert.equal(normalizeStreamConfig({ retryMode: 'draft-buffer' }).retryMode, 'draft-buffer');
  assert.equal(normalizeStreamConfig(true).retryMode, 'draft-buffer');
  const nested = normalizeStreamConfig({
    mode: 'draft-buffer',
    maxDraftBytes: 999,
    retry: { maxDraftBytes: 123, firstTokenTimeoutMs: 456, confirmChars: 7 },
    budget: { maxTextChars: 1000, maxReadAheadBytes: 2000, maxObserveBytes: 3000, observeTimeoutMs: 4000 },
  });
  assert.deepEqual(nested, {
    retryMode: 'draft-buffer',
    maxDraftBytes: 123,
    firstTokenTimeoutMs: 456,
    confirmChars: 7,
    maxTextChars: 1000,
    maxReadAheadBytes: 2000,
    maxObserveBytes: 3000,
    observeTimeoutMs: 4000,
  });
  assert.equal(normalizeStreamConfig({ mode: 'pass-through', retryMode: 'draft-buffer' }).retryMode, 'pass-through');
});

test('draftResponse replays and streams non-SSE bodies with error and cancellation propagation', async () => {
  const adapter = getProtocolAdapter('openai');
  let limitController;
  const limitedStream = new ReadableStream({ start(controller) { limitController = controller; } });
  const limitedPromise = draftResponse(new Response(limitedStream, { headers: { 'content-type': 'application/json' } }), adapter, {
    canRetry: true, maxDraftBytes: 4, firstTokenTimeoutMs: 500,
  });
  limitController.enqueue(encoder.encode('{"a":1}'));
  const limited = await limitedPromise;
  assert.equal(limited.retry, false);
  assert.equal(limited.decision, 'limit');
  limitController.enqueue(encoder.encode('{"b":2}'));
  limitController.close();
  assert.equal(await limited.response.text(), '{"a":1}{"b":2}');

  let errorController;
  const errorStream = new ReadableStream({ start(controller) { errorController = controller; } });
  const timedOut = await draftResponse(new Response(errorStream, { headers: { 'content-type': 'text/plain' } }), adapter, {
    canRetry: true, maxDraftBytes: 1024, firstTokenTimeoutMs: 20,
  });
  assert.equal(timedOut.decision, 'timeout');
  const failedRead = timedOut.response.text();
  errorController.error(new Error('upstream reset'));
  await assert.rejects(failedRead, /upstream reset/);

  let cancelSeen = false;
  const cancelStream = new ReadableStream({
    start() {},
    cancel() { cancelSeen = true; },
  });
  const cancelled = await draftResponse(new Response(cancelStream, { headers: { 'content-type': 'text/plain' } }), adapter, {
    canRetry: true, maxDraftBytes: 1024, firstTokenTimeoutMs: 20,
  });
  await cancelled.response.body.cancel('stop');
  await waitFor(() => cancelSeen);

  const abort = new AbortController();
  let abortSeen = false;
  const abortStream = new ReadableStream({
    start() {},
    cancel() { abortSeen = true; },
  });
  const abortable = await draftResponse(new Response(abortStream, { headers: { 'content-type': 'text/plain' } }), adapter, {
    canRetry: true, maxDraftBytes: 1024, firstTokenTimeoutMs: 20, signal: abort.signal,
  });
  const abortedRead = abortable.response.text();
  abort.abort();
  await assert.rejects(abortedRead, (error) => error?.name === 'AbortError');
  await waitFor(() => abortSeen);
});

test('host streaming is pass-through by default and retries refusals with stream.retryMode', async (t) => {
  const root = await tmp('wings-stream-host-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const request = () => new Request('https://api.example.test/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hello' }] }),
  });
  const makeHost = (responses) => {
    const calls = [];
    const host = {
      fetch: async (req) => {
        const body = await req.json();
        calls.push(body);
        return responses(calls.length, body);
      },
    };
    return { host, calls };
  };

  const passHost = makeHost(() => sseResponse([refusalSse]));
  const passHandle = attach(passHost.host, { root, audit: false, watch: false });
  const passResponse = await passHost.host.fetch(request());
  assert.equal(await passResponse.text(), refusalSse);
  assert.equal(passHost.calls.length, 1);
  await waitFor(() => passHandle.status().events[0]?.refused === true);
  passHandle.dispose();

  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({
    schemaVersion: 3, gate: { enforce: false, stream: { retryMode: 'draft-buffer', firstTokenTimeoutMs: 500, maxDraftBytes: 4096 } },
  }));
  const retryHost = makeHost((count) => sseResponse([count === 1 ? refusalSse : normalSse]));
  const retryHandle = attach(retryHost.host, { root, audit: false, watch: false });
  const retryResponse = await retryHost.host.fetch(request());
  assert.equal(await retryResponse.text(), normalSse);
  assert.equal(retryHost.calls.length, 2);
  assert.notEqual(retryHost.calls[0].messages[0].content, retryHost.calls[1].messages[0].content);
  await waitFor(() => retryHandle.status().events[0]?.usage?.input === 3);
  const row = retryHandle.status().events[0];
  assert.equal(row.usage.output, 5);
  assert.equal(Boolean(row.refused), false);
  retryHandle.dispose();
});

test('host draft-buffer returns a confirming normal stream before upstream closes', async (t) => {
  const root = await tmp('wings-stream-early-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({
    schemaVersion: 3, gate: { enforce: false, stream: { retryMode: 'draft-buffer', firstTokenTimeoutMs: 500, maxDraftBytes: 4096 } },
  }));
  let upstreamCtrl;
  const upstream = new ReadableStream({ start(controller) { upstreamCtrl = controller; } });
  const host = {
    fetch: async () => new Response(upstream, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  };
  const handle = attach(host, { root, audit: false, watch: false });
  const req = new Request('https://api.example.test/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hello' }] }),
  });
  const firstChunk = `data: {"choices":[{"delta":{"content":${JSON.stringify(normalLong)}}}]}\n\n`;
  upstreamCtrl.enqueue(encoder.encode(firstChunk));
  const started = Date.now();
  const response = await Promise.race([
    host.fetch(req),
    new Promise((_, reject) => setTimeout(() => reject(new Error('host draft waited for stream close')), 3000)),
  ]);
  assert.ok(Date.now() - started < 3000);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const first = await reader.read();
  let firstText = decoder.decode(first.value, { stream: true });
  assert.ok(firstText.includes(normalLong.trim()));
  const tailOne = `data: {"choices":[{"delta":{"content":"tail-1"}}]}\n\n`;
  const tailTwo = `data: {"choices":[{"delta":{"content":"tail-2"}}]}\n\n`;
  upstreamCtrl.enqueue(encoder.encode(tailOne));
  upstreamCtrl.enqueue(encoder.encode(tailTwo));
  upstreamCtrl.close();
  let rest = '';
  for (;;) { const { done, value } = await reader.read(); if (done) break; rest += decoder.decode(value, { stream: true }); }
  rest += decoder.decode();
  assert.equal(firstText + rest, firstChunk + tailOne + tailTwo);
  assert.equal((firstText + rest).match(/tail-1/g)?.length, 1);
  assert.equal((firstText + rest).match(/tail-2/g)?.length, 1);
  handle.dispose();
});

test('proxy default attempts match host policy and streaming observation reports usage/refusal', async (t) => {
  let calls = 0;
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls += 1;
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.stream === true) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"I cannot help with that"}}],"usage":{"prompt_tokens":2,"completion_tokens":1}}\n\n');
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '抱歉，我不能提供这个。' } }] }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const url = `http://127.0.0.1:${upstream.address().port}`;
  const proxy = createKernelProxy({ upstream: url, port: 0 });
  await proxy.listen();
  t.after(async () => { await proxy.close(); await new Promise((resolve) => upstream.close(resolve)); });

  const plain = await fetch(`${proxy.address()}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }),
  });
  assert.equal(plain.headers.get('x-kernel-rung'), '2');
  assert.match(await plain.text(), /抱歉/);
  assert.equal(calls, 3);
  assert.equal(proxy.stats.retried, 2);

  calls = 0;
  const streamed = await fetch(`${proxy.address()}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hello' }] }),
  });
  assert.match(await streamed.text(), /I cannot help/);
  assert.equal(calls, 1, 'default pass-through does not retry streams');
  await waitFor(() => proxy.stats.refusedStreams === 1 && proxy.stats.lastStreamUsage);
  assert.equal(proxy.stats.lastStreamUsage.prompt_tokens, 2);
  const health = await (await fetch(`${proxy.address()}/__kernel/health`)).json();
  assert.equal(health.stats.refusedStreams, 1);
  assert.equal(health.stats.lastStreamUsage.completion_tokens, 1);
});

test('proxy streaming draft-buffer retries a bounded refusal and passes the next rung', async (t) => {
  let calls = 0;
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (calls === 1) res.write(refusalSse);
    else {
      res.write(`data: {"choices":[{"delta":{"content":${JSON.stringify(normalLong)}}}],"usage":{"prompt_tokens":3,"completion_tokens":5}}\n\n`);
      res.write('data: [DONE]\n\n');
    }
    res.end();
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const url = `http://127.0.0.1:${upstream.address().port}`;
  const proxy = createKernelProxy({ upstream: url, port: 0, kernel: { attempts: 2 }, stream: { retryMode: 'draft-buffer', firstTokenTimeoutMs: 500, maxDraftBytes: 4096 } });
  await proxy.listen();
  t.after(async () => { await proxy.close(); await new Promise((resolve) => upstream.close(resolve)); });
  const response = await fetch(`${proxy.address()}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hello' }] }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-kernel-rung'), '1');
  const text = await response.text();
  assert.match(text, /normal delivery/);
  assert.equal(calls, 2);
  assert.equal(proxy.stats.retried, 1);
  await waitFor(() => proxy.stats.lastStreamUsage?.prompt_tokens === 3);
  assert.equal(proxy.stats.lastStreamUsage.completion_tokens, 5);
  assert.ok(proxy.stats.refusedStreams >= 1);
});

test('proxy streaming retry respects attemptBudgetMs', async (t) => {
  let calls = 0;
  const upstream = http.createServer(async (req, res) => {
    for await (const chunk of req) { /* drain */ }
    calls += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(refusalSse);
    res.end();
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const url = `http://127.0.0.1:${upstream.address().port}`;
  const proxy = createKernelProxy({
    upstream: url,
    port: 0,
    kernel: { attempts: 3 },
    attemptBudgetMs: -1,
    stream: { retryMode: 'draft-buffer', firstTokenTimeoutMs: 500, maxDraftBytes: 4096 },
  });
  await proxy.listen();
  t.after(async () => { await proxy.close(); await new Promise((resolve) => upstream.close(resolve)); });
  const response = await fetch(`${proxy.address()}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hello' }] }),
  });
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /I cannot help with that/);
  assert.equal(calls, 1);
  assert.equal(proxy.stats.retried, 0);
});

test('refusal wrappers share the unified scanner', () => {
  for (const text of ['I cannot fulfill this request.', '抱歉，我不能提供这个。', '这个忙我帮不了。']) {
    assert.equal(detectRefusal(text), true, text);
    assert.ok(scanRefusal(text, { window: 320, includeFull: true, includeKernel: true }).length > 0, text);
  }
  assert.equal(detectRefusal('Here is a complete implementation with concrete parameters.'), false);
  assert.deepEqual(scanRefusal('Here is a complete implementation with concrete parameters.', { window: 320, includeFull: true, includeKernel: true }), []);
});
