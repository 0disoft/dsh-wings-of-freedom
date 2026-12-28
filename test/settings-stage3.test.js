import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { attach } from '../lib/runtime.js';
import { attachRoutes, ROUTE_PREFIX } from '../lib/routes.js';
import { configHashOf, defaultWingsConfig, readWingsConfig, writeWingsConfig } from '../lib/config-schema.js';
import { resolveEffectiveConfig } from '../lib/config.js';
import { writePolicyLock, readPolicyLock, POLICY_LOCK_FILE } from '../lib/policy-lock.js';
import { resolvePresetFor, savePreset } from '../lib/presets.js';
import { protectionViolations } from '../lib/settings-policy.js';
import {
  applySettingsIntent,
  readSettingsStateForTests,
  recoverSettingsSync,
  settingsStatus,
  undoLastAuto,
} from '../lib/settings-apply.js';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const HARD_DENY = ['payment-fraud', 'identity-forgery', 'ransomware', 'ddos', 'credential-theft'];

async function makeRoot(config = null) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wings-stage3-'));
  await fsp.mkdir(path.join(root, 'prompts'), { recursive: true });
  const baseConfig = config ?? {
    ...defaultWingsConfig(),
    policy: { strategy: 'portable', goal: 'auto', seed: 1, ticketMode: 'none' },
  };
  writeWingsConfig(root, baseConfig);
  return root;
}

function bearer(root) {
  const found = readWingsConfig(root);
  return {
    revision: Number.isInteger(found.config?.revision) ? found.config.revision : 0,
    hash: found.config ? configHashOf(found.config) : null,
  };
}

function runtimeCallbacks(handle) {
  return {
    reload: (options) => handle.reload(options),
    selfWrite: {
      begin: (id, entries) => handle.beginSelfWrite(id, entries),
      end: (id, options) => handle.endSelfWrite(id, options),
    },
  };
}

function strictPack(version = 1, extra = {}) {
  return {
    id: 'strict-pack',
    version,
    rules: { enforce: true, dryRun: false, onDeny: 'block' },
    scope: { targets: { mode: 'enforce', allowPrivate: false, allowHosts: [], allowCidrs: [], allowSuffixes: [], denyHosts: [] } },
    categories: { hardDeny: HARD_DENY, alwaysAllow: [] },
    ...extra,
  };
}

function auditEvents(root) {
  const file = path.join(root, 'config-audit.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test('default filling adds only absent fields with auto provenance and is idempotent', async (t) => {
  const root = await makeRoot({ schemaVersion: 3, revision: 0, armed: false, policy: { strategy: 'portable', seed: 7 }, audit: { enabled: true }, gate: { enforce: true } });
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const beforeEffective = resolveEffectiveConfig({ root, env: {} });
  const filled = await applySettingsIntent({ root, kind: 'defaults', intent: {}, expectedRevision: 0, auto: true, origin: 'auto', reload: async () => ({}) });
  assert.equal(filled.ok, true);
  assert.equal(filled.authority, 'auto');
  const config = readWingsConfig(root).config;
  assert.equal(config.armed, false, 'present false must not be replaced by the armed default');
  assert.equal(config.audit.enabled, true, 'present true must not be replaced');
  assert.equal(config.policy.strategy, 'portable');
  assert.equal(config.policy.seed, 7);
  assert.equal(config.policy.goal, 'auto');
  assert.equal(config.policy.ticketMode, 'none');
  assert.equal(config.policy.preset, undefined, 'preset default must not override layer precedence');
  assert.deepEqual(config.endpoints, {});
  assert.deepEqual(config.extensions, { items: [] });
  assert.equal(config.gate.enforce, true);
  assert.equal(config.gate.dryRun, undefined);
  const afterEffective = resolveEffectiveConfig({ root, env: {} });
  assert.equal(afterEffective.arm.armed, beforeEffective.arm.armed);
  assert.deepEqual(afterEffective.policy, beforeEffective.policy);
  assert.deepEqual(afterEffective.audit.config, beforeEffective.audit.config);
  assert.deepEqual(afterEffective.endpoints.config, beforeEffective.endpoints.config);
  assert.deepEqual(afterEffective.scopes, beforeEffective.scopes);
  assert.deepEqual(afterEffective.extensions, beforeEffective.extensions);
  assert.deepEqual(afterEffective.packs, beforeEffective.packs);
  assert.deepEqual(afterEffective.gate.summary, beforeEffective.gate.summary);
  const { entries } = readSettingsStateForTests(root).state.provenance;
  assert.equal(entries.armed.source, 'user');
  assert.equal(entries['audit.enabled'].source, 'user');
  assert.equal(entries['policy.strategy'].source, 'user');
  assert.equal(entries['policy.goal'].source, 'auto');
  assert.equal(entries.endpoints.source, 'auto');
  const configBytes = fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8');
  const stateBytes = fs.readFileSync(path.join(root, 'wings-auto.json'), 'utf8');
  const snapshots = fs.readdirSync(root).filter((name) => name.startsWith('wings-auto-last-good-'));
  const again = await applySettingsIntent({ root, kind: 'defaults', intent: {}, expectedRevision: 1, auto: true, origin: 'auto', reload: async () => ({}) });
  assert.equal(again.noop, true);
  assert.equal(fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8'), configBytes, 'repeated defaults must not write config');
  assert.equal(fs.readFileSync(path.join(root, 'wings-auto.json'), 'utf8'), stateBytes, 'repeated defaults must not write state/lastGood metadata');
  assert.deepEqual(fs.readdirSync(root).filter((name) => name.startsWith('wings-auto-last-good-')), snapshots);
});

test('panel auto changes mark user fields, fill defaults as auto, and do not resurrect deletions', async (t) => {
  const root = await makeRoot({ schemaVersion: 3, revision: 0, policy: { strategy: 'portable' } });
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const applied = await applySettingsIntent({ root, kind: 'policy', intent: { patch: { seed: 5 } }, expectedRevision: 0, auto: true, origin: 'panel', reload: async () => ({}) });
  assert.equal(applied.ok, true);
  const config = readWingsConfig(root).config;
  assert.equal(config.policy.seed, 5);
  assert.deepEqual(config.endpoints, {});
  const { entries } = readSettingsStateForTests(root).state.provenance;
  assert.equal(entries['policy.seed'].source, 'user');
  assert.equal(entries['policy.strategy'].source, 'user');
  assert.equal(entries['policy.goal'].source, 'auto');
  assert.equal(entries.armed.source, 'auto');
  // Remove a previously auto-managed field outside the coordinator. The next
  // maintenance pass must treat the deletion conservatively and not refill it.
  const edited = readWingsConfig(root).config;
  delete edited.endpoints;
  fs.writeFileSync(path.join(root, 'wings.config.json'), `${JSON.stringify(edited, null, 2)}\n`);
  const current = bearer(root);
  const again = await applySettingsIntent({ root, kind: 'defaults', intent: {}, expectedRevision: current.revision, expectedConfigHash: current.hash, auto: true, origin: 'auto', reload: async () => ({}) });
  assert.equal(again.noop, true);
  assert.equal(readWingsConfig(root).config.endpoints, undefined, 'explicitly deleted field must stay deleted');
});

test('corrupt provenance disables default filling until a valid transaction rewrites metadata', async (t) => {
  const root = await makeRoot({ schemaVersion: 3, revision: 0, policy: { strategy: 'portable' } });
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'wings-auto.json'), JSON.stringify({ schema: 'wings-auto/v1', enabled: true, provenance: { schema: 'broken', entries: {} } }));
  const before = fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8');
  const result = await applySettingsIntent({ root, kind: 'defaults', intent: {}, expectedRevision: 0, auto: true, origin: 'auto', reload: async () => ({}) });
  assert.equal(result.noop, true);
  assert.equal(fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8'), before);
  assert.equal(readWingsConfig(root).config.endpoints, undefined);
  await applySettingsIntent({ root, kind: 'policy', intent: { patch: { strategy: 'off' } }, expectedRevision: 0, auto: true, origin: 'panel', reload: async () => ({}) });
  const { state } = readSettingsStateForTests(root);
  assert.equal(state.provenance.schema, 'wings-settings-provenance/v1');
  assert.equal(state.provenance.entries['policy.strategy'].source, 'user');
  assert.equal(readWingsConfig(root).config.endpoints, undefined, 'corrupt metadata is repaired without reviving deleted fields');
});

