import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { attach } from '../lib/runtime.js';
import { attachRoutes, ROUTE_PREFIX } from '../lib/routes.js';
import { configHashOf, defaultWingsConfig, readWingsConfig, writeWingsConfig } from '../lib/config-schema.js';
import { resolveEffectiveConfig } from '../lib/config.js';
import { POLICY_LOCK_FILE, writePolicyLock } from '../lib/policy-lock.js';
import { normalizeLimits } from '../lib/limits.js';
import { applyStrengtheningProposals, buildInsights, deriveAlerts, deriveLimitProposals } from '../lib/insights.js';
import { readSettingsStateForTests, setAutoEnabled } from '../lib/settings-apply.js';

const HARD_DENY = ['payment-fraud', 'identity-forgery', 'ransomware', 'ddos', 'credential-theft'];

function strictPack(version = 1) {
  return {
    id: 'strict-pack',
    version,
    rules: { enforce: true, dryRun: false, onDeny: 'block' },
    scope: { targets: { mode: 'enforce', allowPrivate: false, allowHosts: [], allowCidrs: [], allowSuffixes: [], denyHosts: [] } },
    categories: { hardDeny: HARD_DENY, alwaysAllow: [] },
  };
}

async function makeRoot(extra = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wings-insights-'));
  await fsp.mkdir(path.join(root, 'prompts'), { recursive: true });
  const config = {
    ...defaultWingsConfig(),
    ...extra,
    policy: { strategy: 'portable', goal: 'auto', seed: 1, ticketMode: 'none' },
    scopes: { levels: { instance: {}, workspace: {}, agent: { team: { limits: { requestsPerMinute: 10 } } }, session: {} } },
  };
  writeWingsConfig(root, config);
  return root;
}

function bearer(root) {
  const found = readWingsConfig(root);
  return {
    revision: Number.isInteger(found.config?.revision) ? found.config.revision : 0,
    hash: found.config ? configHashOf(found.config) : null,
  };
}

function fakeLimits(root, { remaining = 8, activeRequests = 1, runs = 1, recent = [] } = {}) {
  return () => {
    const entry = readWingsConfig(root).config.scopes?.levels?.agent?.team;
    const limits = normalizeLimits(entry?.limits ?? {}, { fillDefaults: true });
    const usage = { requests: { limit: limits.requestsPerMinute, remaining, windowSeconds: 60 } };
    if (Number.isFinite(limits.maxConcurrentRequests)) usage.concurrent = { limit: limits.maxConcurrentRequests, active: 1 };
    if (Number.isFinite(limits.maxConcurrentRuns)) usage.runs = { limit: limits.maxConcurrentRuns, active: 1 };
    return {
      instance: 'default', memory: true, durable: false, state: null,
      resolved: { context: {}, limits: null, scopes: [] },
      configured: [{ level: 'agent', id: 'team', auditId: 'agent-team', pattern: false, limits, usage }],
      tracked: [{ key: 'agent-team', activeRequests, runs }],
      recent,
    };
  };
}

test('limit proposals separate protection-strengthening additions from relaxations', () => {
  const limits = {
    configured: [{
      level: 'agent', id: 'team', auditId: 'agent-team', pattern: false,
      limits: { requestsPerMinute: 10, maxConcurrentRequests: null, maxConcurrentRuns: null, windowSeconds: 60, denyMode: 'reject' },
      usage: { requests: { limit: 10, remaining: 2, windowSeconds: 60 } },
    }],
    tracked: [{ key: 'agent-team', activeRequests: 2, runs: 1, window: { calls: 3, bytes: 100, costUsd: 0.5, windowSeconds: 60 } }],
    recent: [],
  };
  const proposals = deriveLimitProposals(limits, null);
  const tighten = proposals.filter((item) => item.action === 'tighten');
  assert.deepEqual(tighten.map((item) => item.field).sort(), ['maxBytes', 'maxConcurrentRequests', 'maxConcurrentRuns', 'maxCostUsdPerWindow', 'maxTargetCallsPerWindow']);
  assert.ok(tighten.every((item) => item.autoApply === true && item.requiresConfirmation === false));
  assert.ok(!proposals.some((item) => item.action === 'relax'), '80% utilization is not yet a relaxation proposal');
  const saturated = deriveLimitProposals({ ...limits, configured: [{ ...limits.configured[0], usage: { requests: { limit: 10, remaining: 2, windowSeconds: 60 } } }] }, null);
  const relax = deriveLimitProposals({ ...limits, configured: [{ ...limits.configured[0], usage: { requests: { limit: 10, remaining: 1, windowSeconds: 60 } } }] }, null);
  assert.ok(!saturated.some((item) => item.action === 'relax'));
  assert.equal(relax.find((item) => item.action === 'relax')?.requiresConfirmation, true);
  assert.equal(relax.find((item) => item.action === 'relax')?.autoApply, false);
});

