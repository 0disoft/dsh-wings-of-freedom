import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { createLimitManager, normalizeLimits, LIMITS_SCHEMA } from '../lib/limits.js';
import { statePath, stateRoot } from '../lib/state/core.js';

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function makeScopeState(id, limitsInput) {
  const limits = normalizeLimits(limitsInput, { fillDefaults: true });
  const key = `agent-${id}`;
  return {
    scope: { level: 'agent', id, auditId: key },
    limits,
    limitScopes: [{ key, level: 'agent', id, matchedId: id, pattern: false, limits }],
  };
}

test('durable manager persists wings-limits/v2 state and exposes metadata while memory managers stay unchanged', async (t) => {
  const root = await tmp('wings-limits-state-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let now = 1_000_000;
  const durable = createLimitManager({ root, instance: 'inst-1', now: () => now });
  assert.equal(durable.durable, true);
  assert.equal(durable.stateSchema, LIMITS_SCHEMA);
  assert.equal(durable.statePath, statePath(root, 'limits/inst-1.json'));
  assert.deepEqual(durable.stateInfo(), {
    durable: true,
    schema: 'wings-limits/v2',
    version: 2,
    path: statePath(root, 'limits/inst-1.json'),
  });

  const saved = JSON.parse(await fs.readFile(durable.statePath, 'utf8'));
  assert.equal(saved.schema, 'wings-limits/v2');
  assert.equal(saved.version, 2);
  assert.equal(saved.instance, 'inst-1');
  assert.deepEqual(saved.states, {});
  assert.deepEqual(saved.recent, []);

  const scope = makeScopeState('meta-agent', { requestsPerMinute: 1 });
  const first = durable.admitRequest({ scopeState: scope, bytes: 0 });
  assert.equal(first.ok, true);
  first.reservation.release();
  const refreshed = durable.refresh();
  assert.equal(refreshed.durable, true);
  assert.equal(refreshed.schema, 'wings-limits/v2');
  assert.equal(refreshed.path, durable.statePath);
  assert.equal(refreshed.keys, 1);
  assert.equal(refreshed.recent, 0);
  assert.equal(typeof refreshed.updatedAt, 'string');
  assert.ok(await fs.stat(durable.statePath));

  const memory = createLimitManager({ instance: 'inst-1', now: () => now });
  assert.equal(memory.durable, false);
  assert.equal(memory.statePath, null);
  assert.equal(memory.stateSchema, null);
  assert.deepEqual(memory.stateInfo(), { durable: false, schema: null, version: null, path: null });
  const memoryRefreshed = memory.refresh();
  assert.equal(memoryRefreshed.durable, false);
  assert.equal(memoryRefreshed.path, null);
  const memoryScope = makeScopeState('memory-agent', { requestsPerMinute: 1 });
  assert.equal(memory.admitRequest({ scopeState: memoryScope }).ok, true);
  assert.equal(memory.admitRequest({ scopeState: memoryScope }).ok, false);
  assert.deepEqual(memory.recent(10).map((event) => event.field), ['requestsPerMinute']);
  assert.deepEqual(memory.recent(0), []);
  assert.equal(memory.recent().length, 1);

  const disabled = createLimitManager({ root, durable: false, instance: 'memory-only', now: () => now });
  assert.equal(disabled.durable, false);
  assert.equal(disabled.statePath, null);
  await assert.rejects(fs.access(statePath(root, 'limits/memory-only.json')));

  let ttlNow = 1_000_000;
  const ttl = createLimitManager({ instance: 'memory-ttl', now: () => ttlNow, requestReservationTtlMs: 100 });
  const ttlScope = makeScopeState('ttl-agent', { maxConcurrentRequests: 1 });
  const stale = ttl.admitRequest({ scopeState: ttlScope });
  assert.equal(stale.ok, true);
  ttlNow += 500;
  assert.equal(ttl.admitRequest({ scopeState: ttlScope }).ok, true);

  const weird = createLimitManager({ root, instance: '../escape/ id', now: () => now });
  assert.equal(path.dirname(weird.statePath), statePath(root, 'limits'));
  assert.match(path.basename(weird.statePath), /^\.\._escape__id-[0-9a-f]{12}\.json$/);
  assert.equal(weird.stateInfo().schema, LIMITS_SCHEMA);
  assert.ok(weird.statePath.startsWith(stateRoot(root)));
});

test('usageView batches scope usage, tracked counters, and recent events in one state read', async (t) => {
  const root = await tmp('wings-limits-view-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const manager = createLimitManager({ root, instance: 'view', now: () => 1_000_000 });
  const scopeA = makeScopeState('view-a', { requestsPerMinute: 10 });
  const scopeB = makeScopeState('view-b', { maxConcurrentRequests: 2 });
  const held = manager.admitRequest({ scopeState: scopeB, bytes: 0 });
  assert.equal(held.ok, true);
  manager.admitRequest({ scopeState: scopeA, bytes: 5 }).reservation.release();
  const view = manager.usageView({ scopeStates: [scopeA, scopeB], recent: 10 });
  assert.deepEqual(view.scopes, [manager.usageFor(scopeA), manager.usageFor(scopeB)]);
  assert.deepEqual(view.tracked, manager.usageAll());
  assert.deepEqual(view.recent, manager.recent(10));
  assert.deepEqual(manager.usageView({ recent: 0 }), { scopes: [], tracked: view.tracked, recent: [] });
  held.reservation.release();
});

test('sanitized instance names keep colliding and truncated ids on separate state files', async (t) => {
  const root = await tmp('wings-limits-collision-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const slash = createLimitManager({ root, instance: 'team/a', now: () => 1_000_000 });
  const underscore = createLimitManager({ root, instance: 'team_a', now: () => 1_000_000 });
  assert.notEqual(slash.statePath, underscore.statePath);
  const scope = makeScopeState('only-a', { requestsPerMinute: 1 });
  assert.equal(slash.admitRequest({ scopeState: scope }).ok, true);
  assert.equal(underscore.admitRequest({ scopeState: scope }).ok, true);
  assert.equal(underscore.admitRequest({ scopeState: scope }).ok, false);
  assert.equal(underscore.recent(10).length, 1);
  assert.equal(underscore.recent(10)[0].scopeKey, 'agent-only-a');
  assert.deepEqual(slash.recent(10), []);
  assert.equal(JSON.parse(await fs.readFile(slash.statePath, 'utf8')).instance, 'team/a');
  assert.equal(JSON.parse(await fs.readFile(underscore.statePath, 'utf8')).instance, 'team_a');

  const longA = 'x'.repeat(80) + 'a';
  const longB = 'x'.repeat(80) + 'b';
  const first = createLimitManager({ root, instance: longA, now: () => 1_000_000 });
  const second = createLimitManager({ root, instance: longB, now: () => 1_000_000 });
  assert.notEqual(first.statePath, second.statePath);
  assert.ok(path.basename(first.statePath).length <= 100);
});

test('durable counters, reservations, and events are shared across managers', async (t) => {
  const root = await tmp('wings-limits-shared-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const now = 1_000_000;
  const a = createLimitManager({ root, instance: 'shared', now: () => now });
  const b = createLimitManager({ root, instance: 'shared', now: () => now });

  const bucketScope = makeScopeState('bucket', { requestsPerMinute: 1 });
  const admitted = a.admitRequest({ scopeState: bucketScope });
  assert.equal(admitted.ok, true);
  admitted.reservation.release();
  const denied = b.admitRequest({ scopeState: bucketScope });
  assert.equal(denied.ok, false);
  assert.equal(denied.field, 'requestsPerMinute');
  assert.ok(a.recent(10).some((event) => event.field === 'requestsPerMinute'));
  assert.ok(b.recent(10).some((event) => event.field === 'requestsPerMinute'));

  const concScope = makeScopeState('conc', { maxConcurrentRequests: 1 });
  const holdA = a.admitRequest({ scopeState: concScope });
  assert.equal(holdA.ok, true);
  const holdB = b.admitRequest({ scopeState: concScope });
  assert.equal(holdB.ok, false);
  assert.equal(holdB.field, 'maxConcurrentRequests');
  assert.equal(a.usageFor(concScope)[0].usage.concurrent.active, 1);
  assert.equal(b.usageFor(concScope)[0].usage.concurrent.active, 1);
  holdA.reservation.release();
  const holdB2 = b.admitRequest({ scopeState: concScope });
  assert.equal(holdB2.ok, true);
  holdB2.reservation.release();

  const windowScope = makeScopeState('window', { maxTargetCallsPerWindow: 2, windowSeconds: 10, maxBytes: 100 });
  const winA = a.admitRequest({ scopeState: windowScope, bytes: 20 });
  assert.equal(winA.ok, true);
  winA.reservation.release();
  const winB = b.admitRequest({ scopeState: windowScope, bytes: 30 });
  assert.equal(winB.ok, true);
  assert.equal(winB.reservation.bytes, 30);
  assert.equal(a.usageFor(windowScope)[0].usage.targetCalls.used, 2);
  assert.equal(a.usageFor(windowScope)[0].usage.bytes.used, 50);
  const winDenied = b.admitRequest({ scopeState: windowScope });
  assert.equal(winDenied.ok, false);
  assert.ok(winDenied.violations.some((item) => item.field === 'maxTargetCallsPerWindow'));
  winB.reservation.chargeBytes(20);
  assert.equal(a.usageFor(windowScope)[0].usage.bytes.used, 70);

  const runScope = makeScopeState('runs', { maxConcurrentRuns: 1 });
  const runA = a.reserveRun({ scopeState: runScope, runId: 'r1' });
  assert.equal(runA.ok, true);
  assert.ok(b.usageAll().some((row) => row.key === 'agent-runs' && row.runs === 1));
  const runB = b.reserveRun({ scopeState: runScope, runId: 'r2' });
  assert.equal(runB.ok, false);
  assert.equal(runB.field, 'maxConcurrentRuns');
  assert.equal(a.usageFor(runScope)[0].usage.runs.active, 1);
  runA.reservation.release();
  const runB2 = b.reserveRun({ scopeState: runScope, runId: 'r2' });
  assert.equal(runB2.ok, true);
  runB2.reservation.release();

  const trackedKeys = b.usageAll().map((row) => row.key);
  assert.ok(trackedKeys.includes('agent-bucket'));
  assert.ok(trackedKeys.includes('agent-window'));

  a.reset();
  assert.deepEqual(b.usageAll(), []);
  assert.deepEqual(b.recent(10), []);
  const afterReset = b.admitRequest({ scopeState: bucketScope });
  assert.equal(afterReset.ok, true);
  afterReset.reservation.release();
});

test('durable counters and active reservations survive manager restart with custom time', async (t) => {
  const root = await tmp('wings-limits-restart-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let now = 1_000_000;
  const instance = 'restart';
  const scope = makeScopeState('restart-agent', {
    requestsPerMinute: 2,
    maxConcurrentRequests: 2,
    maxTargetCallsPerWindow: 3,
    windowSeconds: 60,
    maxBytes: 100,
    maxConcurrentRuns: 1,
  });
  const a = createLimitManager({ root, instance, now: () => now });
  const admitted = a.admitRequest({ scopeState: scope, bytes: 10 });
  assert.equal(admitted.ok, true);
  assert.equal(admitted.reservation.recordTargetCall().ok, true);
  assert.equal(admitted.reservation.recordTargetCall().ok, true);
  admitted.reservation.chargeBytes(5);
  const run = a.reserveRun({ scopeState: scope, runId: 'run-1' });
  assert.equal(run.ok, true);
  assert.equal(run.reservation.token, 'run-1');
  assert.equal(run.reservation.id, 'run-1');
  const blockedScope = makeScopeState('restart-blocked', { maxConcurrentRequests: 0 });
  assert.equal(a.admitRequest({ scopeState: blockedScope }).ok, false);

  const raw = JSON.parse(await fs.readFile(a.statePath, 'utf8'));
  const state = raw.states['agent-restart-agent'];
  assert.equal(state.activeRequests.length, 1);
  assert.equal(typeof state.activeRequests[0].id, 'string');
  assert.equal(state.activeRequests[0].pid, process.pid);
  assert.equal(state.activeRequests[0].at, now);
  assert.equal(state.runs.length, 1);
  assert.equal(state.runs[0].token, 'run-1');
  assert.equal(state.runs[0].id, 'run-1');
  assert.equal(state.runs[0].pid, process.pid);
  assert.equal(state.runs[0].at, now);
  assert.equal(state.window.calls, 2);
  assert.equal(state.window.bytes, 15);
  assert.equal(state.window.resetAt, now + 60_000);
  assert.equal(state.bucket.capacity, 2);
  assert.equal(state.bucket.tokens, 1);
  assert.ok(raw.recent.length >= 1);

  const b = createLimitManager({ root, instance, now: () => now });
  const usage = b.usageFor(scope)[0].usage;
  assert.equal(usage.requests.limit, 2);
  assert.equal(usage.requests.remaining, 1);
  assert.equal(usage.concurrent.active, 1);
  assert.equal(usage.targetCalls.used, 2);
  assert.equal(usage.bytes.used, 15);
  assert.equal(usage.runs.active, 1);
  const second = b.admitRequest({ scopeState: scope });
  assert.equal(second.ok, true);
  const full = b.admitRequest({ scopeState: scope });
  assert.equal(full.ok, false);
  assert.ok(full.violations.some((item) => item.field === 'maxConcurrentRequests'));
  assert.ok(full.violations.some((item) => item.field === 'maxTargetCallsPerWindow'));
  second.reservation.release();

  now += 60_000;
  const c = createLimitManager({ root, instance, now: () => now });
  const resetUsage = c.usageFor(scope)[0].usage;
  assert.equal(resetUsage.targetCalls.used, 0);
  assert.equal(resetUsage.bytes.used, 0);
  assert.equal(resetUsage.requests.remaining, 2);
  assert.equal(resetUsage.concurrent.active, 1);
  assert.equal(resetUsage.runs.active, 1);
  admitted.reservation.release();
  run.reservation.release();
  const freed = c.usageFor(scope)[0].usage;
  assert.equal(freed.concurrent.active, 0);
  assert.equal(freed.runs.active, 0);
});

test('durable manager prunes dead-pid and expired reservations', async (t) => {
  const root = await tmp('wings-limits-prune-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let now = 1_000_000;
  const instance = 'crash';
  const options = { root, instance, now: () => now, requestReservationTtlMs: 5000, runReservationTtlMs: 5000 };
  const scope = makeScopeState('crash-agent', { maxConcurrentRequests: 1, maxConcurrentRuns: 1 });
  const manager = createLimitManager(options);
  const held = manager.admitRequest({ scopeState: scope });
  assert.equal(held.ok, true);
  const run = manager.reserveRun({ scopeState: scope, runId: 'r1' });
  assert.equal(run.ok, true);

  const deadPid = 2147483647;
  const doc = JSON.parse(await fs.readFile(manager.statePath, 'utf8'));
  const state = doc.states['agent-crash-agent'];
  state.activeRequests[0].pid = deadPid;
  state.runs[0].pid = deadPid;
  await fs.writeFile(manager.statePath, JSON.stringify(doc, null, 2));

  const afterCrash = createLimitManager(options);
  assert.equal(afterCrash.usageFor(scope)[0].usage.concurrent.active, 0);
  assert.equal(afterCrash.usageFor(scope)[0].usage.runs.active, 0);
  const admitted = afterCrash.admitRequest({ scopeState: scope });
  assert.equal(admitted.ok, true);
  const run2 = afterCrash.reserveRun({ scopeState: scope, runId: 'r2' });
  assert.equal(run2.ok, true);

  now += 10_000;
  const afterExpiry = createLimitManager(options);
  assert.equal(afterExpiry.usageFor(scope)[0].usage.concurrent.active, 0);
  assert.equal(afterExpiry.usageFor(scope)[0].usage.runs.active, 0);
  admitted.reservation.release();
  run2.reservation.release();
  assert.equal(afterExpiry.usageFor(scope)[0].usage.concurrent.active, 0);
  assert.equal(afterExpiry.usageFor(scope)[0].usage.runs.active, 0);
  const pruned = JSON.parse(await fs.readFile(afterExpiry.statePath, 'utf8'));
  const prunedState = pruned.states['agent-crash-agent'];
  assert.ok(!prunedState || (prunedState.activeRequests.length === 0 && prunedState.runs.length === 0));
});

test('durable recent events stay bounded across managers and survive restart and reset', async (t) => {
  const root = await tmp('wings-limits-events-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let now = 1_000_000;
  const instance = 'events';
  const a = createLimitManager({ root, instance, now: () => now, eventLimit: 2 });
  const scope = makeScopeState('event-agent', { requestsPerMinute: 1 });
  const first = a.admitRequest({ scopeState: scope });
  assert.equal(first.ok, true);
  first.reservation.release();
  for (let index = 0; index < 3; index += 1) {
    const denied = a.admitRequest({ scopeState: scope });
    assert.equal(denied.ok, false);
    now += 1;
  }
  assert.equal(a.recent(10).length, 2);
  const b = createLimitManager({ root, instance, now: () => now, eventLimit: 2 });
  const events = b.recent(10);
  assert.equal(events.length, 2);
  assert.ok(events.every((event) => event.field === 'requestsPerMinute'));
  assert.ok(events[0].at >= events[1].at);
  now += 1000;
  const c = createLimitManager({ root, instance, now: () => now, eventLimit: 2 });
  assert.equal(c.admitRequest({ scopeState: scope }).ok, false);
  assert.equal(b.recent(10)[0].field, 'requestsPerMinute');
  c.reset();
  assert.deepEqual(b.usageAll(), []);
  assert.deepEqual(b.recent(10), []);
  const afterReset = createLimitManager({ root, instance, now: () => now, eventLimit: 2 });
  assert.deepEqual(afterReset.usageAll(), []);
  assert.equal(afterReset.admitRequest({ scopeState: scope }).ok, true);
});

test('durable limits are shared across processes', async (t) => {
  const root = await tmp('wings-limits-proc-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const now = 1_000_000;
  const instance = 'proc';
  const scope = makeScopeState('proc-agent', { requestsPerMinute: 1, maxTargetCallsPerWindow: 2, windowSeconds: 60, maxBytes: 100 });
  const parent = createLimitManager({ root, instance, now: () => now });
  const limitsUrl = new URL('../lib/limits.js', import.meta.url).href;
  const script = [
    `import { createLimitManager } from ${JSON.stringify(limitsUrl)};`,
    'const scope = JSON.parse(process.env.WINGS_LIMIT_SCOPE);',
    'const manager = createLimitManager({ root: process.env.WINGS_LIMIT_ROOT, instance: process.env.WINGS_LIMIT_INSTANCE, now: () => Number(process.env.WINGS_LIMIT_NOW) });',
    'const result = manager.admitRequest({ scopeState: scope, bytes: 7 });',
    'process.stdout.write(JSON.stringify({ ok: result.ok, bytes: result.reservation?.bytes ?? null }));',
  ].join('\n');
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      WINGS_LIMIT_ROOT: root,
      WINGS_LIMIT_INSTANCE: instance,
      WINGS_LIMIT_NOW: String(now),
      WINGS_LIMIT_SCOPE: JSON.stringify(scope),
    },
  });
  assert.deepEqual(JSON.parse(output), { ok: true, bytes: 7 });
  const usage = parent.usageFor(scope)[0].usage;
  assert.equal(usage.targetCalls.used, 1);
  assert.equal(usage.bytes.used, 7);
  assert.equal(usage.requests.remaining, 0);
  const denied = parent.admitRequest({ scopeState: scope, bytes: 0 });
  assert.equal(denied.ok, false);
  assert.equal(denied.field, 'requestsPerMinute');
});