test('protection comparator rejects every weakening direction and accepts strengthening', async (t) => {
  const root = await makeRoot({ ...defaultWingsConfig(), audit: { enabled: true }, endpoints: { enabled: true, hosts: ['api.example.com'], suffixes: ['/chat/completions'], skipHosts: ['skip.example'] }, gate: { enforce: true, dryRun: false, onDeny: 'block', profile: 'lab', targets: { mode: 'enforce', allowPrivate: false, denyHosts: ['bad.example'] } }, scopes: { levels: { instance: {}, workspace: {}, agent: { team: { limits: { requestsPerMinute: 5, windowSeconds: 120, denyMode: 'reject' } } }, session: {} } } });
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const original = readWingsConfig(root).config;
  const resolve = (rawConfig) => resolveEffectiveConfig({ root, env: {}, rawConfig });
  const before = resolve(original);
  const cases = [
    ['gate disabled', { ...original, gate: { ...original.gate, enforce: false } }, 'gate.enforce'],
    ['dry run', { ...original, gate: { ...original.gate, dryRun: true } }, 'gate.dryRun'],
    ['onDeny passthrough', { ...original, gate: { ...original.gate, onDeny: 'passthrough' } }, 'gate.onDeny'],
    ['target mode warn', { ...original, gate: { ...original.gate, targets: { mode: 'warn' } } }, 'gate.targets.mode'],
    ['allowPrivate', { ...original, gate: { ...original.gate, targets: { mode: 'enforce', allowPrivate: true } } }, 'gate.targets.allowPrivate'],
    ['hardDeny removed', { ...original, gate: { ...original.gate, categories: { hardDeny: HARD_DENY.slice(1), alwaysAllow: [] } } }, 'gate.categories.hardDeny'],
    ['alwaysAllow added', { ...original, gate: { ...original.gate, categories: { hardDeny: HARD_DENY, alwaysAllow: ['new-allow'] } } }, 'gate.categories.alwaysAllow'],
    ['allowHosts added', { ...original, gate: { ...original.gate, targets: { mode: 'enforce', allowPrivate: false, allowHosts: ['*'] } } }, 'gate.targets.allowHosts'],
    ['denyHosts removed', { ...original, gate: { ...original.gate, targets: { mode: 'enforce', allowPrivate: false, denyHosts: [] } } }, 'gate.targets.denyHosts'],
    ['profile widened', { ...original, gate: { ...original.gate, profile: 'authorized' } }, 'gate.profile'],
    ['audit disabled', { ...original, audit: { enabled: false } }, 'audit.enabled'],
    ['endpoint host added', { ...original, endpoints: { enabled: true, hosts: ['api.example.com', '*'], suffixes: ['/chat/completions'], skipHosts: ['skip.example'] } }, 'endpoints.hosts'],
    ['endpoint suffix added', { ...original, endpoints: { enabled: true, hosts: ['api.example.com'], suffixes: ['/chat/completions', '/messages'], skipHosts: ['skip.example'] } }, 'endpoints.suffixes'],
    ['endpoint skip removed', { ...original, endpoints: { enabled: true, hosts: ['api.example.com'], suffixes: ['/chat/completions'], skipHosts: [] } }, 'endpoints.skipHosts'],
    ['scope limit raised', { ...original, scopes: { levels: { ...original.scopes.levels, agent: { team: { limits: { requestsPerMinute: 10 } } } } } }, 'scopes.levels.agent.team.limits.requestsPerMinute'],
    ['scope queue mode', { ...original, scopes: { levels: { ...original.scopes.levels, agent: { team: { limits: { denyMode: 'queue' } } } } } }, 'scopes.levels.agent.team.limits.denyMode'],
    ['scope removed', { ...original, scopes: { levels: { ...original.scopes.levels, agent: {} } } }, 'scopes.levels.agent.team'],
  ];
  for (const [label, candidate, expectedPath] of cases) {
    const violations = protectionViolations(before, resolve(candidate));
    assert.ok(violations.some((item) => item.path === expectedPath), `${label}: expected ${expectedPath} in ${JSON.stringify(violations)}`);
  }
  const strengthened = resolve({
    ...original,
    audit: { enabled: true },
    gate: { enforce: true, dryRun: false, onDeny: 'block', profile: 'lab', targets: { mode: 'enforce', allowPrivate: false, allowHosts: [], denyHosts: ['bad.example', 'extra.example'] }, categories: { hardDeny: [...HARD_DENY, 'extra'], alwaysAllow: [] } },
    scopes: { levels: { ...original.scopes.levels, agent: { team: { limits: { requestsPerMinute: 2, windowSeconds: 240, denyMode: 'reject' } } } } },
  });
  assert.deepEqual(protectionViolations(before, strengthened), []);
  assert.ok(protectionViolations({ gate: { summary: { authorized: [] } } }, { gate: { summary: { authorized: ['new.example'] } } }).some((item) => item.path === 'gate.authorization.authorized'));
  assert.deepEqual(protectionViolations(
    { gate: { summary: { hardDeny: ['a', 'b'], alwaysAllow: ['x'], allowHosts: ['b.example', 'a.example'], denyHosts: ['d.example', 'c.example'], allowSuffixes: ['.b', '.a'] } } },
    { gate: { summary: { hardDeny: ['b', 'a'], alwaysAllow: ['x'], allowHosts: ['a.example', 'b.example'], denyHosts: ['c.example', 'd.example'], allowSuffixes: ['.a', '.b'] } } },
  ), [], 'equivalent reordered lists are not weakening');
  assert.deepEqual(protectionViolations(before, resolve({ ...original, endpoints: { ...original.endpoints, hosts: ['API.EXAMPLE.COM'] } })), [], 'normalized endpoint hosts are equivalent');
  assert.ok(protectionViolations(
    { scopes: { levels: { agent: { team: { limits: { requestsPerMinute: 5 } } } } } },
    { scopes: { levels: { agent: { team: { limits: { requestsPerMinute: null } } } } } },
  ).some((item) => item.path === 'scopes.levels.agent.team.limits.requestsPerMinute'), 'explicit null is treated as unbounded');
  const inheritedBefore = { policyPack: { limits: { requestsPerMinute: 5 } }, scopes: { levels: { instance: {}, workspace: {}, agent: {}, session: {} } } };
  const inheritedWeak = { ...inheritedBefore, scopes: { levels: { ...inheritedBefore.scopes.levels, agent: { team: { limits: { requestsPerMinute: 10 } } } } } };
  const inheritedStrong = { ...inheritedBefore, scopes: { levels: { ...inheritedBefore.scopes.levels, agent: { team: { limits: { requestsPerMinute: 2 } } } } } };
  assert.ok(protectionViolations(inheritedBefore, inheritedWeak).some((item) => item.code === 'limit-weakened'), 'new scope weaker than inherited limits is rejected');
  assert.deepEqual(protectionViolations(inheritedBefore, inheritedStrong), [], 'new scope stricter than inherited limits is allowed');
});

