import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import {
  buildAuditPath,
  buildEventsPath,
  buildJobCancelPath,
  buildJobEventsPath,
  buildJobsPath,
  buildPolicyPlanPath,
  buildRunsPath,
  createApi,
} from '../lib/client-model.js';

const flush = async (loops = 30) => { for (let i = 0; i < loops; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const walk = (node, out = []) => {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const item of node) walk(item, out); return out; }
  if (node.type) out.push(node);
  if (node.children) walk(node.children, out);
  return out;
};
const textOf = (node) => {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return typeof node === 'object' ? textOf(node.children) : '';
};

function bootClient({ sse = 'open', instances = [{ id: 'default', instanceId: 'default', root: '/tmp/wings-fixture', active: true, scopedAudit: false, scopeCount: 0 }] } = {}) {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  let mod;
  const states = [];
  const effectSlots = [];
  let cursor = 0;
  let effectCursor = 0;
  let pending = [];
  let panel = null;
  let tree = null;
  let flushing = false;
  let dirty = false;
  const fetchCalls = [];
  const clipboard = [];
  let sseController = null;
  const jobs = [
    { id: 'job-q', runId: 'run-q', status: 'queued', lane: 'job', goal: 'queued goal', bestScore: null, targetCalls: 0 },
    { id: 'job-d', runId: 'run-d', status: 'done', lane: 'job', goal: 'done goal', bestScore: 4, targetCalls: 12 },
  ];
  const runs = Array.from({ length: 30 }, (_, index) => ({ id: 'run-' + index, goal: 'goal ' + index, bestScore: index }));
  const auditRows = Array.from({ length: 40 }, (_, index) => ({
    at: '2026-12-25T00:00:00.000Z', requestId: 'req-' + index, model: 'alpha', level: 'max', allow: false, code: 'deny-target:x', endpoint: 'https://api.example.test/chat/completions',
  }));
  const json = (value) => new Response(JSON.stringify({ ok: true, value }), { status: 200, headers: { 'content-type': 'application/json' } });
  async function mockFetch(url, options = {}) {
    fetchCalls.push({ url, options });
    const raw = (String(url).split('/api/')[1] || '').replace(/^v2\//, '');
    const [path, rawQuery = ''] = raw.split('?');
    const query = new URLSearchParams(rawQuery);
    const method = String(options.method || 'GET').toUpperCase();
    if (path === 'events') {
      if (sse === 'fail') return new Response('sse unsupported', { status: 404 });
      const stream = new ReadableStream({
        start(controller) { sseController = controller; },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
    }
    if (path === 'wings/status') return json({ events: [{ session: 's', status: 200, protocol: 'openai', usage: { input: 1, cached: 0, output: 2, cost: 0.001 } }], presets: ['observe'], fallback: 'observe', sessions: {}, gate: true, armed: true });
    if (path === 'arm') return json({ armed: true, policy: { strategy: 'portable', goal: 'auto', seed: 0, ticketMode: 'none' }, section: true, gate: { enforce: true } });
    if (path === 'presets') return json({ active: { name: 'route' }, items: [{ name: 'route', editable: false }], editableDir: '' });
    if (path === 'state') return json({
      config: { root: '/tmp/wings-fixture' }, llmReady: true, providers: [{ id: 'p' }], models: {},
      backends: [{ id: 'auto', label: 'Auto' }, { id: 'offline', label: 'Offline' }],
      judges: [{ id: 'auto', label: 'Auto' }, { id: 'heuristic', label: 'Heuristic' }],
      runs,
    });
    if (path === 'progress') return json(null);
    if (path.startsWith('profiles')) return json({ profiles: [] });
    if (path === 'doctor') return json({ ok: true, config: { root: { path: '/tmp/wings-fixture', source: 'explicit' }, gate: { file: 'gate.json', summary: { enforce: true } }, warnings: [] }, checks: [{ id: 'config', level: 'ok', detail: 'ok' }] });
    if (path === 'config') return json({ config: { root: { path: '/tmp/wings-fixture' }, gate: { summary: { profile: 'lab', enforce: true } }, warnings: [] }, reload: { revision: 0, watching: false, lastReloadAt: null, lastReason: null, lastError: null, files: {} } });
    if (path === 'config/preview') return json({ changed: true, diff: [{ path: 'gate.summary.profile', before: 'lab', after: 'authorized' }], snapshot: { gate: { summary: { profile: 'authorized' } } }, reload: { revision: 0, watching: false, lastReloadAt: null, lastReason: null, lastError: null, files: {} } });
    if (path === 'reload') return json({ changed: true, diff: [], snapshot: { gate: { summary: { profile: 'authorized' } } }, reload: { revision: 1, watching: false, lastReloadAt: '2026-12-26T00:00:00.000Z', lastReason: 'panel', lastError: null, files: {} } });
    if (path === 'audit') {
      if (query.get('cursor')) return json({ log: 'live-requests.jsonl', items: [{ at: '2026-12-25T02:00:00.000Z', requestId: 'req-cursor-1', model: 'beta', level: 'max', allow: true }], limit: 50, offset: 0, cursor: 0, nextCursor: 1, hasMore: false });
      return json({ log: 'live-requests.jsonl', items: auditRows, limit: 50, offset: Number(query.get('offset')) || 0, cursor: 0, nextCursor: 'next-1', hasMore: true });
    }
    if (path.startsWith('runs/compare')) return json({
      a: { id: 'run-0', bestScore: 0, targetCalls: 10, tokens: { total: 100 }, artifactCount: 1, artifacts: [{ kind: 'response', label: 'best-response' }] },
      b: { id: 'run-1', bestScore: 1, targetCalls: 7, tokens: { total: 60 }, artifactCount: 2, artifacts: [{ kind: 'amplified', label: 'amp' }] },
    });
    if (path === 'probe') return json({ backend: 'auto', chars: 12, elapsedMs: 5, head: 'ok' });
    if (path === 'instances') return json({ active: 'default', items: instances });
    if (path === 'scopes') return json({ instance: 'default', scopes: { instance: 'default', levels: {}, entries: [] }, resolved: null, auditScopes: [] });
    if (path === 'policy-pack') return json({ policyPack: { id: 'builtin', version: 1, source: 'builtin', rules: { enforce: true, dryRun: false, retryAttempts: 3 }, scope: { targets: { mode: 'warn' } }, categories: { hardDeny: ['a'], alwaysAllow: ['b', 'c'] } }, gate: { enforce: true } });
    if (path === 'policy/plan') return json({ context: { instance: 'default' }, armed: true, policy: { strategy: 'portable', preset: 'route' }, policyPack: { id: 'builtin', version: 1 }, applied: { 'rules.retryAttempts': 3 }, warnings: ['policy warning'] });
    if (path === 'limits') return json({ instance: 'default', memory: true, resolved: { context: { instance: 'default' }, limits: {}, scopes: [] }, configured: [], tracked: [], recent: [] });
    if (path === 'eval/summary') return json({
      items: [
        { id: 'offline', ok: true, runs: 6 },
        { id: 'matrix-offline', ok: true, entries: 8, rows: 166, plannedCalls: 446, errors: 0 },
        { id: 'offline-scenario', ok: true, fixture: 'runtime-native', checks: 18, failed: 0 },
      ],
      baseline: { schema: 'wings-eval-matrix/v1', entries: 8, rows: 166, kernelVersion: '2.1.1' },
    });
    if (path === 'jobs' && method === 'GET') return json({ jobs, total: jobs.length, offset: Number(query.get('offset')) || 0, limit: 20, nextOffset: null });
    if (path === 'jobs' && method === 'POST') {
      const body = JSON.parse(options.body || '{}');
      const created = { id: 'job-resumed', runId: body.resumeFrom || 'run-resumed', status: 'queued', lane: 'job', goal: body.goal || '', bestScore: null, targetCalls: 0 };
      jobs.unshift(created);
      return json(created);
    }
    if (path.startsWith('jobs/') && path.endsWith('/events')) {
      const id = path.split('/')[1];
      return json({ jobId: id, cursor: 0, nextCursor: 1, hasMore: false, total: 1, events: [{ ts: '2026-12-26T00:00:00.000Z', type: 'generation', jobId: id, gen: 1, bestScore: 2 }] });
    }
    if (path.startsWith('jobs/') && path.endsWith('/cancel') && method === 'POST') {
      const id = path.split('/')[1];
      const job = jobs.find((item) => item.id === id);
      if (job) job.status = 'stopped';
      return json({ cancelled: true, job: job || { id, status: 'stopped' } });
    }
    if (path.startsWith('jobs/') && method === 'GET') {
      const id = path.split('/')[1];
      const job = jobs.find((item) => item.id === id) || { id, status: 'done' };
      return json({ ...job, targetCalls: 9, generation: 2, error: null });
    }
    throw new Error('unexpected fetch ' + path);
  }
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState(init) {
      const index = cursor++;
      if (!(index in states)) states[index] = typeof init === 'function' ? init() : init;
      const set = (value) => { states[index] = typeof value === 'function' ? value(states[index]) : value; requestRender(); };
      return [states[index], set];
    },
    useEffect(effect, deps) { pending.push({ index: effectCursor++, effect, deps }); },
  };
  function renderOnce() {
    cursor = 0;
    effectCursor = 0;
    pending = [];
    const next = panel();
    for (const item of pending) {
      const previous = effectSlots[item.index];
      const changed = !previous || !item.deps || !previous.deps || item.deps.length !== previous.deps.length
        || item.deps.some((value, index) => value !== previous.deps[index]);
      if (changed) { effectSlots[item.index] = { deps: item.deps }; item.effect(); }
    }
    return next;
  }
  function requestRender() {
    if (flushing) { dirty = true; return; }
    flushing = true;
    try { do { dirty = false; tree = renderOnce(); } while (dirty); } finally { flushing = false; }
  }
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: (spec) => { mod = spec; } } },
    navigator: { language: 'en', clipboard: { writeText: async (text) => { clipboard.push(text); } } },
    fetch: mockFetch,
    Response,
    Request,
    URL,
    URLSearchParams,
    AbortController,
    TextDecoder,
    TextEncoder,
    console,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
  });
  let mainRender = null;
  const slots = { register: (desc, render) => { if (desc.name === 'main') mainRender = render; return () => {}; } };
  mod.factory(() => React).apply({
    get: () => ({ inject: (_name, fn) => fn(), register: (desc, render) => slots.register(desc, render) }),
    effect: (fn) => fn(),
  });
  panel = mainRender().type;
  requestRender();
  return {
    get tree() { return tree; },
    requestRender,
    fetchCalls,
    clipboard,
    pushSse(frame) {
      if (!sseController) throw new Error('SSE stream not open');
      const text = 'id: ' + frame.id + '\nevent: ' + frame.event + '\ndata: ' + JSON.stringify(frame.data) + '\n\n';
      sseController.enqueue(new TextEncoder().encode(text));
    },
    closeSse() { if (sseController) sseController.close(); },
  };
}

