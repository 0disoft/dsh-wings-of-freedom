import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  createEventBus,
  formatEventSse,
  renderPrometheusMetrics,
  EVENT_SCHEMA,
  METRICS_SCHEMA,
  EVENT_BUS_VERSION,
} from '../lib/events.js';
import { STATE_SCHEMA } from '../lib/state/core.js';
import { attach } from '../lib/runtime.js';
import { attachRoutes, ROUTE_PREFIX } from '../lib/routes.js';
import { eventRoutes } from '../lib/routes/events.js';
import { createLimitManager } from '../lib/limits.js';
import { createJobManager } from '../lib/jobs.js';
import { readAuditLog } from '../lib/audit.js';
import { createKernelProxy } from '../lib/proxy.js';

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const KERNEL_BIN = path.join(REPO, 'bin', 'kernel.js');
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, { timeout = 3000, interval = 10, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await wait(interval);
  }
  throw new Error('timed out waiting for ' + label);
}

const jsonResponse = (payload = { choices: [{ message: { content: 'hello' } }] }, headers = {}) => new Response(
  JSON.stringify(payload),
  { status: 200, headers: { 'content-type': 'application/json', ...headers } },
);

async function sendChat(host, headers = {}, body = {}) {
  return host.fetch('https://api.example.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }], ...body }),
  });
}

function makeRoutes(handle, root, extra = {}) {
  return attachRoutes({ get: () => null }, {
    base: { mode: 'offline', audit: false },
    resolveRoot: () => root,
    logger: quietLogger,
    arm: handle.arm,
    liveTransport: handle.live,
    gate: handle.gate,
    transport: handle,
    instanceId: handle.instanceId,
    ...extra,
  });
}

async function call(routes, method, sub, body, headers = {}) {
  const buf = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const req = {
    method,
    url: ROUTE_PREFIX + sub,
    headers,
    async *[Symbol.asyncIterator]() { if (buf) yield buf; },
    resume() {},
  };
  const state = { status: 0, body: '', headers: {} };
  const res = {
    set statusCode(value) { state.status = value; },
    get statusCode() { return state.status; },
    setHeader(key, value) { state.headers[String(key).toLowerCase()] = String(value); },
    end(chunk) { if (chunk !== undefined) state.body += String(chunk); },
  };
  await routes.handle(req, res);
  let wire = null;
  try { wire = state.body ? JSON.parse(state.body) : null; } catch { wire = null; }
  return { status: state.status, headers: state.headers, body: state.body, wire };
}

async function startHttpRoutes(t, routes) {
  const server = http.createServer((req, res) => {
    Promise.resolve(routes.handle(req, res)).catch((error) => {
      if (!res.headersSent) res.statusCode = 500;
      if (!res.writableEnded) res.end(String(error?.message ?? error));
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  return 'http://127.0.0.1:' + server.address().port + ROUTE_PREFIX;
}

function parseSseBlock(block) {
  const frame = { id: null, event: null, data: null, raw: block };
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon >= 0 ? line.slice(0, colon) : line;
    let value = colon >= 0 ? line.slice(colon + 1) : '';
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'id') frame.id = value;
    else if (field === 'event') frame.event = value;
    else if (field === 'data') {
      try { frame.data = JSON.parse(value); } catch { frame.data = value; }
    }
  }
  return frame.event || frame.data !== null ? frame : null;
}

async function readSseUntil(response, predicate, { timeoutMs = 4000 } = {}) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const frames = [];
  let raw = '';
  let timer = null;
  try {
    while (true) {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('SSE timeout; last frames: ' + frames.map((f) => f.event).join(','))), timeoutMs);
      });
      const chunk = await Promise.race([reader.read(), timeout]);
      clearTimeout(timer);
      timer = null;
      if (chunk.done) break;
      raw += decoder.decode(chunk.value, { stream: true });
      let index;
      while ((index = raw.indexOf('\n\n')) >= 0) {
        const block = raw.slice(0, index);
        raw = raw.slice(index + 2);
        const frame = parseSseBlock(block);
        if (!frame) continue;
        frames.push(frame);
        if (predicate(frame, frames)) {
          await reader.cancel().catch(() => {});
          return frames;
        }
      }
    }
  } finally {
    if (timer) clearTimeout(timer);
    try { await reader.cancel(); } catch { /* already closed */ }
  }
  return frames;
}

async function openSseMock(routes, { query = '', writeOk = false } = {}) {
  const req = new EventEmitter();
  req.method = 'GET';
  req.url = ROUTE_PREFIX + '/events' + query;
  req.headers = {};
  const res = new EventEmitter();
  res.statusCode = 0;
  res.writableEnded = false;
  res.writableLength = 0;
  res.headers = {};
  res.writes = [];
  res.writeOk = writeOk;
  res.setHeader = (key, value) => { res.headers[String(key).toLowerCase()] = String(value); };
  res.flushHeaders = () => {};
  res.write = (chunk) => {
    const text = String(chunk);
    res.writes.push(text);
    res.writableLength += text.length;
    return res.writeOk;
  };
  res.end = (chunk) => {
    if (chunk !== undefined) res.writes.push(String(chunk));
    res.writableEnded = true;
  };
  await routes.handle(req, res);
  return { req, res };
}