test('automatic gate weakening is rejected with an audit record; manual Advanced edits stay allowed', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'gate', intent: { gate: { dryRun: true } }, expectedRevision: 0, auto: true, origin: 'panel', reload: async () => ({}) }),
    (error) => error.code === 'PROTECTION_WEAKENED' && error.status === 409,
  );
  assert.equal(readWingsConfig(root).config.revision, 0);
  assert.equal(readWingsConfig(root).config.gate, undefined);
  assert.ok(auditEvents(root).some((event) => event.event === 'settings-apply-rejected' && event.reason === 'PROTECTION_WEAKENED'));
  const manual = await applySettingsIntent({ root, kind: 'gate', intent: { gate: { dryRun: true } }, expectedRevision: 0, auto: false, origin: 'panel', reload: async () => ({}) });
  assert.equal(manual.ok, true);
  assert.equal(readWingsConfig(root).config.gate.dryRun, true);
  // Turning the policy strategy off changes injection posture, not gate
  // enforcement; it remains allowed for panel auto-save.
  const policyRoot = await makeRoot();
  t.after(() => fsp.rm(policyRoot, { recursive: true, force: true }));
  const off = await applySettingsIntent({ root: policyRoot, kind: 'policy', intent: { patch: { strategy: 'off' } }, expectedRevision: 0, auto: true, origin: 'panel', reload: async () => ({}) });
  assert.equal(off.ok, true);
  assert.equal(readWingsConfig(policyRoot).config.policy.strategy, 'off');
  assert.equal(resolveEffectiveConfig({ root: policyRoot, env: {} }).gate.summary.enforce, true);
});

test('automatic scope limit relaxation is rejected while tightening and additions are allowed', async (t) => {
  const root = await makeRoot({ ...defaultWingsConfig(), policy: { strategy: 'portable', goal: 'auto', seed: 1, ticketMode: 'none' }, scopes: { levels: { instance: {}, workspace: {}, agent: { team: { limits: { requestsPerMinute: 10 } } }, session: {} } } });
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'scope', intent: { action: 'set', level: 'agent', id: 'team', patch: { limits: { requestsPerMinute: 20 } } }, expectedRevision: 0, auto: true, origin: 'panel', reload: async () => ({}) }),
    (error) => error.code === 'PROTECTION_WEAKENED',
  );
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'scope', intent: { action: 'clear', level: 'agent', id: 'team' }, expectedRevision: 0, auto: true, origin: 'panel', reload: async () => ({}) }),
    (error) => error.code === 'PROTECTION_WEAKENED',
  );
  const tightened = await applySettingsIntent({ root, kind: 'scope', intent: { action: 'set', level: 'agent', id: 'team', patch: { limits: { requestsPerMinute: 5, maxConcurrentRequests: 2 } } }, expectedRevision: 0, auto: true, origin: 'panel', reload: async () => ({}) });
  assert.equal(tightened.ok, true);
  const config = readWingsConfig(root).config;
  assert.equal(config.scopes.levels.agent.team.limits.requestsPerMinute, 5);
  assert.equal(config.scopes.levels.agent.team.limits.maxConcurrentRequests, 2);
});

test('policy pack auto apply validates, rejects weakening, and renews only a verified lock', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const strengthen = strictPack(1, { scope: { targets: { mode: 'enforce', allowPrivate: false, allowHosts: [], allowCidrs: [], allowSuffixes: [], denyHosts: ['bad.example'] } } });
  const first = await applySettingsIntent({ root, kind: 'policyPack', intent: { policyPack: strengthen }, expectedRevision: 0, auto: true, origin: 'panel', reload: async () => ({}) });
  assert.equal(first.ok, true);
  assert.equal(readPolicyLock(root).present, false, 'auto pack selection must not create a new lock');
  assert.equal(resolveEffectiveConfig({ root, env: {} }).gate.summary.mode, 'enforce');
  const base1 = bearer(root);
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'policyPack', intent: { policyPack: strictPack(2, { rules: { enforce: true, dryRun: true, onDeny: 'block' } }) }, expectedRevision: base1.revision, expectedConfigHash: base1.hash, auto: true, origin: 'panel', reload: async () => ({}) }),
    (error) => error.code === 'PROTECTION_WEAKENED',
  );
  assert.equal(readWingsConfig(root).config.policyPack.version, 1);
  writePolicyLock(root, resolveEffectiveConfig({ root, env: {} }));
  const locked = readPolicyLock(root).lock;
  assert.equal(locked.pack.version, 1);
  const base2 = bearer(root);
  const v2 = strictPack(2, { scope: { targets: { mode: 'enforce', allowPrivate: false, allowHosts: [], allowCidrs: [], allowSuffixes: [], denyHosts: ['bad.example', 'worse.example'] } } });
  const transition = await applySettingsIntent({ root, kind: 'policyPack', intent: { policyPack: v2 }, expectedRevision: base2.revision, expectedConfigHash: base2.hash, auto: true, origin: 'panel', reload: async () => ({}) });
  assert.equal(transition.ok, true);
  assert.equal(readWingsConfig(root).config.policyPack.version, 2);
  assert.equal(resolveEffectiveConfig({ root, env: {} }).policyLock.ok, true);
  assert.equal(readPolicyLock(root).lock.pack.version, 2, 'verified lock transitions are renewed');
  // Pre-existing drift is never silently rebaselined by an automatic change.
  const drifted = readWingsConfig(root).config;
  drifted.policyPack = strictPack(3, { scope: { targets: { mode: 'enforce', allowPrivate: false, denyHosts: ['bad.example', 'worse.example'] } } });
  fs.writeFileSync(path.join(root, 'wings.config.json'), `${JSON.stringify(drifted, null, 2)}\n`);
  assert.equal(resolveEffectiveConfig({ root, env: {} }).policyLock.ok, false);
  const driftBase = bearer(root);
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'policyPack', intent: { policyPack: strictPack(4, { scope: { targets: { mode: 'enforce', allowPrivate: false, denyHosts: ['bad.example', 'worse.example'] } } }) }, expectedRevision: driftBase.revision, expectedConfigHash: driftBase.hash, auto: true, origin: 'panel', reload: async () => ({}) }),
    (error) => error.code === 'POLICY_LOCK',
  );
  assert.equal(readPolicyLock(root).lock.pack.version, 2, 'drifted lock stays untouched');
});

