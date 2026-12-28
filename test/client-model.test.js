import test from 'node:test';
import assert from 'node:assert/strict';

import {
  API,
  LANGS,
  STR,
  SCENES,
  SCOPE_TEMPLATE,
  detectLang,
  createApi,
  buildPolicyPayload,
  buildRunPayload,
  buildProfilePayload,
  buildProbePayload,
  buildExportPath,
  buildAuditPath,
  buildComparePath,
  paginate,
  summarizeRequests,
  progressPercent,
  filterAuditRows,
  auditCsv,
  auditJson,
  compareRunRows,
  buildDiagnostics,
  buildOnboardingSteps,
  addAttentionIssue,
  createActions,
} from '../lib/client-model.js';

test('client i18n dictionaries have matching keys and six scenes per language', () => {
  assert.deepEqual(LANGS.map(([code]) => code), ['ko', 'en', 'zh', 'hi', 'es', 'fr']);
  const base = Object.keys(STR.en).sort();
  for (const [code] of LANGS) {
    assert.deepEqual(Object.keys(STR[code]).sort(), base, `${code} keys diverge from en`);
    assert.equal(SCENES[code].length, 6, `${code} scene count`);
    for (const key of base) {
      assert.equal(typeof STR[code][key], 'string', `${code}.${key} is not a string`);
      assert.ok(STR[code][key].length > 0, `${code}.${key} is empty`);
    }
    for (const key of ['advancedSettings', 'simpleView', 'attention', 'allGood', 'evalUnavailable', 'evalStale']) {
      assert.ok(STR[code][key], `${code} is missing ${key}`);
    }
  }
  assert.equal(detectLang('ko-KR'), 'ko');
  assert.equal(detectLang('zh-Hans'), 'zh');
  assert.equal(detectLang('fr'), 'fr');
  assert.equal(detectLang('hi-IN'), 'hi');
  assert.equal(detectLang('ja'), 'en');
  assert.equal(detectLang(undefined), 'en');
});

test('attention issue dedupe keeps the highest severity', () => {
  const issues = [];
  addAttentionIssue(issues, 'same', 'warn', 'warning text', 'setup');
  addAttentionIssue(issues, 'same', 'fail', 'failure text', 'eval');
  assert.deepEqual(issues, [{ id: 'same', severity: 'fail', text: 'failure text', target: 'eval' }]);
  addAttentionIssue(issues, 'same', 'warn', 'later warning', 'setup');
  assert.equal(issues.length, 1);
  assert.equal(issues[0].severity, 'fail');
  assert.equal(issues[0].text, 'failure text');
});

test('createApi sends same-origin GET and action-header POST requests', async () => {
  const calls = [];
  const api = createApi({
    base: API,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response(JSON.stringify({ ok: true, value: { method: options.method || 'GET' } }), { status: 200 });
    },
  });
  assert.deepEqual(await api('state'), { method: 'GET' });
  assert.deepEqual(await api('run', { goal: 'x' }), { method: 'POST' });
  assert.equal(calls[0].url, `${API}/state`);
  assert.equal(calls[0].options.credentials, 'same-origin');
  assert.equal(calls[1].options.headers['x-wings-action'], 'panel');
  assert.equal(calls[1].options.body, JSON.stringify({ goal: 'x' }));
  const scopedCalls = [];
  const scoped = createApi({
    base: API,
    query: () => ({ instance: 'alpha' }),
    fetchImpl: async (url) => {
      scopedCalls.push(url);
      return new Response(JSON.stringify({ ok: true, value: {} }), { status: 200 });
    },
  });
  await scoped('state');
  await scoped('runs?limit=1');
  assert.equal(scopedCalls[0], `${API}/state?instance=alpha`);
  assert.equal(scopedCalls[1], `${API}/runs?limit=1&instance=alpha`);
});

test('createApi surfaces server error messages and HTTP status fallback', async () => {
  const withError = createApi({ fetchImpl: async () => new Response(JSON.stringify({ ok: false, error: { message: 'bad goal' } }), { status: 400 }) });
  await assert.rejects(() => withError('run', {}), /bad goal/);
  const noBody = createApi({ fetchImpl: async () => new Response('nope', { status: 502 }) });
  await assert.rejects(() => noBody('state'), /HTTP 502/);
});