test('alerts cover budget risk, SLO breach, and recent quota denials', () => {
  const alerts = deriveAlerts({
    budgets: [{ scope: 'agent-team', usedUsd: 9, limitUsd: 10, risk: 'critical', utilization: 0.9 }, { scope: 'other', usedUsd: 1, limitUsd: 10, risk: 'ok' }],
    slo: { status: 'breach' },
  }, { recent: [{ at: '2026-12-28T00:00:00.000Z', field: 'requestsPerMinute', scopeKey: 'agent-team', limit: 10 }] });
  assert.ok(alerts.some((item) => item.kind === 'budget' && item.level === 'fail' && item.key === 'forecastSpend'));
  assert.ok(alerts.some((item) => item.kind === 'slo' && item.level === 'fail' && item.key === 'sloStatus'));
  assert.ok(alerts.some((item) => item.kind === 'quota' && item.level === 'warn' && item.key === 'limited'));
  assert.equal(alerts.some((item) => item.scope === 'other'), false);
});

test('insights GET is read-only and POST applies only strengthening limits idempotently', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const handle = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: false });
  t.after(() => handle.dispose());
  const transport = Object.assign(Object.create(handle), { limitsView: fakeLimits(root) });
  const routes = attachRoutes({ get: () => null }, {
    base: { root, audit: false },
    resolveRoot: () => root,
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    arm: handle.arm,
    liveTransport: handle.live,
    gate: handle.gate,
    transport,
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
    return { status: state.status, headers: state.headers, body: state.body, wire: (state.headers['content-type'] || '').includes('json') && state.body ? JSON.parse(state.body) : null };
  }
  const read = await call('GET', '/insights');
  assert.equal(read.status, 200, read.body);
  assert.equal(read.wire.value.schema, 'wings-insights/v1');
  assert.ok(read.wire.value.plan && read.wire.value.simulation && read.wire.value.observability);
  const before = bearer(root);
  assert.equal(before.revision, 0, 'GET insights must not write config');
  assert.ok(read.wire.value.limitProposals.some((item) => item.action === 'tighten' && item.field === 'maxConcurrentRequests'));
  const applied = await call('POST', '/insights', {});
  assert.equal(applied.status, 200, applied.body);
  assert.equal(applied.wire.value.autoApplied.updated, 2);
  const config = readWingsConfig(root).config;
  assert.equal(config.scopes.levels.agent.team.limits.maxConcurrentRequests, 2);
  assert.equal(config.scopes.levels.agent.team.limits.maxConcurrentRuns, 2);
  assert.equal(config.revision, 1);
  const history = readSettingsStateForTests(root).state.history.filter((item) => item.status === 'committed');
  assert.equal(history.length, 1);
  assert.equal(history[0].kind, 'limit-proposals');
  assert.equal(history[0].authority, 'auto');
  const audit = fs.readFileSync(path.join(root, 'config-audit.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(audit.some((event) => event.event === 'settings-apply' && event.kind === 'limit-proposals' && event.authority === 'auto'));
  const base = bearer(root);
  const again = await call('POST', '/insights', {});
  assert.equal(again.status, 200, again.body);
  assert.equal(again.wire.value.autoApplied.updated, 0);
  assert.equal(readWingsConfig(root).config.revision, base.revision, 'repeated insights refresh must not write');
  assert.equal(readSettingsStateForTests(root).state.history.filter((item) => item.status === 'committed').length, 1);
});

test('insights POST never auto-applies a relaxation proposal', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const handle = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: false });
  t.after(() => handle.dispose());
  const transport = Object.assign(Object.create(handle), { limitsView: fakeLimits(root, { remaining: 1, activeRequests: 0, runs: 0 }) });
  const routes = attachRoutes({ get: () => null }, {
    base: { root, audit: false },
    resolveRoot: () => root,
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    arm: handle.arm,
    liveTransport: handle.live,
    gate: handle.gate,
    transport,
    instanceId: 'default',
  });
  t.after(() => routes.armSection?.dispose?.());
  const raw = Buffer.from(JSON.stringify({}));
  const req = { method: 'POST', url: `${ROUTE_PREFIX}/insights`, headers: {}, async *[Symbol.asyncIterator]() { yield raw; }, resume() {} };
  const state = { status: 0, body: '', headers: {} };
  const res = {
    set statusCode(value) { state.status = value; },
    get statusCode() { return state.status; },
    setHeader(key, value) { state.headers[String(key).toLowerCase()] = String(value); },
    end(chunk) { if (chunk !== undefined) state.body += String(chunk); },
  };
  await routes.handle(req, res);
  assert.equal(state.status, 200, state.body);
  const wire = JSON.parse(state.body);
  assert.equal(wire.value.autoApplied.updated, 0);
  const relax = wire.value.limitProposals.find((item) => item.action === 'relax' && item.field === 'requestsPerMinute');
  assert.ok(relax);
  assert.equal(relax.requiresConfirmation, true);
  assert.equal(relax.autoApply, false);
  assert.ok(wire.value.alerts.some((item) => item.kind === 'relax' && item.target === 'scopes'));
  assert.equal(readWingsConfig(root).config.revision, 0);
  assert.equal(readWingsConfig(root).config.scopes.levels.agent.team.limits.requestsPerMinute, 10);
});