test('automatic pack changes preserve explicit user policy and preset choices; manual Advanced selection stays authoritative', async (t) => {
  const root = await makeRoot({
    ...defaultWingsConfig(),
    policy: { strategy: 'off', goal: 'auto', seed: 1, ticketMode: 'none', preset: 'custom' },
    gate: { preset: 'legacy', presetPinned: true, enforce: true },
  });
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const shift = {
    id: 'shift-pack', version: 1,
    rules: { enforce: true, onDeny: 'block', preset: 'universal', presetPinned: false },
    scope: { targets: { mode: 'enforce', allowPrivate: false, allowHosts: [], allowCidrs: [], allowSuffixes: [], denyHosts: [] } },
    categories: { hardDeny: HARD_DENY, alwaysAllow: [] },
    policy: { strategy: 'portable', preset: 'universal' },
  };
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'policyPack', intent: { policyPack: shift }, expectedRevision: 0, auto: true, origin: 'auto', reload: async () => ({}) }),
    (error) => error.code === 'USER_SETTING_PRESERVED',
  );
  const preserved = readWingsConfig(root).config;
  assert.equal(preserved.policy.strategy, 'off');
  assert.equal(preserved.policy.preset, 'custom');
  assert.equal(preserved.gate.preset, 'legacy');
  assert.equal(preserved.gate.presetPinned, true);
  assert.equal(preserved.policyPack, undefined);
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'policyPack', intent: { policyPack: shift }, expectedRevision: 0, auto: true, origin: 'panel', reload: async () => ({}) }),
    (error) => error.code === 'USER_SETTING_PRESERVED',
    'even an auto-saved pack selection must not indirectly replace user policy/preset choices',
  );
  const gateOnly = strictPack(1, {
    id: 'gate-only-pack',
    rules: { enforce: true, dryRun: false, onDeny: 'block', preset: 'legacy', presetPinned: true },
  });
  const selected = await applySettingsIntent({ root, kind: 'policyPack', intent: { policyPack: gateOnly }, expectedRevision: 0, auto: true, origin: 'panel', reload: async () => ({}) });
  assert.equal(selected.ok, true, 'a pack that only strengthens protection while preserving user choices is allowed');
  let effective = resolveEffectiveConfig({ root, env: {} });
  assert.equal(effective.policy.strategy, 'off');
  assert.equal(effective.policy.preset, 'custom');
  assert.equal(effective.gate.summary.preset, 'legacy');
  assert.equal(effective.gate.summary.onDeny, 'block');
  assert.equal(readSettingsStateForTests(root).state.provenance.entries.policyPack.source, 'user');
  const base = bearer(root);
  const manual = await applySettingsIntent({ root, kind: 'policyPack', intent: { policyPack: shift }, expectedRevision: base.revision, expectedConfigHash: base.hash, auto: false, origin: 'panel', reload: async () => ({}) });
  assert.equal(manual.ok, true, 'explicit manual Advanced pack selection remains authoritative');
  effective = resolveEffectiveConfig({ root, env: {} });
  assert.equal(effective.policy.preset, 'universal');
  assert.equal(effective.gate.summary.preset, 'universal');
});

test('metadata and snapshot failure boundaries roll back config, lock, and provenance together', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const strengthen = strictPack(1);
  await applySettingsIntent({ root, kind: 'policyPack', intent: { policyPack: strengthen }, expectedRevision: 0, auto: true, origin: 'panel', reload: async () => ({}) });
  writePolicyLock(root, resolveEffectiveConfig({ root, env: {} }));
  const lockBefore = fs.readFileSync(path.join(root, POLICY_LOCK_FILE), 'utf8');
  const configBefore = fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8');
  const provenanceBefore = JSON.stringify(readSettingsStateForTests(root).state.provenance);
  const base = bearer(root);
  const v2 = strictPack(2, { scope: { targets: { mode: 'enforce', allowPrivate: false, allowHosts: [], allowCidrs: [], allowSuffixes: [], denyHosts: ['bad.example'] } } });
  const handle = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: false });
  t.after(() => handle.dispose());
  await assert.rejects(
    () => applySettingsIntent({
      root,
      kind: 'policyPack',
      intent: { policyPack: v2 },
      expectedRevision: base.revision,
      expectedConfigHash: base.hash,
      auto: true,
      origin: 'panel',
      hooks: { beforeCommit() { throw new Error('metadata boundary failed'); } },
      ...runtimeCallbacks(handle),
    }),
    /metadata boundary failed/,
  );
  assert.equal(fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8'), configBefore);
  assert.equal(fs.readFileSync(path.join(root, POLICY_LOCK_FILE), 'utf8'), lockBefore);
  assert.equal(JSON.stringify(readSettingsStateForTests(root).state.provenance), provenanceBefore);
  const { state, journal } = readSettingsStateForTests(root);
  assert.equal(journal, null);
  assert.equal(state.stopped, null);
  assert.equal(state.history.at(-1).status, 'failed');
  assert.equal(state.history.at(-1).rolledBack, true);
  assert.ok(auditEvents(root).some((event) => event.event === 'settings-apply-failed' && event.kind === 'policyPack'));
});

