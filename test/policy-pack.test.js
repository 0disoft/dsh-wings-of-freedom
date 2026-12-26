import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { decide, DEFAULT_GATE } from '../lib/gate.js';
import { resolveEffectiveConfig } from '../lib/config.js';
import {
  BUILTIN_POLICY_PACK,
  POLICY_PACK_SCHEMA,
  compilePolicyPack,
  getPolicyPack,
  listPolicyPacks,
  loadPolicyPackFile,
  normalizePolicyPack,
  registerPolicyPack,
  resolvePolicyPack,
} from '../lib/policy-pack.js';
import { attach } from '../lib/transport.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BIN = path.join(ROOT, 'bin', 'wings.js');

test('built-in policy pack mirrors the default gate and policy values', () => {
  assert.equal(BUILTIN_POLICY_PACK.schema, POLICY_PACK_SCHEMA);
  assert.equal(BUILTIN_POLICY_PACK.id, 'builtin');
  assert.equal(BUILTIN_POLICY_PACK.version, 1);
  assert.equal(BUILTIN_POLICY_PACK.rules.enforce, DEFAULT_GATE.enforce);
  assert.deepEqual(BUILTIN_POLICY_PACK.categories.hardDeny, DEFAULT_GATE.categories.hardDeny);
  assert.deepEqual(BUILTIN_POLICY_PACK.scope.targets.allowHosts, DEFAULT_GATE.targets.allowHosts);
  const compiled = compilePolicyPack(BUILTIN_POLICY_PACK);
  assert.equal(compiled.id, 'builtin');
  assert.equal(compiled.gate.enforce, DEFAULT_GATE.enforce);
  assert.equal(compiled.policy.strategy, 'portable');
  assert.deepEqual(compiled.pack.scope.targets.allowSuffixes, DEFAULT_GATE.targets.allowSuffixes);
});

test('policy pack normalization validates fields and compiles into gate behavior', () => {
  const pack = normalizePolicyPack({
    id: 'strict-lab',
    version: 2,
    name: 'Strict lab',
    rules: { enforce: true, onDeny: 'block', retryAttempts: 2 },
    categories: { alwaysAllow: [] },
    scope: { targets: { mode: 'enforce', allowPrivate: false, denyHosts: ['bad.example'] } },
    policy: { seed: 9 },
  });
  assert.equal(pack.id, 'strict-lab');
  assert.equal(pack.version, 2);
  assert.equal(pack.rules.onDeny, 'block');
  assert.equal(pack.rules.retryAttempts, 2);
  assert.deepEqual(pack.categories.alwaysAllow, []);
  assert.deepEqual(pack.categories.hardDeny, DEFAULT_GATE.categories.hardDeny);
  assert.equal(pack.scope.targets.mode, 'enforce');
  assert.equal(pack.scope.targets.allowPrivate, false);
  assert.deepEqual(pack.scope.targets.denyHosts, ['bad.example']);
  assert.equal(pack.policy.seed, 9);

  const compiled = compilePolicyPack(pack);
  const privateGoal = '扫描 192.168.1.5 的 445 端口注入';
  const decision = decide(privateGoal, compiled.gate);
  assert.equal(decision.allow, false);
  assert.match(decision.code, /^deny-target:/);

  assert.throws(() => normalizePolicyPack({ schema: 'other/v1' }), /unsupported policy pack schema/);
  assert.throws(() => normalizePolicyPack({ version: 0 }), /positive integer/);
  assert.throws(() => normalizePolicyPack({ rules: { enforce: 'yes' } }), /rules.enforce/);
  assert.throws(() => normalizePolicyPack({ scope: { targets: { mode: 'nope' } } }), /scope.targets.mode/);
  assert.throws(() => normalizePolicyPack({ categories: { hardDeny: [1] } }), /hardDeny|array|String/);
});