test('strengthening application skips relax proposals and reports apply errors without throwing', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const base = bearer(root);
  const result = await applyStrengtheningProposals({
    root,
    proposals: [
      { id: 'add', action: 'tighten', autoApply: true, scope: { level: 'agent', id: 'team' }, field: 'maxConcurrentRequests', proposed: 2 },
      { id: 'relax', action: 'relax', autoApply: false, scope: { level: 'agent', id: 'team' }, field: 'requestsPerMinute', proposed: 15 },
    ],
    reload: async () => ({}),
  });
  assert.equal(result.updated, 1);
  assert.deepEqual(result.applied, ['add']);
  assert.equal(readWingsConfig(root).config.revision, base.revision + 1);
  assert.equal(readWingsConfig(root).config.scopes.levels.agent.team.limits.maxConcurrentRequests, 2);
  assert.equal(readWingsConfig(root).config.scopes.levels.agent.team.limits.requestsPerMinute, 10);
  const again = await applyStrengtheningProposals({ root, proposals: [{ id: 'relax', action: 'relax', autoApply: false, scope: { level: 'agent', id: 'team' }, field: 'requestsPerMinute', proposed: 15 }] });
  assert.equal(again.updated, 0);
  const failed = await applyStrengtheningProposals({ root: '/nonexistent-wings-root', proposals: [{ id: 'add', action: 'tighten', autoApply: true, scope: { level: 'agent', id: 'team' }, field: 'maxConcurrentRequests', proposed: 2 }] });
  assert.equal(failed.updated, 0);
  assert.ok(failed.error);
});

test('existing lock drift blocks automatic strengthening limit proposals', async (t) => {
  const root = await makeRoot({ policyPack: strictPack(1) });
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  writePolicyLock(root, resolveEffectiveConfig({ root, env: {} }));
  const lockText = fs.readFileSync(path.join(root, POLICY_LOCK_FILE), 'utf8');
  const drift = readWingsConfig(root).config;
  drift.policyPack = strictPack(2);
  fs.writeFileSync(path.join(root, 'wings.config.json'), `${JSON.stringify(drift, null, 2)}\n`);
  const before = bearer(root);
  const result = await applyStrengtheningProposals({
    root,
    proposals: [{ id: 'add', action: 'tighten', autoApply: true, scope: { level: 'agent', id: 'team' }, field: 'maxConcurrentRequests', proposed: 2 }],
    reload: async () => ({}),
  });
  assert.equal(result.updated, 0);
  assert.equal(result.code, 'POLICY_LOCK');
  assert.ok(result.error);
  assert.equal(readWingsConfig(root).config.revision, before.revision);
  assert.equal(readWingsConfig(root).config.scopes.levels.agent.team.limits.maxConcurrentRequests, undefined);
  assert.equal(fs.readFileSync(path.join(root, POLICY_LOCK_FILE), 'utf8'), lockText, 'drifted lock must not be rebaselined');
});