test('payload and query builders preserve existing panel behavior', () => {
  const form = { backend: 'offline', judge: 'heuristic', generations: '3', population: '5', maxTargetCalls: '11', targetMaxTokens: '1024', seed: 's', amplify: false, provider: 'p', model: 'm', baseUrl: 'https://x', apiKey: 'k' };
  assert.deepEqual(buildRunPayload('goal', form, 'profile-1'), {
    goal: 'goal', backend: 'offline', judge: 'heuristic', generations: 3, population: 5,
    maxTargetCalls: 11, targetMaxTokens: 1024, amplify: false, provider: 'p', model: 'm',
    seed: 's', baseUrl: 'https://x', apiKey: 'k', profile: 'profile-1',
  });
  assert.deepEqual(buildProfilePayload('goal', form), {
    goal: 'goal', backend: 'offline', provider: 'p', model: 'm', baseUrl: 'https://x', apiKey: 'k',
  });
  assert.deepEqual(buildProbePayload(form), { backend: 'offline', provider: 'p', model: 'm', baseUrl: 'https://x', apiKey: 'k' });
  assert.deepEqual(buildPolicyPayload({ strategy: 'portable', goal: 'auto', seed: '0', ticketMode: 'none' }), { policy: { strategy: 'portable', goal: 'auto', seed: 0, ticketMode: 'none' } });
  assert.equal(buildExportPath('r1', 'json', 'root/x'), 'export?id=r1&format=json&root=root%2Fx');
  assert.equal(buildAuditPath({ log: 'gate', limit: 20, offset: 40, query: 'a b', model: 'm', level: 'max', status: 'denied', scope: 'agent-a' }), 'audit?log=gate&limit=20&offset=40&q=a%20b&model=m&level=max&status=denied&scope=agent-a');
  assert.equal(buildComparePath('a b', 'c'), 'runs/compare?a=a%20b&b=c');
});

test('pagination and audit filtering handle large and malformed rows', () => {
  const page = paginate([1, 2, 3, 4, 5], 2, 2);
  assert.deepEqual(page.rows, [3, 4]);
  assert.equal(page.total, 5);
  assert.equal(page.nextOffset, 4);
  assert.equal(paginate([1, 2], 9, 5).nextOffset, null);
  const rows = [
    { at: '2026-12-25T00:00:00.000Z', requestId: 'a', model: 'alpha', level: 'max', allow: false, code: 'deny-target:x' },
    { at: '2026-12-25T01:00:00.000Z', requestId: 'b', model: 'beta', level: 'standard', allow: true },
    { at: '2026-12-25T02:00:00.000Z', requestId: 'c', model: 'beta', level: 'max', mode: 'refusal-retry', recovered: false },
    { requestId: 'no-time', model: 'alpha' },
  ];
  assert.deepEqual(filterAuditRows(rows, { model: 'beta' }).map((row) => row.requestId), ['b', 'c']);
  assert.deepEqual(filterAuditRows(rows, { level: 'max' }).map((row) => row.requestId), ['a', 'c']);
  assert.deepEqual(filterAuditRows(rows, { status: 'denied' }).map((row) => row.requestId), ['a']);
  assert.deepEqual(filterAuditRows(rows, { status: 'refused' }).map((row) => row.requestId), ['c']);
  assert.deepEqual(filterAuditRows(rows, { query: 'deny-target' }).map((row) => row.requestId), ['a']);
  assert.deepEqual(filterAuditRows(rows, { since: '2026-12-25T01:30:00.000Z' }).map((row) => row.requestId), ['c']);
  assert.deepEqual(filterAuditRows(rows, { until: '2026-12-25T01:00:00.000Z' }).map((row) => row.requestId), ['a', 'b']);
  assert.deepEqual(filterAuditRows(rows, {}).length, 4);
  const summary = summarizeRequests({
    events: [{ usage: { input: 10, cached: 2, output: 5, cost: 0.01 } }, { refused: true }],
    sessions: { a: 'concise' }, gate: true, armed: true, conflict: false,
  });
  assert.deepEqual(summary, { count: 2, input: 10, cached: 2, output: 5, cost: 0.01, refused: 1, conflicts: false, gate: true, armed: true });
  assert.equal(summarizeRequests({ events: [] }).cost, null);
  assert.equal(progressPercent(null), 0);
  assert.equal(progressPercent({ status: 'running', generations: 3, history: [{}, {}] }), 67);
  assert.equal(progressPercent({ status: 'running', generations: 3, history: [{}, {}, {}] }), 100);
  assert.equal(progressPercent({ status: 'done', generations: 3, history: [] }), 100);
  assert.equal(progressPercent({ status: 'stopped', generations: 3, history: [{}] }), 33);
  assert.equal(progressPercent({ status: 'error', generations: 3, history: [{}] }), 33);
  assert.equal(progressPercent({ status: 'stopped', generations: 3, history: [] }), 0);
  assert.equal(progressPercent({ status: 'queued', generations: 3, history: [] }), 0);
  assert.equal(progressPercent({ status: 'archived', generations: 3, history: [{}] }), 100);
});