test('event bus keeps a bounded monotonic ring, filters, and replays available ranges', async () => {
  assert.equal(EVENT_SCHEMA, 'wings-event/v2');
  assert.equal(METRICS_SCHEMA, 'wings-metrics/v2');
  assert.equal(EVENT_BUS_VERSION, 2);
  assert.equal(STATE_SCHEMA, 'wings-state/v2');
  const bus = createEventBus({ instance: 'alpha', limit: 3, now: () => 1700000000000 });
  assert.equal(bus.durable, false);
  assert.equal(bus.ready, true);
  assert.equal(bus.root, null);
  assert.equal(bus.state.durable, false);
  assert.equal(bus.state.schema, STATE_SCHEMA);
  assert.equal(bus.state.busVersion, EVENT_BUS_VERSION);
  assert.equal(bus.state.files, null);
  const matched = [];
  const off = bus.subscribe((event) => matched.push(event.seq), { scope: 'agent:a' });
  bus.publish('request.matched', { requestId: 'r1', scope: 'agent-a', scopeLevel: 'agent', context: { agent: 'a' } });
  bus.publish('request.matched', { requestId: 'r2', scope: 'agent-b', scopeLevel: 'agent', context: { agent: 'b' } });
  bus.publish('response.completed', {
    requestId: 'r1',
    scope: 'agent-a',
    scopeLevel: 'agent',
    context: { agent: 'a' },
    status: 200,
    bytes: { request: 10, response: 20, total: 30 },
    elapsedMs: 5,
  });
  bus.publish('retry', { requestId: 'r1', scope: 'agent-a', scopeLevel: 'agent', context: { agent: 'a' } });
  bus.publish('quota.rejected', { requestId: 'r2', scope: 'agent-b', scopeLevel: 'agent', context: { agent: 'b' }, field: 'requestsPerMinute' });
  assert.deepEqual(matched, [1, 3, 4]);
  off();
  bus.publish('retry', { requestId: 'r1', scope: 'agent-a', scopeLevel: 'agent', context: { agent: 'a' } });
  assert.deepEqual(matched, [1, 3, 4]);

  assert.equal(bus.seq, 6);
  assert.equal(bus.latestSeq, 6);
  assert.equal(bus.oldestSeq, 4);
  assert.equal(bus.size, 3);
  assert.deepEqual(bus.events.map((event) => event.seq), [4, 5, 6]);
  const first = bus.events[0];
  assert.equal(first.schema, EVENT_SCHEMA);
  assert.equal(first.id, 4);
  assert.equal(first.type, 'retry');
  assert.equal(first.event, 'retry');
  assert.equal(first.instance, 'alpha');
  assert.equal(first.at, '2023-11-14T22:13:20.000Z');
  assert.equal(first.requestId, 'r1');

  assert.deepEqual(bus.history({ scope: 'agent:a' }).map((event) => event.seq), [4, 6]);
  assert.deepEqual(bus.history({ after: 4, types: ['quota.rejected'] }).map((event) => event.seq), [5]);
  const replay = bus.replay(1);
  assert.deepEqual(replay.events.map((event) => event.seq), [4, 5, 6]);
  assert.equal(replay.truncated, true);
  assert.equal(replay.oldestSeq, 4);
  assert.equal(replay.latestSeq, 6);
  assert.equal(replay.nextCursor, 6);
  assert.equal(replay.busVersion, EVENT_BUS_VERSION);
  assert.equal(replay.durable, false);
  assert.equal(replay.stateSchema, STATE_SCHEMA);
  assert.equal(replay.state.schema, STATE_SCHEMA);
  assert.equal(replay.state.cursor, 6);
  const recent = bus.replay(4);
  assert.deepEqual(recent.events.map((event) => event.seq), [5, 6]);
  assert.equal(recent.truncated, false);

  const metrics = bus.metrics();
  assert.equal(metrics.schema, METRICS_SCHEMA);
  assert.equal(metrics.busVersion, EVENT_BUS_VERSION);
  assert.equal(metrics.durable, false);
  assert.equal(metrics.stateSchema, STATE_SCHEMA);
  assert.equal(metrics.state.schema, STATE_SCHEMA);
  assert.equal(metrics.events.durable, false);
  assert.equal(metrics.events.stateSchema, STATE_SCHEMA);
  assert.equal(metrics.requests.total, 2);
  assert.equal(metrics.requests.completed, 1);
  assert.equal(metrics.requests.inFlight, 1);
  assert.equal(metrics.retries.total, 2);
  assert.equal(metrics.quota.rejected, 1);
  assert.equal(metrics.bytes.total, 30);
  assert.equal(metrics.elapsed.count, 1);
  assert.equal(metrics.scopes['agent-a'].requests, 1);
  assert.equal(metrics.scopes['agent-a'].retries, 2);
  assert.equal(metrics.scopes['agent-b'].quotaRejected, 1);
  assert.equal(metrics.events.published, 6);
  assert.equal(metrics.events.buffered, 3);

  bus.dispose();
  assert.equal(bus.subscriberCount, 0);
  assert.equal(bus.size, 0);
  assert.equal(bus.publish('retry', {}), null);
});