const button = (tree, label) => walk(tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
const buttonWith = (tree, part) => walk(tree).find((node) => node.type === 'button' && textOf(node).includes(part));

test('client path builders cover cursors, jobs, events, and policy plans; createApi aborts active requests', async () => {
  assert.equal(buildAuditPath({ log: 'gate', offset: 0, cursor: 'c1', limit: 10 }), 'audit?log=gate&limit=10&offset=0&cursor=c1');
  assert.equal(buildJobsPath({ limit: 5, offset: 10 }), 'jobs?limit=5&offset=10');
  assert.equal(buildJobEventsPath('job a', { cursor: 2 }), 'jobs/job%20a/events?cursor=2&limit=100');
  assert.equal(buildJobCancelPath('job-a'), 'jobs/job-a/cancel');
  assert.equal(buildPolicyPlanPath({ scope: 'agent:agent-a', workspace: 'ws' }), 'policy/plan?scope=agent%3Aagent-a&workspace=ws');
  assert.equal(buildEventsPath({ cursor: 4, scope: 'agent:a', instance: 'alpha' }), 'events?cursor=4&scope=agent%3Aa&instance=alpha');
  assert.equal(buildRunsPath({ limit: 20, offset: 5 }), 'runs?limit=20&offset=5');
  assert.equal(buildRunsPath({ limit: 20, cursor: 'run-a' }), 'runs?limit=20&cursor=run-a');
  let signal = null;
  const api = createApi({
    fetchImpl: async (_url, options) => {
      signal = options.signal;
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      });
    },
  });
  const pending = api('audit?log=live');
  assert.equal(api.pending(), 1);
  api.abortAll();
  await assert.rejects(() => pending, (error) => error.name === 'AbortError');
  assert.equal(signal.aborted, true);
  assert.equal(api.pending(), 0);
});

