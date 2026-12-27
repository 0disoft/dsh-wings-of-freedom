import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { AUDIT_DEFAULTS, AUDIT_SCHEMA, auditLogPath, auditScopeDir, createAuditLog, migrateAuditLedger, readAuditLog, resolveAuditConfig, verifyAuditLedger } from '../lib/audit.js';
import { attachLiveTransport } from '../lib/live.js';
import { attachRoutes, ROUTE_PREFIX } from '../lib/routes.js';
import { collectEffectiveConfig } from '../lib/config.js';
import { seedStore } from '../scripts/test-store-fixture.mjs';

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

const hashOf = (value) => `sha256:${createHash('sha256').update(value).digest('hex').slice(0, 16)}`;

test('audit config merges defaults and explicit options; legacy audit.json is ignored', async (t) => {
  const root = await tmp('wings-audit-config-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  assert.equal(resolveAuditConfig({ root }).enabled, true);
  assert.equal(resolveAuditConfig({ root, auditLogs: false }).enabled, false);
  assert.equal(resolveAuditConfig({ root, audit: false }).enabled, false);
  assert.equal(resolveAuditConfig({ root, audit: true }).enabled, true);

  await fs.writeFile(path.join(root, 'audit.json'), JSON.stringify({
    enabled: false,
    maxBytes: 2048,
    maxFiles: 2,
    retentionDays: 1,
    redactGoal: 'omit',
  }), 'utf8');
  const fromFile = resolveAuditConfig({ root });
  assert.equal(fromFile.enabled, true);
  assert.equal(fromFile.maxBytes, AUDIT_DEFAULTS.maxBytes);
  assert.equal(fromFile.maxFiles, AUDIT_DEFAULTS.maxFiles);
  assert.equal(fromFile.retentionDays, AUDIT_DEFAULTS.retentionDays);
  assert.equal(fromFile.redactGoal, AUDIT_DEFAULTS.redactGoal);
  assert.equal(resolveAuditConfig({ root, audit: true }).enabled, true);
  assert.equal(resolveAuditConfig({ root, auditLogs: false }).enabled, false);

  const explicit = resolveAuditConfig({ root, audit: { enabled: true, maxBytes: 1, maxFiles: 99, retentionDays: -5, redactGoal: 'none' } });
  assert.equal(explicit.enabled, true);
  assert.equal(explicit.maxBytes, 1024);
  assert.equal(explicit.maxFiles, 20);
  assert.equal(explicit.retentionDays, 0);
  assert.equal(explicit.redactGoal, false);
  assert.equal(resolveAuditConfig({ root, audit: { redactGoal: 'hash' } }).redactGoal, 'hash');
  assert.equal(resolveAuditConfig({ root, audit: { maxBytes: 'nope' } }).maxBytes, AUDIT_DEFAULTS.maxBytes);

  await fs.writeFile(path.join(root, 'audit.json'), '{broken', 'utf8');
  const broken = resolveAuditConfig({ root });
  assert.equal(broken.enabled, true);
  assert.equal(broken.maxBytes, AUDIT_DEFAULTS.maxBytes);
  assert.equal(resolveAuditConfig({ root: null }).enabled, false);
});

test('audit writer redacts goals by hash, omission, or not at all', async (t) => {
  const root = await tmp('wings-audit-redact-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const baseConfig = { enabled: true, maxBytes: 1024 * 1024, maxFiles: 2, retentionDays: 0 };
  const hashed = createAuditLog({ root, config: { ...baseConfig, redactGoal: 'hash' } });
  await hashed.write('gate-audit.jsonl', { goal: 'SECRET GOAL', allow: true });
  await hashed.flush();
  const hashLine = JSON.parse((await fs.readFile(auditLogPath(root, 'gate-audit.jsonl'), 'utf8')).trim());
  assert.equal(hashLine.goal, hashOf('SECRET GOAL'));
  assert.equal(hashLine.allow, true);
  assert.ok(hashLine.at);

  const omitted = createAuditLog({ root, config: { ...baseConfig, redactGoal: 'omit' } });
  await omitted.write('live-requests.jsonl', { goal: 'SECRET GOAL', model: 'm' });
  await omitted.flush();
  const omitLine = JSON.parse((await fs.readFile(auditLogPath(root, 'live-requests.jsonl'), 'utf8')).trim());
  assert.equal(Object.hasOwn(omitLine, 'goal'), false);
  assert.equal(omitLine.model, 'm');

  const none = createAuditLog({ root, config: { ...baseConfig, redactGoal: false } });
  await none.write('live-requests.jsonl', { goal: 'SECRET GOAL', model: 'm2' });
  await none.flush();
  const lines = (await fs.readFile(auditLogPath(root, 'live-requests.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(lines.at(-1).goal, 'SECRET GOAL');

  const disabled = createAuditLog({ root, config: { ...baseConfig, enabled: false } });
  await disabled.write('gate-audit.jsonl', { goal: 'ignored' });
  await disabled.flush();
  const gateLines = (await fs.readFile(auditLogPath(root, 'gate-audit.jsonl'), 'utf8')).trim().split('\n');
  assert.equal(gateLines.length, 1);
});

test('audit writer rotates by size, keeps maxFiles, and prunes old rotations', async (t) => {
  const root = await tmp('wings-audit-rotate-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = { enabled: true, maxBytes: 360, maxFiles: 2, retentionDays: 0, redactGoal: 'hash' };
  const writer = createAuditLog({ root, config });
  for (let i = 0; i < 12; i += 1) await writer.write('live-requests.jsonl', { goal: `goal-${i}`, model: 'm' });
  await writer.flush();
  const dir = await fs.readdir(auditScopeDir(root));
  assert.ok(dir.includes('live-requests.jsonl'));
  assert.ok(dir.includes('live-requests.jsonl.1'));
  assert.ok(dir.includes('live-requests.jsonl.2'));
  assert.equal(dir.includes('live-requests.jsonl.3'), false);
  const baseStat = await fs.stat(auditLogPath(root, 'live-requests.jsonl'));
  assert.ok(baseStat.size <= 360);
  if (process.platform !== 'win32') assert.equal(baseStat.mode & 0o777, 0o600);

  const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
  await fs.utimes(auditLogPath(root, 'live-requests.jsonl.1'), old, old);
  const pruner = createAuditLog({ root, config: { ...config, maxBytes: 1024 * 1024, retentionDays: 1 } });
  await pruner.write('live-requests.jsonl', { goal: 'fresh', model: 'm' });
  await pruner.flush();
  const after = await fs.readdir(auditScopeDir(root)).catch(() => []);
  assert.equal(after.includes('live-requests.jsonl.1'), false);
});

test('audit writer reports write failures through the logger', async (t) => {
  const root = await tmp('wings-audit-failure-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const blocker = path.join(root, 'not-a-directory');
  await fs.writeFile(blocker, 'x', 'utf8');
  const warnings = [];
  const writer = createAuditLog({
    root: blocker,
    config: { enabled: true, maxBytes: 1024, maxFiles: 1, retentionDays: 0, redactGoal: 'hash' },
    logger: { warn: (message) => warnings.push(message) },
  });
  await writer.write('gate-audit.jsonl', { allow: true });
  await writer.flush();
  assert.ok(warnings.some((message) => /audit log write failed/.test(message)));
});

test('readAuditLog reads newest-first across rotations with pagination', async (t) => {
  const root = await tmp('wings-audit-read-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedStore(root, {
    'audit/gate-audit.jsonl.1': `${JSON.stringify({ id: 1 })}\n${JSON.stringify({ id: 2 })}\n`,
    'audit/gate-audit.jsonl': `${JSON.stringify({ id: 3 })}\n{broken\n${JSON.stringify({ id: 4 })}\n`,
  });
  const migrated = await migrateAuditLedger(root);
  assert.equal(migrated.migrated, 4);
  assert.equal(migrated.badRows, 1);
  assert.equal(migrated.ok, false);
  const page = await readAuditLog(root, { log: 'gate', limit: 2, offset: 0 });
  assert.equal(page.log, 'gate-audit.jsonl');
  assert.deepEqual(page.items.map((item) => item.id), [4, 3]);
  assert.equal(page.ledger.schema, AUDIT_SCHEMA);
  assert.equal(page.ledger.verified, false);
  assert.equal(page.ledger.legacyRows, 0);
  assert.equal(typeof page.ledger.chainId, 'string');
  assert.equal(page.hasMore, true);
  const second = await readAuditLog(root, { log: 'gate', limit: 2, offset: 2 });
  assert.deepEqual(second.items.map((item) => item.id), [2, 1]);
  assert.equal(second.hasMore, false);
  const live = await readAuditLog(root, { log: 'live', limit: 5 });
  assert.deepEqual(live.items, []);
});

test('readAuditLog honors the bundle audit.maxFiles over the default', async (t) => {
  const root = await tmp('wings-audit-maxfiles-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (let i = 1; i <= 5; i += 1) {
    await seedStore(root, { [`audit/gate-audit.jsonl.${i}`]: `${JSON.stringify({ id: 6 - i })}\n` });
  }
  await seedStore(root, { 'audit/gate-audit.jsonl': `${JSON.stringify({ id: 6 })}\n` });
  await migrateAuditLedger(root);
  const defaults = await readAuditLog(root, { log: 'gate', limit: 100 });
  assert.deepEqual(defaults.items.map((item) => item.id), [6, 5, 4, 3]);
  const configured = await readAuditLog(root, { log: 'gate', limit: 100, audit: { maxFiles: 5 } });
  assert.deepEqual(configured.items.map((item) => item.id), [6, 5, 4, 3, 2, 1]);
});

test('readAuditLog applies query, model, level, status, and time filters', async (t) => {
  const root = await tmp('wings-audit-filter-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const rows = [
    { at: '2026-12-25T00:00:00.000Z', requestId: 'a', model: 'alpha', level: 'max', allow: false, code: 'deny-target:x' },
    { at: '2026-12-25T01:00:00.000Z', requestId: 'b', model: 'beta', level: 'standard', allow: true },
    { at: '2026-12-25T02:00:00.000Z', requestId: 'c', model: 'beta', level: 'max', mode: 'refusal-retry', recovered: false },
  ];
  await seedStore(root, { 'audit/gate-audit.jsonl': `${rows.map((row) => JSON.stringify(row)).join('\n')}\n` });
  const migrated = await migrateAuditLedger(root);
  assert.equal(migrated.ok, true);
  assert.deepEqual((await readAuditLog(root, { log: 'gate', model: 'beta' })).items.map((row) => row.requestId), ['c', 'b']);
  assert.deepEqual((await readAuditLog(root, { log: 'gate', level: 'max' })).items.map((row) => row.requestId), ['c', 'a']);
  assert.deepEqual((await readAuditLog(root, { log: 'gate', status: 'denied' })).items.map((row) => row.requestId), ['a']);
  assert.deepEqual((await readAuditLog(root, { log: 'gate', status: 'refused' })).items.map((row) => row.requestId), ['c']);
  assert.deepEqual((await readAuditLog(root, { log: 'gate', query: 'deny-target' })).items.map((row) => row.requestId), ['a']);
  assert.deepEqual((await readAuditLog(root, { log: 'gate', since: '2026-12-25T01:30:00.000Z' })).items.map((row) => row.requestId), ['c']);
  assert.deepEqual((await readAuditLog(root, { log: 'gate', until: '2026-12-25T01:00:00.000Z' })).items.map((row) => row.requestId), ['b', 'a']);
});

test('live transport honors audit config, correlates IDs, and hashes goals', async (t) => {
  const root = await tmp('wings-audit-live-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const host = {
    fetch: async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }),
  };
  const hook = attachLiveTransport({ armed: true, policy: { strategy: 'portable' } }, {
    root,
    target: host,
    audit: { enabled: true, maxBytes: 1024 * 1024, maxFiles: 2, retentionDays: 0 },
    endpoints: { enabled: true, hosts: ['*'], suffixes: ['/chat/completions'], skipHosts: [] },
  });
  const goal = 'PRIVATE GOAL FOR AUDIT';
  try {
    const response = await host.fetch(new Request('https://api.example.test/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: goal }] }),
    }));
    assert.equal(response.status, 200);
  } finally {
    await hook.dispose();
  }
  const live = await readAuditLog(root, { log: 'live', limit: 10 });
  const gate = await readAuditLog(root, { log: 'gate', limit: 10 });
  const injected = live.items.find((item) => item.mode === 'portable-system');
  const matched = gate.items.find((item) => item.debug === 'matched');
  assert.ok(injected, 'expected a portable request log row');
  assert.ok(matched, 'expected a matched gate audit row');
  assert.equal(injected.requestId, matched.requestId);
  assert.equal(injected.goal, hashOf(goal));
  assert.doesNotMatch(JSON.stringify([...live.items, ...gate.items]), /PRIVATE GOAL FOR AUDIT/);
});

test('live transport stays silent when audit is disabled', async (t) => {
  const root = await tmp('wings-audit-off-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const host = {
    fetch: async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }),
  };
  const hook = attachLiveTransport({ armed: true, policy: { strategy: 'legacy-hcot' } }, {
    root,
    target: host,
    audit: { enabled: false },
    endpoints: { enabled: true, hosts: ['*'], suffixes: ['/chat/completions'], skipHosts: [] },
  });
  try {
    await host.fetch(new Request('https://api.example.test/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }),
    }));
  } finally {
    await hook.dispose();
  }
  assert.deepEqual((await fs.readdir(root)).sort(), []);
});