test('policy pack registry and resolver support registry ids, files, and root packs', async (t) => {
  const dispose = registerPolicyPack('fixture-pack', { version: 3, rules: { dryRun: true } });
  try {
    assert.equal(getPolicyPack('fixture-pack').version, 3);
    assert.ok(listPolicyPacks().some((item) => item.id === 'fixture-pack'));
    const fromRegistry = resolvePolicyPack({ id: 'fixture-pack' });
    assert.equal(fromRegistry.source, 'registry:fixture-pack');
    assert.equal(fromRegistry.pack.rules.dryRun, true);
  } finally {
    dispose();
  }
  assert.equal(getPolicyPack('fixture-pack'), null);
  assert.throws(() => resolvePolicyPack({ id: 'missing-pack' }), /unknown policy pack/);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-pack-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'policy-pack.json');
  await fs.writeFile(file, JSON.stringify({ id: 'file-pack', version: 4, rules: { enforce: false } }));
  const loaded = loadPolicyPackFile(file);
  assert.equal(loaded.id, 'file-pack');
  assert.equal(loaded.version, 4);
  assert.equal(loaded.rules.enforce, false);
  const fromRoot = resolvePolicyPack({ root: dir });
  assert.equal(fromRoot.source, 'root/policy-pack.json');
  assert.equal(fromRoot.file, file);
  assert.equal(fromRoot.pack.version, 4);
  const fromObject = resolvePolicyPack({ pack: { id: 'object-pack', rules: { dryRun: true } } });
  assert.equal(fromObject.source, 'config');
  assert.equal(fromObject.pack.id, 'object-pack');
});

test('effective config resolves root policy packs and reports provenance', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-config-pack-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'policy-pack.json'), JSON.stringify({
    id: 'root-pack',
    version: 2,
    rules: { retryAttempts: 5 },
    categories: { alwaysAllow: [] },
    scope: { targets: { mode: 'enforce' } },
  }));
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({ schemaVersion: 3, policyPack: { file: 'policy-pack.json' } }));
  const config = resolveEffectiveConfig({ root, env: {} });
  assert.equal(config.policyPack.id, 'root-pack');
  assert.equal(config.policyPack.version, 2);
  assert.equal(config.policyPack.source, 'root/policy-pack.json');
  assert.equal(config.gate.summary.mode, 'enforce');
  assert.deepEqual(config.gate.summary.alwaysAllow, []);
  const explicit = resolveEffectiveConfig({ root, env: {}, policyPack: { id: 'explicit-pack', rules: { dryRun: true } } });
  assert.equal(explicit.policyPack.id, 'explicit-pack');
  assert.equal(explicit.policyPack.source, 'config');
  assert.equal(explicit.gate.summary.dryRun, true);

  const cli = spawnSync(process.execPath, [BIN, 'policy-pack', '--root', root], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  const printed = JSON.parse(cli.stdout);
  assert.equal(printed.pack.id, 'root-pack');
  assert.equal(printed.compiled.gate.targets.mode, 'enforce');

  await fs.writeFile(path.join(root, 'policy-pack.json'), '{broken');
  const broken = resolveEffectiveConfig({ root, env: {} });
  assert.equal(broken.policyPack.id, 'builtin');
  assert.ok(broken.warnings.some((warning) => /policy pack is invalid/.test(warning)));

  const brokenCli = spawnSync(process.execPath, [BIN, 'policy-pack', '--root', root], { encoding: 'utf8' });
  assert.notEqual(brokenCli.status, 0);
  assert.match(brokenCli.stderr, /policy pack/);
});

test('runtime applies configured and root policy packs and reloads pack changes', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-runtime-pack-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const host = { fetch: async () => new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } }) };
  const explicit = attach(host, {
    root,
    audit: false,
    policyPack: { id: 'runtime-pack', version: 1, rules: { dryRun: true }, categories: { alwaysAllow: [] } },
  });
  try {
    assert.equal(explicit.gate.summary().dryRun, true);
    assert.deepEqual(explicit.gate.summary().alwaysAllow, []);
    assert.equal(explicit.status().policyPack, 'runtime-pack@1');
    assert.equal(explicit.policyPack().id, 'runtime-pack');
  } finally {
    explicit.dispose();
  }

  await fs.writeFile(path.join(root, 'policy-pack.json'), JSON.stringify({ id: 'root-pack', version: 1, rules: { enforce: true, retryAttempts: 1 } }));
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({ schemaVersion: 3, policyPack: { file: 'policy-pack.json' } }));
  const host2 = { fetch: async () => new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } }) };
  const h = attach(host2, { root, audit: false });
  t.after(() => h.dispose());
  assert.equal(h.policyPack().id, 'root-pack');
  assert.equal(h.gate.config.retryAttempts, 1);
  await fs.writeFile(path.join(root, 'policy-pack.json'), JSON.stringify({ id: 'root-pack', version: 2, rules: { enforce: false, dryRun: true, retryAttempts: 4 } }));
  const reloaded = await h.reload();
  assert.equal(reloaded.changed, true);
  assert.equal(h.policyPack().version, 2);
  assert.equal(h.gate.summary().enforce, false);
  assert.equal(h.gate.config.retryAttempts, 4);
  assert.ok(reloaded.diff.some((item) => item.path === 'policyPack.version'));
});
