import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { attachRoutes, ROUTE_PREFIX } from '../lib/routes.js';
import { initState, writeStateJsonSync } from '../lib/state/core.js';
import { readInstancePresence } from '../lib/state/instances.js';
import { seedStore, storeFileExists } from '../scripts/test-store-fixture.mjs';

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function call(routes, method, sub, body) {
  const buf = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const req = {
    method,
    url: `${ROUTE_PREFIX}${sub}`,
    headers: {},
    async *[Symbol.asyncIterator]() { if (buf) yield buf; },
    resume() {},
  };
  const state = { statusCode: 0, headers: {}, body: '' };
  const res = {
    set statusCode(value) { state.statusCode = value; },
    get statusCode() { return state.statusCode; },
    setHeader(key, value) { state.headers[String(key).toLowerCase()] = value; },
    end(chunk) { if (chunk !== undefined) state.body += String(chunk); },
  };
  await routes.handle(req, res);
  return { status: state.statusCode, wire: JSON.parse(state.body) };
}

async function seedRoot(root) {
  await seedStore(root, {
    'wings.config.json': JSON.stringify({ schemaVersion: 3, revision: 0, armed: true, gate: { enforce: false }, policy: {} }, null, 2),
    'runs/run-a/meta.json': '{"goal":"a","schemaVersion":2}\n',
    'scope.txt': 'example.com\n',
  });
  await initState(root);
  writeStateJsonSync(root, 'limits/default.json', { schema: 'wings-limits/v2', calls: 1 });
}