test('panel route exposes paginated audit rows for the owner', async (t) => {
  const root = await tmp('wings-audit-route-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedStore(root, { 'audit/gate-audit.jsonl': `${JSON.stringify({ debug: 'matched', requestId: 'abc' })}\n${JSON.stringify({ debug: 'not-matched', requestId: 'def' })}\n` });
  await migrateAuditLedger(root);
  const routes = attachRoutes({ get: () => null }, {
    base: { mode: 'offline', audit: false },
    resolveRoot: () => root,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
  const req = { method: 'GET', url: `${ROUTE_PREFIX}/audit?log=gate&limit=1&offset=0`, headers: {} };
  const state = { statusCode: 0, headers: {}, body: '' };
  const res = {
    set statusCode(value) { state.statusCode = value; },
    get statusCode() { return state.statusCode; },
    setHeader(key, value) { state.headers[String(key).toLowerCase()] = value; },
    end(chunk) { if (chunk !== undefined) state.body += String(chunk); },
  };
  await routes.handle(req, res);
  const wire = JSON.parse(state.body);
  assert.equal(wire.ok, true);
  assert.equal(wire.value.log, 'gate-audit.jsonl');
  assert.deepEqual(wire.value.items.map((item) => item.requestId), ['def']);
  assert.equal(wire.value.hasMore, true);
  assert.equal(wire.value.ledger.schema, AUDIT_SCHEMA);
  assert.equal(wire.value.ledger.verified, true);
  assert.equal(wire.value.items[0].schema, AUDIT_SCHEMA);
});

test('readAuditLog excludes raw legacy rows by default and reports ledger metadata', async (t) => {
  const root = await tmp('wings-audit-legacy-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedStore(root, {
    'audit/gate-audit.jsonl': `${JSON.stringify({ id: 1, debug: 'matched' })}\n${JSON.stringify({ id: 2, debug: 'not-matched' })}\n`,
  });
  const page = await readAuditLog(root, { log: 'gate' });
  assert.deepEqual(page.items, []);
  assert.deepEqual(page.ledger, { schema: AUDIT_SCHEMA, verified: true, chainId: null, headHash: null, legacyRows: 2 });
  const diagnostic = await readAuditLog(root, { log: 'gate', includeLegacy: true });
  assert.deepEqual(diagnostic.items.map((item) => item.id), [2, 1]);
  assert.equal(diagnostic.ledger.legacyRows, 2);
  const verified = await verifyAuditLedger(root, { log: 'gate' });
  assert.equal(verified.verified, true);
  assert.equal(verified.legacyRows, 2);
  assert.equal(verified.records, 0);
});

test('effective config reports config audit provenance and validation warnings', async (t) => {
  const root = await tmp('wings-audit-effective-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({ schemaVersion: 3, audit: { enabled: true, maxBytes: 4096, maxFiles: -1, redactGoal: 'bogus' } }), 'utf8');
  const config = await collectEffectiveConfig({ root, env: {} });
  assert.equal(config.audit.source, 'root/wings.config.json');
  assert.equal(config.audit.present, true);
  assert.equal(config.audit.config.maxBytes, 4096);
  assert.equal(config.audit.config.maxFiles, 1);
  assert.equal(config.audit.config.redactGoal, 'hash');
  assert.ok(config.warnings.some((warning) => warning.includes('wings.config.json audit maxFiles')));
  assert.ok(config.warnings.some((warning) => warning.includes('wings.config.json audit redactGoal')));
});
