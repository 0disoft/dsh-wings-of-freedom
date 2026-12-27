import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fss from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { collectDoctor } from '../lib/doctor.js';
import { collectPreflight } from '../lib/preflight.js';
import { createBackup } from '../lib/backup.js';
import { updateWingsConfig, validateWingsConfig } from '../lib/config-schema.js';
import { resolveEffectiveConfig } from '../lib/config.js';
import { migrateRoot } from '../lib/migrate.js';
import { normalizePolicyPack } from '../lib/policy-pack.js';
import { writePolicyLock, verifyPolicyLock, readPolicyLock } from '../lib/policy-lock.js';
import { installPack, listPacks, verifyPack, packLockPath } from '../lib/packs.js';
import { migrateStoreV2 } from '../lib/store-v2.js';
import { attach } from '../lib/runtime.js';
import { createInstance } from '../lib/instances.js';
import { attachRoutes } from '../lib/routes.js';
import { armSectionName } from '../lib/arm.js';
import { createKernelProxy } from '../lib/proxy.js';
import { once } from 'node:events';
import http from 'node:http';

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BIN = path.join(REPO, 'bin', 'wings.js');
const KERNEL_BIN = path.join(REPO, 'bin', 'kernel.js');
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

async function tmp(t, prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeV2(root, extra = {}) {
  const config = { schemaVersion: 3, revision: 0, armed: true, gate: { enforce: false }, policy: {}, ...extra };
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify(config, null, 2));
  return config;
}

async function makePack(t, id = 'audit-pack') {
  const src = await tmp(t, 'wings-audit-pack-');
  await fs.writeFile(path.join(src, 'wings-pack.json'), JSON.stringify({
    schema: 'wings-pack/v2', id, version: '1.0.0', engines: { node: '>=20', wings: '>=1.4.0 <3.0.0' }, files: {},
  }, null, 2));
  return src;
}

function runCli(args, options = {}) {
  const result = spawnSync(process.execPath, [BIN, ...args], { cwd: REPO, encoding: 'utf8', ...options });
  let data = null;
  try { data = JSON.parse(result.stdout); } catch { /* non-JSON */ }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, data };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(fn, { timeout = 2000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + label);
    await wait(10);
  }
}

test('doctor and preflight trust v3 armed state and warn about legacy files and session.key', async (t) => {
  const root = await tmp(t, 'wings-audit-doctor-');
  await writeV2(root, { armed: false });
  await fs.writeFile(path.join(root, 'arm.json'), JSON.stringify({ armed: true }));
  await fs.writeFile(path.join(root, 'session.key'), 'secret\n');
  const pluginRoot = await tmp(t, 'wings-audit-plugin-');
  await fs.mkdir(path.join(pluginRoot, 'lib'), { recursive: true });
  await fs.copyFile(path.join(REPO, 'package.json'), path.join(pluginRoot, 'package.json'));
  await fs.copyFile(path.join(REPO, 'gate.json'), path.join(pluginRoot, 'gate.json'));
  for (const rel of ['index.js', 'cordis.patch.yml', 'lib/live.js', 'lib/endpoint.js']) {
    await fs.writeFile(path.join(pluginRoot, rel), '// fixture\n');
  }
  const doctor = await collectDoctor({ root, pluginRoot, env: {} });
  assert.equal(doctor.checks.find((check) => check.id === 'arm').level, 'fail');
  assert.match(doctor.checks.find((check) => check.id === 'arm').detail, /armed/);
  assert.equal(doctor.checks.find((check) => check.id === 'config-legacy').level, 'warn');
  assert.equal(doctor.checks.find((check) => check.id === 'session-key').level, 'warn');
  assert.deepEqual(doctor.legacyFiles, ['arm.json']);
  assert.equal(doctor.sessionKeyPresent, true);

  const preflight = await collectPreflight({ root, pluginRoot: REPO, env: {} });
  assert.equal(preflight.checks.find((check) => check.id === 'config-legacy').level, 'warn');
  assert.equal(preflight.checks.find((check) => check.id === 'session-key').level, 'warn');
});