test('requests view virtualizes audit rows, supports cursor paging, and renders a toast stack', async () => {
  const app = bootClient();
  await flush();
  app.requestRender();
  const apply = button(app.tree, 'Apply');
  await apply.props.onClick();
  await flush();
  app.requestRender();
  assert.ok(app.fetchCalls.some((call) => call.url.includes('/audit?log=live')));
  assert.match(textOf(app.tree), /req-0/);
  assert.doesNotMatch(textOf(app.tree), /req-39/);
  const virtual = walk(app.tree).find((node) => node.props && node.props.className === 'wf-virtual' && typeof node.props.onScroll === 'function');
  assert.ok(virtual, 'audit list should be virtualized');
  assert.equal(virtual.props.style.height, 300);
  virtual.props.onScroll({ target: { scrollTop: 30 * 34 } });
  app.requestRender();
  assert.match(textOf(app.tree), /req-39/);
  const next = button(app.tree, 'Next');
  assert.equal(next.props.disabled, false);
  await next.props.onClick();
  await flush();
  app.requestRender();
  assert.ok(app.fetchCalls.some((call) => call.url.includes('cursor=next-1')));
  assert.match(textOf(app.tree), /req-cursor-1/);
  const copyCsv = button(app.tree, 'Copy CSV');
  await copyCsv.props.onClick();
  await copyCsv.props.onClick();
  await flush();
  app.requestRender();
  const toasts = walk(app.tree).filter((node) => node.props && node.props.role === 'status' && String(node.props.className || '').includes('wf-toast'));
  assert.ok(toasts.length >= 2, 'toast stack should keep recent toasts');
});