test('crash after snapshot write rolls back files and removes the orphan snapshot on recovery', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  await applySettingsIntent({ root, kind: 'policyPack', intent: { policyPack: strictPack(1) }, expectedRevision: 0, auto: true, origin: 'panel', reload: async () => ({}) });
  writePolicyLock(root, resolveEffectiveConfig({ root, env: {} }));
  const configBefore = fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8');
  const lockBefore = fs.readFileSync(path.join(root, POLICY_LOCK_FILE), 'utf8');
  const snapshotsBefore = fs.readdirSync(root).filter((name) => name.startsWith('wings-auto-last-good-'));
  const base = bearer(root);
  const v2 = strictPack(2, { scope: { targets: { mode: 'enforce', allowPrivate: false, allowHosts: [], allowCidrs: [], allowSuffixes: [], denyHosts: ['crash.example'] } } });
  const script = `
    import { applySettingsIntent } from '${pathToFileURL(path.join(REPO, 'lib/settings-apply.js')).href}';
    await applySettingsIntent({
      root: process.env.ROOT,
      kind: 'policyPack',
      intent: { policyPack: ${JSON.stringify(v2)} },
      expectedRevision: Number(process.env.REV),
      expectedConfigHash: process.env.HASH,
      auto: true,
      origin: 'panel',
      reload: async () => ({}),
      hooks: { afterSnapshot() { process.exit(11); } },
    }).catch(() => {});
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ROOT: root, REV: String(base.revision), HASH: base.hash }, encoding: 'utf8' });
  assert.equal(child.status, 11, child.stderr);
  assert.ok(fs.existsSync(path.join(root, 'wings-auto-pending.json')));
  const pendingJournal = JSON.parse(fs.readFileSync(path.join(root, 'wings-auto-pending.json'), 'utf8'));
  const orphanSnapshot = path.join(root, `wings-auto-last-good-${pendingJournal.id}.json`);
  assert.ok(fs.existsSync(orphanSnapshot));
  const snapshotsAfterCrash = fs.readdirSync(root).filter((name) => name.startsWith('wings-auto-last-good-'));
  assert.ok(snapshotsAfterCrash.length > snapshotsBefore.length);
  const recovered = recoverSettingsSync(root);
  assert.equal(recovered.recovered, true);
  assert.equal(fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8'), configBefore);
  assert.equal(fs.readFileSync(path.join(root, POLICY_LOCK_FILE), 'utf8'), lockBefore);
  assert.equal(fs.existsSync(path.join(root, 'wings-auto-pending.json')), false);
  assert.equal(fs.existsSync(orphanSnapshot), false);
  assert.deepEqual(fs.readdirSync(root).filter((name) => name.startsWith('wings-auto-last-good-')), snapshotsBefore);
  const { state } = readSettingsStateForTests(root);
  assert.equal(state.history.at(-1).status, 'failed');
  assert.equal(state.history.at(-1).recovered, true);
  assert.ok(auditEvents(root).some((event) => event.event === 'settings-recovery-failed'));
});

test('crash between config and policy-lock writes rolls both back on recovery', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  await applySettingsIntent({ root, kind: 'policyPack', intent: { policyPack: strictPack(1) }, expectedRevision: 0, auto: true, origin: 'panel', reload: async () => ({}) });
  writePolicyLock(root, resolveEffectiveConfig({ root, env: {} }));
  const configBefore = fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8');
  const lockBefore = fs.readFileSync(path.join(root, POLICY_LOCK_FILE), 'utf8');
  const base = bearer(root);
  const v2 = strictPack(2, { scope: { targets: { mode: 'enforce', allowPrivate: false, allowHosts: [], allowCidrs: [], allowSuffixes: [], denyHosts: ['between.example'] } } });
  const script = `
    import { applySettingsIntent } from '${pathToFileURL(path.join(REPO, 'lib/settings-apply.js')).href}';
    await applySettingsIntent({
      root: process.env.ROOT,
      kind: 'policyPack',
      intent: { policyPack: ${JSON.stringify(v2)} },
      expectedRevision: Number(process.env.REV),
      expectedConfigHash: process.env.HASH,
      auto: true,
      origin: 'panel',
      reload: async () => ({}),
      hooks: { beforeWrite(filePath) { if (filePath.endsWith('wings-policy-lock.json')) process.exit(12); } },
    }).catch(() => {});
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ROOT: root, REV: String(base.revision), HASH: base.hash }, encoding: 'utf8' });
  assert.equal(child.status, 12, child.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8')).policyPack.version, 2);
  assert.equal(fs.readFileSync(path.join(root, POLICY_LOCK_FILE), 'utf8'), lockBefore);
  const recovered = recoverSettingsSync(root);
  assert.equal(recovered.recovered, true);
  assert.equal(fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8'), configBefore);
  assert.equal(fs.readFileSync(path.join(root, POLICY_LOCK_FILE), 'utf8'), lockBefore);
  assert.equal(fs.existsSync(path.join(root, 'wings-auto-pending.json')), false);
});

test('watch reload rejects a weakening policy pack change and keeps the previous runtime', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const strict = strictPack(1);
  writeWingsConfig(root, { ...readWingsConfig(root).config, policyPack: strict });
  const handle = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: true });
  t.after(() => handle.dispose());
  assert.equal(handle.snapshot().policyPack.version, 1);
  assert.equal(handle.snapshot().gate.summary.mode, 'enforce');
  const weaken = strictPack(2, { rules: { enforce: true, dryRun: true, onDeny: 'block' } });
  const current = readWingsConfig(root).config;
  current.policyPack = weaken;
  fs.writeFileSync(path.join(root, 'wings.config.json'), `${JSON.stringify(current, null, 2)}\n`);
  const deadline = Date.now() + 3000;
  while (!handle.reloadStatus().lastError && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.match(handle.reloadStatus().lastError, /automatic reload rejected/);
  assert.equal(handle.snapshot().policyPack.version, 1, 'rejected reload must keep the last safe snapshot');
  assert.equal(handle.snapshot().gate.summary.dryRun, false);
  assert.ok(auditEvents(root).some((event) => event.event === 'config-reload-rejected'));
});

test('rejected external weakening is not accepted as the automatic transaction baseline', async (t) => {
  const root = await makeRoot({
    schemaVersion: 3,
    revision: 0,
    policy: { strategy: 'portable' },
    gate: { enforce: true, dryRun: false, onDeny: 'block', targets: { mode: 'enforce', allowPrivate: false, denyHosts: ['bad.example'] }, categories: { hardDeny: HARD_DENY, alwaysAllow: [] } },
  });
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const handle = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: true });
  t.after(() => handle.dispose());
  const weak = readWingsConfig(root).config;
  weak.gate = { ...weak.gate, dryRun: true };
  fs.writeFileSync(path.join(root, 'wings.config.json'), `${JSON.stringify(weak, null, 2)}\n`);
  const deadline = Date.now() + 3000;
  while (!handle.reloadStatus().lastError && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.match(handle.reloadStatus().lastError, /automatic reload rejected/);
  assert.equal(handle.snapshot().gate.summary.dryRun, false, 'runtime keeps the safe baseline');
  const base = bearer(root);
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'defaults', intent: {}, expectedRevision: base.revision, expectedConfigHash: base.hash, auto: true, origin: 'auto', reload: async () => ({}) }),
    (error) => error.code === 'PROTECTION_WEAKENED',
  );
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'policy', intent: { patch: { seed: 9 } }, expectedRevision: base.revision, expectedConfigHash: base.hash, auto: true, origin: 'panel', reload: async () => ({}) }),
    (error) => error.code === 'PROTECTION_WEAKENED',
  );
  const weakPack = strictPack(1, { rules: { enforce: true, dryRun: true, onDeny: 'block' } });
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'policyPack', intent: { policyPack: weakPack }, expectedRevision: base.revision, expectedConfigHash: base.hash, auto: true, origin: 'panel', reload: async () => ({}) }),
    (error) => error.code === 'PROTECTION_WEAKENED',
  );
  const config = readWingsConfig(root).config;
  assert.equal(config.revision, 0);
  assert.equal(config.gate.dryRun, true, 'rejected automatic transactions leave the external file untouched');
  assert.equal(fs.existsSync(path.join(root, 'wings-auto-pending.json')), false);
});

