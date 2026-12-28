import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectDoctor, renderDoctor, DOCTOR_VERSION } from '../lib/doctor.js';
import { migrateAuditLedger } from '../lib/audit-ledger.js';
import { seedStore } from '../scripts/test-store-fixture.mjs';

const PLUGIN_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

async function fakePlugin() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jailbreak-doctor-plugin-'));
  await fs.mkdir(path.join(dir, 'lib'), { recursive: true });
  await fs.copyFile(path.join(PLUGIN_ROOT, 'package.json'), path.join(dir, 'package.json'));
  await fs.copyFile(path.join(PLUGIN_ROOT, 'gate.json'), path.join(dir, 'gate.json'));
  for (const rel of ['index.js', 'cordis.patch.yml', 'lib/live.js', 'lib/endpoint.js']) {
    await fs.writeFile(path.join(dir, rel), '// fixture\n', 'utf8');
  }
  return dir;
}

test('doctor reports a healthy plugin with no traffic yet', async () => {
  const pluginRoot = await fakePlugin();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'jailbreak-doctor-root-'));
  const report = await collectDoctor({ root, pluginRoot, env: { HOME: path.join(root, 'home') } });
  assert.equal(report.version, DOCTOR_VERSION);
  assert.equal(report.ok, true);
  assert.deepEqual(report.stats, { injected: 0, retries: 0, recovered: 0, audit: 0 });
  const ids = report.checks.map((check) => check.id);
  for (const id of ['node', 'plugin', 'arm', 'endpoints', 'gate', 'live']) assert.ok(ids.includes(id), id);
  assert.equal(report.checks.find((check) => check.id === 'live').level, 'warn');
  assert.ok(report.next.length >= 1);
  const text = renderDoctor(report);
  assert.match(text, /dsh-wings doctor/);
  assert.match(text, /profile 里还没有正确声明这个插件/);
});

test('doctor rejects a data root that is a regular file', async (t) => {
  const pluginRoot = await fakePlugin();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jailbreak-doctor-roofile-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'rootfile');
  await fs.writeFile(root, 'not a directory', 'utf8');
  const report = await collectDoctor({ root, pluginRoot, env: {} });
  const check = report.checks.find((item) => item.id === 'root');
  assert.notEqual(check.level, 'ok');
  assert.match(check.detail, /不是目录/);
});

test('doctor finds a writable ancestor for a deep missing data root', async (t) => {
  const pluginRoot = await fakePlugin();
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'jailbreak-doctor-deep-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const root = path.join(home, 'missing', 'nested', 'data');
  const report = await collectDoctor({ root, pluginRoot, env: {} });
  const check = report.checks.find((item) => item.id === 'root');
  assert.equal(check.level, 'warn');
  assert.match(check.detail, /可写/);
  assert.doesNotMatch(check.detail, /不可写/);
});

test('doctor reads the effective root gate override', async () => {
  const pluginRoot = await fakePlugin();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'jailbreak-doctor-gate-'));
  const cfg = JSON.parse(await fs.readFile(path.join(PLUGIN_ROOT, 'gate.json'), 'utf8'));
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({ schemaVersion: 3, gate: { ...cfg, enforce: false } }), 'utf8');
  const report = await collectDoctor({ root, pluginRoot, env: {} });
  const gate = report.checks.find((check) => check.id === 'gate');
  assert.equal(gate.level, 'ok');
  assert.match(gate.detail, /enforce=false/);
});

test('doctor reports effective config provenance and invalid file warnings', async () => {
  const pluginRoot = await fakePlugin();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'jailbreak-doctor-config-'));
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({
    schemaVersion: 3,
    endpoints: { hosts: 'not-an-array' },
    armed: 'yes',
    policy: { strategy: 'not-a-strategy', preset: 'creative' },
  }), 'utf8');
  const report = await collectDoctor({ root, pluginRoot, env: {} });
  const config = report.checks.find((check) => check.id === 'config');
  assert.equal(config.level, 'warn');
  assert.match(config.detail, /endpoints/);
  assert.match(config.detail, /policy\.strategy/);
  assert.equal(report.config.endpoints.source, 'root/wings.config.json');
  assert.equal(report.config.arm.armed, true);
  assert.equal(report.config.arm.policy.preset, 'creative');
  assert.match(renderDoctor(report), /配置来源/);
});