test('jobs dashboard loads jobs, selects events, cancels, and resumes jobs', async () => {
  const app = bootClient();
  await flush();
  app.requestRender();
  button(app.tree, 'Jobs').props.onClick();
  await flush();
  app.requestRender();
  assert.ok(app.fetchCalls.some((call) => call.url.includes('/jobs?limit=20&offset=0')));
  assert.match(textOf(app.tree), /job-q/);
  assert.match(textOf(app.tree), /job-d/);
  buttonWith(app.tree, 'job-q').props.onClick();
  await flush();
  app.requestRender();
  assert.ok(app.fetchCalls.some((call) => call.url.endsWith('/jobs/job-q')));
  assert.ok(app.fetchCalls.some((call) => call.url.includes('/jobs/job-q/events?cursor=0')));
  assert.match(textOf(app.tree), /generation/);
  const cancel = walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === 'Cancel job' && !node.props.disabled);
  assert.ok(cancel, 'enabled cancel action for queued job');
  await cancel.props.onClick();
  await flush();
  app.requestRender();
  assert.ok(app.fetchCalls.some((call) => call.url.endsWith('/jobs/job-q/cancel') && call.options.method === 'POST'));
  assert.match(textOf(app.tree), /Job cancelled/);
  const resume = walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === 'Resume job' && !node.props.disabled);
  assert.ok(resume, 'enabled resume action for finished job');
  await resume.props.onClick();
  await flush();
  app.requestRender();
  const resumeCall = app.fetchCalls.filter((call) => call.url.endsWith('/jobs') && call.options.method === 'POST').at(-1);
  assert.ok(resumeCall, 'resume should create a job from resumeFrom');
  assert.match(resumeCall.options.body, /"resumeFrom":"run-q"/);
  assert.match(textOf(app.tree), /Job resumed/);
});

test('control view renders policy plan also records baseline and scenario evaluation results', async () => {
  const app = bootClient();
  await flush();
  app.requestRender();
  button(app.tree, 'Control').props.onClick();
  await flush();
  app.requestRender();
  button(app.tree, 'Advanced settings').props.onClick();
  await flush();
  app.requestRender();
  assert.match(textOf(app.tree), /Eval baseline/);
  assert.match(textOf(app.tree), /offline-scenario/);
  assert.match(textOf(app.tree), /2\.1\.1/);
  assert.match(textOf(app.tree), /Checks 18/);
  const planButton = button(app.tree, 'Load policy plan');
  assert.ok(planButton, 'policy plan button missing');
  await planButton.props.onClick();
  await flush();
  app.requestRender();
  assert.ok(app.fetchCalls.some((call) => call.url.includes('/policy/plan')));
  assert.match(textOf(app.tree), /policy warning/);
  assert.match(textOf(app.tree), /portable/);
});

