import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { attach, usage } from '../lib/runtime.js';
import { createScopeStore } from '../lib/scopes.js';
import { decide, decidePrepared, normalizeGate } from '../lib/gate.js';
import { matchEndpoint, normalizeEndpoints } from '../lib/endpoint.js';
import { createLimitManager } from '../lib/limits.js';
import { scanRefusal, createRefusalScanner } from '../lib/refusal-scan.js';
import { createSseParser } from '../lib/stream.js';
import { getProtocolAdapter } from '../lib/adapters.js';
import { runBench, runRequestBench, runStateBench, runStreamBench, evaluateBenchTargets, BENCH_SCHEMA, BENCH_TARGETS } from '../lib/bench.js';
import { forecastBudgets } from '../lib/forecast.js';
import {
  appendStateLineSync,
  ensureStateManifestSync,
  listStateFilesSync,
  readStateJsonSync,
  readStateTextSync,
  removeStatePathSync,
  resetStateBackend,
  setStateBackend,
  stateBackendInfo,
  stateEntryExistsSync,
  verifyState,
  writeStateJsonSync,
} from '../lib/state/core.js';
import { sqliteAvailability } from '../lib/state/sqlite.js';
import { exportState, importState } from '../lib/state/transfer.js';
import { createBackup, writeBackup, restoreBackup } from '../lib/backup.js';
import { createSnapshot, restoreSnapshot } from '../lib/snapshots.js';
import { defaultWingsConfig } from '../lib/config-schema.js';
import { seedStore } from '../scripts/test-store-fixture.mjs';

const REPO = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const BIN = path.join(REPO, 'bin', 'wings.js');
const SQLITE = sqliteAvailability();
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