test('backup v2 follows policy pack extends and inline authorization scope references', async (t) => {
  const root = await tmp(t, 'wings-audit-backup-');
  await fs.mkdir(path.join(root, 'packs'), { recursive: true });
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({
    schemaVersion: 3,
    policyPack: { file: 'packs/child.json' },
    scopes: { levels: { agent: { a: { policy: { preset: 'creative' } } } } },
  }));
  await fs.writeFile(path.join(root, 'packs', 'child.json'), JSON.stringify({
    id: 'child', version: 1, extends: ['./base.json'], scope: { authorization: { file: 'child-scope.txt' } },
  }));
  await fs.writeFile(path.join(root, 'packs', 'base.json'), JSON.stringify({
    id: 'base', version: 1, policy: { seed: 7 }, scope: { authorization: { file: 'base-scope.txt' } },
  }));
  await fs.writeFile(path.join(root, 'child-scope.txt'), 'child.example\n');
  await fs.writeFile(path.join(root, 'base-scope.txt'), 'base.example\n');
  const migrated = await migrateStoreV2({ root });
  assert.equal(migrated.ok, true, migrated.problems?.join('; '));
  const { bundle } = await createBackup({ root, includeRuns: false, includeProfiles: false });
  const paths = bundle.manifest.map((entry) => entry.path);
  for (const rel of ['packs/child.json', 'packs/base.json', 'child-scope.txt', 'base-scope.txt', 'wings.config.json']) {
    assert.ok(paths.includes(rel), rel);
  }
});

test('policy pack default ids, legacy policy application, overrides validation, and lock limits/extends', async (t) => {
  const defaulted = normalizePolicyPack({ rules: { dryRun: true }, policy: { seed: 4 } });
  assert.equal(defaulted.id, 'custom');
  assert.throws(() => normalizePolicyPack({ overrides: { rules: 'bad' } }), /overrides\.rules must be an object/);
  assert.throws(() => normalizePolicyPack({ overrides: { policy: 3 } }), /overrides\.policy must be an object/);

  const v2 = await tmp(t, 'wings-audit-pack-v2-');
  await writeV2(v2, { policyPack: { file: 'chosen.json' } });
  await fs.writeFile(path.join(v2, 'chosen.json'), JSON.stringify({ rules: { dryRun: true }, policy: { seed: 9 } }));
  const effectiveV2 = resolveEffectiveConfig({ root: v2, env: {} });
  assert.equal(effectiveV2.policyPack.id, 'custom');
  assert.equal(effectiveV2.policy.seed, 9);
  assert.equal(effectiveV2.gate.summary.dryRun, true);
  assert.deepEqual(effectiveV2.warnings, []);

  const legacy = await tmp(t, 'wings-audit-pack-legacy-');
  await fs.writeFile(path.join(legacy, 'policy-pack.json'), JSON.stringify({ rules: { dryRun: true }, policy: { seed: 9 } }));
  const legacyBefore = resolveEffectiveConfig({ root: legacy, env: {} });
  assert.equal(legacyBefore.requiresMigration, true);
  const migrated = await migrateRoot({ root: legacy, env: {} });
  assert.equal(migrated.ok, true, migrated.error);
  const effectiveLegacy = resolveEffectiveConfig({ root: legacy, env: {} });
  assert.equal(effectiveLegacy.policy.seed, 9);
  assert.equal(effectiveLegacy.gate.summary.dryRun, true);

  const lockRoot = await tmp(t, 'wings-audit-policy-lock-');
  await fs.writeFile(path.join(lockRoot, 'base.json'), JSON.stringify({ id: 'base', version: 1, policy: { seed: 1 } }));
  await fs.writeFile(path.join(lockRoot, 'policy-pack.json'), JSON.stringify({
    id: 'child', version: 1, extends: ['./base.json'], limits: { requestsPerMinute: 10 }, rules: { dryRun: true },
  }));
  await writeV2(lockRoot, { policyPack: { file: 'policy-pack.json' } });
  const snapshot = resolveEffectiveConfig({ root: lockRoot, env: {} });
  writePolicyLock(lockRoot, snapshot);
  assert.equal(readPolicyLock(lockRoot).lock.extendHashes.length, 1);
  assert.equal(verifyPolicyLock(lockRoot, snapshot).ok, true);

  await fs.writeFile(path.join(lockRoot, 'base.json'), JSON.stringify({ id: 'base', version: 1, policy: { seed: 99 } }));
  const afterExtends = resolveEffectiveConfig({ root: lockRoot, env: {} });
  assert.equal(afterExtends.policyLock.ok, false);
  assert.ok(afterExtends.policyLock.warnings.some((warning) => /extends/.test(warning)));
  assert.equal(afterExtends.policy.seed, 99);

  const limitRoot = await tmp(t, 'wings-audit-policy-limit-');
  await writeV2(limitRoot, {
    policyPack: { schema: 'wings-policy-pack/v1', id: 'inline', version: 1, rules: { dryRun: true }, limits: { requestsPerMinute: 10 } },
  });
  const beforeLimit = resolveEffectiveConfig({ root: limitRoot, env: {} });
  writePolicyLock(limitRoot, beforeLimit);
  const raw = JSON.parse(await fs.readFile(path.join(limitRoot, 'wings.config.json'), 'utf8'));
  raw.policyPack.limits.requestsPerMinute = 1;
  await fs.writeFile(path.join(limitRoot, 'wings.config.json'), JSON.stringify(raw, null, 2));
  const afterLimit = resolveEffectiveConfig({ root: limitRoot, env: {} });
  assert.equal(afterLimit.policyLock.ok, false);
  assert.ok(afterLimit.policyLock.warnings.some((warning) => /policy lock mismatch/.test(warning)));
});

