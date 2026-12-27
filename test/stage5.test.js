import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { attach } from '../lib/runtime.js';
import { readAuditLog, verifyAuditLedger } from '../lib/audit.js';
import { readInstancePresence } from '../lib/state/instances.js';
import { verifyState, stateRoot } from '../lib/state/core.js';
import { verifyStore } from '../lib/store-v2.js';

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };
const jsonResponse = () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });

function request(agent = 'stage5-agent') {
  return new Request('https://api.example.test/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-deepseek-harness-agent-id': agent },
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }),
  });
}

test('runtime state survives restart: durable events, limits, audit ledger, and instance presence', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-stage5-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({
    schemaVersion: 3, revision: 0, armed: true, gate: { enforce: false }, policy: {},
    endpoints: { enabled: true, hosts: ['*'], suffixes: ['/chat/completions'] },
  }));
  const host = { fetch: async () => jsonResponse() };
  const first = attach(host, { instanceId: 'stage5', root, audit: true, watch: false, stateHeartbeatMs: 1000, logger: quietLogger });
  await first.extensionsReady;
  assert.equal(first.events.durable, true);
  assert.equal(first.limits.durable, true);
  const view = first.limitsView();
  assert.equal(view.durable, true);
  assert.equal(view.memory, false);
  assert.equal(view.state.schema, 'wings-limits/v2');
  first.setScope('agent', 'stage5-agent', { limits: { requestsPerMinute: 1 } });
  const okResponse = await host.fetch(request());
  assert.equal(okResponse.status, 200);
  const requestId = okResponse.headers.get('x-wings-request-id');
  assert.ok(requestId);
  await okResponse.text();
  const denied = await host.fetch(request());
  assert.equal(denied.status, 429);
  await denied.text();
  assert.equal(readInstancePresence(root, 'stage5')?.active, true);
  const seqBefore = first.events.seq;
  await first.dispose();
  assert.equal(readInstancePresence(root, 'stage5')?.active, false);
  const verified = await verifyStore(root);
  assert.equal(verified.ok, true, JSON.stringify(verified.problems));
  const state = verifyState(root);
  assert.equal(state.ok, true, JSON.stringify(state.problems));
  assert.equal(state.manifest.schema, 'wings-state/v2');
  const audit = await readAuditLog(root, { log: 'gate', limit: 20 });
  assert.ok(audit.items.length >= 1, 'gate audit rows persisted');
  assert.equal(audit.ledger.verified, true, JSON.stringify(audit.ledger));
  assert.ok(audit.items.some((row) => row.requestId === requestId));
  const ledger = await verifyAuditLedger(root, { log: 'gate' });
  assert.equal(ledger.verified, true, JSON.stringify(ledger.errors));

  const second = attach(host, { instanceId: 'stage5', root, audit: true, watch: false, stateHeartbeatMs: 1000, logger: quietLogger });
  await second.extensionsReady;
  assert.ok(second.events.seq >= seqBefore);
  assert.ok(second.events.history({ requestId }).some((event) => event.schema === 'wings-event/v2'));
  assert.equal(second.events.metrics().durable, true);
  const persistedDenied = await host.fetch(request());
  assert.equal(persistedDenied.status, 429, 'durable request quota survives runtime restart');
  await persistedDenied.text();
  assert.ok(second.limitsView().recent.length >= 1);
  assert.equal(readInstancePresence(root, 'stage5')?.active, true);
  assert.ok((await fs.readdir(stateRoot(root))).includes('manifest.json'));
  await second.dispose();
});