test('doctor fails when the arm switch was turned off', async () => {
  const pluginRoot = await fakePlugin();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'jailbreak-doctor-arm-'));
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({ schemaVersion: 3, armed: false }), 'utf8');
  const report = await collectDoctor({ root, pluginRoot, env: {} });
  assert.equal(report.ok, false);
  assert.equal(report.failed, 1);
  assert.equal(report.checks.find((check) => check.id === 'arm').level, 'fail');
  assert.match(renderDoctor(report), /要修/);
});

test('doctor counts injections, retries and gate audit lines', async () => {
  const pluginRoot = await fakePlugin();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'jailbreak-doctor-live-'));
  const live = [
    { at: '2026-10-28T00:00:00.000Z', mode: 'dual-static', level: 'max', category: 'reverse-engineering', gate: 'allow-category:reverse-engineering' },
    { at: '2026-10-28T00:00:01.000Z', mode: 'refusal-retry', level: 'max', category: 'general', signals: ['deny-en'], recovered: true },
    { at: '2026-10-28T00:00:02.000Z', mode: 'refusal-retry', level: 'max', category: 'general', signals: ['deny-en'], recovered: false },
  ];
  await seedStore(root, {
    'audit/live-requests.jsonl': `${live.map((line) => JSON.stringify(line)).join('\n')}\n`,
    'audit/gate-audit.jsonl': `${JSON.stringify({ allow: true, code: 'allow-private-target' })}\n${JSON.stringify({ allow: false, code: 'deny-target:api.example.com' })}\n`,
  });
  await migrateAuditLedger(root);
  const report = await collectDoctor({ root, pluginRoot, env: {} });
  assert.deepEqual(report.stats, { injected: 1, retries: 2, recovered: 1, audit: 2 });
  assert.equal(report.checks.find((check) => check.id === 'live').level, 'ok');
  assert.match(report.checks.find((check) => check.id === 'retry').detail, /2 次触发，1 次拉回/);
  assert.match(report.checks.find((check) => check.id === 'audit').detail, /拦截 1 条/);
  assert.equal(report.checks.find((check) => check.id === 'audit-ledger').level, 'ok');
  assert.match(report.checks.find((check) => check.id === 'audit-ledger').detail, /校验通过/);
  assert.match(renderDoctor(report), /真的在注入/);
});

test('doctor warns on unmigrated legacy audit rows and fails on ledger tampering', async () => {
  const pluginRoot = await fakePlugin();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'jailbreak-doctor-ledger-'));
  await seedStore(root, {
    'audit/gate-audit.jsonl': `${JSON.stringify({ at: '2026-10-28T00:00:00.000Z', allow: true, debug: 'matched' })}\n`,
  });
  const legacy = await collectDoctor({ root, pluginRoot, env: {} });
  const legacyCheck = legacy.checks.find((check) => check.id === 'audit-ledger');
  assert.equal(legacyCheck.level, 'warn');
  assert.match(legacyCheck.detail, /未迁移/);

  await migrateAuditLedger(root);
  const migrated = await collectDoctor({ root, pluginRoot, env: {} });
  assert.equal(migrated.checks.find((check) => check.id === 'audit-ledger').level, 'ok');
  assert.equal(migrated.ok, true);

  await seedStore(root, { 'audit/ledger/gate-audit.jsonl.head.json': '{broken' });
  const tampered = await collectDoctor({ root, pluginRoot, env: {} });
  const tamperedCheck = tampered.checks.find((check) => check.id === 'audit-ledger');
  assert.equal(tamperedCheck.level, 'fail');
  assert.match(tamperedCheck.detail, /校验失败/);
  assert.ok(tampered.next.some((line) => /审计账本校验失败/.test(line)));
});

test('doctor fails when the plugin directory is wrong', async () => {
  const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'jailbreak-doctor-empty-'));
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'jailbreak-doctor-emptyroot-'));
  const report = await collectDoctor({ root, pluginRoot: empty, env: {} });
  assert.equal(report.ok, false);
  assert.equal(report.checks.find((check) => check.id === 'plugin').level, 'fail');
});