test('snapshot API lists, creates, shows, diffs, verifies, and restores snapshots', async (t) => {
  const root = await tmp('wings-snap-api-root-');
  const other = await tmp('wings-snap-api-other-');
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(other, { recursive: true, force: true });
  });
  await seedRoot(root);
  const instances = {
    get(id) {
      if (id === 'default') return { id: 'default', root };
      return id === 'review' ? { id: 'review', root: other } : null;
    },
  };
  const routes = attachRoutes({ get: () => null }, {
    base: { mode: 'offline', audit: false },
    resolveRoot: () => root,
    logger: quietLogger,
    instances,
    instanceId: 'default',
  });
  t.after(() => { routes.liveTransport.dispose?.(); });

  const empty = await call(routes, 'GET', '/snapshots');
  assert.equal(empty.status, 200);
  assert.equal(empty.wire.ok, true);
  assert.equal(empty.wire.value.instance, 'default');
  assert.equal(empty.wire.value.count, 0);
  assert.equal(empty.wire.value.store.present, false);

  const created = await call(routes, 'POST', '/snapshots', { label: 'api-one', reason: 'test' });
  assert.equal(created.status, 200);
  assert.equal(created.wire.value.label, 'api-one');
  assert.equal(created.wire.value.reason, 'test');
  const first = created.wire.value.id;
  await seedStore(root, { 'runs/run-b/meta.json': '{"goal":"b"}\n' });
  const secondResponse = await call(routes, 'POST', '/snapshots', {});
  const second = secondResponse.wire.value.id;
  assert.equal(secondResponse.wire.value.parent, first);

  const listed = await call(routes, 'GET', '/snapshots');
  assert.equal(listed.wire.value.count, 2);
  assert.deepEqual(listed.wire.value.snapshots.map((item) => item.id), [second, first]);
  const limited = await call(routes, 'GET', '/snapshots?limit=1');
  assert.equal(limited.wire.value.count, 2);
  assert.equal(limited.wire.value.shown, 1);
  const shown = await call(routes, 'GET', `/snapshots/${first}`);
  assert.equal(shown.status, 200);
  assert.equal(shown.wire.value.id, first);
  assert.ok(shown.wire.value.entries['runs/run-a/meta.json']);
  const latest = await call(routes, 'GET', '/snapshots/latest');
  assert.equal(latest.wire.value.id, second);
  const diff = await call(routes, 'GET', `/snapshots/diff?from=${first}&to=${second}`);
  assert.equal(diff.status, 200);
  assert.equal(diff.wire.value.from.id, first);
  assert.equal(diff.wire.value.to.id, second);
  assert.deepEqual(diff.wire.value.added.map((item) => item.path), ['runs/run-b/meta.json']);
  const parentDiff = await call(routes, 'GET', `/snapshots/diff?to=${second}`);
  assert.equal(parentDiff.wire.value.from.id, first);
  const verified = await call(routes, 'GET', '/snapshots/verify');
  assert.equal(verified.status, 200);
  assert.equal(verified.wire.value.ok, true, JSON.stringify(verified.wire.value.problems));

  const dry = await call(routes, 'POST', `/snapshots/${first}/restore`, { dryRun: true });
  assert.equal(dry.status, 200);
  assert.equal(dry.wire.value.requiresOverwrite, true);
  assert.equal(dry.wire.value.wouldReplace, true);
  assert.equal(dry.wire.value.changes.summary.removed, 1);
  assert.equal(await storeFileExists(root, 'runs/run-b/meta.json'), true);
  const refused = await call(routes, 'POST', `/snapshots/${first}/restore`, {});
  assert.equal(refused.status, 409);
  assert.equal(refused.wire.error.code, 'RESTORE_REQUIRES_OVERWRITE');
  const restored = await call(routes, 'POST', `/snapshots/${first}/restore`, { overwrite: true });
  assert.equal(restored.status, 200);
  assert.equal(restored.wire.value.verified, true, JSON.stringify(restored.wire.value.verification?.problems));
  assert.equal(restored.wire.value.root, root);
  assert.equal(await storeFileExists(root, 'runs/run-b/meta.json'), false);

  const ignoredTarget = path.join(root, 'ignored-target');
  const targeted = await call(routes, 'POST', `/snapshots/${first}/restore`, { overwrite: true, targetRoot: ignoredTarget, toInstance: 'review' });
  assert.equal(targeted.status, 200);
  assert.equal(targeted.wire.value.root, other, 'API resolves toInstance through the instance registry');
  assert.equal(targeted.wire.value.targetInstance, 'review');
  assert.equal(await fs.stat(ignoredTarget).then(() => true, () => false), false);
  assert.equal(readInstancePresence(other, 'default'), null);

  await seedStore(root, { 'scope.txt': 'again.example\n' });
  const viaDefault = await call(routes, 'POST', `/snapshots/${second}/restore`, { overwrite: true, toInstance: 'default' });
  assert.equal(viaDefault.status, 200);
  assert.equal(viaDefault.wire.value.root, root);
  const unknown = await call(routes, 'POST', `/snapshots/${second}/restore`, { overwrite: true, toInstance: 'ghost' });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.wire.error.code, 'UNKNOWN_INSTANCE');
  const missing = await call(routes, 'GET', '/snapshots/missing');
  assert.equal(missing.status, 404);
  assert.equal(missing.wire.error.code, 'SNAPSHOT_NOT_FOUND');

  const pruneDry = await call(routes, 'POST', '/snapshots/prune', { keep: 1, dryRun: true });
  assert.equal(pruneDry.status, 200);
  assert.equal(pruneDry.wire.value.dryRun, true);
  assert.deepEqual(pruneDry.wire.value.removed, [first]);
  assert.equal((await call(routes, 'GET', '/snapshots')).wire.value.count, 2);
  const pruned = await call(routes, 'POST', '/snapshots/prune', { keep: 1 });
  assert.equal(pruned.status, 200);
  assert.deepEqual(pruned.wire.value.removed, [first]);
  const after = await call(routes, 'GET', '/snapshots');
  assert.equal(after.wire.value.count, 1);
  assert.equal(after.wire.value.snapshots[0].id, second);

  const meta = await call(routes, 'GET', '/meta');
  const routeKeys = meta.wire.value.routes.map((route) => `${route.method} ${route.path}`);
  for (const key of ['GET /snapshots', 'POST /snapshots', 'GET /snapshots/:id', 'POST /snapshots/prune', 'POST /snapshots/:id/restore', 'GET /snapshots/diff', 'GET /snapshots/verify']) {
    assert.ok(routeKeys.includes(key), key);
  }
});

test('snapshot API rejects create when the store is not initialized', async (t) => {
  const root = await tmp('wings-snap-api-empty-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const routes = attachRoutes({ get: () => null }, {
    base: { mode: 'offline', audit: false },
    resolveRoot: () => root,
    logger: quietLogger,
  });
  t.after(() => { routes.liveTransport.dispose?.(); });
  const created = await call(routes, 'POST', '/snapshots', {});
  assert.equal(created.status, 409);
  assert.equal(created.wire.error.code, 'STORE_MIGRATION_REQUIRED');
});