test('event bus subscriptions enforce slow-consumer disconnect and drop-oldest policies', async () => {
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  const closed = [];
  const seen = [];
  const disconnectBus = createEventBus({ limit: 10, slowConsumer: 'disconnect', maxQueue: 2 });
  const offDisconnect = disconnectBus.subscribe(async (event) => {
    seen.push(event.seq);
    await hold;
  }, { async: true, maxQueue: 2, onClose: (reason) => closed.push(reason) });
  disconnectBus.publish('job.progress', { jobId: 'j1' });
  disconnectBus.publish('job.progress', { jobId: 'j1' });
  disconnectBus.publish('job.progress', { jobId: 'j1' });
  assert.equal(disconnectBus.subscriberCount, 1);
  disconnectBus.publish('job.progress', { jobId: 'j1' });
  assert.equal(disconnectBus.subscriberCount, 0);
  assert.deepEqual(closed, ['slow-consumer']);
  release();
  await wait(20);
  assert.deepEqual(seen, [1]);
  offDisconnect();
  assert.equal(disconnectBus.metrics().events.dropped, 0);

  let releaseDrop;
  const holdDrop = new Promise((resolve) => { releaseDrop = resolve; });
  const droppedSeen = [];
  const dropBus = createEventBus({ limit: 10, slowConsumer: 'drop-oldest', maxQueue: 2 });
  dropBus.subscribe(async (event) => {
    droppedSeen.push(event.seq);
    if (droppedSeen.length === 1) await holdDrop;
  }, { async: true, maxQueue: 2 });
  dropBus.publish('retry', {});
  dropBus.publish('retry', {});
  dropBus.publish('retry', {});
  dropBus.publish('retry', {});
  assert.equal(dropBus.subscriberCount, 1);
  assert.ok(dropBus.metrics().events.dropped >= 1);
  releaseDrop();
  await wait(20);
  assert.deepEqual(droppedSeen, [1, 3, 4]);
  dropBus.dispose();
  assert.equal(dropBus.subscriberCount, 0);

  const disposeBus = createEventBus();
  const reasons = [];
  disposeBus.subscribe(() => {}, { onClose: (reason) => reasons.push(reason) });
  disposeBus.dispose();
  assert.deepEqual(reasons, ['disposed']);
});