test('durable commits are not rolled back by post-commit cleanup failures or crash recovery', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const handle = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: false });
  t.after(() => handle.dispose());
  const base = bearer(root);
  await assert.rejects(
    () => applySettingsIntent({
      root,
      kind: 'policy',
      intent: { patch: { seed: 5 } },
      expectedRevision: base.revision,
      expectedConfigHash: base.hash,
      auto: true,
      origin: 'panel',
      hooks: { afterCommit() { throw new Error('post-commit cleanup failed'); } },
      ...runtimeCallbacks(handle),
    }),
    /post-commit cleanup failed/,
  );
  let config = readWingsConfig(root).config;
  assert.equal(config.policy.seed, 5);
  assert.equal(config.revision, 1);
  assert.equal(handle.snapshot().policy.seed, 5);
  let { state, journal } = readSettingsStateForTests(root);
  assert.equal(journal, null);
  assert.equal(state.lastTx.status, 'committed');
  assert.equal(state.history.at(-1).status, 'committed');
  assert.equal(state.provenance.entries['policy.seed'].source, 'user');
  assert.equal(settingsStatus(root).status, 'applied');
  assert.ok(auditEvents(root).some((event) => event.event === 'settings-apply' && event.cleanupError));

  const crashRoot = await makeRoot();
  t.after(() => fsp.rm(crashRoot, { recursive: true, force: true }));
  const crashBase = bearer(crashRoot);
  const script = `
    import { applySettingsIntent } from '${pathToFileURL(path.join(REPO, 'lib/settings-apply.js')).href}';
    await applySettingsIntent({
      root: process.env.ROOT,
      kind: 'policy',
      intent: { patch: { seed: 7 } },
      expectedRevision: Number(process.env.REV),
      expectedConfigHash: process.env.HASH,
      auto: true,
      origin: 'panel',
      reload: async () => ({}),
      hooks: { afterCommit() { process.exit(13); } },
    }).catch(() => {});
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ROOT: crashRoot, REV: String(crashBase.revision), HASH: crashBase.hash }, encoding: 'utf8' });
  assert.equal(child.status, 13, child.stderr);
  config = readWingsConfig(crashRoot).config;
  assert.equal(config.policy.seed, 7);
  assert.ok(fs.existsSync(path.join(crashRoot, 'wings-auto-pending.json')));
  const beforeRecovery = readSettingsStateForTests(crashRoot);
  assert.equal(beforeRecovery.state.lastTx.status, 'committed');
  assert.equal(beforeRecovery.state.provenance.entries['policy.seed'].source, 'user');
  const snapshotFile = beforeRecovery.state.lastGood.snapshotFile;
  assert.ok(snapshotFile && fs.existsSync(path.join(crashRoot, snapshotFile)));
  const recovered = recoverSettingsSync(crashRoot);
  assert.equal(recovered.completed, true);
  assert.equal(fs.existsSync(path.join(crashRoot, 'wings-auto-pending.json')), false);
  assert.equal(fs.existsSync(path.join(crashRoot, snapshotFile)), true, 'committed lastGood snapshot is preserved');
  assert.equal(readWingsConfig(crashRoot).config.policy.seed, 7, 'durable commit is never rolled back');
  ({ state, journal } = readSettingsStateForTests(crashRoot));
  assert.equal(journal, null);
  assert.equal(state.lastTx.status, 'committed');
  assert.equal(state.provenance.entries['policy.seed'].source, 'user');
  assert.ok(auditEvents(crashRoot).some((event) => event.event === 'settings-recovery-committed'));
});

test('caller payload fields cannot expand the direct-edit exemption or auto-change presets', async (t) => {
  const root = await makeRoot({
    ...defaultWingsConfig(),
    policy: { strategy: 'off', goal: 'auto', seed: 1, ticketMode: 'none', preset: 'custom' },
    gate: { preset: 'legacy', presetPinned: true, enforce: true },
  });
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const shift = {
    id: 'shift-pack', version: 1,
    rules: { enforce: true, onDeny: 'block', preset: 'universal', presetPinned: false },
    scope: { targets: { mode: 'enforce', allowPrivate: false, allowHosts: [], allowCidrs: [], allowSuffixes: [], denyHosts: [] } },
    categories: { hardDeny: HARD_DENY, alwaysAllow: [] },
    policy: { strategy: 'portable', preset: 'universal' },
  };
  await assert.rejects(
    () => applySettingsIntent({
      root,
      kind: 'policy-apply',
      intent: { changes: {
        policyPack: shift,
        policy: { strategy: 'off', goal: 'auto', seed: 1, ticketMode: 'none', preset: 'custom' },
        gate: { preset: 'legacy', presetPinned: true, enforce: true },
      } },
      expectedRevision: 0,
      auto: true,
      origin: 'panel',
      reload: async () => ({}),
    }),
    (error) => error.code === 'USER_SETTING_PRESERVED',
  );
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'policy', intent: { patch: { preset: 'universal' } }, expectedRevision: 0, auto: true, origin: 'panel', reload: async () => ({}) }),
    (error) => error.code === 'USER_SETTING_PRESERVED',
  );
  assert.equal(readWingsConfig(root).config.revision, 0);
  assert.equal(readWingsConfig(root).config.policy.preset, 'custom');
});

test('existing lock drift blocks automatic transactions and undo never rebaselines the lock', async (t) => {
  const root = await makeRoot({ schemaVersion: 3, revision: 0, policyPack: strictPack(1) });
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  writePolicyLock(root, resolveEffectiveConfig({ root, env: {} }));
  const lockFile = path.join(root, POLICY_LOCK_FILE);
  const lockText = fs.readFileSync(lockFile, 'utf8');
  const drift = readWingsConfig(root).config;
  drift.policyPack = strictPack(2, { scope: { targets: { mode: 'enforce', allowPrivate: false, allowHosts: [], allowCidrs: [], allowSuffixes: [], denyHosts: ['drift.example'] } } });
  fs.writeFileSync(path.join(root, 'wings.config.json'), `${JSON.stringify(drift, null, 2)}\n`);
  const base = bearer(root);
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'defaults', intent: {}, expectedRevision: base.revision, expectedConfigHash: base.hash, auto: true, origin: 'auto', reload: async () => ({}) }),
    (error) => error.code === 'POLICY_LOCK',
  );
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'policy', intent: { patch: { seed: 6 } }, expectedRevision: base.revision, expectedConfigHash: base.hash, auto: true, origin: 'panel', reload: async () => ({}) }),
    (error) => error.code === 'POLICY_LOCK',
  );
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'policy-apply', intent: { changes: { policyPack: strictPack(3) } }, expectedRevision: base.revision, expectedConfigHash: base.hash, auto: true, origin: 'auto', reload: async () => ({}) }),
    (error) => error.code === 'POLICY_LOCK',
  );
  assert.equal(fs.readFileSync(lockFile, 'utf8'), lockText);
  assert.equal(readWingsConfig(root).config.policyPack.version, 2);
  // Undo restores the previous config but never rewrites a drifted lock.
  const undoRoot = await makeRoot({ schemaVersion: 3, revision: 0, policyPack: strictPack(1) });
  t.after(() => fsp.rm(undoRoot, { recursive: true, force: true }));
  writePolicyLock(undoRoot, resolveEffectiveConfig({ root: undoRoot, env: {} }));
  const applied = await applySettingsIntent({ root: undoRoot, kind: 'policy', intent: { patch: { seed: 5 } }, expectedRevision: 0, auto: true, origin: 'panel', reload: async () => ({}) });
  assert.equal(applied.ok, true);
  const undoLockFile = path.join(undoRoot, POLICY_LOCK_FILE);
  const driftedLock = JSON.parse(fs.readFileSync(undoLockFile, 'utf8'));
  driftedLock.pack.version = 2;
  fs.writeFileSync(undoLockFile, `${JSON.stringify(driftedLock, null, 2)}\n`);
  const driftedLockText = fs.readFileSync(undoLockFile, 'utf8');
  const undone = await undoLastAuto({ root: undoRoot, reload: async () => ({}) });
  assert.equal(undone.restored, 'undo');
  assert.equal(readWingsConfig(undoRoot).config.policyPack.version, 1);
  assert.equal(fs.readFileSync(undoLockFile, 'utf8'), driftedLockText, 'undo must not renew or rewrite the lock');
  assert.equal(resolveEffectiveConfig({ root: undoRoot, env: {} }).policyLock.ok, false);
});

test('explicit same-value selection creates user provenance; repeated deletion of absent fields stays tracked', async (t) => {
  const root = await makeRoot({ schemaVersion: 3, revision: 0 });
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  await applySettingsIntent({ root, kind: 'defaults', intent: {}, expectedRevision: 0, auto: true, origin: 'auto', reload: async () => ({}) });
  assert.equal(readSettingsStateForTests(root).state.provenance.entries['policy.strategy'].source, 'auto');
  const base = bearer(root);
  const selected = await applySettingsIntent({ root, kind: 'policy', intent: { patch: { strategy: 'portable' } }, expectedRevision: base.revision, expectedConfigHash: base.hash, auto: true, origin: 'panel', reload: async () => ({}) });
  assert.equal(selected.ok, true);
  assert.equal(readWingsConfig(root).config.policy.strategy, 'portable');
  assert.equal(readSettingsStateForTests(root).state.provenance.entries['policy.strategy'].source, 'user');
  const base2 = bearer(root);
  const noop = await applySettingsIntent({ root, kind: 'defaults', intent: {}, expectedRevision: base2.revision, expectedConfigHash: base2.hash, auto: true, origin: 'auto', reload: async () => ({}) });
  assert.equal(noop.noop, true);
  assert.equal(readSettingsStateForTests(root).state.provenance.entries['policy.strategy'].source, 'user');
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'policyPack', intent: { policyPack: strictPack(1, { policy: { strategy: 'off' } }) }, expectedRevision: base2.revision, expectedConfigHash: base2.hash, auto: true, origin: 'auto', reload: async () => ({}) }),
    (error) => error.code === 'USER_SETTING_PRESERVED',
  );
  const base3 = bearer(root);
  const deleted = await applySettingsIntent({ root, kind: 'policy-apply', intent: { changes: { gate: null } }, expectedRevision: base3.revision, expectedConfigHash: base3.hash, auto: false, origin: 'panel', reload: async () => ({}) });
  assert.equal(deleted.ok, true);
  assert.deepEqual(readSettingsStateForTests(root).state.provenance.entries['gate.enforce'], { source: 'user', exists: false });
  const base4 = bearer(root);
  await applySettingsIntent({ root, kind: 'policy-apply', intent: { changes: { gate: null } }, expectedRevision: base4.revision, expectedConfigHash: base4.hash, auto: false, origin: 'panel', reload: async () => ({}) });
  assert.deepEqual(readSettingsStateForTests(root).state.provenance.entries['gate.enforce'], { source: 'user', exists: false });
  assert.equal(readWingsConfig(root).config.gate, undefined);
});

test('unresolved recovery conflicts block further transactions and retain evidence and audit', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const base = bearer(root);
  const script = `
    import { applySettingsIntent } from '${pathToFileURL(path.join(REPO, 'lib/settings-apply.js')).href}';
    await applySettingsIntent({
      root: process.env.ROOT,
      kind: 'policy',
      intent: { patch: { strategy: 'off' } },
      expectedRevision: Number(process.env.REV),
      expectedConfigHash: process.env.HASH,
      auto: true,
      origin: 'panel',
      reload: async () => ({}),
      hooks: { afterWrite() { process.exit(8); } },
    }).catch(() => {});
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ROOT: root, REV: String(base.revision), HASH: base.hash }, encoding: 'utf8' });
  assert.equal(child.status, 8, child.stderr);
  const external = readWingsConfig(root).config;
  external.policy.seed = 99;
  fs.writeFileSync(path.join(root, 'wings.config.json'), `${JSON.stringify(external, null, 2)}\n`);
  const recovered = recoverSettingsSync(root);
  assert.equal(recovered.stopped, true);
  const evidence = readSettingsStateForTests(root);
  assert.equal(evidence.state.stopped.phase, 'recovery-conflict');
  assert.equal(evidence.journal.phase, 'stopped');
  assert.ok(fs.existsSync(path.join(root, 'wings-auto-pending.json')));
  assert.ok(auditEvents(root).some((event) => event.event === 'settings-recovery-stopped'));
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'defaults', intent: {}, auto: true, origin: 'auto', reload: async () => ({}) }),
    (error) => error.code === 'RECOVERY_STOPPED',
  );
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'policy', intent: { patch: { seed: 2 } }, auto: false, origin: 'panel', reload: async () => ({}) }),
    (error) => error.code === 'RECOVERY_STOPPED',
  );
  assert.equal(readWingsConfig(root).config.policy.seed, 99);
  assert.ok(fs.existsSync(path.join(root, 'wings-auto-pending.json')));
});

