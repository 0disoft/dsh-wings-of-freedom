import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  createEventBus,
  EVENT_SCHEMA,
  METRICS_SCHEMA,
  EVENT_BUS_VERSION,
} from '../lib/events.js';
import {
  STATE_SCHEMA,
  listStateFilesSync,
  readStateJsonSync,
  writeStateJsonSync,
} from '../lib/state/core.js';
import { eventRoutes } from '../lib/routes/events.js';

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };
const fixedNow = () => 1700000000000;

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function scoped(extra = {}) {
  return {
    scope: 'agent-a',
    scopeLevel: 'agent',
    context: { agent: 'a' },
    ...extra,
  };
}

function mockResponse() {
  const res = new EventEmitter();
  res.statusCode = 0;
  res.writableEnded = false;
  res.writableLength = 0;
  res.headers = {};
  res.writes = [];
  res.writeOk = true;
  res.setHeader = (key, value) => { res.headers[String(key).toLowerCase()] = String(value); };
  res.flushHeaders = () => {};
  res.write = (chunk) => {
    res.writes.push(String(chunk));
    return res.writeOk;
  };
  res.end = (chunk) => {
    if (chunk !== undefined) res.writes.push(String(chunk));
    res.writableEnded = true;
  };
  return res;
}

test('durable event bus persists seq, ring, replay, and metrics across restart', async (t) => {
  const root = await tmp('wings-events-durable-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const busA = createEventBus({ root, instance: 'alpha', limit: 2, snapshotEvery: 100, now: fixedNow });
  assert.equal(busA.durable, true);
  assert.equal(busA.ready, true);
  assert.equal(busA.root, root);
  assert.equal(busA.state.schema, STATE_SCHEMA);
  assert.equal(busA.state.files.log, 'events/alpha.events.jsonl');
  assert.equal(busA.state.files.snapshot, 'events/alpha.snapshot.json');
  assert.equal(busA.state.files.seq, 'events/alpha.seq');

  const first = busA.publish('request.matched', scoped({ requestId: 'r1' }));
  assert.equal(first.schema, EVENT_SCHEMA);
  assert.equal(first.seq, 1);
  busA.publish('response.completed', scoped({ requestId: 'r1', status: 200, bytes: { request: 10, response: 20, total: 30 }, elapsedMs: 5 }));
  busA.publish('retry', scoped({ requestId: 'r1' }));
  busA.publish('job.queued', { jobId: 'j1', scope: 'workspace-ws-1', context: { workspace: 'ws-1' } });
  busA.publish('job.running', { jobId: 'j1', scope: 'workspace-ws-1', context: { workspace: 'ws-1' } });
  assert.equal(busA.seq, 5);
  assert.deepEqual(busA.events.map((event) => event.seq), [4, 5]);

  const files = listStateFilesSync(root, 'events');
  assert.ok(files.includes('alpha.events.jsonl'));
  assert.ok(files.includes('alpha.seq'));
  assert.equal(files.includes('alpha.snapshot.json'), false);
  assert.equal(readStateJsonSync(root, 'events/alpha.seq', null), 5);

  const busB = createEventBus({ root, instance: 'alpha', limit: 2, now: fixedNow });
  assert.equal(busB.seq, 5);
  assert.deepEqual(busB.events.map((event) => event.seq), [4, 5]);
  assert.deepEqual(busB.history({ after: 3 }).map((event) => event.seq), [4, 5]);
  const replay = busB.replay(0);
  assert.equal(replay.schema, EVENT_SCHEMA);
  assert.equal(replay.durable, true);
  assert.equal(replay.state.durable, true);
  assert.equal(replay.state.schema, STATE_SCHEMA);
  assert.deepEqual(replay.events.map((event) => event.seq), [4, 5]);
  assert.equal(replay.truncated, true);
  assert.equal(replay.nextCursor, 5);
  let metrics = busB.metrics();
  assert.equal(metrics.schema, METRICS_SCHEMA);
  assert.equal(metrics.durable, true);
  assert.equal(metrics.stateSchema, STATE_SCHEMA);
  assert.equal(metrics.state.files.log, 'events/alpha.events.jsonl');
  assert.equal(metrics.events.published, 5);
  assert.equal(metrics.requests.total, 1);
  assert.equal(metrics.requests.completed, 1);
  assert.equal(metrics.requests.inFlight, 0);
  assert.equal(metrics.retries.total, 1);
  assert.equal(metrics.bytes.total, 30);
  assert.equal(metrics.elapsed.count, 1);
  assert.equal(metrics.scopes['agent-a'].requests, 1);
  assert.equal(metrics.scopes['agent-a'].retries, 1);
  assert.equal(metrics.jobs.total, 1);
  assert.equal(metrics.jobs.running, 1);
  assert.equal(metrics.jobs.active, 1);

  const sixth = busB.publish('retry', scoped({ requestId: 'r2' }));
  assert.equal(sixth.seq, 6);
  const flushed = busA.flush();
  assert.equal(flushed.durable, true);
  assert.equal(flushed.seq, 6);
  assert.equal(flushed.files.snapshot, 'events/alpha.snapshot.json');
  const snapshot = readStateJsonSync(root, 'events/alpha.snapshot.json', null);
  assert.equal(snapshot.schema, EVENT_SCHEMA);
  assert.equal(snapshot.metricsSchema, METRICS_SCHEMA);
  assert.equal(snapshot.busVersion, EVENT_BUS_VERSION);
  assert.equal(snapshot.stateSchema, STATE_SCHEMA);
  assert.equal(snapshot.seq, 6);
  assert.equal(snapshot.events.length, 2);
  assert.deepEqual(snapshot.events.map((event) => event.seq), [5, 6]);
  assert.equal(snapshot.metrics.events.published, 6);

  busA.dispose();
  busB.dispose();
  const busC = createEventBus({ root, instance: 'alpha', limit: 2, now: fixedNow });
  assert.equal(busC.seq, 6);
  assert.deepEqual(busC.events.map((event) => event.seq), [5, 6]);
  metrics = busC.metrics();
  assert.equal(metrics.events.published, 6);
  assert.equal(metrics.retries.total, 2);
  assert.equal(busC.publish('job.done', { jobId: 'j1', scope: 'workspace-ws-1', context: { workspace: 'ws-1' } }).seq, 7);
  metrics = busC.metrics();
  assert.equal(metrics.jobs.total, 1);
  assert.equal(metrics.jobs.done, 1);
  assert.equal(metrics.jobs.running, 0);
  assert.equal(metrics.jobs.active, 0);
  busC.dispose();
});


test('durable event bus recovers a log-ahead seq without duplicating events', async (t) => {
  const root = await tmp('wings-events-log-ahead-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const busA = createEventBus({ root, instance: 'alpha', snapshotEvery: 0, now: fixedNow });
  busA.publish('request.matched', scoped({ requestId: 'r1' }));
  busA.publish('retry', scoped({ requestId: 'r1' }));
  assert.equal(busA.seq, 2);

  const busB = createEventBus({ root, instance: 'alpha', snapshotEvery: 0, now: fixedNow });
  busB.publish('job.running', scoped({ jobId: 'j1' }));
  assert.equal(busB.seq, 3);
  // Simulate a crash after the log append but before the seq file update.
  writeStateJsonSync(root, 'events/alpha.seq', 2);

  const next = busA.publish('job.queued', scoped({ jobId: 'j2' }));
  assert.equal(next.seq, 4);
  assert.deepEqual(busA.events.map((event) => event.seq), [1, 2, 3, 4]);

  const reloaded = createEventBus({ root, instance: 'alpha', snapshotEvery: 0, now: fixedNow });
  assert.deepEqual(reloaded.events.map((event) => event.seq), [1, 2, 3, 4]);
  assert.deepEqual(reloaded.events.map((event) => event.type), ['request.matched', 'retry', 'job.running', 'job.queued']);
  assert.equal(readStateJsonSync(root, 'events/alpha.seq', null), 4);
});

test('two durable bus instances and a child process share sequence and refresh state', async (t) => {
  const root = await tmp('wings-events-shared-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const busA = createEventBus({ root, instance: 'shared', limit: 10, snapshotEvery: 100 });
  const busB = createEventBus({ root, instance: 'shared', limit: 10, snapshotEvery: 100 });
  assert.equal(busA.seq, 0);
  assert.equal(busB.seq, 0);

  assert.equal(busA.publish('retry', { requestId: 'a1' }).seq, 1);
  const second = busB.publish('response.completed', { requestId: 'b1', status: 200, bytes: { request: 1, response: 2, total: 3 }, elapsedMs: 1 });
  assert.equal(second.seq, 2);
  assert.deepEqual(busB.history().map((event) => event.seq), [1, 2]);
  assert.equal(busB.metrics().events.published, 2);
  assert.equal(busB.metrics().requests.completed, 1);
  assert.deepEqual(busA.history().map((event) => event.seq), [1, 2]);
  assert.equal(busA.metrics().events.published, 2);
  assert.equal(busA.metrics().requests.completed, 1);

  assert.equal(busA.publish('request.matched', { requestId: 'a2' }).seq, 3);
  assert.equal(busB.metrics().events.published, 3);
  assert.equal(busB.seq, 3);
  assert.deepEqual(busB.replay(0).events.map((event) => event.seq), [1, 2, 3]);

  const moduleUrl = pathToFileURL(path.join(REPO, 'lib', 'events.js')).href;
  const script = [
    'import { createEventBus } from ' + JSON.stringify(moduleUrl) + ';',
    'const bus = createEventBus({ root: ' + JSON.stringify(root) + ", instance: 'shared', limit: 10 });",
    "const event = bus.publish('quota.rejected', { requestId: 'child', scope: 'agent-a', scopeLevel: 'agent', context: { agent: 'a' } });",
    'bus.dispose();',
    'process.stdout.write(JSON.stringify({ seq: event.seq, schema: event.schema, durable: bus.durable }));',
  ].join('\n');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const childResult = JSON.parse(child.stdout);
  assert.equal(childResult.seq, 4);
  assert.equal(childResult.schema, EVENT_SCHEMA);
  assert.equal(childResult.durable, true);

  const fifth = busA.publish('retry', { requestId: 'a5' });
  assert.equal(fifth.seq, 5);
  assert.deepEqual(busA.history().map((event) => event.seq), [1, 2, 3, 4, 5]);
  assert.equal(busA.metrics().events.published, 5);
  assert.equal(busA.metrics().quota.rejected, 1);
  assert.equal(busB.metrics().quota.rejected, 1);
  assert.equal(busB.seq, 5);
  const seqs = busB.history().map((event) => event.seq);
  assert.deepEqual(seqs, [1, 2, 3, 4, 5]);
  assert.equal(new Set(seqs).size, 5);
  busA.dispose();
  busB.dispose();
});

test('durable snapshots honor snapshotEvery, flush, dropped metrics, and dispose', async (t) => {
  const root = await tmp('wings-events-snapshot-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bus = createEventBus({ root, instance: 'snap', limit: 3, snapshotEvery: 2 });
  bus.publish('retry', { requestId: 'r1' });
  bus.publish('retry', { requestId: 'r2' });
  let snapshot = readStateJsonSync(root, 'events/snap.snapshot.json', null);
  assert.equal(snapshot.schema, EVENT_SCHEMA);
  assert.equal(snapshot.metricsSchema, METRICS_SCHEMA);
  assert.equal(snapshot.seq, 2);
  assert.equal(snapshot.cursor, 2);
  assert.deepEqual(snapshot.events.map((event) => event.seq), [1, 2]);
  assert.equal(snapshot.metrics.events.published, 2);

  bus.publish('retry', { requestId: 'r3' });
  snapshot = readStateJsonSync(root, 'events/snap.snapshot.json', null);
  assert.equal(snapshot.seq, 2);
  assert.equal(readStateJsonSync(root, 'events/snap.seq', null), 3);

  const flushed = bus.flush();
  assert.equal(flushed.durable, true);
  assert.equal(flushed.seq, 3);
  snapshot = readStateJsonSync(root, 'events/snap.snapshot.json', null);
  assert.equal(snapshot.seq, 3);
  assert.deepEqual(snapshot.events.map((event) => event.seq), [1, 2, 3]);
  assert.equal(snapshot.metrics.events.published, 3);

  bus.recordDropped(2);
  assert.equal(bus.metrics().events.dropped, 2);
  bus.flush();
  snapshot = readStateJsonSync(root, 'events/snap.snapshot.json', null);
  assert.equal(snapshot.dropped, 2);
  assert.equal(snapshot.metrics.events.dropped, 2);
  bus.dispose();
  const reopened = createEventBus({ root, instance: 'snap', limit: 3 });
  assert.equal(reopened.seq, 3);
  assert.equal(reopened.metrics().events.dropped, 2);
  assert.deepEqual(reopened.events.map((event) => event.seq), [1, 2, 3]);
  reopened.dispose();
});

test('memory-only buses do not touch durable state without root or when disabled', async (t) => {
  const memory = createEventBus({ instance: 'mem', limit: 5 });
  assert.equal(memory.durable, false);
  assert.equal(memory.root, null);
  assert.equal(memory.ready, true);
  assert.equal(memory.state.durable, false);
  assert.equal(memory.state.files, null);
  assert.equal(memory.publish('retry', {}).seq, 1);
  const enabledWithoutRoot = createEventBus({ instance: 'mem', durable: true });
  assert.equal(enabledWithoutRoot.durable, false);
  assert.equal(enabledWithoutRoot.seq, 0);

  const root = await tmp('wings-events-memory-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const disabled = createEventBus({ root, durable: false, instance: 'mem' });
  assert.equal(disabled.durable, false);
  assert.equal(disabled.state.files, null);
  assert.equal(disabled.publish('retry', {}).seq, 1);
  assert.deepEqual(listStateFilesSync(root, 'events'), []);

  const durable = createEventBus({ root, instance: 'mem' });
  assert.equal(durable.durable, true);
  assert.equal(durable.seq, 0);
  assert.deepEqual(durable.history(), []);
  assert.equal(durable.publish('retry', {}).seq, 1);
  const reused = createEventBus({ root, durable: false, instance: 'mem' });
  assert.equal(reused.seq, 0);
  memory.dispose();
  enabledWithoutRoot.dispose();
  disabled.dispose();
  durable.dispose();
  reused.dispose();
});

test('event routes expose durable cursor, schema headers, and metrics payload metadata', async (t) => {
  const root = await tmp('wings-events-routes-durable-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bus = createEventBus({ root, instance: 'route', limit: 10 });
  t.after(() => bus.dispose());
  bus.publish('request.matched', scoped({ requestId: 'r1' }));
  bus.publish('response.completed', scoped({ requestId: 'r1', status: 200, bytes: { request: 2, response: 3, total: 5 }, elapsedMs: 2 }));
  const routes = eventRoutes({ transport: { events: bus }, instanceId: 'route', logger: quietLogger });
  const sseRoute = routes.find((route) => route.path === '/events');
  const metricsRoute = routes.find((route) => route.path === '/metrics');

  const sseReq = new EventEmitter();
  sseReq.method = 'GET';
  sseReq.url = '/events?cursor=0';
  sseReq.headers = {};
  const sseRes = mockResponse();
  await sseRoute.handler(sseReq, sseRes, new URL('http://127.0.0.1/events?cursor=0'));
  assert.equal(sseRes.statusCode, 200);
  assert.equal(sseRes.headers['x-wings-durable'], 'true');
  assert.equal(sseRes.headers['x-wings-state-schema'], STATE_SCHEMA);
  assert.equal(sseRes.headers['x-wings-event-schema'], EVENT_SCHEMA);
  assert.equal(sseRes.headers['x-wings-cursor'], '2');
  const streamed = sseRes.writes.join('');
  assert.ok(streamed.includes('id: 1\nevent: request.matched'));
  assert.ok(streamed.includes('id: 2\nevent: response.completed'));
  assert.equal(bus.subscriberCount, 1);
  sseRes.emit('close');
  assert.equal(bus.subscriberCount, 0);

  const jsonRes = mockResponse();
  await metricsRoute.handler({ method: 'GET', headers: { accept: 'application/json' } }, jsonRes, new URL('http://127.0.0.1/metrics?format=json'));
  assert.equal(jsonRes.statusCode, 200);
  const payload = JSON.parse(jsonRes.writes.join(''));
  assert.equal(payload.ok, true);
  assert.equal(payload.durable, true);
  assert.equal(payload.stateSchema, STATE_SCHEMA);
  assert.equal(payload.busVersion, EVENT_BUS_VERSION);
  assert.equal(payload.state.schema, STATE_SCHEMA);
  assert.equal(payload.state.files.log, 'events/route.events.jsonl');
  assert.equal(payload.value.durable, true);
  assert.equal(payload.value.events.durable, true);
  assert.equal(payload.value.events.seq, 2);
  assert.equal(payload.value.requests.completed, 1);

  const promRes = mockResponse();
  await metricsRoute.handler({ method: 'GET', headers: {} }, promRes, new URL('http://127.0.0.1/metrics'));
  assert.match(promRes.writes.join(''), /wings_events_durable 1/);
});