test('client tabs expose tabpanel accessibility, keyboard navigation, and virtualized research runs', async () => {
  const app = bootClient();
  await flush();
  app.requestRender();
  const tabs = walk(app.tree).filter((node) => node.props && node.props.role === 'tab');
  assert.equal(tabs.length, 4);
  assert.ok(tabs.every((tab) => tab.props['aria-controls'] && tab.props.id));
  const selected = tabs.find((tab) => tab.props['aria-selected'] === true);
  assert.equal(selected.props['aria-controls'], 'wf-panel-req');
  const panel = walk(app.tree).find((node) => node.props && node.props.role === 'tabpanel');
  assert.equal(panel.props.id, 'wf-panel-req');
  assert.equal(panel.props['aria-labelledby'], 'wf-tab-req');
  const requestsTab = walk(app.tree).find((node) => node.props && node.props.id === 'wf-tab-req');
  let prevented = false;
  requestsTab.props.onKeyDown({ key: 'ArrowRight', preventDefault() { prevented = true; } });
  app.requestRender();
  assert.equal(prevented, true);
  assert.equal(walk(app.tree).find((node) => node.props && node.props.id === 'wf-tab-ctl').props['aria-selected'], true);
  assert.equal(walk(app.tree).find((node) => node.props && node.props.role === 'tabpanel').props.id, 'wf-panel-ctl');
  button(app.tree, 'Research').props.onClick();
  app.requestRender();
  const runButtons = () => walk(app.tree).filter((node) => node.type === 'button' && String(node.props && node.props.className || '').includes('wf-run-item'));
  assert.ok(runButtons().some((node) => textOf(node).includes('run-0')));
  assert.ok(runButtons().every((node) => !textOf(node).includes('run-29')));
  const virtual = walk(app.tree).find((node) => node.props && node.props.className === 'wf-virtual' && typeof node.props.onScroll === 'function');
  assert.ok(virtual, 'run list should be virtualized');
  assert.equal(virtual.props.style.height, 300);
  virtual.props.onScroll({ target: { scrollTop: 29 * 52 } });
  app.requestRender();
  assert.ok(runButtons().some((node) => textOf(node).includes('run-29')));
});

test('client subscribes to SSE for live status and jobs and falls back to polling when unavailable', async () => {
  const liveApp = bootClient({ sse: 'open' });
  await flush();
  liveApp.requestRender();
  assert.ok(liveApp.fetchCalls.some((call) => call.url.includes('/events?cursor=0')));
  assert.match(textOf(liveApp.tree), /Live SSE/);
  const statusCallsBefore = liveApp.fetchCalls.filter((call) => call.url.includes('/wings/status')).length;
  liveApp.pushSse({
    id: 1,
    event: 'request.matched',
    data: {
      schema: 'wings-event/v1', seq: 1, id: 1, type: 'request.matched', event: 'request.matched',
      instance: 'default', scope: 'agent-agent-a', scopeLevel: 'agent', context: { agent: 'agent-a' }, requestId: 'sse-req-1', jobId: null,
      data: { requestId: 'sse-req-1', protocol: 'openai', model: 'm', stream: false },
    },
  });
  liveApp.pushSse({
    id: 2,
    event: 'response.completed',
    data: {
      schema: 'wings-event/v1', seq: 2, id: 2, type: 'response.completed', event: 'response.completed',
      instance: 'default', scope: 'agent-agent-a', scopeLevel: 'agent', context: { agent: 'agent-a' }, requestId: 'sse-req-1', jobId: null,
      data: { requestId: 'sse-req-1', protocol: 'openai', model: 'm', status: 200, stream: false, usage: { input: 4, cached: 0, output: 6, cost: 0.002 }, bytes: { request: 10, response: 20, total: 30 }, elapsedMs: 12 },
    },
  });
  await flush();
  liveApp.requestRender();
  assert.match(textOf(liveApp.tree), /4 \/ 0 \/ 6/);
  assert.equal(liveApp.fetchCalls.filter((call) => call.url.includes('/wings/status')).length, statusCallsBefore, 'SSE should avoid status polling');
  button(liveApp.tree, 'Jobs').props.onClick();
  await flush();
  liveApp.requestRender();
  liveApp.pushSse({
    id: 3,
    event: 'job.running',
    data: {
      schema: 'wings-event/v1', seq: 3, id: 3, type: 'job.running', event: 'job.running',
      instance: 'default', scope: 'workspace-ws-live', scopeLevel: 'workspace', context: { workspace: 'ws-live' },
      requestId: null, jobId: 'job-live-1', data: { jobId: 'job-live-1', runId: 'run-live-1', status: 'running', lane: 'job' },
    },
  });
  await flush();
  liveApp.requestRender();
  assert.match(textOf(liveApp.tree), /job-live-1/);
  liveApp.closeSse();

  const fallbackApp = bootClient({ sse: 'fail' });
  await flush();
  fallbackApp.requestRender();
  assert.ok(fallbackApp.fetchCalls.some((call) => call.url.includes('/events?cursor=0')));
  assert.ok(fallbackApp.fetchCalls.some((call) => call.url.includes('/wings/status')));
  assert.match(textOf(fallbackApp.tree), /Polling/);
});