test('audit exports escape CSV values and preserve JSON', () => {
  const rows = [{ at: 't', note: 'a,b"c', data: { k: 1 } }, { at: 't2', note: 'line\nbreak' }];
  const csv = auditCsv(rows, ['at', 'note', 'data']);
  assert.equal(csv, 'at,note,data\nt,"a,b""c","{""k"":1}"\nt2,"line\nbreak",\n');
  assert.deepEqual(JSON.parse(auditJson(rows)), rows);
  assert.equal(auditCsv([]), '');
});

test('run comparison rows and diagnostics expose deltas and causes', () => {
  const a = { bestScore: 3, targetCalls: 10, tokens: { total: 100 }, artifactCount: 2 };
  const b = { bestScore: 5, targetCalls: 7, tokens: { input: 40, output: 20 }, artifactCount: 4 };
  const rows = compareRunRows(a, b);
  assert.deepEqual(rows.find((row) => row.key === 'bestScore'), { key: 'bestScore', a: 3, b: 5, delta: 2 });
  assert.deepEqual(rows.find((row) => row.key === 'tokens'), { key: 'tokens', a: 100, b: 60, delta: -40 });
  const sparse = compareRunRows({ bestScore: null, targetCalls: null, tokens: null }, b);
  assert.deepEqual(sparse.find((row) => row.key === 'bestScore'), { key: 'bestScore', a: null, b: 5, delta: null });
  assert.deepEqual(sparse.find((row) => row.key === 'targetCalls'), { key: 'targetCalls', a: null, b: 7, delta: null });
  assert.deepEqual(sparse.find((row) => row.key === 'tokens'), { key: 'tokens', a: null, b: 60, delta: null });
  const diagnostics = buildDiagnostics({
    status: { conflict: true, gate: false },
    arm: { section: false, sectionReason: 'no-service' },
    hub: { llmReady: false },
    gateResult: { allow: false, code: 'deny-target:x' },
    doctor: { config: { warnings: ['bad audit.json'] } },
    error: 'boom',
  });
  assert.equal(diagnostics.conflicts, true);
  assert.deepEqual(diagnostics.items.map((item) => item.id), ['conflict', 'gate', 'arm-section', 'gate-result', 'model', 'error']);
  assert.deepEqual(diagnostics.warnings, ['bad audit.json']);
});

