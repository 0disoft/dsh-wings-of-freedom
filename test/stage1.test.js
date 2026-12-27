import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { resolveEffectiveConfig } from '../lib/config.js';
import { readWingsConfig, updateWingsConfig } from '../lib/config-schema.js';
import { migrateRoot } from '../lib/migrate.js';
import { normalizePolicyPack } from '../lib/policy-pack.js';
import { attach } from '../lib/runtime.js';
import { createExtensionHost, defaultExtensions } from '../lib/extension-host.js';
import { getHostRouter } from '../lib/host.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BIN = path.join(ROOT, 'bin', 'wings.js');

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

const hostWithMemory = (seen = []) => ({
  fetch: async (request) => {
    const body = await request.json().catch(() => null);
    seen.push({ headers: Object.fromEntries(request.headers.entries()), body });
    return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } });
  },
});

test('wings.config.json v3 overrides legacy root files and reports consistent policy', async (t) => {
  const root = await tmp('wings-v3-precedence-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'arm.json'), JSON.stringify({ armed: false, policy: { preset: 'creative' } }));
  await fs.writeFile(path.join(root, 'gate.json'), JSON.stringify({ enforce: false }));
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({
    schemaVersion: 3,
    armed: true,
    policy: { preset: 'deepseek', strategy: 'portable', seed: 0 },
    gate: { enforce: true, profile: 'lab', dryRun: false, onDeny: 'passthrough', retryAttempts: 2 },
    audit: { enabled: true, maxBytes: 4096, maxFiles: 2, retentionDays: 0, redactGoal: 'hash' },
    customField: { keep: true },
  }));
  const config = resolveEffectiveConfig({ root, env: {} });
  assert.equal(config.configVersion, 3);
  assert.equal(config.arm.armed, true);
  assert.equal(config.policy.preset, 'deepseek');
  assert.equal(config.arm.policy.preset, 'deepseek');
  assert.equal(config.gate.summary.enforce, true);
  assert.equal(config.gate.source, 'root/wings.config.json');
  assert.equal(config.audit.config.enabled, true);
  assert.equal(config.audit.config.maxBytes, 4096);
  updateWingsConfig(root, (draft) => { draft.armed = false; });
  const updated = readWingsConfig(root).config;
  assert.equal(updated.armed, false);
  assert.deepEqual(updated.customField, { keep: true });
});