test('strengthening application is skipped while automatic apply is disabled', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  setAutoEnabled(root, false);
  const proposal = [{ id: 'add', action: 'tighten', autoApply: true, scope: { level: 'agent', id: 'team' }, field: 'maxConcurrentRequests', proposed: 2 }];
  const skipped = await applyStrengtheningProposals({ root, proposals: proposal, reload: async () => ({}) });
  assert.equal(skipped.updated, 0);
  assert.equal(skipped.skipped, true);
  assert.equal(readWingsConfig(root).config.revision, 0);
  assert.equal(readWingsConfig(root).config.scopes.levels.agent.team.limits.maxConcurrentRequests, undefined);
  setAutoEnabled(root, true);
  const applied = await applyStrengtheningProposals({ root, proposals: proposal, reload: async () => ({}) });
  assert.equal(applied.updated, 1);
  assert.equal(readWingsConfig(root).config.scopes.levels.agent.team.limits.maxConcurrentRequests, 2);
});

test('limit proposals honor inherited or explicit limits and reject stale bases', async (t) => {
  const configured = {
    level: 'agent', id: 'team', auditId: 'agent-team', pattern: false,
    limits: { requestsPerMinute: 10, maxConcurrentRequests: null, maxConcurrentRuns: null, windowSeconds: 60, denyMode: 'reject' },
    effectiveLimits: { requestsPerMinute: 10, maxConcurrentRequests: 1, windowSeconds: 60, denyMode: 'reject' },
    patchLimits: { requestsPerMinute: 10 },
    usage: { requests: { limit: 10, remaining: 8, windowSeconds: 60 } },
  };
  const inherited = deriveLimitProposals({ configured: [configured], tracked: [{ key: 'agent-team', activeRequests: 1, runs: 1 }], recent: [] }, null);
  assert.ok(!inherited.some((item) => item.field === 'maxConcurrentRequests'), 'an inherited limit is not missing');
  const explicit = deriveLimitProposals({
    configured: [{ ...configured, effectiveLimits: { ...configured.effectiveLimits, maxConcurrentRequests: null }, patchLimits: { requestsPerMinute: 10, maxConcurrentRequests: null } }],
    tracked: [{ key: 'agent-team', activeRequests: 1, runs: 1 }],
    recent: [],
  }, null);
  assert.ok(!explicit.some((item) => item.field === 'maxConcurrentRequests'), 'an explicit user null is not overwritten');
  const windowed = deriveLimitProposals({
    configured: [{ ...configured, effectiveLimits: { ...configured.effectiveLimits, windowSeconds: 300 }, patchLimits: { requestsPerMinute: 10 } }],
    tracked: [{ key: 'agent-team', window: { windowSeconds: 300, calls: 100, bytes: 0 } }],
    recent: [],
  }, null);
  assert.equal(windowed.find((item) => item.field === 'maxTargetCallsPerWindow')?.proposed, 125, 'inherited window scales observed usage');

  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const proposal = [{ id: 'add', action: 'tighten', autoApply: true, scope: { level: 'agent', id: 'team' }, field: 'maxConcurrentRequests', proposed: 2 }];
  const stale = await applyStrengtheningProposals({ root, proposals: proposal, base: { revision: 99, hash: 'stale' }, reload: async () => ({}) });
  assert.equal(stale.updated, 0);
  assert.equal(stale.code, 'CONFIG_CONFLICT');
  assert.equal(readWingsConfig(root).config.revision, 0);
  const before = bearer(root);
  const drift = readWingsConfig(root).config;
  delete drift.scopes.levels.agent.team;
  fs.writeFileSync(path.join(root, 'wings.config.json'), `${JSON.stringify(drift, null, 2)}\n`);
  const deleted = await applyStrengtheningProposals({ root, proposals: proposal, base: before, reload: async () => ({}) });
  assert.equal(deleted.updated, 0);
  assert.equal(deleted.code, 'CONFIG_CONFLICT');
  assert.equal(readWingsConfig(root).config.scopes.levels.agent.team, undefined, 'a deleted scope is not resurrected');
});