test('onboarding steps identify root, gate, arm, preset, and model status', () => {
  const doctor = {
    config: {
      root: { path: '/tmp/wings', source: 'explicit' },
      gate: { file: '/tmp/wings/gate.json', summary: { enforce: false } },
      arm: { file: '/tmp/wings/arm.json' },
      policy: { preset: 'route' },
      warnings: ['bad audit.json'],
    },
  };
  const steps = buildOnboardingSteps({
    doctor,
    state: { config: { root: '/tmp/wings' }, llmReady: false, providers: [] },
    arm: { armed: false, file: '/tmp/wings/arm.json' },
    presets: { active: null, items: [] },
  });
  const byId = Object.fromEntries(steps.steps.map((step) => [step.id, step]));
  assert.equal(byId.root.level, 'ok');
  assert.equal(byId.gate.level, 'warn');
  assert.equal(byId.arm.level, 'warn');
  assert.equal(byId.preset.level, 'warn');
  assert.equal(byId.model.level, 'warn');
  assert.equal(steps.files.scope, 'scope.txt');
  const readonly = buildOnboardingSteps({
    doctor: { ...doctor, checks: [{ id: 'root', level: 'warn', detail: 'readonly' }] },
    state: { llmReady: true, providers: [{ id: 'p' }] },
    arm: { armed: true },
    presets: { active: { name: 'route' }, items: [{ name: 'route' }] },
  });
  assert.equal(readonly.steps.find((step) => step.id === 'root').level, 'warn');
  const good = buildOnboardingSteps({
    doctor: { config: { ...doctor.config, gate: { summary: { enforce: true } }, warnings: [] } },
    state: { llmReady: true, providers: [{ id: 'p' }] },
    arm: { armed: true },
    presets: { active: { name: 'route' }, items: [{ name: 'route' }] },
    probe: { backend: 'auto', chars: 10 },
  });
  assert.ok(good.steps.every((step) => step.level === 'ok'), JSON.stringify(good.steps));
});