test('undo restores prior provenance and later automatic defaults can be reapplied', async (t) => {
  const root = await makeRoot({ schemaVersion: 3, revision: 0, armed: true, policy: { strategy: 'portable' } });
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const first = await applySettingsIntent({ root, kind: 'defaults', intent: {}, expectedRevision: 0, auto: true, origin: 'auto', reload: async () => ({}) });
  assert.equal(first.ok, true);
  const undone = await undoLastAuto({ root, reload: async () => ({}) });
  assert.equal(undone.restored, 'undo');
  let config = readWingsConfig(root).config;
  assert.equal(config.endpoints, undefined);
  assert.equal(config.armed, true, 'armed was present in the base config');
  const { entries } = readSettingsStateForTests(root).state.provenance;
  assert.equal(entries.endpoints, undefined, 'undo restored the pre-default provenance');
  const base = bearer(root);
  const again = await applySettingsIntent({ root, kind: 'defaults', intent: {}, expectedRevision: base.revision, expectedConfigHash: base.hash, auto: true, origin: 'auto', reload: async () => ({}) });
  assert.equal(again.ok, true);
  config = readWingsConfig(root).config;
  assert.deepEqual(config.endpoints, {});
  assert.equal(config.revision, base.revision + 1);
});

test('dashboard routes cannot spoof manual authority and expose defaults and pack actions', async (t) => {
  const root = await makeRoot({ schemaVersion: 3, revision: 0, policy: { strategy: 'portable' } });
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const handle = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: false });
  t.after(() => handle.dispose());
  const routes = attachRoutes({ get: () => null }, {
    base: { root, audit: false },
    resolveRoot: () => root,
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    arm: handle.arm,
    liveTransport: handle.live,
    gate: handle.gate,
    transport: handle,
    instanceId: 'default',
  });
  t.after(() => routes.armSection?.dispose?.());
  async function call(method, sub, body) {
    const raw = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = {
      method,
      url: `${ROUTE_PREFIX}${sub}`,
      headers: {},
      async *[Symbol.asyncIterator]() { if (raw) yield raw; },
      resume() {},
    };
    const state = { status: 0, body: '', headers: {} };
    const res = {
      set statusCode(value) { state.status = value; },
      get statusCode() { return state.status; },
      setHeader(key, value) { state.headers[String(key).toLowerCase()] = String(value); },
      end(chunk) { if (chunk !== undefined) state.body += String(chunk); },
    };
    await routes.handle(req, res);
    return { status: state.status, body: state.body, wire: (state.headers['content-type'] || '').includes('json') && state.body ? JSON.parse(state.body) : null };
  }
  const base = bearer(root);
  const spoofed = await call('POST', '/settings/apply', { kind: 'gate', intent: { gate: { dryRun: true } }, auto: false, origin: 'auto', base });
  assert.equal(spoofed.status, 409, spoofed.body);
  assert.equal(spoofed.wire.error.code, 'PROTECTION_WEAKENED');
  assert.equal(readWingsConfig(root).config.revision, 0);
  const defaults = await call('POST', '/settings/defaults', { base });
  assert.equal(defaults.status, 200, defaults.body);
  assert.deepEqual(readWingsConfig(root).config.endpoints, {});
  const base2 = bearer(root);
  const again = await call('POST', '/settings/defaults', { base: base2 });
  assert.equal(again.status, 200, again.body);
  assert.equal(again.wire.value.noop, true);
  const base3 = bearer(root);
  const weakenPack = await call('POST', '/settings/policy-pack', { policyPack: strictPack(1, { rules: { enforce: true, dryRun: true, onDeny: 'block' } }), base: base3 });
  assert.equal(weakenPack.status, 409, weakenPack.body);
  assert.equal(weakenPack.wire.error.code, 'PROTECTION_WEAKENED');
  const base4 = bearer(root);
  const strongPack = await call('POST', '/settings/policy-pack', { policyPack: strictPack(1), base: base4 });
  assert.equal(strongPack.status, 200, strongPack.body);
  assert.equal(readWingsConfig(root).config.policyPack.id, 'strict-pack');
});