test('config.reloaded refreshes the active instance after an instance switch', async () => {
  const app = bootClient({
    sse: 'open',
    instances: [
      { id: 'default', instanceId: 'default', root: '/tmp/wings-fixture', active: true, scopedAudit: false, scopeCount: 0 },
      { id: 'alpha', instanceId: 'alpha', root: '/tmp/wings-alpha', active: false, scopedAudit: false, scopeCount: 0 },
    ],
  });
  await flush(20);
  app.requestRender();
  const instanceSelect = walk(app.tree).find((node) => node.type === 'select' && node.props['aria-label'] === 'Instance');
  assert.ok(instanceSelect);
  instanceSelect.props.onChange({ target: { value: 'alpha' } });
  app.requestRender();
  await flush(20);
  app.requestRender();
  const before = app.fetchCalls.filter((call) => call.url.includes('/config')).length;
  app.pushSse({
    id: 5,
    event: 'config.reloaded',
    data: {
      schema: 'wings-event/v1', seq: 5, id: 5, type: 'config.reloaded', event: 'config.reloaded',
      instance: 'alpha', requestId: null, jobId: null, data: { reason: 'settings-apply' },
    },
  });
  await flush(20);
  app.requestRender();
  const refreshed = app.fetchCalls.filter((call) => call.url.includes('/config')).slice(before);
  assert.ok(refreshed.some((call) => call.url.includes('instance=alpha')), 'config event refreshes the selected instance');
  app.closeSse();
});

test('request inspector keeps the chosen ID through live inserts and filters without touching audit', async () => {
  const app = bootClient();
  await flush();
  const push = async (id, status) => {
    app.pushSse({ id, event: 'response.completed', data: {
      seq: id, requestId: 'row-' + id, data: { model: 'demo', status },
    } });
    await flush();
    app.requestRender();
  };
  const find = (cls) => walk(app.tree).find(node => node.props?.className === cls);
  await push(1, 503);
  walk(find('wf-requests')).find(node => node.type === 'button').props.onClick();
  await push(2, 200);
  assert.match(textOf(find('wf-facts')), /row-1/);
  const filter = () => walk(find('wf-find')).find(node => node.type === 'input');
  filter().props.onChange({ target: { value: 'ROW-2' } });
  app.requestRender();
  assert.match(textOf(find('wf-facts')), /row-2/);
  filter().props.onChange({ target: { value: '' } });
  app.requestRender();
  walk(find('wf-find')).find(node => node.type === 'button').props.onClick();
  app.requestRender();
  assert.match(textOf(find('wf-facts')), /503/);
  assert.equal(walk(find('wf-requests')).filter(node => node.type === 'button').length, 1);
  assert.ok(button(app.tree, 'Apply'));
});

test('control index targets visible headings and leaves the fields mounted', async () => {
  const app = bootClient();
  await flush();
  button(app.tree, 'Control').props.onClick();
  await flush();
  app.requestRender();
  button(app.tree, 'Advanced settings').props.onClick();
  await flush();
  app.requestRender();
  const headings = walk(app.tree).filter(node => node.props?.['data-jump']);
  const links = walk(walk(app.tree).find(node => node.type === 'nav')).filter(node => node.type === 'button');
  assert.equal(links.length, 10);
  assert.deepEqual(links.map(textOf), headings.map(textOf));
});