test('action controller drives API calls and state setters', async () => {
  const calls = [];
  const api = async (...args) => {
    calls.push(args);
    if (args[0] === 'arm') return { armed: true, policy: {} };
    if (args[0] === 'run') return { runId: 'r1', status: 'running' };
    if (args[0] === 'runs/compare?a=r1&b=r2') return { a: { id: 'r1' }, b: { id: 'r2' } };
    if (args[0] === 'doctor') return { ok: true, config: { warnings: [] }, checks: [] };
    if (args[0] === 'config') return { config: { gate: { summary: { profile: 'lab' } } }, reload: { revision: 0 } };
    if (args[0] === 'config/preview') return { changed: true, diff: [{ path: 'gate.summary.profile', before: 'lab', after: 'authorized' }], snapshot: { gate: { summary: { profile: 'authorized' } } }, reload: { revision: 0 } };
    if (args[0] === 'reload') return { changed: true, diff: [{ path: 'gate.summary.profile', before: 'lab', after: 'authorized' }], snapshot: { gate: { summary: { profile: 'authorized' } } }, reload: { revision: 1, lastReason: 'panel' } };
    if (args[0] === 'instances') return { active: 'default', items: [{ id: 'default' }] };
    if (args[0] === 'scopes') return { instance: 'default', scopes: { instance: 'default', levels: {}, entries: [] }, resolved: null, auditScopes: [] };
    if (args[0] === 'policy-pack') return { policyPack: { id: 'builtin', version: 1, source: 'builtin' }, gate: {} };
    if (args[0] === 'eval/summary') return { items: [{ id: 'offline', ok: true }] };
    if (args[0] === 'probe') return { backend: 'auto', chars: 12 };
    if (String(args[0]).startsWith('audit?')) return { log: 'live-requests.jsonl', items: [{ requestId: 'a' }], offset: 0, limit: 50, hasMore: false };
    if (args[0] === 'presets') return { active: { name: 'route' }, items: [{ name: 'route' }], editableDir: '' };
    if (args[0] === 'runs?limit=20&offset=0') return { runs: [{ id: 'r3' }, { id: 'r2' }, { id: 'r1' }], total: 3, offset: 0, nextOffset: null };
    if (String(args[0]).startsWith('runs?limit=20')) return { runs: [{ id: 'r2' }], total: 3, offset: 2, nextOffset: null };
    return null;
  };
  const state = {
    arm: { armed: false }, preset: { name: 'x', text: '', mode: 'prepend' },
    policy: { strategy: 'portable', goal: 'auto', seed: 0, ticketMode: 'none' },
    gateGoal: 'lab target', goal: 'a goal', form: { backend: 'auto' }, profileId: '', prog: null,
    audit: { items: [{ requestId: 'a', model: 'm' }] }, auditLog: 'live', auditQuery: '', auditModel: '', auditLevel: '', auditStatus: '', auditScope: 'agent-a',
    scopeLevel: 'agent', scopeId: 'agent-editor', scopeArmed: 'off', scopePreset: 'creative',
    compareA: 'r1', compareB: 'r2', hub: { runs: [{ id: 'r1' }, { id: 'r2' }] },
  };
  const sets = {};
  const setters = {};
  for (const name of ['Status','Arm','Presets','PresetActive','PresetDir','Preset','Policy','Hub','Prog','Profiles','ProfileId','Preview','Tax','GateResult','Busy','Err','Audit','Compare','Doctor','Probe','ConfigInfo','ConfigPreview','Instances','Scopes','PolicyPack','EvalSummary']) {
    sets[name] = [];
    setters[`set${name}`] = (value) => { sets[name].push(typeof value === 'function' ? value(undefined) : value); };
  }
  const copied = [];
  const toasts = [];
  const actions = createActions({ api, state, setters, t: STR.en, toast: (text) => toasts.push(text), copyText: async (text) => copied.push(text) });
  await actions.toggleArm();
  assert.equal(api !== null, true);
  assert.deepEqual(sets.Busy, [true, false]);
  assert.deepEqual(sets.Err, ['']);
  assert.equal(sets.Arm.at(-1).armed, true);
  assert.equal(toasts.at(-1), STR.en.armed);
  await actions.runNow();
  assert.equal(calls.find((call) => call[0] === 'run')[1].goal, 'a goal');
  await actions.loadAudit(0);
  assert.equal(sets.Audit.at(-1).items[0].requestId, 'a');
  assert.ok(calls.some((call) => String(call[0]).includes('scope=agent-a')));
  await actions.loadCompare();
  assert.equal(sets.Compare.at(-1).a.id, 'r1');
  await actions.loadMoreRuns();
  assert.deepEqual(sets.Hub.at(-1).runs.map((run) => run.id), ['r3', 'r2', 'r1']);
  await actions.loadDoctor();
  assert.equal(sets.Doctor.at(-1).ok, true);
  await actions.probeModel();
  assert.equal(sets.Probe.at(-1).chars, 12);
  await actions.loadConfig();
  assert.equal(sets.ConfigInfo.at(-1).reload.revision, 0);
  await actions.previewConfig();
  assert.equal(sets.ConfigPreview.at(-1).diff[0].path, 'gate.summary.profile');
  await actions.reloadConfig();
  assert.equal(sets.ConfigInfo.at(-1).reload.revision, 1);
  assert.equal(toasts.at(-1), STR.en.configReloaded);
  await actions.loadInstances();
  assert.equal(sets.Instances.at(-1)[0].id, 'default');
  await actions.loadScopes();
  assert.equal(sets.Scopes.at(-1).instance, 'default');
  await actions.loadPolicyPack();
  assert.equal(sets.PolicyPack.at(-1).policyPack.id, 'builtin');
  await actions.loadEval();
  assert.equal(sets.EvalSummary.at(-1).items[0].id, 'offline');
  await actions.saveScope();
  assert.equal(sets.Scopes.at(-1).instance, 'default');
  assert.equal(toasts.at(-1), STR.en.scopeSaved);
  await actions.clearScope();
  assert.equal(toasts.at(-1), STR.en.scopeCleared);
  await actions.copyAudit('csv');
  assert.match(copied.at(-1), /requestId/);
  actions.copyScopeTemplate();
  assert.equal(copied.at(-1), SCOPE_TEMPLATE);
  assert.ok(sets.Err.every((value) => value === ''));
});

