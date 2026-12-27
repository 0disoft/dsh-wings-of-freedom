import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { attach } from '../lib/runtime.js';
import { readAuditLog, verifyAuditLedger } from '../lib/audit.js';
import { collectDoctor } from '../lib/doctor.js';
import { createSnapshot, getSnapshot, restoreSnapshot, snapshotObjectPath } from '../lib/snapshots.js';
import { verifyState } from '../lib/state/core.js';
import { verifyStore } from '../lib/store-v2.js';
import { seedStore, storeFileExists } from '../scripts/test-store-fixture.mjs';

const PLUGIN_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };
const jsonResponse = () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });

function request(agent) {
  return new Request('https://api.example.test/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-deepseek-harness-agent-id': agent },
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }),
  });
}

async function writeConfig(root) {
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({
    schemaVersion: 3, revision: 0, armed: true, gate: { enforce: false }, policy: {},
    endpoints: { enabled: true, hosts: ['*'], suffixes: ['/chat/completions'] },
  }));
}

test('runtime state snapshot restores durable limits, events, audit, and the generation', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-stage6-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await writeConfig(root);
  await seedStore(root, { 'scope.txt': 'example.com\n', 'runs/run-a/meta.json': '{"goal":"a","schemaVersion":2}\n' });
  const host = { fetch: async () => jsonResponse() };

  const first = attach(host, { instanceId: 'stage6', root, audit: true, watch: false, stateHeartbeatMs: 1000, logger: quietLogger });
  await first.extensionsReady;
  first.setScope('agent', 'stage6-agent', { limits: { requestsPerMinute: 1 } });
  const accepted = await host.fetch(request('stage6-agent'));
  assert.equal(accepted.status, 200);
  const requestId = accepted.headers.get('x-wings-request-id');
  assert.ok(requestId);
  await accepted.text();
  const denied = await host.fetch(request('stage6-agent'));
  assert.equal(denied.status, 429);
  await denied.text();
  await first.dispose();
  assert.equal((await verifyStore(root)).ok, true);
  assert.equal(verifyState(root).ok, true);

  const snap = await createSnapshot({ root, label: 'before-mutation' });
  assert.ok(snap.entryCount > 0);
  assert.ok(snap.stateCount > 0);
  assert.equal(snap.generationId, (await verifyStore(root)).generationId);

  await seedStore(root, { 'runs/after-snapshot/meta.json': '{"goal":"after","schemaVersion":2}\n' });
  const second = attach(host, { instanceId: 'stage6', root, audit: true, watch: false, stateHeartbeatMs: 1000, logger: quietLogger });
  await second.extensionsReady;
  second.setScope('agent', 'other-agent', { limits: { requestsPerMinute: 1 } });
  const otherAccepted = await host.fetch(request('other-agent'));
  assert.equal(otherAccepted.status, 200);
  await otherAccepted.text();
  const otherDenied = await host.fetch(request('other-agent'));
  assert.equal(otherDenied.status, 429);
  await otherDenied.text();
  await second.dispose();
  assert.equal(await storeFileExists(root, 'runs/after-snapshot/meta.json'), true);

  const restored = await restoreSnapshot({ root, id: snap.id, overwrite: true });
  assert.equal(restored.verified, true, JSON.stringify(restored.verification?.problems));
  assert.equal(await storeFileExists(root, 'runs/after-snapshot/meta.json'), false);
  assert.equal(await storeFileExists(root, 'scope.txt'), true);

  const third = attach(host, { instanceId: 'stage6', root, audit: true, watch: false, stateHeartbeatMs: 1000, logger: quietLogger });
  await third.extensionsReady;
  const persistedDenied = await host.fetch(request('stage6-agent'));
  assert.equal(persistedDenied.status, 429, 'restored durable quota remains enforced');
  await persistedDenied.text();
  const otherAfterRestore = await host.fetch(request('other-agent'));
  assert.equal(otherAfterRestore.status, 200, 'scopes added after the snapshot are gone');
  const otherRequestId = otherAfterRestore.headers.get('x-wings-request-id');
  assert.ok(otherRequestId);
  await otherAfterRestore.text();
  assert.ok(third.events.history({ requestId }).some((event) => event.schema === 'wings-event/v2'));
  assert.equal(third.events.metrics().durable, true);
  const audit = await readAuditLog(root, { log: 'gate', limit: 50 });
  assert.ok(audit.items.some((row) => row.requestId === requestId));
  assert.equal(audit.ledger.verified, true, JSON.stringify(audit.ledger));
  const ledger = await verifyAuditLedger(root, { log: 'gate' });
  assert.equal(ledger.verified, true, JSON.stringify(ledger.errors));
  await third.dispose();
  assert.equal(verifyState(root).ok, true);
  assert.equal((await verifyStore(root)).ok, true);
});

test('doctor reports snapshot store health and missing objects', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-stage6-doctor-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await writeConfig(root);
  await seedStore(root, { 'runs/run-a/meta.json': '{"goal":"a","schemaVersion":2}\n', 'scope.txt': 'example.com\n' });
  const healthy = await collectDoctor({ root, pluginRoot: PLUGIN_ROOT, env: {} });
  const before = healthy.checks.find((check) => check.id === 'snapshots');
  assert.equal(before.level, 'ok');
  assert.match(before.detail, /no snapshots yet/);

  const snap = await createSnapshot({ root });
  const withSnapshot = await collectDoctor({ root, pluginRoot: PLUGIN_ROOT, env: {} });
  const after = withSnapshot.checks.find((check) => check.id === 'snapshots');
  assert.equal(after.level, 'ok');
  assert.match(after.detail, /1 snapshot\(s\)/);

  const meta = await getSnapshot(root, snap.id);
  const sha = meta.entries['scope.txt'].sha256;
  await fs.rm(snapshotObjectPath(root, sha));
  const broken = await collectDoctor({ root, pluginRoot: PLUGIN_ROOT, env: {} });
  const failed = broken.checks.find((check) => check.id === 'snapshots');
  assert.equal(failed.level, 'fail');
  assert.match(failed.detail, new RegExp(sha));
  assert.ok(broken.next.some((item) => /snapshots verify/.test(item)));
});