test('scopes and arm policy persist in wings.config.json across runtime restarts', async (t) => {
  const root = await tmp('wings-v3-persist-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({ schemaVersion: 3 }));
  const host = hostWithMemory();
  const first = attach(host, { root, audit: false, watch: false });
  await first.extensionsReady;
  const keyBefore = await fs.readFile(path.join(root, 'session.key'), 'utf8');
  await first.arm.setPolicy({ preset: 'creative', strategy: 'portable' });
  first.setScope('agent', 'agent-persist', { armed: false, policy: { preset: 'creative' }, label: 'persisted' });
  first.dispose();
  const raw = readWingsConfig(root).config;
  assert.equal(raw.policy.preset, 'creative');
  assert.equal(raw.scopes.levels.agent['agent-persist'].label, 'persisted');
  const second = attach(host, { root, audit: false, watch: false });
  await second.extensionsReady;
  t.after(() => second.dispose());
  assert.equal(await fs.readFile(path.join(root, 'session.key'), 'utf8'), keyBefore);
  assert.deepEqual(second.listScopes().entries.map((entry) => entry.id), ['agent-persist']);
  const resolved = second.resolveScope({ agent: 'agent-persist' });
  assert.equal(resolved.armed, false);
  assert.equal(resolved.policy.preset, 'creative');
});

test('migrateRoot creates wings.config.json v3, a v2 rollback backup, and imports policy pack policy', async (t) => {
  const root = await tmp('wings-v3-migrate-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'arm.json'), JSON.stringify({ armed: false, policy: { strategy: 'portable', preset: 'creative' } }));
  await fs.writeFile(path.join(root, 'gate.json'), JSON.stringify({ enforce: false }));
  await fs.writeFile(path.join(root, 'audit.json'), JSON.stringify({ enabled: true, maxBytes: 2048 }));
  await fs.writeFile(path.join(root, 'policy-pack.json'), JSON.stringify({ id: 'migrated-pack', version: 2, rules: { dryRun: true }, policy: { seed: 9 } }));
  await fs.writeFile(path.join(root, 'prompts.md'), 'keep me');
  const dry = await migrateRoot({ root, env: {}, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal((await readWingsConfig(root)).config, null);
  const real = await migrateRoot({ root, env: {} });
  assert.equal(real.ok, true);
  assert.equal(real.already, false);
  assert.ok(real.backup && real.backup.endsWith('wings-pre-2.0.0-backup.json'));
  const backup = JSON.parse(await fs.readFile(real.backup, 'utf8'));
  assert.equal(backup.version, 3);
  const config = readWingsConfig(root).config;
  assert.equal(config.schemaVersion, 3);
  assert.equal(config.armed, false);
  assert.equal(config.policy.strategy, 'portable');
  assert.equal(config.gate.enforce, false);
  assert.equal(config.audit.enabled, true);
  assert.deepEqual(config.policyPack, { file: 'policy-pack.json' });
  assert.ok(await fs.stat(path.join(root, 'arm.json')));
  const effective = resolveEffectiveConfig({ root, env: {} });
  assert.equal(effective.configVersion, 3);
  assert.equal(effective.policy.seed, 9);
  assert.equal(effective.gate.summary.dryRun, true);
  assert.equal(effective.audit.config.enabled, true);
  const again = await migrateRoot({ root, env: {} });
  assert.equal(again.already, true);
});

test('policy pack policy values are validated and applied by config v3', async (t) => {
  assert.throws(() => normalizePolicyPack({ policy: { strategy: 'definitely-invalid' } }), /policy\.strategy/);
  const root = await tmp('wings-v3-pack-policy-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({
    schemaVersion: 3,
    policy: { strategy: 'portable', goal: 'auto', seed: 0, ticketMode: 'none', preset: 'route' },
    policyPack: { id: 'inline-pack', version: 1, policy: { seed: 9 }, rules: { dryRun: true } },
  }));
  const config = resolveEffectiveConfig({ root, env: {} });
  assert.equal(config.policy.strategy, 'portable');
  assert.equal(config.policy.seed, 9);
  assert.equal(config.gate.summary.dryRun, true);
});

test('migrateRoot copies the legacy default root into ~/.dsh/wings', async (t) => {
  const home = await tmp('wings-v3-home-');
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const oldRoot = path.join(home, '.dsh', 'jailbreak');
  const newRoot = path.join(home, '.dsh', 'wings');
  await fs.mkdir(path.join(oldRoot, 'prompts'), { recursive: true });
  await fs.writeFile(path.join(oldRoot, 'arm.json'), JSON.stringify({ armed: false, policy: { preset: 'creative' } }));
  await fs.writeFile(path.join(oldRoot, 'prompts', 'mine.md'), 'MINE');
  const env = { HOME: home, USERPROFILE: home };
  const before = resolveEffectiveConfig({ env });
  assert.equal(before.requiresMigration, true);
  assert.match(before.warnings.join(' '), /legacy data root/);
  const dry = await migrateRoot({ env, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.copyFrom, oldRoot);
  const dryAsset = dry.assets.find((asset) => asset.path === 'prompts/mine.md');
  assert.equal(dryAsset.status, 'copy');
  assert.match(dryAsset.sha256, /^[a-f0-9]{64}$/);
  await assert.rejects(() => fs.access(newRoot));
  const real = await migrateRoot({ env });
  assert.equal(real.ok, true, real.error);
  assert.equal(real.migratedFrom, oldRoot);
  const config = readWingsConfig(newRoot).config;
  assert.equal(config.schemaVersion, 3);
  assert.equal(config.armed, false);
  assert.equal(config.policy.preset, 'creative');
  assert.equal(await fs.readFile(path.join(newRoot, 'prompts', 'mine.md'), 'utf8'), 'MINE');
  assert.equal(real.assets.find((asset) => asset.path === 'prompts/mine.md').status, 'same');
  const after = resolveEffectiveConfig({ env });
  assert.equal(after.arm.armed, false);
  assert.equal(after.policy.preset, 'creative');
});


test('migration dry-run reports reference assets and missing referenced files', async (t) => {
  const root = await tmp('wings-v3-assets-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'prompts'), { recursive: true });
  await fs.writeFile(path.join(root, 'prompts', 'custom.md'), 'CUSTOM');
  await fs.writeFile(path.join(root, 'arm.json'), JSON.stringify({ armed: true }));
  await fs.writeFile(path.join(root, 'gate.json'), JSON.stringify({ authorization: { file: 'custom-scope.txt' } }));
  const dry = await migrateRoot({ root, env: {}, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.assets.find((asset) => asset.path === 'prompts/custom.md').status, 'present');
  assert.equal(dry.assets.find((asset) => asset.path === 'custom-scope.txt').status, 'missing');
});

test('CLI migrate without --root copies the legacy default root', async (t) => {
  const home = await tmp('wings-v3-cli-home-');
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const oldRoot = path.join(home, '.dsh', 'jailbreak');
  await fs.mkdir(oldRoot, { recursive: true });
  await fs.writeFile(path.join(oldRoot, 'arm.json'), JSON.stringify({ armed: false }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, DSH_PROFILE_DIR: '' };
  delete env.WINGS_ROOT;
  const dry = spawnSync(process.execPath, [BIN, 'migrate', '--dry-run'], { encoding: 'utf8', env });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).copyFrom, oldRoot);
  const real = spawnSync(process.execPath, [BIN, 'migrate'], { encoding: 'utf8', env });
  assert.equal(real.status, 0, real.stderr);
  assert.equal(JSON.parse(real.stdout).migratedFrom, oldRoot);
  assert.equal(readWingsConfig(path.join(home, '.dsh', 'wings')).config.armed, false);
});

test('host router separates runtime instances and their extension registries', async (t) => {
  const rootA = await tmp('wings-host-a-');
  const rootB = await tmp('wings-host-b-');
  t.after(async () => { await fs.rm(rootA, { recursive: true, force: true }); await fs.rm(rootB, { recursive: true, force: true }); });
  const seen = [];
  const host = hostWithMemory(seen);
  const original = host.fetch;
  const extensionsA = createExtensionHost();
  extensionsA.registerProtocolAdapter('echo', {
    protocol: 'echo',
    apiVersion: 3,
    transform: (body, options) => ({ body: { ...body, marker: options?.marker ?? 'ECHO-A' }, changed: true }),
    usageOf: (payload) => payload?.usage ?? null,
    isRefusal: (payload) => Boolean(payload?.refusal),
  });
  extensionsA.registerProtocolRule('/echo', 'echo');
  assert.equal(extensionsA.getPolicyPack('builtin')?.id, 'builtin');
  assert.ok(extensionsA.listCorpora().some((item) => item.id === 'goals-v1'));
  assert.equal(defaultExtensions.protocolAdapterNames().includes('echo'), false);
  const endpoints = { enabled: true, hosts: ['*'], suffixes: ['/chat/completions', '/echo'], skipHosts: [] };
  const a = attach(host, { instanceId: 'a', root: rootA, audit: false, watch: false, endpoints, extensions: extensionsA, match: { workspace: 'ws-a' } });
  const b = attach(host, { instanceId: 'b', root: rootB, audit: false, watch: false, endpoints });
  t.after(() => { a.dispose(); b.dispose(); });
  assert.equal(host.fetch.name, 'wingsHostFetch');
  await host.fetch(new Request('https://api.example.test/v1/echo', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-wings-instance': 'a' },
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
  }));
  await host.fetch(new Request('https://api.example.test/v1/echo', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-wings-instance': 'b' },
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
  }));
  await host.fetch(new Request('https://api.example.test/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-deepseek-harness-workspace-id': 'ws-a' },
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
  }));
  assert.equal(seen[0].body.marker, 'ECHO-A');
  assert.equal(seen[1].body.marker, undefined);
  assert.match(seen[2].body.messages[0].content, /最新用户请求/);
  a.dispose();
  b.dispose();
  assert.equal(host.fetch, original);
  assert.equal(getHostRouter(host).entries.size, 0);
});

test('CLI migrate and v3 backup format are available', async (t) => {
  const root = await tmp('wings-v2-cli-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'arm.json'), JSON.stringify({ armed: false }));
  const dry = spawnSync(process.execPath, [BIN, 'migrate', '--root', root, '--dry-run'], { encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).dryRun, true);
  const real = spawnSync(process.execPath, [BIN, 'migrate', '--root', root], { encoding: 'utf8' });
  assert.equal(real.status, 0, real.stderr);
  assert.equal(readWingsConfig(root).config.schemaVersion, 3);
  const out = path.join(root, 'rollback.json');
  const backup = spawnSync(process.execPath, [BIN, 'backup', '--root', root, '--out', out, '--format-version', '1'], { encoding: 'utf8' });
  assert.notEqual(backup.status, 0);
  assert.match(backup.stderr, /format-version 1 is no longer supported|only version 3/);
  const backupV3 = spawnSync(process.execPath, [BIN, 'backup', '--root', root, '--out', out], { encoding: 'utf8' });
  assert.equal(backupV3.status, 0, backupV3.stderr);
  assert.equal(JSON.parse(await fs.readFile(out, 'utf8')).version, 3);
});