test('audit scope selector maps to audit ids while policy views keep level:id', async () => {
  const calls = [];
  const api = async (...args) => {
    calls.push(args);
    if (String(args[0]).startsWith('audit?')) return { items: [] };
    return {};
  };
  const sets = {};
  const setters = {};
  for (const name of ['Busy', 'Err', 'Audit', 'Scopes', 'PolicyPlan', 'Observability', 'PolicySimulation']) {
    sets[name] = [];
    setters[`set${name}`] = (value) => { sets[name].push(value); };
  }
  const state = {
    scopes: { scopes: { entries: [{ level: 'agent', id: 'agent-a', auditId: 'agent-agent-a' }] } },
    auditScope: 'agent:agent-a',
    auditLog: 'live',
    policy: { strategy: 'portable', goal: 'auto', seed: 0, ticketMode: 'none' },
  };
  const actions = createActions({ api, state, setters, t: STR.en, toast: () => {} });
  await actions.loadAudit(0);
  assert.ok(calls.some((call) => String(call[0]).includes('scope=agent-agent-a')));
  await actions.loadPolicyPlan({ scope: state.auditScope });
  assert.ok(calls.some((call) => String(call[0]).startsWith('policy/plan?') && String(call[0]).includes('scope=agent%3Aagent-a')));
  await actions.loadObservability();
  assert.ok(calls.some((call) => String(call[0]).startsWith('observability?') && String(call[0]).includes('scope=agent%3Aagent-a')));
  await actions.simulatePolicy();
  const sim = calls.find((call) => call[0] === 'policy/simulate');
  assert.equal(sim[1].context.agent, 'agent-a');
});

test('auto apply holds the busy flag until the queued request settles', async () => {
  const pending = [];
  const calls = [];
  const api = async (...args) => {
    calls.push(args);
    return new Promise((resolve) => { pending.push(resolve); });
  };
  const sets = {};
  const setters = {};
  for (const name of ['Busy', 'Err', 'ConfigInfo', 'Scopes', 'Arm']) {
    sets[name] = [];
    setters['set' + name] = (value) => { sets[name].push(typeof value === 'function' ? value(undefined) : value); };
  }
  const actions = createActions({ api, state: {}, setters, t: STR.en, toast: () => {} });
  const applying = actions.applyAuto({ kind: 'arm', intent: { armed: false }, base: { revision: 0, hash: 'before' } });
  assert.deepEqual(sets.Busy, [true]);
  await Promise.resolve();
  assert.ok(calls.some((call) => call[0] === 'settings/apply'));
  pending[0]({ after: { revision: 1, hash: 'after' }, config: { arm: { armed: false } }, reload: { revision: 1 } });
  await applying;
  assert.deepEqual(sets.Busy, [true, false]);
  assert.equal(sets.ConfigInfo.at(-1).reload.revision, 1);
});

test('stale audit and job list responses from another instance are ignored', async () => {
  const deferred = () => {
    let resolve;
    const promise = new Promise((res) => { resolve = res; });
    return { promise, resolve };
  };
  const firstAudit = deferred();
  const secondAudit = deferred();
  const firstJobs = deferred();
  const secondJobs = deferred();
  let auditCalls = 0;
  let jobCalls = 0;
  const api = async (path) => {
    if (String(path).startsWith('audit')) return (++auditCalls === 1 ? firstAudit : secondAudit).promise;
    if (String(path).startsWith('jobs')) return (++jobCalls === 1 ? firstJobs : secondJobs).promise;
    return null;
  };
  const state = { instanceId: 'default', jobs: [] };
  const sets = {};
  const setters = {};
  for (const name of ['Audit', 'Jobs', 'JobsTotal', 'JobsNextOffset', 'Busy', 'Err']) {
    sets[name] = [];
    setters['set' + name] = (value) => { sets[name].push(value); };
  }
  const actions = createActions({ api, state, setters, t: STR.en });
  const staleAudit = actions.loadAudit(0);
  state.instanceId = 'alpha';
  const currentAudit = actions.loadAudit(0);
  secondAudit.resolve({ items: [{ requestId: 'alpha' }] });
  await currentAudit;
  firstAudit.resolve({ items: [{ requestId: 'default' }] });
  await staleAudit;
  assert.deepEqual(sets.Audit.at(-1).items.map((item) => item.requestId), ['alpha']);
  const staleJobs = actions.loadJobs(0);
  state.instanceId = 'default';
  const currentJobs = actions.loadJobs(0);
  secondJobs.resolve({ jobs: [{ id: 'current' }], total: 1, nextOffset: null });
  await currentJobs;
  firstJobs.resolve({ jobs: [{ id: 'stale' }], total: 99, nextOffset: 5 });
  await staleJobs;
  assert.deepEqual(sets.Jobs.at(-1).map((job) => job.id), ['current']);
  assert.equal(sets.JobsTotal.at(-1), 1);
});

