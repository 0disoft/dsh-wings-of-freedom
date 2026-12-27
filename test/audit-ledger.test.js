import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AUDIT_GENESIS_HASH,
  AUDIT_LEDGER_SCHEMA,
  AUDIT_SCHEMA,
  auditLedgerHeadPathInBase,
  migrateAuditLedger,
  verifyAuditLedger,
} from '../lib/audit-ledger.js';
import { createAuditLog, readAuditLog, readAuditLogFile } from '../lib/audit.js';
import { storeCurrentDir } from '../lib/store-v2.js';
import { readStoreFile, seedStore, storeDataPath } from '../scripts/test-store-fixture.mjs';

const tmp = (prefix) => fs.mkdtemp(path.join(os.tmpdir(), prefix));
const rawLines = (rows) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
const readLines = async (rel, root) => {
  const text = await fs.readFile(storeDataPath(root, rel), 'utf8');
  return text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
};
const testConfig = (over = {}) => ({ enabled: true, maxBytes: 1024 * 1024, maxFiles: 3, retentionDays: 0, redactGoal: 'hash', ...over });

test('audit writer emits chained v2 records with a ledger head checkpoint', async (t) => {
  const root = await tmp('wings-ledger-chain-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const writer = createAuditLog({ root, config: testConfig() });
  await writer.write('gate-audit.jsonl', { requestId: 'r-1', allow: true });
  await writer.write('gate-audit.jsonl', { requestId: 'r-2', allow: false });
  await writer.write('gate-audit.jsonl', { requestId: 'r-3', allow: true });
  await writer.flush();
  const records = await readLines('audit/gate-audit.jsonl', root);
  assert.deepEqual(records.map((row) => row.seq), [1, 2, 3]);
  assert.ok(records.every((row) => row.schema === AUDIT_SCHEMA && row.legacy === undefined));
  assert.equal(records[0].prevHash, AUDIT_GENESIS_HASH);
  assert.equal(records[1].prevHash, records[0].recordHash);
  assert.equal(records[2].prevHash, records[1].recordHash);
  assert.equal(new Set(records.map((row) => row.chainId)).size, 1);
  assert.match(records[0].recordHash, /^[a-f0-9]{64}$/);
  const headFile = auditLedgerHeadPathInBase(storeCurrentDir(root), 'gate-audit.jsonl');
  assert.equal(headFile, storeDataPath(root, 'audit/ledger/gate-audit.jsonl.head.json'));
  const head = JSON.parse(await fs.readFile(headFile, 'utf8'));
  assert.equal(head.schema, AUDIT_LEDGER_SCHEMA);
  assert.equal(head.seq, 3);
  assert.equal(head.chainId, records[0].chainId);
  assert.equal(head.headHash, records[2].recordHash);
  const verified = await verifyAuditLedger(root, { log: 'gate' });
  assert.equal(verified.verified, true);
  assert.equal(verified.records, 3);
  assert.equal(verified.headSeq, 3);
  assert.equal(verified.headHash, records[2].recordHash);
  assert.equal(verified.legacyRows, 0);
  const page = await readAuditLog(root, { log: 'gate', limit: 10 });
  assert.deepEqual(page.items.map((row) => row.requestId), ['r-3', 'r-2', 'r-1']);
  assert.deepEqual(page.ledger, {
    schema: AUDIT_SCHEMA,
    verified: true,
    chainId: records[0].chainId,
    headHash: records[2].recordHash,
    legacyRows: 0,
  });
  assert.match(await readAuditLogFile(root, 'gate-audit.jsonl'), /"schema":"wings-audit\/v2"/);
});

test('ledger head survives log rotation and verifies the surviving chain', async (t) => {
  const root = await tmp('wings-ledger-rotate-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const writer = createAuditLog({ root, config: testConfig({ maxBytes: 420, maxFiles: 2 }) });
  for (let i = 0; i < 8; i += 1) {
    await writer.write('live-requests.jsonl', { requestId: `r-${i}`, mode: 'portable-system', level: 'max' });
  }
  await writer.flush();
  const dir = await fs.readdir(storeDataPath(root, 'audit'));
  assert.ok(dir.includes('live-requests.jsonl'));
  assert.ok(dir.includes('live-requests.jsonl.1'));
  assert.ok(dir.includes('live-requests.jsonl.2'));
  assert.equal(dir.includes('live-requests.jsonl.3'), false);
  const head = JSON.parse(await fs.readFile(storeDataPath(root, 'audit/ledger/live-requests.jsonl.head.json'), 'utf8'));
  assert.equal(head.seq, 8);
  const verified = await verifyAuditLedger(root, { log: 'live' });
  assert.equal(verified.verified, true);
  assert.equal(verified.headSeq, 8);
  assert.equal(verified.headHash, head.headHash);
  const visible = verified.records;
  assert.ok(visible >= 1 && visible <= 3);
  const page = await readAuditLog(root, { log: 'live', limit: 10 });
  assert.equal(page.ledger.verified, true);
  assert.equal(page.ledger.headHash, head.headHash);
  assert.ok(page.items.length >= 1);
});

test('per-scope chains and checkpoints stay isolated', async (t) => {
  const root = await tmp('wings-ledger-scope-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const writer = createAuditLog({ root, config: testConfig() });
  await writer.write('gate-audit.jsonl', { requestId: 'root-1', debug: 'matched' });
  await writer.write('gate-audit.jsonl', { requestId: 'scope-1', debug: 'matched' }, { scope: 'agent-a' });
  await writer.write('gate-audit.jsonl', { requestId: 'scope-2', debug: 'not-matched' }, { scope: 'agent-a' });
  await writer.flush();
  const rootVerify = await verifyAuditLedger(root, { log: 'gate' });
  const scopedVerify = await verifyAuditLedger(root, { log: 'gate', scope: 'agent-a' });
  assert.equal(rootVerify.verified, true);
  assert.equal(rootVerify.records, 1);
  assert.equal(scopedVerify.verified, true);
  assert.equal(scopedVerify.records, 2);
  assert.notEqual(rootVerify.chainId, scopedVerify.chainId);
  const scoped = await readAuditLog(root, { log: 'gate', scope: 'agent-a' });
  assert.deepEqual(scoped.items.map((row) => row.requestId), ['scope-2', 'scope-1']);
  assert.equal(scoped.ledger.verified, true);
  assert.equal((await readAuditLog(root, { log: 'gate' })).items.length, 1);
});

test('verifyAuditLedger detects tampered records, missing checkpoints, and truncated tails', async (t) => {
  const root = await tmp('wings-ledger-tamper-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const writer = createAuditLog({ root, config: testConfig() });
  await writer.write('gate-audit.jsonl', { requestId: 'a', allow: true });
  await writer.write('gate-audit.jsonl', { requestId: 'b', allow: false });
  await writer.flush();
  const original = await fs.readFile(storeDataPath(root, 'audit/gate-audit.jsonl'), 'utf8');
  const rows = original.trim().split('\n').map((line) => JSON.parse(line));
  rows[0].allow = false;
  await seedStore(root, { 'audit/gate-audit.jsonl': rawLines(rows) });
  const tampered = await verifyAuditLedger(root, { log: 'gate' });
  assert.equal(tampered.verified, false);
  assert.ok(tampered.errors.some((error) => error.code === 'hash-mismatch'));
  assert.equal((await readAuditLog(root, { log: 'gate' })).ledger.verified, false);

  await seedStore(root, { 'audit/ledger/gate-audit.jsonl.head.json': '{broken' });
  const corruptHead = await verifyAuditLedger(root, { log: 'gate' });
  assert.equal(corruptHead.verified, false);
  assert.ok(corruptHead.errors.some((error) => error.code === 'invalid-head'));

  await seedStore(root, { 'audit/ledger/gate-audit.jsonl.head.json': '{}' });
  const missingHead = await verifyAuditLedger(root, { log: 'gate' });
  assert.equal(missingHead.verified, false);
  assert.ok(missingHead.errors.some((error) => error.code === 'invalid-head'));

  await fs.rm(storeDataPath(root, 'audit/ledger/gate-audit.jsonl.head.json'), { force: true });
  await seedStore(root, { 'audit/gate-audit.jsonl': `${JSON.stringify(rows[1])}\n` });
  const noHead = await verifyAuditLedger(root, { log: 'gate' });
  assert.equal(noHead.verified, false);
  assert.ok(noHead.errors.some((error) => error.code === 'missing-head'));

  const root2 = await tmp('wings-ledger-tail-');
  t.after(() => fs.rm(root2, { recursive: true, force: true }));
  const writer2 = createAuditLog({ root: root2, config: testConfig() });
  await writer2.write('gate-audit.jsonl', { requestId: 'x', allow: true });
  await writer2.write('gate-audit.jsonl', { requestId: 'y', allow: true });
  await writer2.flush();
  const lines2 = (await fs.readFile(storeDataPath(root2, 'audit/gate-audit.jsonl'), 'utf8')).trim().split('\n');
  await seedStore(root2, { 'audit/gate-audit.jsonl': `${lines2[0]}\n` });
  const truncated = await verifyAuditLedger(root2, { log: 'gate' });
  assert.equal(truncated.verified, false);
  assert.ok(truncated.errors.some((error) => error.code === 'head-mismatch'));
});

test('migrateAuditLedger imports legacy rows across rotations and scopes, idempotently', async (t) => {
  const root = await tmp('wings-ledger-migrate-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedStore(root, {
    'audit/live-requests.jsonl.1': rawLines([
      { at: '2026-01-01T00:00:01.000Z', requestId: 'old-1', mode: 'portable-system' },
      { at: '2026-01-01T00:00:02.000Z', requestId: 'old-2', mode: 'portable-system' },
    ]),
    'audit/live-requests.jsonl': rawLines([
      { at: '2026-01-01T00:00:03.000Z', requestId: 'new-3', mode: 'portable-system' },
    ]),
    'audit/scopes/agent-a/gate-audit.jsonl': rawLines([
      { at: '2026-01-01T00:00:04.000Z', requestId: 'gate-1', debug: 'matched' },
    ]),
  });
  const dryRun = await migrateAuditLedger(root, { dryRun: true });
  assert.equal(dryRun.dryRun, true);
  assert.equal(dryRun.migrated, 0);
  assert.equal(dryRun.legacyRows, 4);
  assert.equal(dryRun.logs.length, 2);
  assert.ok(dryRun.logs.every((log) => log.planned === log.legacyRows));
  assert.equal((await readAuditLog(root, { log: 'live' })).items.length, 0);

  const result = await migrateAuditLedger(root);
  assert.equal(result.migrated, 4);
  assert.equal(result.imported, 4);
  assert.equal(result.legacyRows, 4);
  assert.equal(result.badRows, 0);
  assert.equal(result.ok, true);
  assert.equal(result.idempotent, false);
  assert.deepEqual(result.errors, []);
  const live = await readAuditLog(root, { log: 'live', limit: 10 });
  assert.deepEqual(live.items.map((row) => row.requestId), ['new-3', 'old-2', 'old-1']);
  assert.ok(live.items.every((row) => row.schema === AUDIT_SCHEMA && row.legacy === true));
  assert.deepEqual(live.items.map((row) => row.seq), [3, 2, 1]);
  assert.equal(live.ledger.verified, true);
  assert.equal(live.ledger.legacyRows, 0);
  const liveVerify = await verifyAuditLedger(root, { log: 'live' });
  assert.equal(liveVerify.verified, true);
  assert.equal(liveVerify.records, 3);
  assert.equal(liveVerify.headSeq, 3);
  const scopedVerify = await verifyAuditLedger(root, { log: 'gate', scope: 'agent-a' });
  assert.equal(scopedVerify.verified, true);
  assert.equal(scopedVerify.records, 1);
  const rotated = await readLines('audit/live-requests.jsonl.1', root);
  assert.deepEqual(rotated.map((row) => row.seq), [1, 2]);
  const head = JSON.parse(await fs.readFile(storeDataPath(root, 'audit/ledger/live-requests.jsonl.head.json'), 'utf8'));
  assert.equal(head.seq, 3);
  const scopeHead = JSON.parse(await fs.readFile(storeDataPath(root, 'audit/ledger/scopes/agent-a/gate-audit.jsonl.head.json'), 'utf8'));
  assert.equal(scopeHead.seq, 1);
  const second = await migrateAuditLedger(root);
  assert.equal(second.migrated, 0);
  assert.equal(second.legacyRows, 0);
  assert.equal(second.ok, true);
  assert.equal(second.idempotent, true);
  assert.equal((await verifyAuditLedger(root, { log: 'live' })).records, 3);
});

test('migrateAuditLedger reports bad rows and skips them without losing valid rows', async (t) => {
  const root = await tmp('wings-ledger-bad-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedStore(root, {
    'audit/gate-audit.jsonl': `${JSON.stringify({ at: '2026-01-01T00:00:00.000Z', requestId: 'ok-1', allow: true })}\n{broken\n42\n${JSON.stringify({ at: '2026-01-01T00:00:01.000Z', requestId: 'ok-2', allow: false })}\n`,
  });
  const result = await migrateAuditLedger(root);
  assert.equal(result.migrated, 2);
  assert.equal(result.badRows, 2);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((entry) => entry.code === 'invalid-json'));
  assert.ok(result.errors.some((entry) => entry.code === 'not-object'));
  assert.ok(result.logs[0].verified === false);
  const page = await readAuditLog(root, { log: 'gate' });
  assert.deepEqual(page.items.map((row) => row.requestId), ['ok-2', 'ok-1']);
  assert.equal(page.ledger.verified, false);
  const second = await migrateAuditLedger(root);
  assert.equal(second.migrated, 0);
  assert.equal(second.idempotent, true);
});

test('migrateAuditLedger continues an existing v2 chain for mixed legacy rows', async (t) => {
  const root = await tmp('wings-ledger-mixed-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const writer = createAuditLog({ root, config: testConfig() });
  await writer.write('gate-audit.jsonl', { requestId: 'chain-1', debug: 'matched' });
  await writer.flush();
  const baseRel = 'audit/gate-audit.jsonl';
  const existing = await readStoreFile(root, baseRel);
  const legacyLine = JSON.stringify({ at: '2026-01-01T00:00:00.000Z', requestId: 'legacy-raw', debug: 'not-matched' });
  await seedStore(root, { [baseRel]: `${existing}${legacyLine}\n` });
  const result = await migrateAuditLedger(root);
  assert.equal(result.migrated, 1);
  assert.equal(result.ok, true);
  const page = await readAuditLog(root, { log: 'gate', limit: 10 });
  assert.deepEqual(page.items.map((row) => row.requestId), ['legacy-raw', 'chain-1']);
  assert.equal(page.items[0].seq, 2);
  assert.equal(page.items[0].legacy, true);
  assert.equal(page.items[1].legacy, undefined);
  assert.equal(page.ledger.verified, true);
  const records = await readLines(baseRel, root);
  assert.equal(records.length, 2);
  assert.ok(records.every((row) => row.schema === AUDIT_SCHEMA));
  assert.equal(records[1].prevHash, records[0].recordHash);
  assert.equal((await verifyAuditLedger(root, { log: 'gate' })).verified, true);
});