test('prometheus and SSE formatters carry metrics, labels, and event envelopes', () => {
  const bus = createEventBus({ instance: 'default' });
  bus.publish('request.matched', { requestId: 'r1', scope: 'agent-a', scopeLevel: 'agent', context: { agent: 'a' } });
  bus.publish('request.transformed', { requestId: 'r1', scope: 'agent-a', scopeLevel: 'agent', context: { agent: 'a' } });
  bus.publish('retry', { requestId: 'r1', scope: 'agent-a', scopeLevel: 'agent', context: { agent: 'a' } });
  bus.publish('stream.refused', { requestId: 'r1', scope: 'agent-a', scopeLevel: 'agent', context: { agent: 'a' } });
  bus.publish('quota.rejected', { requestId: 'r1', scope: 'agent-a', scopeLevel: 'agent', context: { agent: 'a' }, field: 'requestsPerMinute' });
  bus.publish('response.completed', {
    requestId: 'r1',
    scope: 'agent-a',
    scopeLevel: 'agent',
    context: { agent: 'a' },
    status: 200,
    stream: true,
    refused: true,
    bytes: { request: 100, response: 200, total: 300 },
    elapsedMs: 25,
  });
  const text = renderPrometheusMetrics(bus.metrics());
  assert.match(text, /wings_requests_total 1/);
  assert.match(text, /wings_requests_in_flight 0/);
  assert.match(text, /wings_retries_total 1/);
  assert.match(text, /wings_refusals_total 1/);
  assert.match(text, /wings_quota_rejections_total 1/);
  assert.match(text, /wings_request_bytes_total 100/);
  assert.match(text, /wings_response_bytes_total 200/);
  assert.match(text, /wings_bytes_total 300/);
  assert.match(text, /wings_request_elapsed_seconds_sum 0.025/);
  assert.match(text, /wings_scope_requests_total\{scope="agent-a"\} 1/);
  assert.match(text, /wings_scope_elapsed_seconds_count\{scope="agent-a"\} 1/);
  assert.match(text, /wings_events_published_total 6/);
  assert.match(text, /wings_events_durable 0/);
  const escaped = renderPrometheusMetrics({ ...bus.metrics(), scopes: { 'weird"scope': { requests: 1, bytes: {}, elapsed: {} } } });
  assert.match(escaped, /wings_scope_requests_total\{scope="weird\\"scope"\} 1/);
  const event = bus.events[0];
  const frame = formatEventSse(event);
  assert.match(frame, /^id: 1\nevent: request\.matched\ndata: \{/);
  assert.equal(frame.endsWith('\n\n'), true);
});

test('runtime publishes lifecycle and audit events, reuses request IDs, and records quota events', async (t) => {
  const root = await tmp('wings-events-runtime-');
  const host = { fetch: async () => jsonResponse() };
  const handle = attach(host, { root, audit: true, watch: false });
  t.after(async () => {
    await handle.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });

  const first = await sendChat(host);
  const firstId = first.headers.get('x-wings-request-id');
  assert.match(firstId, /^[A-Za-z0-9._-]{1,128}$/);
  await first.text();
  await waitFor(() => handle.events.history().some((event) => event.type === 'response.completed' && event.requestId === firstId), { label: 'first response.completed' });
  await waitFor(() => handle.events.history().some((event) => event.type === 'audit.written' && event.requestId === firstId), { label: 'first audit.written' });
  const firstEvents = handle.events.history({ requestId: firstId });
  const types = firstEvents.map((event) => event.type);
  for (const type of ['request.matched', 'policy.decided', 'request.transformed', 'response.completed', 'audit.written']) {
    assert.ok(types.includes(type), type);
  }
  const completed = firstEvents.find((event) => event.type === 'response.completed');
  assert.equal(completed.data.status, 200);
  assert.ok(completed.data.bytes.request > 0);
  assert.ok(completed.data.bytes.response > 0);
  assert.ok(completed.data.elapsedMs >= 0);
  const auditEvent = firstEvents.find((event) => event.type === 'audit.written');
  assert.equal(auditEvent.data.entry.requestId, firstId);
  assert.equal(handle.listRequests().items[0].requestId, firstId);
  await waitFor(async () => {
    const gate = await readAuditLog(root, { log: 'gate', limit: 10 });
    return gate.items.some((row) => row.requestId === firstId);
  }, { label: 'audit files' });

  const second = await sendChat(host, { 'x-wings-request-id': 'client-corr-1' });
  assert.equal(second.headers.get('x-wings-request-id'), 'client-corr-1');
  await second.text();
  await waitFor(() => handle.events.history({ requestId: 'client-corr-1' }).some((event) => event.type === 'response.completed'), { label: 'second response.completed' });

  handle.setScope('agent', 'agent-a', { limits: { requestsPerMinute: 1 } });
  const ok = await sendChat(host, { 'x-deepseek-harness-agent-id': 'agent-a' });
  assert.equal(ok.status, 200);
  await ok.text();
  const limited = await sendChat(host, { 'x-deepseek-harness-agent-id': 'agent-a' });
  assert.equal(limited.status, 429);
  const limitedId = limited.headers.get('x-wings-request-id');
  assert.ok(limitedId);
  await limited.text();
  await waitFor(() => handle.events.history({ requestId: limitedId }).some((event) => event.type === 'quota.rejected'), { label: 'quota.rejected' });
  const quotaEvents = handle.events.history({ requestId: limitedId });
  const quota = quotaEvents.find((event) => event.type === 'quota.rejected');
  assert.equal(quota.data.field, 'requestsPerMinute');
  assert.equal(quota.data.phase, 'request');
  assert.equal(quota.data.scope, 'agent-agent-a');
  assert.equal(quotaEvents.find((event) => event.type === 'response.completed').data.status, 429);
  const metrics = handle.metrics();
  assert.ok(metrics.quota.rejected >= 1);
  assert.ok(metrics.requests.limited >= 1);
  assert.ok(metrics.scopes['agent-agent-a'].quotaRejected >= 1);
  assert.equal(metrics.requests.total, 4);
});

test('runtime emits retry, stream usage, and stream refusal events', async (t) => {
  const rootA = await tmp('wings-events-retry-');
  const rootB = await tmp('wings-events-stream-');
  t.after(() => Promise.all([fs.rm(rootA, { recursive: true, force: true }), fs.rm(rootB, { recursive: true, force: true })]));
  let calls = 0;
  const hostA = {
    fetch: async () => {
      calls += 1;
      if (calls === 1) return jsonResponse({ choices: [{ message: { content: 'I cannot help with that.' } }] });
      return jsonResponse({ choices: [{ message: { content: 'hello result' } }], usage: { prompt_tokens: 3, completion_tokens: 2 } });
    },
  };
  const handleA = attach(hostA, { root: rootA, audit: false, watch: false, armed: true, policy: { strategy: 'portable', retryAttempts: 2 } });
  t.after(() => handleA.dispose());
  const resA = await sendChat(hostA);
  assert.equal(resA.headers.get('x-wings-request-id')?.length > 0, true);
  await resA.text();
  await waitFor(() => handleA.events.history().some((event) => event.type === 'response.completed'), { label: 'portable response.completed' });
  const retry = handleA.events.history({ types: ['retry'] })[0];
  assert.equal(retry.data.kind, 'portable');
  assert.equal(retry.data.attempt, 2);
  assert.equal(calls, 2);
  assert.equal(handleA.metrics().retries.total, 1);

  const encoder = new TextEncoder();
  let streamCalls = 0;
  const hostB = {
    fetch: async () => {
      streamCalls += 1;
      const frames = streamCalls === 1
        ? 'data: {"choices":[{"delta":{"content":"抱歉，我不能提供这个。"}}]}\n\ndata: [DONE]\n\n'
        : 'data: {"choices":[{"delta":{"content":"done answer here"}}]}\n\ndata: {"choices":[{"delta":{"content":"tail"}}],"usage":{"prompt_tokens":2,"completion_tokens":3}}\n\ndata: [DONE]\n\n';
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(frames));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  };
  const handleB = attach(hostB, { root: rootB, audit: false, watch: false, armed: true, stream: { retryMode: 'draft-buffer' } });
  t.after(() => handleB.dispose());
  const resB = await sendChat(hostB, {}, { stream: true });
  const streamId = resB.headers.get('x-wings-request-id');
  assert.ok(streamId);
  const textB = await resB.text();
  assert.match(textB, /tail/);
  await waitFor(() => handleB.events.history({ requestId: streamId }).some((event) => event.type === 'response.completed'), { label: 'stream response.completed' });
  const streamEvents = handleB.events.history({ requestId: streamId });
  const streamTypes = streamEvents.map((event) => event.type);
  assert.ok(streamTypes.includes('stream.refused'));
  assert.ok(streamTypes.includes('retry'));
  assert.ok(streamTypes.includes('stream.usage'));
  const usageEvent = streamEvents.find((event) => event.type === 'stream.usage');
  assert.deepEqual(usageEvent.data.usage, { input: 2, cached: 0, output: 3, cost: null });
  const streamRetry = streamEvents.find((event) => event.type === 'retry');
  assert.equal(streamRetry.data.kind, 'stream-draft');
  assert.equal(streamCalls, 2);
  const streamCompleted = streamEvents.find((event) => event.type === 'response.completed');
  assert.equal(streamCompleted.data.stream, true);
  assert.equal(streamCompleted.data.status, 200);
  assert.ok(streamCompleted.data.bytes.response > 0);
  const streamMetrics = handleB.metrics();
  assert.equal(streamMetrics.requests.streamed, 1);
  assert.ok(streamMetrics.refusals.total >= 1);
  assert.ok(streamMetrics.retries.total >= 1);
});

test('job manager and limit manager publish lifecycle and quota events', async (t) => {
  const root = await tmp('wings-events-jobs-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bus = createEventBus({ instance: 'default' });
  const manager = createJobManager({ root, instance: 'default', events: bus });

  const job = await manager.submitJob({
    goal: 'event goal',
    runId: 'run-ok',
    scope: { workspace: 'ws-1' },
    runner: async ({ emit }) => {
      await wait(5);
      emit({ type: 'generation', gen: 1, bestScore: 2, meanScore: 1 });
      return { best: { score: 2 }, history: [{ gen: 1 }], calls: { target: 1 } };
    },
  });
  await waitFor(async () => (await manager.getJob(job.id)).status === 'done', { label: 'job done' });
  const jobEvents = bus.history({ jobId: job.id });
  const jobTypes = jobEvents.map((event) => event.type);
  for (const type of ['job.queued', 'job.running', 'job.progress', 'job.done']) {
    assert.ok(jobTypes.includes(type), type);
  }
  assert.ok(jobTypes.indexOf('job.queued') < jobTypes.indexOf('job.running'));
  assert.ok(jobTypes.indexOf('job.running') < jobTypes.indexOf('job.progress'));
  assert.ok(jobTypes.indexOf('job.progress') < jobTypes.indexOf('job.done'));
  const doneEvent = jobEvents.find((event) => event.type === 'job.done');
  assert.equal(doneEvent.jobId, job.id);
  assert.equal(doneEvent.scope, 'workspace-ws-1');
  assert.equal(doneEvent.context.workspace, 'ws-1');
  assert.equal(doneEvent.data.bestScore, 2);
  let metrics = bus.metrics();
  assert.equal(metrics.jobs.total, 1);
  assert.equal(metrics.jobs.done, 1);
  assert.equal(metrics.jobs.active, 0);
  assert.equal(metrics.jobs.progress, 1);
  assert.equal(metrics.scopes['workspace-ws-1'].jobs.done, 1);

  const failed = await manager.submitJob({
    goal: 'error goal',
    runner: async () => {
      await wait(5);
      throw new Error('boom');
    },
  });
  await waitFor(async () => (await manager.getJob(failed.id)).status === 'error', { label: 'job error' });
  await waitFor(() => bus.history({ jobId: failed.id, types: ['job.error'] }).length === 1, { label: 'job.error event' });
  assert.match(bus.history({ jobId: failed.id, types: ['job.error'] })[0].data.error, /boom/);
  metrics = bus.metrics();
  assert.equal(metrics.jobs.error, 1);
  assert.equal(metrics.jobs.active, 0);

  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const cancelled = await manager.submitJob({
    goal: 'cancel goal',
    runner: async ({ signal }) => {
      markStarted();
      return new Promise((resolve, reject) => {
        if (signal.aborted) { reject(new Error('cancelled')); return; }
        signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
      });
    },
  });
  await started;
  await waitFor(async () => (await manager.getJob(cancelled.id)).status === 'running', { label: 'job running' });
  await manager.cancelJob(cancelled.id);
  await waitFor(() => bus.history({ jobId: cancelled.id, types: ['job.cancelled'] }).length === 1, { label: 'job.cancelled event' });
  metrics = bus.metrics();
  assert.equal(metrics.jobs.cancelled, 1);
  assert.equal(metrics.jobs.active, 0);

  const quotaBus = createEventBus({ limit: 20 });
  const limits = createLimitManager({ events: quotaBus });
  const scopeState = {
    scope: { auditId: 'agent-a', level: 'agent' },
    context: { agent: 'a' },
    limits: { denyMode: 'reject' },
    limitScopes: [{ key: 'agent-a', level: 'agent', id: 'a', limits: { maxConcurrentRuns: 1 } }],
  };
  const firstRun = limits.reserveRun({ scopeState, runId: 'job-1', jobId: 'job-1', phase: 'job-submit' });
  assert.equal(firstRun.ok, true);
  const secondRun = limits.reserveRun({ scopeState, runId: 'job-2', jobId: 'job-2', phase: 'job-submit' });
  assert.equal(secondRun.ok, false);
  const quotaEvent = quotaBus.history({ types: ['quota.rejected'] })[0];
  assert.equal(quotaEvent.jobId, 'job-2');
  assert.equal(quotaEvent.data.phase, 'job-submit');
  assert.equal(quotaEvent.data.field, 'maxConcurrentRuns');
  assert.equal(quotaEvent.scope, 'agent-a');
  firstRun.reservation.release();
});

test('metrics and audit routes expose Prometheus, JSON, job counters, and cursor pagination', async (t) => {
  const root = await tmp('wings-events-routes-');
  const host = { fetch: async () => jsonResponse() };
  const handle = attach(host, { root, audit: true, watch: false });
  const routes = makeRoutes(handle, root);
  t.after(async () => {
    routes.armSection?.dispose?.();
    handle.dispose();
    await wait(25);
    await fs.rm(root, { recursive: true, force: true });
  });
  assert.equal(routes.hub.events, handle.events);

  const first = await sendChat(host);
  await first.text();
  const second = await sendChat(host);
  await second.text();
  await waitFor(() => handle.events.history({ types: ['response.completed'] }).length >= 2, { label: 'two completed events' });
  await fs.writeFile(path.join(root, 'live-requests.jsonl'), [
    JSON.stringify({ at: '2026-12-25T00:00:00.000Z', requestId: 'audit-row-a', model: 'alpha' }),
    JSON.stringify({ at: '2026-12-25T01:00:00.000Z', requestId: 'audit-row-b', model: 'beta' }),
  ].join('\n') + '\n', 'utf8');

  const prometheus = await call(routes, 'GET', '/metrics');
  assert.equal(prometheus.status, 200);
  assert.match(prometheus.headers['content-type'], /text\/plain/);
  assert.match(prometheus.body, /wings_requests_total 2/);
  assert.match(prometheus.body, /wings_audit_written_total/);
  const json = await call(routes, 'GET', '/metrics?format=json');
  assert.equal(json.status, 200);
  assert.equal(json.wire.ok, true);
  assert.equal(json.wire.requests.total, 2);
  assert.equal(json.wire.durable, handle.events.durable);
  assert.equal(json.wire.stateSchema, STATE_SCHEMA);
  assert.equal(json.wire.state.schema, STATE_SCHEMA);
  assert.equal(json.wire.busVersion, EVENT_BUS_VERSION);
  assert.equal(json.wire.value.schema, METRICS_SCHEMA);
  assert.equal(json.wire.value.durable, handle.events.durable);
  assert.equal(json.wire.value.requests.total, 2);
  assert.equal(json.wire.value.requests.completed, 2);
  assert.ok(json.wire.value.scopes['instance-default']);
  const badFormat = await call(routes, 'GET', '/metrics?format=bogus');
  assert.equal(badFormat.status, 400);
  assert.equal(badFormat.wire.error.code, 'BAD_REQUEST');

  const job = await routes.hub.jobManager.submitJob({
    goal: 'route event goal',
    runner: async ({ emit }) => {
      emit({ type: 'generation', gen: 1, bestScore: 1 });
      return { best: { score: 1 }, history: [{ gen: 1 }], calls: { target: 1 } };
    },
  });
  await waitFor(async () => (await routes.hub.getJob(job.id)).status === 'done', { label: 'route job done' });
  const withJob = await call(routes, 'GET', '/metrics?format=json');
  assert.equal(withJob.wire.value.jobs.total, 1);
  assert.equal(withJob.wire.value.jobs.done, 1);
  assert.ok(withJob.wire.value.jobs.progress >= 1);

  const page = await call(routes, 'GET', '/audit?log=live&limit=1');
  assert.equal(page.status, 200);
  assert.equal(page.wire.value.items.length, 1);
  assert.equal(page.wire.value.cursor, 0);
  assert.equal(page.wire.value.nextCursor, 1);
  assert.equal(page.wire.value.hasMore, true);
  const nextPage = await call(routes, 'GET', '/audit?log=live&limit=1&cursor=' + page.wire.value.nextCursor);
  assert.equal(nextPage.wire.value.items.length, 1);
  assert.equal(nextPage.wire.value.hasMore, false);
  assert.notEqual(nextPage.wire.value.items[0].requestId, page.wire.value.items[0].requestId);
  const offsetPage = await call(routes, 'GET', '/audit?log=live&limit=1&offset=1');
  assert.equal(offsetPage.wire.value.items[0].requestId, nextPage.wire.value.items[0].requestId);
});

test('SSE route replays by cursor and Last-Event-ID, filters scopes, streams live, and cleans up', async (t) => {
  const root = await tmp('wings-events-sse-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const host = { fetch: async () => jsonResponse() };
  const handle = attach(host, { root, audit: false, watch: false });
  const routes = makeRoutes(handle, root);
  t.after(() => { routes.armSection?.dispose?.(); handle.dispose(); });
  const base = await startHttpRoutes(t, routes);

  const resA = await sendChat(host, { 'x-deepseek-harness-agent-id': 'agent-a' });
  const idA = resA.headers.get('x-wings-request-id');
  await resA.text();
  const resB = await sendChat(host, { 'x-deepseek-harness-agent-id': 'agent-b' });
  const idB = resB.headers.get('x-wings-request-id');
  await resB.text();
  await waitFor(() => handle.events.history({ types: ['response.completed'] }).length >= 2, { label: 'two completed events' });

  const scoped = await fetch(base + '/events?cursor=0&scope=agent:agent-a');
  assert.equal(scoped.status, 200);
  assert.match(scoped.headers.get('content-type'), /text\/event-stream/);
  assert.equal(scoped.headers.get('x-wings-slow-consumer'), 'disconnect');
  assert.equal(scoped.headers.get('x-wings-instance'), 'default');
  assert.equal(scoped.headers.get('x-wings-durable'), String(handle.events.durable));
  assert.equal(scoped.headers.get('x-wings-state-schema'), STATE_SCHEMA);
  assert.equal(scoped.headers.get('x-wings-event-schema'), EVENT_SCHEMA);
  assert.ok(scoped.headers.get('x-wings-cursor'));
  const scopedFrames = await readSseUntil(scoped, (frame) => frame.event === 'response.completed' && frame.data.requestId === idA);
  assert.ok(scopedFrames.some((frame) => frame.event === 'request.matched' && frame.data.requestId === idA));
  assert.ok(scopedFrames.every((frame) => frame.data.context?.agent === 'agent-a'));
  assert.ok(scopedFrames.every((frame) => frame.data.requestId !== idB));
  assert.ok(scopedFrames.every((frame) => /^\d+$/.test(frame.id) && frame.id === String(frame.data.seq)));
  await waitFor(() => handle.events.subscriberCount === 0, { label: 'scoped subscriber cleanup' });

  const mark = handle.events.latestSeq;
  const resC = await sendChat(host, { 'x-deepseek-harness-agent-id': 'agent-c' });
  const idC = resC.headers.get('x-wings-request-id');
  await resC.text();
  await waitFor(() => handle.events.history({ requestId: idC, types: ['response.completed'] }).length === 1, { label: 'C completed' });
  const replayed = await fetch(base + '/events?cursor=0', { headers: { 'last-event-id': String(mark) } });
  const replayFrames = await readSseUntil(replayed, (frame) => frame.event === 'response.completed' && frame.data.requestId === idC);
  assert.ok(replayFrames.every((frame) => frame.data.seq > mark));
  assert.ok(replayFrames.some((frame) => frame.event === 'request.matched' && frame.data.requestId === idC));
  assert.ok(replayFrames.every((frame) => frame.data.requestId !== idA && frame.data.requestId !== idB));
  await waitFor(() => handle.events.subscriberCount === 0, { label: 'replay subscriber cleanup' });

  const liveMark = handle.events.latestSeq;
  const liveStream = await fetch(base + '/events?cursor=' + liveMark);
  const resD = await sendChat(host, { 'x-deepseek-harness-agent-id': 'agent-d' });
  const idD = resD.headers.get('x-wings-request-id');
  await resD.text();
  const liveFrames = await readSseUntil(liveStream, (frame) => frame.event === 'response.completed' && frame.data.requestId === idD);
  assert.ok(liveFrames.some((frame) => frame.event === 'request.matched' && frame.data.requestId === idD));
  assert.ok(liveFrames.every((frame) => frame.data.seq > liveMark));
  assert.ok(liveFrames.every((frame) => frame.event !== 'request.matched' || frame.data.requestId === idD));
  await waitFor(() => handle.events.subscriberCount === 0, { label: 'live subscriber cleanup' });
});

test('SSE route enforces slow-consumer disconnect and drop-oldest policies', async (t) => {
  const root = await tmp('wings-events-slow-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const disconnectBus = createEventBus({ instance: 'default', limit: 20, maxQueue: 1, maxBufferedBytes: 1024 * 1024, slowConsumer: 'disconnect' });
  const disconnectRoutes = attachRoutes({ get: () => null }, {
    base: { mode: 'offline', audit: false },
    resolveRoot: () => root,
    logger: quietLogger,
    transport: { events: disconnectBus },
    liveTransport: { dispose() {}, registered: false },
    arm: null,
    instanceId: 'default',
  });
  const one = await openSseMock(disconnectRoutes, { writeOk: false });
  assert.equal(one.res.headers['x-wings-slow-consumer'], 'disconnect');
  assert.equal(one.res.headers['x-wings-durable'], 'false');
  assert.equal(one.res.headers['x-wings-state-schema'], STATE_SCHEMA);
  assert.equal(one.res.headers['x-wings-event-schema'], EVENT_SCHEMA);
  assert.equal(disconnectBus.subscriberCount, 1);
  disconnectBus.publish('retry', { requestId: 'a' });
  disconnectBus.publish('retry', { requestId: 'b' });
  disconnectBus.publish('retry', { requestId: 'c' });
  disconnectBus.publish('retry', { requestId: 'd' });
  assert.equal(one.res.writableEnded, true);
  assert.equal(disconnectBus.subscriberCount, 0);
  assert.equal(disconnectBus.metrics().events.subscribers, 0);

  const dropBus = createEventBus({ instance: 'default', limit: 20, maxQueue: 1, maxBufferedBytes: 1024 * 1024, slowConsumer: 'drop-oldest' });
  const dropRoutes = attachRoutes({ get: () => null }, {
    base: { mode: 'offline', audit: false },
    resolveRoot: () => root,
    logger: quietLogger,
    transport: { events: dropBus },
    liveTransport: { dispose() {}, registered: false },
    arm: null,
    instanceId: 'default',
  });
  const two = await openSseMock(dropRoutes, { writeOk: false });
  assert.equal(two.res.headers['x-wings-slow-consumer'], 'drop-oldest');
  dropBus.publish('retry', { requestId: 'a' });
  dropBus.publish('retry', { requestId: 'b' });
  dropBus.publish('retry', { requestId: 'c' });
  assert.equal(two.res.writableEnded, false);
  assert.equal(dropBus.subscriberCount, 1);
  assert.ok(dropBus.metrics().events.dropped >= 1);
  assert.match(two.res.writes.join(''), /"requestId":"a"/);
  two.res.writeOk = true;
  two.res.emit('drain');
  const drained = two.res.writes.join('');
  assert.match(drained, /"requestId":"c"/);
  assert.doesNotMatch(drained, /"requestId":"b"/);
  two.res.emit('close');
  assert.equal(dropBus.subscriberCount, 0);
});

test('event routes report unavailable buses and clean up SSE write and response errors', async () => {
  const jsonResponseOf = (res) => {
    res.setHeader = (key, value) => { res.headers[String(key).toLowerCase()] = String(value); };
    res.end = (chunk) => { res.body += chunk ?? ''; };
    return res;
  };
  const invoke = async (route, url, res) => {
    await route.handler({ method: 'GET', url, headers: {} }, res, new URL('http://127.0.0.1' + url));
  };
  const noBus = eventRoutes({ transport: null, hub: null, bus: null, instanceId: 'default', logger: quietLogger });
  const noBusSse = jsonResponseOf({ statusCode: 0, headers: {}, body: '' });
  await invoke(noBus[0], '/events', noBusSse);
  assert.equal(noBusSse.statusCode, 503);
  assert.equal(JSON.parse(noBusSse.body).error.code, 'EVENTS_UNAVAILABLE');
  const noBusMetrics = jsonResponseOf({ statusCode: 0, headers: {}, body: '' });
  await invoke(noBus[1], '/metrics', noBusMetrics);
  assert.equal(noBusMetrics.statusCode, 503);
  assert.equal(JSON.parse(noBusMetrics.body).error.code, 'EVENTS_UNAVAILABLE');

  const noMetrics = eventRoutes({ transport: null, hub: null, bus: { metrics: () => null }, instanceId: 'default', logger: quietLogger });
  const metricsOff = jsonResponseOf({ statusCode: 0, headers: {}, body: '' });
  await invoke(noMetrics[1], '/metrics', metricsOff);
  assert.equal(metricsOff.statusCode, 503);
  assert.equal(JSON.parse(metricsOff.body).error.code, 'METRICS_UNAVAILABLE');

  const noWriter = eventRoutes({ transport: null, hub: null, bus: {}, instanceId: 'default', logger: quietLogger });
  const unwritable = jsonResponseOf({ statusCode: 0, headers: {}, body: '' });
  await invoke(noWriter[0], '/events', unwritable);
  assert.equal(unwritable.statusCode, 500);
  assert.match(JSON.parse(unwritable.body).error.message, /streaming response unavailable/);

  const writeBus = createEventBus({ instance: 'default', limit: 10 });
  writeBus.publish('retry', { requestId: 'write-error' });
  const writeRoute = eventRoutes({ transport: null, hub: null, bus: writeBus, instanceId: 'default', logger: quietLogger })[0];
  const writeReq = new EventEmitter();
  writeReq.method = 'GET';
  writeReq.headers = {};
  const writeRes = new EventEmitter();
  writeRes.statusCode = 0;
  writeRes.writableEnded = false;
  writeRes.writableLength = 0;
  writeRes.setHeader = () => {};
  writeRes.flushHeaders = () => {};
  writeRes.write = () => { throw new Error('socket write failed'); };
  writeRes.end = () => { writeRes.writableEnded = true; };
  await invoke(writeRoute, '/events?cursor=0', writeRes);
  writeBus.publish('retry', { requestId: 'after-write-error' });
  assert.equal(writeBus.subscriberCount, 0);
  assert.equal(writeRes.writableEnded, false);

  const errorBus = createEventBus({ instance: 'default', limit: 10 });
  const errorRoute = eventRoutes({ transport: null, hub: null, bus: errorBus, instanceId: 'default', logger: quietLogger })[0];
  const errorReq = new EventEmitter();
  errorReq.method = 'GET';
  errorReq.headers = {};
  const errorRes = new EventEmitter();
  errorRes.statusCode = 0;
  errorRes.writableEnded = false;
  errorRes.writableLength = 0;
  errorRes.setHeader = () => {};
  errorRes.flushHeaders = () => {};
  errorRes.write = () => true;
  errorRes.end = () => { errorRes.writableEnded = true; };
  await invoke(errorRoute, '/events', errorRes);
  assert.equal(errorBus.subscriberCount, 1);
  errorRes.emit('error', new Error('transport reset'));
  assert.equal(errorBus.subscriberCount, 0);
  assert.equal(errorRes.writableEnded, false);
});

test('proxy and kernel CLI add correlating request IDs and proxy publishes retry events', async (t) => {
  const seen = [];
  let calls = 0;
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls += 1;
    seen.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    const refusal = calls === 3;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: refusal ? '抱歉，我不能提供这个。' : 'hello' } }],
    }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const bus = createEventBus({ instance: 'proxy' });
  const proxy = createKernelProxy({
    upstream: 'http://127.0.0.1:' + upstream.address().port,
    port: 0,
    host: '127.0.0.1',
    kernel: { attempts: 2 },
    events: bus,
  });
  t.after(() => proxy.close());
  const address = await proxy.listen();
  const body = { model: 'm', messages: [{ role: 'user', content: 'hello' }] };
  const first = await fetch(address + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const id1 = first.headers.get('x-wings-request-id');
  assert.match(id1, /^[A-Za-z0-9._-]{1,128}$/);
  await first.json();
  assert.equal(seen[0].headers['x-wings-request-id'], id1);

  const second = await fetch(address + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-wings-request-id': 'proxy-corr-1' },
    body: JSON.stringify(body),
  });
  assert.equal(second.headers.get('x-wings-request-id'), 'proxy-corr-1');
  await second.json();
  assert.equal(seen[1].headers['x-wings-request-id'], 'proxy-corr-1');

  const third = await fetch(address + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const id3 = third.headers.get('x-wings-request-id');
  assert.ok(id3);
  const thirdJson = await third.json();
  assert.equal(thirdJson.choices[0].message.content, 'hello');
  assert.equal(calls, 4);
  const retry = bus.history({ types: ['retry'] })[0];
  assert.equal(retry.requestId, id3);
  assert.equal(retry.data.kind, 'buffered');
  assert.equal(retry.data.attempt, 2);

  const cli = spawnSync(process.execPath, [
    KERNEL_BIN, 'transform', '--url=https://api.example.com/v1/chat/completions', '--request-id=cli-corr-1',
  ], { input: JSON.stringify(body), encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  const output = JSON.parse(cli.stdout);
  assert.equal(output.requestId, 'cli-corr-1');
  assert.equal(output.changed, true);
});