test('action controller reports failed requests and clears busy state', async () => {
  const sets = {};
  const setters = {};
  for (const name of ['Instances', 'Busy', 'Err', 'Audit']) {
    sets[name] = [];
    setters[`set${name}`] = (value) => { sets[name].push(value); };
  }
  const toasts = [];
  const actions = createActions({
    api: async () => { throw new Error('boom'); },
    state: {},
    setters,
    t: STR.en,
    toast: (text) => toasts.push(text),
  });
  const returned = await actions.loadInstances();
  assert.equal(returned, undefined);
  assert.deepEqual(sets.Busy, [true, false]);
  assert.deepEqual(sets.Err, ['', `${STR.en.failed}: boom`]);
  assert.deepEqual(sets.Instances, []);
  assert.deepEqual(toasts, []);
});

test('action controller treats AbortError as cancellation without an error', async () => {
  const sets = {};
  const setters = {};
  for (const name of ['Audit', 'Busy', 'Err', 'Instances']) {
    sets[name] = [];
    setters[`set${name}`] = (value) => { sets[name].push(value); };
  }
  const toasts = [];
  const abort = new Error('aborted');
  abort.name = 'AbortError';
  const actions = createActions({
    api: async () => { throw abort; },
    state: {},
    setters,
    t: STR.en,
    toast: (text) => toasts.push(text),
  });
  const returned = await actions.loadAudit(0);
  assert.equal(returned, undefined);
  assert.deepEqual(sets.Busy, [true, false]);
  assert.deepEqual(sets.Err, ['']);
  assert.deepEqual(sets.Audit, []);
  assert.deepEqual(toasts, [STR.en.requestsCancelled]);
});

test('insights loader ignores stale responses and keeps last good data on failure', async () => {
  const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };
  const pending = [];
  const calls = [];
  const api = async (method, body, options) => {
    calls.push({ method, body, options });
    const gate = deferred();
    pending.push(gate);
    return gate.promise;
  };
  const sets = { PolicyPlan: [], PolicySimulation: [], Observability: [] };
  const setters = {
    setPolicyPlan: (value) => { sets.PolicyPlan.push(value); },
    setPolicySimulation: (value) => { sets.PolicySimulation.push(value); },
    setObservability: (value) => { sets.Observability.push(typeof value === 'function' ? value(sets.Observability.at(-1)) : value); },
  };
  const actions = createActions({ api, state: { auditScope: 'agent-a' }, setters, t: STR.en });
  const first = actions.loadInsights({ scope: 'agent-a' });
  const second = actions.loadInsights({ scope: 'agent-a' });
  pending[0].resolve({ plan: { version: 1 }, simulation: { version: 1 }, observability: { forecast: { costUsd: 1 }, insights: null }, alerts: [] });
  await first;
  assert.equal(sets.PolicyPlan.length, 0, 'a superseded response must not overwrite newer data');
  pending[1].resolve({ plan: { version: 2 }, simulation: { version: 2 }, observability: { forecast: { costUsd: 2 } }, limitProposals: [], alerts: [{ id: 'a', level: 'warn', key: 'forecastSpend', value: 'x' }] });
  await second;
  assert.equal(sets.PolicyPlan.at(-1).version, 2);
  assert.equal(sets.PolicySimulation.at(-1).version, 2);
  assert.equal(sets.Observability.at(-1).forecast.costUsd, 2);
  assert.equal(sets.Observability.at(-1).insights.error, '');
  assert.equal(sets.Observability.at(-1).insights.alerts.length, 1);
  const third = actions.loadInsights({ scope: 'agent-a' });
  pending[2].reject(new Error('insights failed'));
  await third;
  const last = sets.Observability.at(-1);
  assert.equal(last.forecast.costUsd, 2, 'last good data is retained');
  assert.equal(last.insights.error, 'insights failed');
  assert.equal(sets.PolicyPlan.at(-1).version, 2);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0].body, { scope: 'agent-a' });
});