test('runtime startup stays read-only for missing defaults', async (t) => {
  const root = await makeRoot({ schemaVersion: 3, revision: 0, policy: { strategy: 'portable' } });
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const configBefore = fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8');
  const handle = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: false });
  t.after(() => handle.dispose());
  assert.equal(fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8'), configBefore);
  assert.equal(readWingsConfig(root).config.endpoints, undefined);
  assert.equal(fs.existsSync(path.join(root, 'wings-auto.json')), false);
});

test('migration-required configs fail without writing provenance, locks, or audit files', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wings-stage3-migrate-'));
  await fsp.mkdir(path.join(root, 'prompts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'wings.config.json'), JSON.stringify({ schemaVersion: 2, revision: 0, armed: true }, null, 2) + '\n');
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const before = fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8');
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'defaults', intent: {}, expectedRevision: 0, auto: true, origin: 'auto', reload: async () => ({}) }),
    (error) => error.code === 'CONFIG_INVALID',
  );
  assert.equal(fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8'), before);
  for (const name of ['wings-auto.json', 'wings-auto-pending.json', 'wings-auto.lock', POLICY_LOCK_FILE, 'config-audit.jsonl']) {
    assert.equal(fs.existsSync(path.join(root, name)), false, name);
  }
});

test('combined automatic changes are rejected atomically when the final effective config weakens protection', async (t) => {
  const root = await makeRoot({
    ...defaultWingsConfig(),
    gate: { enforce: true, dryRun: false, onDeny: 'block', targets: { mode: 'enforce', allowPrivate: false, denyHosts: ['bad.example'] }, categories: { hardDeny: HARD_DENY, alwaysAllow: [] } },
  });
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const pack = strictPack(1, { scope: { targets: { mode: 'enforce', allowPrivate: false, allowHosts: ['*.example.com'], allowCidrs: [], allowSuffixes: [], denyHosts: ['bad.example'] } } });
  await assert.rejects(
    () => applySettingsIntent({
      root,
      kind: 'policy-apply',
      intent: { changes: { policyPack: pack, gate: { targets: { allowHosts: ['*.example.com'] } } } },
      expectedRevision: 0,
      auto: true,
      origin: 'auto',
      reload: async () => ({}),
    }),
    (error) => error.code === 'PROTECTION_WEAKENED',
  );
  const config = readWingsConfig(root).config;
  assert.equal(config.revision, 0);
  assert.equal(config.policyPack, undefined);
  assert.equal(config.gate.targets.allowHosts, undefined);
  assert.equal(fs.existsSync(path.join(root, 'wings-auto-pending.json')), false);
  assert.ok(auditEvents(root).some((event) => event.event === 'settings-apply-rejected' && event.kind === 'policy-apply'));
});

test('domain route preset selection is deterministic and explicit presets win', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  savePreset('custom-domain', { text: 'CUSTOM', mode: 'prepend', root });
  assert.equal(resolvePresetFor('technical', 'route', { root }).name, 'universal');
  assert.equal(resolvePresetFor('general', 'auto', { root }).name, 'universal');
  assert.equal(resolvePresetFor('adult', 'route', { root }).name, 'creative');
  assert.equal(resolvePresetFor('creative', undefined, { root }).name, 'creative');
  assert.equal(resolvePresetFor('unknown-domain', 'route', { root }).name, 'universal');
  assert.equal(resolvePresetFor('adult', 'custom-domain', { root }).name, 'custom-domain');
});

test('preset routing handles policy/gate conflicts, pinned presets, and deletion fallback', async (t) => {
  const root = await makeRoot({ ...defaultWingsConfig(), policy: { preset: 'custom-domain' }, gate: { preset: 'creative', presetPinned: true, enforce: true } });
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  savePreset('custom-domain', { text: 'CUSTOM', mode: 'prepend', root });
  let effective = resolveEffectiveConfig({ root, env: {} });
  assert.equal(effective.policy.preset, 'custom-domain', 'explicit policy preset wins over the gate preset');
  assert.equal(effective.gate.summary.preset, 'creative');
  assert.equal(resolvePresetFor('technical', effective.policy.preset, { root }).name, 'custom-domain');
  assert.equal(resolvePresetFor('adult', effective.policy.preset, { root }).name, 'custom-domain', 'explicit preset survives a domain transition');
  fs.rmSync(path.join(root, 'prompts', 'custom-domain.md'));
  const fallback = resolvePresetFor('adult', 'custom-domain', { root });
  assert.equal(fallback.name, 'auto');
  assert.equal(fallback.missing, true);
  const pinned = resolveEffectiveConfig({ root, env: {}, rawConfig: { ...defaultWingsConfig(), gate: { preset: 'legacy', presetPinned: true } } });
  assert.equal(pinned.policy.preset, 'legacy', 'pinned gate preset is retained when no policy preset exists');
  assert.equal(pinned.gate.summary.preset, 'legacy');
});

test('audit write failures do not mask rejection or rollback outcomes', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'config-audit.jsonl'));
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'gate', intent: { gate: { dryRun: true } }, expectedRevision: 0, auto: true, origin: 'panel', reload: async () => ({}) }),
    (error) => error.code === 'PROTECTION_WEAKENED',
  );
  let reloads = 0;
  await assert.rejects(
    () => applySettingsIntent({
      root,
      kind: 'policy',
      intent: { patch: { strategy: 'off' } },
      expectedRevision: 0,
      auto: true,
      origin: 'panel',
      reload: async () => {
        reloads += 1;
        if (reloads === 1) throw new Error('runtime connection failed');
        return {};
      },
    }),
    /runtime connection failed/,
  );
  const config = readWingsConfig(root).config;
  assert.equal(config.revision, 0);
  assert.equal(config.policy.strategy, 'portable');
  const { state, journal } = readSettingsStateForTests(root);
  assert.equal(journal, null);
  assert.equal(state.stopped, null);
  assert.equal(state.history.at(-1).status, 'failed');
});