test('migration refuses to write v2 when the rollback backup fails, and pack install refuses unmigrated legacy roots', async (t) => {
  const root = await tmp(t, 'wings-audit-migrate-');
  await fs.writeFile(path.join(root, 'arm.json'), JSON.stringify({ armed: true }));
  const dir = path.join(root, 'backup-dir');
  await fs.mkdir(dir);
  const failed = await migrateRoot({ root, env: {}, backupOut: dir });
  assert.equal(failed.ok, false);
  assert.equal(failed.backup, null);
  assert.equal(fss.existsSync(path.join(root, 'wings.config.json')), false);

  const legacyRoot = await tmp(t, 'wings-audit-pack-legacy-');
  await fs.writeFile(path.join(legacyRoot, 'arm.json'), JSON.stringify({ armed: false }));
  const pack = await makePack(t, 'guard-pack');
  await assert.rejects(() => installPack({ root: legacyRoot, source: pack, env: process.env }), (error) => error.code === 'PACK_MIGRATION_REQUIRED');
  assert.equal(fss.existsSync(path.join(legacyRoot, 'wings.config.json')), false);

  const fresh = await tmp(t, 'wings-audit-pack-fresh-');
  await writeV2(fresh);
  const installed = await installPack({ root: fresh, source: pack, env: process.env });
  assert.equal(installed.ok, true);
  const audit = (await fs.readFile(path.join(fresh, 'config-audit.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(audit.some((event) => event.event === 'config-write' && event.kind === 'packs'));
  const lockFile = packLockPath(fresh);
  const lockData = JSON.parse(await fs.readFile(lockFile, 'utf8'));
  lockData.schema = 'wings-pack-lock/bad';
  await fs.writeFile(lockFile, JSON.stringify(lockData, null, 2));
  const listed = await listPacks({ root: fresh });
  assert.equal(listed.ok, false);
  assert.match(listed.lock.error, /schema/);
  const verified = await verifyPack({ root: fresh });
  assert.equal(verified.ok, false);
});

test('config writes are locked and support CAS while preserving unknown fields', async (t) => {
  const root = await tmp(t, 'wings-audit-config-');
  await writeV2(root, { unknownRoot: { keep: true }, scopes: { futureField: 'keep', levels: {} }, policy: { unknownPolicy: 'keep', preset: 'route' } });
  const first = updateWingsConfig(root, (draft) => {
    draft.scopes = { ...(draft.scopes ?? {}), levels: { ...(draft.scopes?.levels ?? {}), agent: { a: { policy: { preset: 'creative' } } } } };
  }, { expectedRevision: 0, auditKind: 'scope' });
  assert.equal(first.revision, 1);
  assert.equal(fss.existsSync(path.join(root, 'wings.config.json.lock')), false);
  assert.throws(() => updateWingsConfig(root, (draft) => { draft.armed = false; }, { expectedRevision: 0 }), (error) => error.code === 'CONFIG_CONFLICT');
  const raw = JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8'));
  assert.deepEqual(raw.unknownRoot, { keep: true });
  assert.equal(raw.scopes.futureField, 'keep');
  const audit = (await fs.readFile(path.join(root, 'config-audit.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(audit.some((event) => event.event === 'config-write' && event.kind === 'scope'));
  const valid = [];
  assert.equal(validateWingsConfig(raw, valid), true);
  assert.deepEqual(valid, []);
});

test('CLI arm updates v3 config, policy-pack honors v2 selection, and gate honors --root', async (t) => {
  const root = await tmp(t, 'wings-audit-cli-');
  await writeV2(root, { armed: false, gate: { enforce: false }, policyPack: { file: 'chosen.json' } });
  await fs.writeFile(path.join(root, 'chosen.json'), JSON.stringify({ id: 'chosen-pack', version: 1, rules: { enforce: false, dryRun: true } }));
  await fs.writeFile(path.join(root, 'policy-pack.json'), JSON.stringify({ id: 'legacy-pack', version: 1 }));

  const arm = runCli(['arm', '--on', '--root', root]);
  assert.equal(arm.status, 0, arm.stderr);
  assert.equal(arm.data.armed, true);
  const afterArm = JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8'));
  assert.equal(afterArm.armed, true);
  assert.equal(afterArm.revision, 1);
  assert.equal(fss.existsSync(path.join(root, 'arm.json')), false);

  const pack = runCli(['policy-pack', '--root', root]);
  assert.equal(pack.status, 0, pack.stderr);
  assert.equal(pack.data.pack.id, 'chosen-pack');
  assert.equal(pack.data.source, 'file:' + path.join(root, 'chosen.json'));

  const gate = runCli(['gate', '--root', root]);
  assert.equal(gate.status, 0, gate.stderr);
  assert.equal(gate.data.memo?.enforce ?? gate.data.config?.enforce ?? gate.data.enforce, false);
});

test('kernel --extension activates manifest-style modules on the default host', async () => {
  const input = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }] });
  const result = spawnSync(process.execPath, [
    KERNEL_BIN, 'transform', '--extension', path.join(REPO, 'examples', 'custom-extension.mjs'),
    '--url', 'https://api.example.test/v1/echo',
  ], { cwd: REPO, input, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.equal(out.protocol, 'echo');
  assert.equal(out.changed, true);
  assert.equal(out.body.system, 'echo-fixture');
});

test('createInstance persists scopes to v3 config and attachRoutes names the instance arm section', async (t) => {
  const root = await tmp(t, 'wings-audit-instance-');
  await writeV2(root);
  const instance = createInstance({ id: 'work', root });
  try {
    instance.setScope('agent', 'agent-persist', { policy: { preset: 'creative' } });
    const raw = JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8'));
    assert.equal(raw.scopes.levels.agent['agent-persist'].policy.preset, 'creative');
  } finally {
    await instance.handle?.extensionsReady;
    instance.dispose();
  }
  const second = createInstance({ id: 'work', root });
  try {
    const listed = second.listScopes();
    assert.equal(listed.entries.some((entry) => entry.level === 'agent' && entry.id === 'agent-persist'), true);
  } finally {
    await second.handle?.extensionsReady;
    second.dispose();
  }
  const routes = attachRoutes({ get: () => null }, {
    base: { mode: 'offline', audit: false }, resolveRoot: () => root, logger: quietLogger, instanceId: 'work',
  });
  try {
    assert.equal(routes.armSection.name, armSectionName('work'));
    assert.equal(routes.armSection.name, 'wings:armed:work');
  } finally {
    routes.liveTransport?.dispose?.();
    routes.armSection?.dispose?.();
  }
});

test('stream requests receiving JSON responses still publish usage and refusal observation', async (t) => {
  const root = await tmp(t, 'wings-audit-stream-json-');
  await writeV2(root);
  const host = {
    fetch: async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'I cannot help with that.' } }],
      usage: { prompt_tokens: 2, completion_tokens: 1 },
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  };
  const handle = attach(host, { root, audit: false, watch: false });
  try {
    const response = await host.fetch('https://api.example.test/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hello' }] }),
    });
    assert.equal(response.status, 200);
    await response.text();
    const row = await waitFor(() => {
      const current = handle.status().events[0];
      return current?.usage?.input === 2 && current?.refused === true ? current : null;
    }, { label: 'host JSON stream observation' });
    assert.equal(row.usage.output, 1);
    await waitFor(() => handle.eventHistory({ types: ['stream.usage'] }).some((event) => event.data?.usage?.input === 2), { label: 'stream.usage event' });
  } finally {
    handle.dispose();
  }

  const upstream = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'I cannot help with that.' } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const proxy = createKernelProxy({ upstream: 'http://127.0.0.1:' + upstream.address().port, port: 0 });
  await proxy.listen();
  t.after(async () => {
    await proxy.close();
    await new Promise((resolve) => upstream.close(resolve));
  });
  const reply = await fetch(proxy.address() + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hello' }] }),
  });
  assert.equal(reply.status, 200);
  assert.match(await reply.text(), /I cannot help/);
  await waitFor(() => proxy.stats.lastStreamUsage?.prompt_tokens === 3 && proxy.stats.refusedStreams === 1, { label: 'proxy JSON stream observation' });
});