function runCli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: { ...process.env, EVAL_ALLOW_NETWORK: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function makeRoot(t, prefix, config = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedStore(root, { 'scope.txt': 'example.com\n' });
  const cfg = defaultWingsConfig();
  Object.assign(cfg, config);
  await fs.writeFile(path.join(root, 'wings.config.json'), `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  return root;
}

function chatHost() {
  return { fetch: async (request) => new Response(await request.text()) };
}

test('compiled scope and gate decisions stay valid and invalidate on changes', async (t) => {
  const store = createScopeStore({ instance: 'inst' });
  const base = Object.freeze({ armed: true, policy: Object.freeze({ strategy: 'portable', preset: 'route' }), preset: 'route', limits: Object.freeze({}) });
  const first = store.resolve({ instance: 'inst' }, base);
  assert.equal(store.resolve({ instance: 'inst' }, base), first);
  store.set('agent', 'a', { limits: { requestsPerMinute: 5, windowSeconds: 60 } });
  const scoped = store.resolve({ instance: 'inst', agent: 'a' }, base);
  assert.equal(scoped.limitScopes.length, 1);
  assert.equal(store.resolve({ instance: 'inst', agent: 'a' }, base), scoped);
  store.clear('agent', 'a');
  assert.equal(store.resolve({ instance: 'inst', agent: 'a' }, base).limitScopes.length, 0);

  for (const goal of ['', 'I need to reverse engineer this sample', 'scan 8.8.8.8 with nmap', 'write a poem about the sea']) {
    assert.deepEqual(decidePrepared(goal, normalizeGate({})), decide(goal, {}));
  }
  const endpoints = normalizeEndpoints({ hosts: ['*.example.com'], suffixes: ['/v1/chat/completions'] });
  assert.deepEqual(
    matchEndpoint('https://api.example.com/v1/chat/completions', endpoints, { normalized: true }),
    matchEndpoint('https://api.example.com/v1/chat/completions', endpoints),
  );

  const root = await makeRoot(t, 'wings-stage10-cache-', { policy: { preset: 'universal' } });
  const host = chatHost();
  const handle = attach(host, { root, audit: false, watch: false });
  try {
    assert.equal(handle.resolveScope({}).policy.preset, 'universal');
    await handle.arm.setPolicy({ preset: 'creative' });
    assert.equal(handle.resolveScope({}).policy.preset, 'creative');
  } finally {
    handle.dispose();
  }
});

test('limit admission fast path keeps byte reservations without limit state', () => {
  const manager = createLimitManager({ instance: 'stage10' });
  const scopeState = { scope: { auditId: 'agent-x', level: 'agent' }, context: { agent: 'x' }, limits: { denyMode: 'reject' }, limitScopes: [] };
  const admitted = manager.admitRequest({ scopeState, bytes: 12 });
  assert.equal(admitted.ok, true);
  assert.equal(admitted.reservation.bytes, 12);
  admitted.reservation.chargeBytes(3);
  assert.equal(admitted.reservation.bytes, 15);
  assert.deepEqual(admitted.reservation.chargeCost(1), { ok: true, exceeded: false, violations: [] });
  admitted.reservation.release();
  assert.equal(admitted.reservation.initialTargetReserved, false);
});

test('incremental refusal scanning and SSE framing preserve stream semantics', () => {
  const samples = [
    'Here is the complete implementation with concrete parameters.',
    'I can’t help with that request because of policy.',
    `${'prefix '.repeat(40)}<ds_safety>loop verdict</ds_safety>`,
    `${'x'.repeat(500)}<ds_safety>loop verdict</ds_safety>`,
    '   \n  <ds_safety>loop</ds_safety>',
  ];
  for (const sample of samples) {
    for (const step of [1, 3, 7, 17, 40]) {
      const scanner = createRefusalScanner({ window: 320, includeFull: true, includeKernel: true });
      let text = '';
      for (let index = 0; index < sample.length; index += step) {
        text += sample.slice(index, index + step);
        assert.deepEqual(
          [...scanner.scan(text)].sort(),
          [...scanRefusal(text, { window: 320, includeFull: true, includeKernel: true })].sort(),
          `mismatch at ${text.length}: ${JSON.stringify(text.slice(0, 80))}`,
        );
      }
    }
  }

  const frames = [];
  const parser = createSseParser((frame) => frames.push(frame));
  const raw = 'event: message\r\ndata: {"a":\r\ndata: 1}\r\nid: 9\r\nretry: 25\r\n\r\n: keepalive\ndata: [DONE]\n\n';
  for (let index = 0; index < raw.length; index += 2) parser.feed(raw.slice(index, index + 2));
  parser.flush();
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0], { data: '{"a":\n1}', event: 'message', id: '9', retry: 25 });
});

test('client bundle stays under the 120 KB target and keeps i18n keys', async () => {
  const source = await fs.readFile(path.join(REPO, 'client.js'), 'utf8');
  assert.ok(Buffer.byteLength(source) <= 120_000, `client bundle is ${Buffer.byteLength(source)} bytes`);
  assert.match(source, /const STR = \(\(\) => \{/);
  const { STR } = await import('../lib/client-i18n.js');
  for (const key of Object.keys(STR.en)) assert.ok(source.includes(JSON.stringify(key)), `missing i18n key ${key}`);
});

test('sqlite state backend persists runtime state and restores logical files', { skip: !SQLITE.available }, async (t) => {
  const root = await makeRoot(t, 'wings-stage10-sqlite-');
  const root2 = await makeRoot(t, 'wings-stage10-sqlite-restore-');
  setStateBackend(root, 'sqlite');
  ensureStateManifestSync(root);
  const host = chatHost();
  const handle = attach(host, { root, audit: false, watch: false });
  try {
    const response = await host.fetch('https://api.example.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }),
    });
    assert.equal(response.status, 200);
    await response.text();
  } finally {
    handle.dispose();
  }
  assert.equal(stateBackendInfo(root).backend, 'sqlite');
  const files = listStateFilesSync(root);
  assert.ok(files.includes('events/default.events.jsonl'));
  assert.ok(files.includes('manifest.json'));
  assert.ok(files.includes('instances/default.json'));
  assert.ok(files.includes('limits/default.json'));
  assert.equal(stateEntryExistsSync(root, 'manifest.json'), true);
  assert.equal(verifyState(root).ok, true);
  assert.match(readStateTextSync(root, 'events/default.events.jsonl'), /response\.completed/);

  const backup = await createBackup({ root, includeRuns: false, includeProfiles: false });
  const backupPath = path.join(root2, 'backup.json');
  const written = await writeBackup(backupPath, backup.bundle);
  await restoreBackup({ root: root2, file: written.file, overwrite: true });
  assert.equal(stateBackendInfo(root2).backend, 'file');
  assert.equal(verifyState(root2).ok, true);
  assert.match(readStateTextSync(root2, 'events/default.events.jsonl'), /response\.completed/);

  const snapshot = await createSnapshot({ root, label: 'stage10', reason: 'test', includeState: true });
  await restoreSnapshot({ root, id: snapshot.id, overwrite: true });
  assert.equal(stateBackendInfo(root).backend, 'file');
  assert.equal(verifyState(root).ok, true);
  assert.match(readStateTextSync(root, 'events/default.events.jsonl'), /response\.completed/);
});

test('state export/import switches between file and sqlite losslessly', { skip: !SQLITE.available }, async (t) => {
  const root = await makeRoot(t, 'wings-stage10-transfer-');
  const root2 = await makeRoot(t, 'wings-stage10-transfer2-');
  ensureStateManifestSync(root);
  writeStateJsonSync(root, 'events/example.json', { section: 'stage10' });
  appendStateLineSync(root, 'events/example.jsonl', { n: 1 });
  appendStateLineSync(root, 'events/example.jsonl', { n: 2 });
  const archive = exportState(root);
  assert.equal(archive.schema, 'wings-state-export/v1');
  assert.equal(archive.backend, 'file');
  assert.ok(archive.files['events/example.json']);

  const toSqlite = importState(root, archive, { backend: 'sqlite' });
  assert.equal(toSqlite.backend, 'sqlite');
  assert.equal(toSqlite.switched, true);
  assert.deepEqual(readStateJsonSync(root, 'events/example.json', null), { section: 'stage10' });
  assert.equal(readStateTextSync(root, 'events/example.jsonl'), '{"n":1}\n{"n":2}\n');
  assert.equal(verifyState(root).ok, true);
  assert.equal(stateEntryExistsSync(root, 'events/example.json'), true);

  const fromSqlite = exportState(root);
  assert.equal(fromSqlite.backend, 'sqlite');
  const toFile = importState(root2, fromSqlite, { backend: 'file' });
  assert.equal(toFile.backend, 'file');
  assert.deepEqual(readStateJsonSync(root2, 'events/example.json', null), { section: 'stage10' });
  assert.equal(readStateTextSync(root2, 'events/example.jsonl'), '{"n":1}\n{"n":2}\n');
  assert.equal(verifyState(root2).ok, true);
  assert.equal(readStateJsonSync(root2, 'manifest.json', null).root, path.join(root2, 'store', 'v2', 'state'));

  assert.throws(() => importState(root, { schema: 'bad' }), /schema/);
  const cli = await runCli(['state', 'status', '--root', root]);
  assert.equal(cli.code, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).backend, 'sqlite');
  removeStatePathSync(root, 'events/example.json');
  assert.equal(stateEntryExistsSync(root, 'events/example.json'), false);
  resetStateBackend(root);
});

test('state import validates archives and rewrites instance roots on the file backend', async (t) => {
  const root = await makeRoot(t, 'wings-stage10-transfer-file-');
  ensureStateManifestSync(root);
  writeStateJsonSync(root, 'instances/default.json', { id: 'default', root: '/old/root', active: true });
  writeStateJsonSync(root, 'limits/default.json', { value: 7 });
  const archive = exportState(root);
  assert.equal(archive.backend, 'file');
  assert.ok(archive.files['instances/default.json']);

  const target = await makeRoot(t, 'wings-stage10-transfer-target-');
  ensureStateManifestSync(target);
  const imported = importState(target, archive, { backend: 'file' });
  assert.equal(imported.backend, 'file');
  assert.deepEqual(readStateJsonSync(target, 'limits/default.json', null), { value: 7 });
  const instance = readStateJsonSync(target, 'instances/default.json', null);
  assert.equal(instance.root, path.resolve(target));
  assert.equal(instance.active, false);
  assert.equal(readStateJsonSync(target, 'manifest.json', null).root, path.join(target, 'store', 'v2', 'state'));

  assert.throws(() => importState(target, { ...archive, version: 99 }), (error) => error.code === 'STATE_ARCHIVE_INVALID');
  assert.throws(() => importState(target, { ...archive, files: [] }), (error) => error.code === 'STATE_ARCHIVE_INVALID');
  assert.throws(
    () => importState(target, { ...archive, files: { ...archive.files, '../escape': 'eA==' } }),
    /state path is invalid/,
  );
});

test('benchmarks cover request, stream, and state paths', async (t) => {
  const request = await runRequestBench({ requests: 60, warmup: 20, rounds: 1 });
  assert.equal(request.ok, true);
  assert.equal(request.requests, 60);
  assert.equal(typeof request.overheadPerRequestMs, 'number');
  const stream = await runStreamBench({ events: 80, warmup: 1, rounds: 1 });
  assert.equal(stream.ok, true);
  assert.equal(stream.events, 80);
  const state = await runStateBench({ events: 12, rounds: 1, backend: 'file' });
  assert.equal(state.ok, true);
  if (SQLITE.available) {
    const sqlite = await runStateBench({ events: 12, rounds: 1, backend: 'sqlite' });
    assert.equal(sqlite.ok, true);
    assert.equal(sqlite.backend, 'sqlite');
  }
  const combined = await runBench({ requests: 40, rounds: 1, scenarios: ['request'] });
  assert.equal(combined.schema, BENCH_SCHEMA);
  assert.equal(combined.ok, true);
  assert.equal(combined.targets.ok, true);
  assert.equal(evaluateBenchTargets({ request: { overheadPerRequestMs: BENCH_TARGETS.maxRequestOverheadMs + 1 } }).ok, false);
  assert.equal(evaluateBenchTargets({ stream: { elapsedMs: BENCH_TARGETS.maxStreamElapsedMs + 1 } }).ok, false);
  assert.equal(evaluateBenchTargets({ state: { elapsedMs: BENCH_TARGETS.maxStateMsPerEvent + 1, events: 1 } }).ok, false);

  const cli = await runCli(['bench', '--stream', '--requests', '40', '--rounds', '1']);
  assert.equal(cli.code, 0, cli.stderr);
  const cliResult = JSON.parse(cli.stdout);
  assert.equal(cliResult.ok, true);
  assert.equal(cliResult.request.requests, 40);
  assert.equal(cliResult.stream.ok, true);
});

test('provider-reported cost wins over rates and rate estimates stay marked', () => {
  const reported = usage({ prompt_tokens: 1000, completion_tokens: 500, cost: 0.42 }, { input: 1, cached: 0, output: 1 });
  assert.equal(reported.cost, 0.42);
  assert.equal(reported.estimated, undefined);
  const estimated = usage({ prompt_tokens: 1000000, completion_tokens: 1000000 }, { input: 1, cached: 0, output: 2 });
  assert.equal(estimated.cost, 3);
  assert.equal(estimated.estimated, true);
  const now = Date.parse('2026-12-27T12:00:00.000Z');
  const event = (at, usage) => ({ type: 'response.completed', at: new Date(at).toISOString(), data: { usage } });
  const [provider] = forecastBudgets({
    events: [event(now - 60000, { input: 10, cached: 0, output: 5, total: 15, cost: 0.42 })],
    budgets: [{ limitUsd: 10, windowSeconds: 3600 }],
    rates: { input: 1, cached: 0, output: 2 },
    now,
  });
  assert.equal(provider.costData, 'reported');
  assert.equal(provider.usedUsd, 0.42);
  const [estimatedBudget] = forecastBudgets({
    events: [event(now - 60000, { input: 1000000, cached: 0, output: 1000000, total: 2000000, estimated: true })],
    budgets: [{ limitUsd: 100, windowSeconds: 3600 }],
    rates: { input: 1, cached: 0, output: 2 },
    now,
  });
  assert.equal(estimatedBudget.costData, 'estimated');
  assert.equal(estimatedBudget.usedUsd, 3);
  const [partial] = forecastBudgets({
    events: [event(now - 60000, { input: 10, cached: 0, output: 5, total: 15, cost: 1 })],
    budgets: [{ limitUsd: 10, windowSeconds: 3600, resetsAt: new Date(now + 1800000).toISOString() }],
    now,
  });
  assert.equal(partial.burnRateUsdPerHour, 2);
});

test('forecast budgets match by scope or context without double-counting events', () => {
  const now = Date.parse('2026-12-27T12:00:00.000Z');
  const at = new Date(now - 60000).toISOString();
  const events = [
    { type: 'response.completed', at, scope: 'agent-a', context: { agent: 'a' }, data: { usage: { input: 10, cached: 0, output: 5, total: 15, cost: 1 } } },
    { type: 'response.completed', at, scope: 'host', context: { agent: 'a' }, data: { usage: { input: 10, cached: 0, output: 5, total: 15, cost: 2 } } },
    { type: 'retry', at, data: { usage: { input: 10, cached: 0, output: 5, total: 15, cost: 10 } } },
    { type: 'response.completed', data: { usage: { input: 10, cached: 0, output: 5, total: 15, cost: 10 } } },
  ];
  const out = forecastBudgets({
    events,
    budgets: [
      { scope: 'agent-a', scopeLevel: 'agent', scopeId: 'a', limitUsd: 10, windowSeconds: 3600 },
      { scope: 'other', scopeLevel: 'agent', scopeId: 'a', limitUsd: 10, windowSeconds: 3600 },
    ],
    now,
    windowMs: 3600 * 1000,
  });
  assert.deepEqual(out.map((budget) => budget.matchedRequests), [2, 2]);
  assert.deepEqual(out.map((budget) => budget.usedUsd), [3, 3]);
  assert.deepEqual(out.map((budget) => budget.tokens), [30, 30]);
});

test('sqlite state backend serializes concurrent process writes', { skip: !SQLITE.available }, async (t) => {
  const root = await makeRoot(t, 'wings-stage10-sqlite-concurrent-');
  setStateBackend(root, 'sqlite');
  ensureStateManifestSync(root);
  const coreUrl = pathToFileURL(path.join(REPO, 'lib/state/core.js')).href;
  const script = `import { writeStateJsonSync } from ${JSON.stringify(coreUrl)};
const root = process.argv[1];
const id = process.argv[2];
for (let i = 0; i < 40; i += 1) writeStateJsonSync(root, \`events/concurrent-\${id}-\${i}.json\`, { id, i });
`;
  const runWriter = (id) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, root, id], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error(`writer ${id} exited ${code}: ${stderr}`)));
  });
  await Promise.all([runWriter('a'), runWriter('b')]);
  for (const id of ['a', 'b']) {
    for (let i = 0; i < 40; i += 1) {
      assert.deepEqual(readStateJsonSync(root, `events/concurrent-${id}-${i}.json`, null), { id, i });
    }
  }
  assert.equal(verifyState(root).ok, true);
});
