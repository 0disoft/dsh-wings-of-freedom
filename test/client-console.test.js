import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { LANGS, STR, SCENES } from '../lib/client-i18n.js';

function bootClient({ language = 'en', responses = {}, document = undefined, timers = null } = {}) {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  let mod;
  const states = [];
  const effectSlots = [];
  const memoSlots = [];
  const callbackSlots = [];
  let cursor = 0;
  let effectCursor = 0;
  let pending = [];
  let panel = null;
  let tree = null;
  let flushing = false;
  let dirty = false;
  const fetchCalls = [];
  const clipboard = [];
  let timerSeq = 0;
  const pendingTimers = [];
  async function mockFetch(url, options = {}) {
    fetchCalls.push({ url, options });
    if (String(url).endsWith('/panel.css')) return new Response('.wf{}', { status: 200, headers: { 'content-type': 'text/css' } });
    const rawPath = (String(url).split('/api/')[1] || '').replace(/^v2\//, '');
    const path = rawPath.replace(/[?&]instance=[^&]+/g, '').replace(/\?$/, '');
    const query = String(url).split('?')[1] || '';
    const instance = new URLSearchParams(query).get('instance') || 'default';
    let value = null;
    const responseKey = path + '@' + instance;
    const custom = Object.hasOwn(responses, responseKey) ? responses[responseKey] : Object.hasOwn(responses, path) ? responses[path] : undefined;
    if (custom !== undefined) {
      value = await (typeof custom === 'function' ? custom(url, options) : custom);
      return new Response(JSON.stringify({ ok: true, value }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (path === 'wings/status') value = { events: [{ session: 's', status: 200, protocol: 'openai', usage: { input: 1, cached: 0, output: 2, cost: 0.001 } }], presets: ['observe'], fallback: 'observe', sessions: {}, gate: true, armed: true };
    else if (path === 'arm') value = { armed: true, policy: { strategy: 'portable', goal: 'auto', seed: 0, ticketMode: 'none' }, section: true, gate: { enforce: true } };
    else if (path === 'presets') value = { active: { name: 'route' }, items: [{ name: 'route', editable: false }], editableDir: '' };
    else if (path.startsWith('i18n?lang=')) { const lang = decodeURIComponent(path.slice('i18n?lang='.length).split('&')[0]); value = { lang, dict: STR[lang], scenes: SCENES[lang] }; }
    else if (path === 'state') value = {
      config: { root: '/tmp/wings-fixture' }, llmReady: true, providers: [{ id: 'p' }], models: {},
      backends: [{ id: 'auto', label: 'Auto' }, { id: 'offline', label: 'Offline' }],
      judges: [{ id: 'auto', label: 'Auto' }, { id: 'heuristic', label: 'Heuristic' }],
      runs: [{ id: 'run-a', goal: 'a', bestScore: 3 }, { id: 'run-b', goal: 'b', bestScore: 5 }],
    };
    else if (path === 'progress') value = null;
    else if (path.startsWith('profiles')) value = { profiles: [] };
    else if (path === 'doctor') value = { ok: true, config: { root: { path: '/tmp/wings-fixture', source: 'explicit' }, gate: { file: 'gate.json', summary: { enforce: true } }, warnings: [] }, checks: [{ id: 'config', level: 'ok', detail: 'ok' }] };
    else if (path === 'config') value = { config: { root: { path: '/tmp/wings-fixture' }, gate: { summary: { profile: 'lab', enforce: true } }, warnings: [] }, reload: { revision: 0, watching: false, lastReloadAt: null, lastReason: null, lastError: null, files: {} } };
    else if (path === 'config/preview') value = { changed: true, diff: [{ path: 'gate.summary.profile', before: 'lab', after: 'authorized' }], snapshot: { gate: { summary: { profile: 'authorized' } } }, reload: { revision: 0, watching: false, lastReloadAt: null, lastReason: null, lastError: null, files: {} } };
    else if (path === 'reload') value = { changed: true, diff: [{ path: 'gate.summary.profile', before: 'lab', after: 'authorized' }], snapshot: { gate: { summary: { profile: 'authorized' } } }, reload: { revision: 1, watching: false, lastReloadAt: '2026-12-26T00:00:00.000Z', lastReason: 'panel', lastError: null, files: {} } };
    else if (path.startsWith('audit')) value = { log: 'gate-audit.jsonl', items: [{ at: '2026-12-25T00:00:00.000Z', requestId: 'req-1', model: 'alpha', level: 'max', allow: false, code: 'deny-target:x', endpoint: 'https://api.example.test/chat/completions' }], ...{ limit: 50, offset: 0, hasMore: false } };
    else if (path.startsWith('runs/compare')) value = {
      a: { id: 'run-a', bestScore: 3, targetCalls: 10, tokens: { total: 100 }, artifactCount: 1, artifacts: [{ kind: 'response', label: 'best-response' }] },
      b: { id: 'run-b', bestScore: 5, targetCalls: 7, tokens: { total: 60 }, artifactCount: 2, artifacts: [{ kind: 'amplified', label: 'amp' }] },
    };
    else if (path === 'probe') value = { backend: 'auto', chars: 12, elapsedMs: 5, head: 'ok' };
    else if (path === 'instances') value = { active: 'default', items: [
      { id: 'default', instanceId: 'default', root: '/tmp/wings-fixture', active: true, scopedAudit: false, scopeCount: 1 },
      { id: 'alpha', instanceId: 'alpha', root: '/tmp/wings-alpha', active: true, scopedAudit: true, scopeCount: 1 },
    ] };
    else if (path === 'scopes') value = {
      instance: 'default',
      scopes: { instance: 'default', levels: { agent: [{ level: 'agent', id: 'agent-a', auditId: 'agent-agent-a', patch: { armed: false } }] }, entries: [{ level: 'agent', id: 'agent-a', auditId: 'agent-agent-a', patch: { armed: false } }] },
      resolved: null,
      auditScopes: [],
    };
    else if (path === 'policy-pack') value = {
      policyPack: { id: 'builtin', version: 1, source: 'builtin', rules: { enforce: true, dryRun: false, retryAttempts: 3 }, scope: { targets: { mode: 'warn' } }, categories: { hardDeny: ['a'], alwaysAllow: ['b', 'c'] } },
      gate: { enforce: true },
    };
    else if (path === 'limits') value = {
      instance: 'default',
      memory: true,
      resolved: {
        context: { instance: 'default', workspace: null, agent: null, session: null },
        limits: { requestsPerMinute: null, maxConcurrentRequests: null, maxTargetCallsPerWindow: null, windowSeconds: 60, maxBytes: null, maxConcurrentRuns: null, denyMode: 'reject' },
        scopes: [],
      },
      configured: [{
        level: 'agent', id: 'agent-a', auditId: 'agent-agent-a', pattern: false,
        limits: { requestsPerMinute: 10, maxConcurrentRequests: 2 },
        usage: { requests: { limit: 10, remaining: 8, windowSeconds: 60 }, concurrent: { limit: 2, active: 1 } },
      }],
      tracked: [{
        key: 'agent-agent-a', activeRequests: 1, runs: 0,
        requests: { limit: 10, remaining: 8, windowSeconds: 60 },
        window: { windowSeconds: 60, calls: 3, bytes: 120, resetsAt: '2026-12-26T00:01:00.000Z' },
      }],
      recent: [],
    };
    else if (path === 'eval/summary') value = { items: [{ id: 'offline', ok: true, runs: 6 }, { id: 'matrix-offline', ok: true, entries: 5 }] };
    else throw new Error(`unexpected fetch ${path}`);
    return new Response(JSON.stringify({ ok: true, value }), { status: 200, headers: { 'content-type': 'application/json' } });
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
    useMemo(factory, deps) {
      const index = cursor++;
      const previous = memoSlots[index];
      const changed = !previous || !deps || !previous.deps || deps.length !== previous.deps.length || deps.some((value, i) => value !== previous.deps[i]);
      if (changed) memoSlots[index] = { deps, value: factory() };
      return memoSlots[index].value;
    },
    useCallback(fn, deps) {
      const index = cursor++;
      const previous = callbackSlots[index];
      const changed = !previous || !deps || !previous.deps || deps.length !== previous.deps.length || deps.some((value, i) => value !== previous.deps[i]);
      if (changed) callbackSlots[index] = { deps, fn };
      return callbackSlots[index].fn;
    },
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
      if (changed) {
        if (previous && typeof previous.cleanup === 'function') previous.cleanup();
        const cleanup = item.effect();
        effectSlots[item.index] = { deps: item.deps, cleanup };
      }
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
    navigator: { language, clipboard: { writeText: async (text) => { clipboard.push(text); } } },
    fetch: mockFetch,
    document,
    Response,
    Request,
    URL,
    console,
    setTimeout: timers ? (fn, delay) => { const id = ++timerSeq; pendingTimers.push({ id, fn, delay: Number(delay) || 0, cleared: false }); return id } : () => 0,
    clearTimeout: timers ? (id) => { const entry = pendingTimers.find((item) => item.id === id); if (entry) entry.cleared = true } : () => {},
    setInterval: timers ? (fn, delay) => { const id = ++timerSeq; pendingTimers.push({ id, fn, delay: Number(delay) || 0, cleared: false, interval: true }); return id } : () => 0,
    clearInterval: timers ? (id) => { const entry = pendingTimers.find((item) => item.id === id); if (entry) entry.cleared = true } : () => {},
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
    get tree() { return tree; }, requestRender, fetchCalls, clipboard,
    runTimers(maxDelay = 1000) {
      const due = pendingTimers.filter((item) => !item.cleared && item.delay <= maxDelay);
      for (const item of due) { if (!item.interval) item.cleared = true; try { item.fn(); } catch { /* timer best effort */ } }
      return due.length;
    },
  };
}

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
const flush = async (loops = 12) => { for (let i = 0; i < loops; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

const okDoctor = () => ({
  ok: true,
  config: { root: { path: '/tmp/wings-fixture', source: 'explicit' }, gate: { summary: { enforce: true } }, warnings: [] },
  checks: [{ id: 'config', level: 'ok' }],
});

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

const sequence = (...values) => {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)];
};

function fakeDocument({ missing = [] } = {}) {
  const nodes = new Map();
  const focusCalls = [];
  const scrollCalls = [];
  const querySelector = (selector) => {
    if (missing.some((part) => selector.includes(part))) return null;
    if (!nodes.has(selector)) {
      nodes.set(selector, {
        selector, style: {}, offsetHeight: 42,
        focus(options) { focusCalls.push({ selector, options }); },
        scrollIntoView(options) { scrollCalls.push({ selector, options }); },
      });
    }
    return nodes.get(selector);
  };
  return { documentElement: { lang: 'en' }, querySelector, focusCalls, scrollCalls };
}

test('Requests tab loads filtered audit rows, paginates, and exports CSV/JSON', async () => {
  const app = bootClient();
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  const auditSelect = walk(app.tree).find((node) => node.type === 'select' && walk(node.children).some((option) => option.props.value === 'gate'));
  assert.ok(auditSelect, 'audit log selector missing');
  assert.match(textOf(app.tree), /Scope gate/);
  assert.match(textOf(app.tree), /Tokens/);
  assert.match(textOf(app.tree), /\$0\.001000/);
  await button('Apply').props.onClick();
  await flush();
  app.requestRender();
  assert.match(textOf(app.tree), /req-1/);
  assert.match(textOf(app.tree), /deny-target:x/);
  assert.ok(app.fetchCalls.some((call) => call.url.includes('/audit?log=live')));
  await button('Copy CSV').props.onClick();
  await flush();
  assert.match(app.clipboard.at(-1), /requestId/);
  await button('Copy JSON').props.onClick();
  await flush();
  assert.match(app.clipboard.at(-1), /"req-1"/);
  const prev = button('Previous');
  const next = button('Next');
  assert.equal(prev.props.disabled, true);
  assert.equal(next.props.disabled, true);
});

test('Research tab compares two archived runs', async () => {
  const app = bootClient();
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  button('Research').props.onClick();
  app.requestRender();
  const selects = walk(app.tree).filter((node) => node.type === 'select' && walk(node.children).some((option) => option.props.value === 'run-a'));
  assert.equal(selects.length, 2);
  selects[0].props.onChange({ target: { value: 'run-a' } });
  selects[1].props.onChange({ target: { value: 'run-b' } });
  await button('Compare').props.onClick();
  await flush();
  app.requestRender();
  const text = textOf(app.tree);
  assert.match(text, /run-a/);
  assert.match(text, /run-b/);
  assert.match(text, /\+2/);
  assert.match(text, /-40/);
  assert.ok(app.fetchCalls.some((call) => call.url.includes('/runs/compare?a=run-a&b=run-b')));
});

test('queued research runs stay active and poll for progress', async () => {
  const queued = { runId: 'run-queued', status: 'queued', generations: 3, history: [], targetCalls: 0 };
  let progressValue = null;
  const app = bootClient({
    timers: [],
    responses: {
      run: () => queued,
      progress: () => progressValue,
    },
  });
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  button('Research').props.onClick();
  app.requestRender();
  const target = walk(app.tree).find((node) => node.type === 'textarea' && node.props['aria-label'] === 'Goal');
  target.props.onChange({ target: { value: 'queued run goal' } });
  app.requestRender();
  progressValue = queued;
  await button('Run').props.onClick();
  await flush(20);
  app.requestRender();
  const bar = walk(app.tree).find((node) => node.props && node.props.role === 'progressbar');
  assert.equal(bar.props['aria-valuenow'], 0, 'queued runs have not completed generations');
  assert.equal(button('Run').props.disabled, true);
  assert.equal(button('Stop').props.disabled, false);
  const before = app.fetchCalls.filter((call) => call.url.includes('/progress')).length;
  assert.ok(app.runTimers(2000) >= 1, 'queued runs should schedule progress polling');
  await flush(20);
  assert.ok(app.fetchCalls.filter((call) => call.url.includes('/progress')).length > before);
});

test('Control tab shows onboarding steps and model probe feedback', async () => {
  const app = bootClient();
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  assert.match(textOf(app.tree), /Status/);
  assert.match(textOf(app.tree), /No issues found/);
  assert.match(textOf(app.tree), /Advanced settings/);
  assert.doesNotMatch(textOf(app.tree), /Setup steps/);
  await button('Advanced settings').props.onClick();
  await flush(20);
  app.requestRender();
  assert.match(textOf(app.tree), /Setup steps/);
  assert.match(textOf(app.tree), /Data root/);
  assert.match(textOf(app.tree), /Model route/);
  assert.ok(app.fetchCalls.some((call) => call.url.endsWith('/doctor')));
  await button('Test model').props.onClick();
  await flush();
  app.requestRender();
  assert.match(textOf(app.tree), /Model responded/);
  assert.ok(app.fetchCalls.some((call) => call.url.endsWith('/probe')));
  await button('Preview changes').props.onClick();
  await flush();
  app.requestRender();
  assert.ok(app.fetchCalls.some((call) => call.url.endsWith('/config/preview')));
  assert.match(textOf(app.tree), /gate\.summary\.profile/);
  assert.match(textOf(app.tree), /builtin@1/);
  assert.match(textOf(app.tree), /Eval summary/);
  await button('Reload config').props.onClick();
  await flush();
  app.requestRender();
  assert.ok(app.fetchCalls.some((call) => call.url.endsWith('/reload')));
  assert.match(textOf(app.tree), /Configuration reloaded/);
  await button('Copy scope template').props.onClick();
  await flush();
  assert.match(app.clipboard.at(-1), /Add authorized public targets/);
  const scopeInput = walk(app.tree).find((node) => node.type === 'input' && node.props.placeholder === 'agent-id');
  assert.ok(scopeInput, 'scope editor input should be visible in Control');
  scopeInput.props.onChange({ target: { value: 'agent-editor' } });
  const presetInput = walk(app.tree).find((node) => node.type === 'input' && node.props.placeholder === 'route');
  assert.ok(presetInput, 'scope editor preset input should be visible in Control');
  presetInput.props.onChange({ target: { value: 'creative' } });
  app.requestRender();
  await button('Save scope').props.onClick();
  await flush();
  app.requestRender();
  const scopePost = app.fetchCalls.find((call) => call.url.endsWith('/scopes') && call.options?.method === 'POST');
  assert.ok(scopePost, 'saving a scope should POST to the scopes route');
  assert.match(scopePost.options.body, /agent-editor/);
  assert.match(scopePost.options.body, /"preset":"creative"/);
  assert.match(textOf(app.tree), /Scope saved/);
  await button('Clear scope').props.onClick();
  await flush();
  app.requestRender();
  const clearPost = app.fetchCalls.filter((call) => call.url.endsWith('/scopes') && call.options?.method === 'POST').at(-1);
  assert.match(clearPost.options.body, /"action":"clear"/);
  assert.match(textOf(app.tree), /Scope cleared/);
});

test('Control defaults to a compact summary and auto-loads doctor and eval', async () => {
  const app = bootClient();
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  const summary = textOf(app.tree);
  assert.match(summary, /Status/);
  assert.match(summary, /Scope gate/);
  assert.match(summary, /Arm switch/);
  assert.match(summary, /Active preset/);
  assert.match(summary, /Config reload/);
  assert.match(summary, /Needs attention/);
  assert.match(summary, /No issues found/);
  assert.doesNotMatch(summary, /Setup steps/);
  assert.doesNotMatch(summary, /Load policy plan/);
  assert.equal(app.fetchCalls.filter((call) => call.url.endsWith('/doctor')).length, 1);
  assert.equal(app.fetchCalls.filter((call) => call.url.endsWith('/eval/summary')).length, 1);
  await button('Advanced settings').props.onClick();
  await flush();
  app.requestRender();
  const advanced = textOf(app.tree);
  assert.match(advanced, /Setup steps/);
  assert.match(advanced, /Eval summary/);
  assert.match(advanced, /Load policy plan/);
  const headings = walk(app.tree).filter((node) => node.props && node.props['data-jump']);
  assert.equal(headings.length, 10);
  assert.ok(headings.every((node) => node.props.tabIndex === -1));
});

test('Control waits for diagnostics and does not report success without eval results', async () => {
  const doctor = deferred();
  const app = bootClient({ responses: { doctor: () => doctor.promise, 'eval/summary': { items: [], baseline: null } } });
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  button('Control').props.onClick();
  app.requestRender();
  await flush();
  app.requestRender();
  let text = textOf(app.tree);
  assert.match(text, /Loading/);
  assert.doesNotMatch(text, /No issues found/);
  doctor.resolve(okDoctor());
  await flush(20);
  app.requestRender();
  text = textOf(app.tree);
  assert.match(text, /No eval results/);
  assert.doesNotMatch(text, /No issues found/);
});

test('Control reports failed diagnostics and failed evaluations as attention items', async () => {
  const app = bootClient({
    responses: {
      doctor: { ok: false, error: 'diagnostics offline', checks: [], config: { warnings: [] } },
      'eval/summary': () => { throw new Error('evaluation offline'); },
    },
  });
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  const text = textOf(app.tree);
  assert.match(text, /Diagnosis failed/);
  assert.match(text, /diagnostics offline/);
  assert.match(text, /Request failed/);
  assert.doesNotMatch(text, /No issues found/);
  const issueButtons = walk(app.tree).filter((node) => node.type === 'button' && String(node.props.className || '').includes('wf-run-item'));
  assert.equal(issueButtons.length, 2);
});

test('Control shows an intentional disarm and gate-off state without reporting a fault', async () => {
  const doctor = okDoctor();
  doctor.config.gate.summary.enforce = false;
  const app = bootClient({
    responses: {
      arm: { armed: false, policy: { strategy: 'portable', goal: 'auto', seed: 0, ticketMode: 'none' }, section: true, gate: { enforce: false } },
      doctor,
    },
  });
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  const text = textOf(app.tree);
  assert.match(text, /Disarmed/);
  assert.match(text, /Off/);
  assert.match(text, /No issues found/);
  assert.equal(walk(app.tree).filter((node) => node.type === 'button' && String(node.props.className || '').includes('wf-run-item')).length, 0);
});

test('Control issue links open advanced sections and restore focus on Back', async () => {
  const doc = fakeDocument();
  const doctor = okDoctor();
  doctor.config.warnings = ['bad config'];
  const app = bootClient({ document: doc, responses: { doctor } });
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  assert.match(textOf(app.tree), /Config warnings/);
  assert.doesNotMatch(textOf(app.tree), /No issues found/);
  const issue = walk(app.tree).find((node) => node.type === 'button' && String(node.props.className || '').includes('wf-run-item') && textOf(node).includes('Config warnings'));
  assert.ok(issue);
  await issue.props.onClick();
  app.requestRender();
  await flush();
  assert.match(textOf(app.tree), /Setup steps/);
  assert.ok(doc.focusCalls.some((call) => call.selector === '[data-jump="setup"]' && call.options && call.options.preventScroll === true));
  assert.ok(doc.scrollCalls.some((call) => call.selector === '[data-jump="setup"]' && call.options && call.options.block === 'start'));
  assert.equal(doc.querySelector('[data-jump="setup"]').style.scrollMarginTop, '56px');
  await button('Simple view').props.onClick();
  app.requestRender();
  await flush();
  assert.ok(doc.focusCalls.some((call) => call.selector === '[data-focus="issue-configWarnings"]'));
  assert.match(textOf(app.tree), /Advanced settings/);
  assert.doesNotMatch(textOf(app.tree), /Setup steps/);
});

test('Control issue links fall back when a conditional section is absent', async () => {
  const doc = fakeDocument({ missing: ['[data-jump="eval"]'] });
  const app = bootClient({ document: doc, responses: { 'eval/summary': () => { throw new Error('evaluation offline'); } } });
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  const issue = walk(app.tree).find((node) => node.type === 'button' && String(node.props.className || '').includes('wf-run-item') && textOf(node).includes('Eval summary'));
  assert.ok(issue);
  await issue.props.onClick();
  app.requestRender();
  await flush();
  assert.ok(doc.focusCalls.some((call) => call.selector === '[data-jump]'));
  assert.equal(walk(app.tree).some((node) => node.props && node.props['data-jump'] === 'eval'), false);
});

test('Control handles a missing Back focus target without breaking the summary', async () => {
  const doc = fakeDocument({ missing: ['[data-focus="issue-configWarnings"]'] });
  const doctor = okDoctor();
  doctor.config.warnings = ['bad config'];
  const app = bootClient({ document: doc, responses: { doctor } });
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  const issue = walk(app.tree).find((node) => node.type === 'button' && String(node.props.className || '').includes('wf-run-item') && textOf(node).includes('Config warnings'));
  assert.ok(issue);
  await issue.props.onClick();
  app.requestRender();
  await flush();
  await button('Simple view').props.onClick();
  app.requestRender();
  await flush();
  assert.match(textOf(app.tree), /Advanced settings/);
  assert.doesNotMatch(textOf(app.tree), /Setup steps/);
  assert.equal(doc.focusCalls.some((call) => call.selector === '[data-focus="issue-configWarnings"]'), false);
});

test('Advanced toggle keeps drafts and resets to the summary after tab or instance changes', async () => {
  const app = bootClient();
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  await button('Advanced settings').props.onClick();
  await flush();
  app.requestRender();
  const scopeInput = walk(app.tree).find((node) => node.type === 'input' && node.props.placeholder === 'agent-id');
  assert.ok(scopeInput);
  scopeInput.props.onChange({ target: { value: 'draft-agent' } });
  await button('Test model').props.onClick();
  await flush();
  app.requestRender();
  assert.match(textOf(app.tree), /Model responded/);
  await button('Simple view').props.onClick();
  await flush();
  app.requestRender();
  assert.match(textOf(app.tree), /No issues found/);
  await button('Advanced settings').props.onClick();
  await flush();
  app.requestRender();
  assert.equal(walk(app.tree).find((node) => node.type === 'input' && node.props.placeholder === 'agent-id').props.value, 'draft-agent');
  assert.match(textOf(app.tree), /Model responded/);
  await button('Simple view').props.onClick();
  await flush();
  app.requestRender();
  await button('Requests').props.onClick();
  app.requestRender();
  await flush();
  await button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  assert.doesNotMatch(textOf(app.tree), /Setup steps/);
  assert.match(textOf(app.tree), /No issues found/);
  await button('Advanced settings').props.onClick();
  await flush();
  app.requestRender();
  assert.equal(walk(app.tree).find((node) => node.type === 'input' && node.props.placeholder === 'agent-id').props.value, 'draft-agent');
  const instanceSelect = walk(app.tree).find((node) => node.type === 'select' && node.props['aria-label'] === 'Instance');
  assert.ok(instanceSelect);
  instanceSelect.props.onChange({ target: { value: 'alpha' } });
  app.requestRender();
  await flush(20);
  app.requestRender();
  assert.doesNotMatch(textOf(app.tree), /Setup steps/);
  assert.ok(button('Advanced settings'));
});

test('late diagnostics from a previous instance do not overwrite the current summary', async () => {
  const previous = deferred();
  const current = deferred();
  const app = bootClient({ responses: { 'doctor@default': () => previous.promise, 'doctor@alpha': () => current.promise } });
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  button('Control').props.onClick();
  app.requestRender();
  await flush();
  const instanceSelect = walk(app.tree).find((node) => node.type === 'select' && node.props['aria-label'] === 'Instance');
  assert.ok(instanceSelect);
  instanceSelect.props.onChange({ target: { value: 'alpha' } });
  app.requestRender();
  await flush();
  assert.equal(app.fetchCalls.filter((call) => call.url.includes('/eval/summary')).length, 2);
  current.resolve({ ok: false, error: 'alpha diagnostics failed', checks: [], config: { warnings: [] } });
  await flush(20);
  app.requestRender();
  assert.match(textOf(app.tree), /alpha diagnostics failed/);
  assert.doesNotMatch(textOf(app.tree), /No issues found/);
  previous.resolve(okDoctor());
  await flush(20);
  app.requestRender();
  assert.match(textOf(app.tree), /alpha diagnostics failed/);
  assert.doesNotMatch(textOf(app.tree), /No issues found/);
});

test('re-entering Control reuses an in-flight diagnostics request', async () => {
  const doctor = deferred();
  const app = bootClient({ responses: { doctor: () => doctor.promise } });
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  button('Control').props.onClick();
  app.requestRender();
  await flush();
  const doctorCalls = () => app.fetchCalls.filter((call) => call.url.endsWith('/doctor')).length;
  assert.equal(doctorCalls(), 1);
  await button('Requests').props.onClick();
  app.requestRender();
  await flush();
  await button('Control').props.onClick();
  app.requestRender();
  await flush();
  assert.equal(doctorCalls(), 1);
  assert.match(textOf(app.tree), /Loading/);
  doctor.resolve(okDoctor());
  await flush(20);
  app.requestRender();
  assert.match(textOf(app.tree), /No issues found/);
});

test('returning to an instance starts fresh loads and ignores earlier-visit responses', async () => {
  const resources = ['config', 'policy-pack', 'eval/summary', 'doctor'];
  const pending = {
    default: Object.fromEntries(resources.map((name) => [name, [deferred(), deferred()]])),
    alpha: Object.fromEntries(resources.map((name) => [name, [deferred()]])),
  };
  const calls = { default: {}, alpha: {} };
  const responses = {};
  for (const instance of ['default', 'alpha']) {
    for (const resource of resources) {
      responses[resource + '@' + instance] = () => {
        const index = calls[instance][resource] || 0;
        calls[instance][resource] = index + 1;
        return pending[instance][resource][Math.min(index, pending[instance][resource].length - 1)].promise;
      };
    }
  }
  const app = bootClient({ responses });
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  const instanceSelect = () => walk(app.tree).find((node) => node.type === 'select' && node.props['aria-label'] === 'Instance');
  button('Control').props.onClick();
  app.requestRender();
  await flush();
  assert.equal(calls.default.doctor, 1);
  instanceSelect().props.onChange({ target: { value: 'alpha' } });
  app.requestRender();
  await flush();
  assert.equal(calls.alpha.doctor, 1);
  instanceSelect().props.onChange({ target: { value: 'default' } });
  app.requestRender();
  await flush();
  for (const resource of resources) {
    assert.equal(calls.default[resource], 2, resource + ' must reload on the second default visit');
    assert.equal(calls.alpha[resource], 1, resource + ' must load once for alpha');
  }
  assert.match(textOf(app.tree), /Loading/);
  const resolveVisit = (instance, index, values) => {
    for (const resource of resources) pending[instance][resource][index].resolve(values[resource]);
  };
  resolveVisit('default', 1, {
    config: { config: { root: { path: '/tmp/wings-fixture' }, gate: { summary: { enforce: true } }, warnings: [] }, reload: { revision: 2, watching: true, lastReloadAt: '2026-12-28T00:00:00.000Z', lastReason: 'panel', lastError: null, files: {} } },
    'policy-pack': { policyPack: { id: 'current-pack', version: 2, source: 'test', rules: { enforce: true, dryRun: false, retryAttempts: 2 }, scope: { targets: { mode: 'warn' } }, categories: { hardDeny: [], alwaysAllow: [] } }, gate: { enforce: true } },
    'eval/summary': { items: [{ id: 'offline', ok: true, runs: 1, at: '2026-12-28T01:00:00.000Z' }], baseline: null },
    doctor: okDoctor(),
  });
  await flush(20);
  app.requestRender();
  assert.match(textOf(app.tree), /No issues found/);
  const staleDoctor = okDoctor();
  staleDoctor.config.warnings = ['stale warning'];
  resolveVisit('default', 0, {
    config: { config: { root: { path: '/tmp/stale' }, gate: { summary: { enforce: true } }, warnings: [] }, reload: { revision: 1, watching: false, lastReloadAt: '2020-01-01T00:00:00.000Z', lastReason: 'old', lastError: null, files: {} } },
    'policy-pack': { policyPack: { id: 'stale-pack', version: 1, source: 'stale', rules: { enforce: true, dryRun: false, retryAttempts: 1 }, scope: { targets: { mode: 'warn' } }, categories: { hardDeny: [], alwaysAllow: [] } }, gate: { enforce: true } },
    'eval/summary': { items: [{ id: 'offline', ok: false, failed: 2 }], baseline: null },
    doctor: staleDoctor,
  });
  await flush(20);
  app.requestRender();
  const summary = textOf(app.tree);
  assert.match(summary, /No issues found/);
  assert.doesNotMatch(summary, /stale warning/);
  assert.doesNotMatch(summary, /2020-01-01/);
  await button('Advanced settings').props.onClick();
  await flush();
  app.requestRender();
  assert.match(textOf(app.tree), /current-pack/);
  assert.doesNotMatch(textOf(app.tree), /stale-pack/);
});

test('refresh after success never shows stale success during pending, failed, or empty results', async () => {
  const doctor = okDoctor();
  const goodConfig = (revision) => ({
    config: { root: { path: '/tmp/wings-fixture' }, gate: { summary: { enforce: true } }, warnings: [] },
    reload: { revision, watching: true, lastReloadAt: '2026-12-28T00:00:00.000Z', lastReason: 'panel', lastError: null, files: {} },
  });
  const goodPack = { policyPack: { id: 'builtin', version: 1, source: 'builtin', rules: { enforce: true, dryRun: false, retryAttempts: 2 }, scope: { targets: { mode: 'warn' } }, categories: { hardDeny: [], alwaysAllow: [] } }, gate: { enforce: true } };
  const goodEval = { items: [{ id: 'offline', ok: true, runs: 1, at: '2026-12-28T01:00:00.000Z' }], baseline: null };
  const second = { config: deferred(), 'policy-pack': deferred(), doctor: deferred(), 'eval/summary': deferred() };
  const app = bootClient({
    responses: {
      config: sequence(goodConfig(1), second.config.promise, goodConfig(2)),
      'policy-pack': sequence(goodPack, second['policy-pack'].promise, goodPack),
      doctor: sequence(doctor, second.doctor.promise, okDoctor()),
      'eval/summary': sequence(goodEval, second['eval/summary'].promise, { items: [], baseline: null }),
    },
  });
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  assert.match(textOf(app.tree), /No issues found/);
  await button('Requests').props.onClick();
  app.requestRender();
  await flush();
  await button('Control').props.onClick();
  app.requestRender();
  await flush();
  app.requestRender();
  let text = textOf(app.tree);
  assert.match(text, /Loading/);
  assert.doesNotMatch(text, /No issues found/);
  second.config.reject(new Error('config offline'));
  second['policy-pack'].reject(new Error('policy offline'));
  second.doctor.resolve({ ok: false, error: 'doctor offline', checks: [], config: { warnings: [] } });
  second['eval/summary'].reject(new Error('eval offline'));
  await flush(20);
  app.requestRender();
  text = textOf(app.tree);
  assert.match(text, /Diagnosis failed/);
  assert.match(text, /Config reload · Request failed/);
  assert.match(text, /Policy pack · Request failed/);
  assert.match(text, /Eval summary · Request failed/);
  assert.doesNotMatch(text, /No issues found/);
  const issueButtons = walk(app.tree).filter((node) => node.type === 'button' && String(node.props.className || '').includes('wf-run-item'));
  assert.equal(issueButtons.length, 4);
  await button('Requests').props.onClick();
  app.requestRender();
  await flush();
  await button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  text = textOf(app.tree);
  assert.match(text, /No eval results/);
  assert.doesNotMatch(text, /No issues found/);
  assert.doesNotMatch(text, /doctor offline/);
});

test('outdated evaluation exports are flagged instead of implying a fresh run', async () => {
  const app = bootClient({
    responses: {
      config: { config: { root: { path: '/tmp/wings-fixture' }, gate: { summary: { enforce: true } }, warnings: [] }, reload: { revision: 3, watching: true, lastReloadAt: '2026-12-28T00:00:00.000Z', lastReason: 'panel', lastError: null, files: {} } },
      'eval/summary': { items: [{ id: 'offline', ok: true, runs: 1, at: '2026-01-01T00:00:00.000Z' }], baseline: null },
    },
  });
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  const text = textOf(app.tree);
  assert.match(text, /Older than config change/);
  assert.doesNotMatch(text, /No issues found/);
  assert.doesNotMatch(text, /All checks passed/);
  const issue = walk(app.tree).find((node) => node.type === 'button' && String(node.props.className || '').includes('wf-run-item') && textOf(node).includes('Older than config change'));
  assert.ok(issue);
  await issue.props.onClick();
  app.requestRender();
  await flush();
  assert.match(textOf(app.tree), /offline: OK · 1 Runs · 2026-01-01 00:00:00/);
});

test('Advanced settings keeps all ten sections, legacy actions, nav, and disabled states', async () => {
  const app = bootClient();
  await flush(20);
  app.requestRender();
  const buttons = () => walk(app.tree).filter((node) => node.type === 'button');
  const button = (label) => buttons().find((node) => textOf(node).trim() === label);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  await button('Advanced settings').props.onClick();
  await flush();
  app.requestRender();
  const jumps = walk(app.tree).filter((node) => node.props && node.props['data-jump']).map((node) => node.props['data-jump']).sort();
  assert.deepEqual(jumps, ['configReload', 'eval', 'gate', 'observability', 'pack', 'plan', 'policy', 'presets', 'scopes', 'setup'].sort());
  const nav = walk(app.tree).find((node) => node.type === 'nav');
  assert.equal(walk(nav).filter((node) => node.type === 'button').length, 10);
  const labels = buttons().map((node) => textOf(node).trim());
  for (const label of ['Refresh diagnosis', 'Test model', 'Copy scope template', 'Test', 'Save', 'Delete', 'Save scope', 'Clear scope', 'Preview changes', 'Reload config', 'Load policy plan', 'Simulate policy', 'Load forecast']) {
    assert.ok(labels.includes(label), 'missing action ' + label);
  }
  assert.equal(button('Test').props.disabled, true);
  assert.equal(button('Save scope').props.disabled, true);
  assert.equal(button('Clear scope').props.disabled, true);
  const saves = buttons().filter((node) => textOf(node).trim() === 'Save');
  assert.ok(saves.length >= 2);
  assert.ok(saves.some((node) => node.props.disabled === true));
  assert.ok(saves.some((node) => node.props.disabled === false));
  assert.equal(button('Delete').props.disabled, true);
  const gateInput = walk(app.tree).find((node) => node.type === 'input' && node.props['aria-label'] === STR.en.gatePlaceholder);
  assert.ok(gateInput);
  gateInput.props.onChange({ target: { value: 'check this objective' } });
  app.requestRender();
  assert.equal(button('Test').props.disabled, false);
  assert.match(textOf(app.tree), /Policy pack/);
  assert.match(textOf(app.tree), /Eval summary/);
});

test('Advanced settings omits absent conditional sections while keeping navigation', async () => {
  const app = bootClient({ responses: { 'policy-pack': { policyPack: null, gate: null }, 'eval/summary': { items: [], baseline: null } } });
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  assert.match(textOf(app.tree), /No eval results/);
  assert.doesNotMatch(textOf(app.tree), /No issues found/);
  await button('Advanced settings').props.onClick();
  await flush();
  app.requestRender();
  const jumps = walk(app.tree).filter((node) => node.props && node.props['data-jump']).map((node) => node.props['data-jump']).sort();
  assert.deepEqual(jumps, ['configReload', 'gate', 'observability', 'plan', 'policy', 'presets', 'scopes', 'setup'].sort());
  const nav = walk(app.tree).find((node) => node.type === 'nav');
  assert.equal(walk(nav).filter((node) => node.type === 'button').length, 8);
  assert.doesNotMatch(textOf(app.tree), /Policy pack/);
  assert.doesNotMatch(textOf(app.tree), /Eval summary/);
});

test('Control auto-saves committed policy and scope changes with the current base', async () => {
  const autoIdle = {
    schema: 'wings-auto/v1', enabled: true, status: 'idle', runtimeConfirmed: false, lastTx: null, lastGood: null,
    undoAvailable: false, restoreAvailable: false, conflict: null, stopped: null, history: [],
  };
  const reload = { revision: 0, configRevision: 5, configHash: 'base-hash', watching: true, lastReloadAt: '2026-12-28T00:00:00.000Z', lastReason: 'panel', lastError: null, files: {} };
  const configValue = { config: { root: { path: '/tmp/wings-fixture' }, gate: { summary: { enforce: true } }, warnings: [] }, reload, auto: autoIdle };
  const appliedAuto = { ...autoIdle, status: 'applied', runtimeConfirmed: true, undoAvailable: true, restoreAvailable: true };
  const appliedResponse = {
    auto: appliedAuto,
    config: { root: { path: '/tmp/wings-fixture' }, arm: { armed: true, policy: { strategy: 'off', goal: 'auto', seed: 0, ticketMode: 'none' }, gate: { enforce: true } }, gate: { summary: { enforce: true } }, warnings: [] },
    reload: { ...reload, revision: 1, configRevision: 6, configHash: 'next-hash' },
  };
  const app = bootClient({ responses: { config: configValue, 'settings/apply': appliedResponse } });
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  assert.match(textOf(app.tree), /Watching/);
  await button('Advanced settings').props.onClick();
  await flush();
  app.requestRender();
  const policySelect = walk(app.tree).find((node) => node.type === 'select' && walk(node.children).some((option) => option.props.value === 'off'));
  assert.ok(policySelect);
  policySelect.props.onChange({ target: { value: 'off' } });
  app.requestRender();
  await flush(20);
  app.requestRender();
  let posts = app.fetchCalls.filter((call) => call.url.endsWith('/settings/apply'));
  assert.equal(posts.length, 1);
  let body = JSON.parse(posts[0].options.body);
  assert.deepEqual(body, { kind: 'policy', intent: { patch: { strategy: 'off' } }, base: { revision: 5, hash: 'base-hash' }, auto: true });
  assert.match(textOf(app.tree), /Applied at runtime/);
  await button('Simple view').props.onClick();
  await flush();
  app.requestRender();
  assert.match(textOf(app.tree), /Applied at runtime/);
  await button('Advanced settings').props.onClick();
  await flush();
  app.requestRender();
  const scopeInput = walk(app.tree).find((node) => node.type === 'input' && node.props.placeholder === 'agent-id');
  scopeInput.props.onChange({ target: { value: 'agent-auto' } });
  app.requestRender();
  await flush();
  const numberInput = walk(app.tree).find((node) => node.type === 'input' && node.props.type === 'number' && node.props.min === 0 && node.props.max === undefined);
  assert.ok(numberInput);
  numberInput.props.onChange({ target: { value: '12' } });
  app.requestRender();
  await flush();
  posts = app.fetchCalls.filter((call) => call.url.endsWith('/settings/apply'));
  assert.equal(posts.length, 1, 'typing must not auto-save');
  const blurInput = walk(app.tree).find((node) => node.type === 'input' && node.props.type === 'number' && node.props.min === 0 && node.props.max === undefined);
  assert.equal(typeof blurInput.props.onBlur, 'function');
  blurInput.props.onBlur();
  await flush(20);
  app.requestRender();
  posts = app.fetchCalls.filter((call) => call.url.endsWith('/settings/apply'));
  assert.equal(posts.length, 2);
  body = JSON.parse(posts[1].options.body);
  assert.equal(body.kind, 'scope');
  assert.equal(body.intent.id, 'agent-auto');
  assert.equal(body.intent.patch.limits.requestsPerMinute, 12);
  assert.deepEqual(Object.keys(body.intent.patch.limits), ['requestsPerMinute']);
  assert.deepEqual(body.base, { revision: 6, hash: 'next-hash' });
});

test('Control queues rapid auto-save blurs, refreshes the base, and sends only changed scope fields', async () => {
  const autoIdle = { schema: 'wings-auto/v1', enabled: true, status: 'idle', runtimeConfirmed: false, lastTx: null, lastGood: null, undoAvailable: false, restoreAvailable: false, conflict: null, stopped: null, history: [] };
  const autoApplied = { ...autoIdle, status: 'applied', runtimeConfirmed: true, undoAvailable: true, restoreAvailable: true };
  const reload = { revision: 0, configRevision: 5, configHash: 'base-hash', watching: true, lastReloadAt: '2026-12-28T00:00:00.000Z', lastReason: 'panel', lastError: null, files: {} };
  const configValue = { config: { root: { path: '/tmp/wings-fixture' }, gate: { summary: { enforce: true } }, warnings: [] }, reload, auto: autoIdle };
  const first = { ...reload, revision: 1, configRevision: 6, configHash: 'next-hash' };
  const second = { ...reload, revision: 2, configRevision: 7, configHash: 'second-hash' };
  const firstResponse = { auto: autoApplied, after: { revision: 6, hash: 'next-hash' }, config: { root: { path: '/tmp/wings-fixture' }, gate: { summary: { enforce: true } }, warnings: [] }, reload: first };
  const secondResponse = { auto: autoApplied, after: { revision: 7, hash: 'second-hash' }, config: { root: { path: '/tmp/wings-fixture' }, gate: { summary: { enforce: true } }, warnings: [] }, reload: second };
  const pending = [];
  const app = bootClient({
    responses: {
      config: configValue,
      'settings/apply': async (url, options) => {
        const body = JSON.parse(options.body);
        const gate = deferred();
        pending.push({ body, gate });
        return gate.promise;
      },
    },
  });
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  await button('Advanced settings').props.onClick();
  await flush();
  app.requestRender();
  const scopeInput = walk(app.tree).find((node) => node.type === 'input' && node.props.placeholder === 'agent-id');
  scopeInput.props.onChange({ target: { value: 'agent-queue' } });
  app.requestRender();
  const numbers = () => walk(app.tree).filter((node) => node.type === 'input' && node.props.type === 'number' && node.props.min === 0 && node.props.max === undefined);
  numbers()[0].props.onChange({ target: { value: '12' } });
  app.requestRender();
  numbers()[1].props.onChange({ target: { value: '3' } });
  app.requestRender();
  const posts = () => app.fetchCalls.filter((call) => call.url.endsWith('/settings/apply'));
  numbers()[0].props.onBlur();
  await flush();
  assert.equal(posts().length, 1);
  assert.deepEqual(pending[0].body.intent.patch.limits, { requestsPerMinute: 12 });
  numbers()[1].props.onBlur();
  await flush();
  assert.equal(posts().length, 1, 'a second blur must wait for the first request');
  pending[0].gate.resolve(firstResponse);
  await flush(40);
  app.requestRender();
  assert.equal(posts().length, 2);
  assert.equal(pending[1].body.intent.id, 'agent-queue');
  assert.deepEqual(pending[1].body.intent.patch.limits, { maxConcurrentRequests: 3 });
  assert.deepEqual(pending[1].body.base, { revision: 6, hash: 'next-hash' });
  pending[1].gate.resolve(secondResponse);
  await flush(40);
});

test('Control continues queued auto-saves after a failed request', async () => {
  const autoIdle = { schema: 'wings-auto/v1', enabled: true, status: 'idle', runtimeConfirmed: false, lastTx: null, lastGood: null, undoAvailable: false, restoreAvailable: false, conflict: null, stopped: null, history: [] };
  const reload = { revision: 0, configRevision: 5, configHash: 'base-hash', watching: true, lastReloadAt: '2026-12-28T00:00:00.000Z', lastReason: 'panel', lastError: null, files: {} };
  const configValue = { config: { root: { path: '/tmp/wings-fixture' }, gate: { summary: { enforce: true } }, warnings: [] }, reload, auto: autoIdle };
  const appliedResponse = { auto: { ...autoIdle, status: 'applied', runtimeConfirmed: true, undoAvailable: true, restoreAvailable: true }, after: { revision: 6, hash: 'next-hash' }, config: { root: { path: '/tmp/wings-fixture' }, gate: { summary: { enforce: true } }, warnings: [] }, reload: { ...reload, revision: 1, configRevision: 6, configHash: 'next-hash' } };
  let attempts = 0;
  let secondBody = null;
  const secondGate = deferred();
  const app = bootClient({
    responses: {
      config: configValue,
      'settings/apply': async (url, options) => {
        attempts += 1;
        if (attempts === 1) throw new Error('conflict');
        secondBody = JSON.parse(options.body);
        return secondGate.promise;
      },
    },
  });
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  await button('Advanced settings').props.onClick();
  await flush();
  app.requestRender();
  walk(app.tree).find((node) => node.type === 'input' && node.props.placeholder === 'agent-id').props.onChange({ target: { value: 'agent-fail' } });
  app.requestRender();
  const numbers = () => walk(app.tree).filter((node) => node.type === 'input' && node.props.type === 'number' && node.props.min === 0 && node.props.max === undefined);
  numbers()[0].props.onChange({ target: { value: '12' } });
  app.requestRender();
  numbers()[1].props.onChange({ target: { value: '3' } });
  app.requestRender();
  numbers()[0].props.onBlur();
  await flush();
  numbers()[1].props.onBlur();
  await flush(40);
  app.requestRender();
  assert.equal(attempts, 2, 'the second queued request must still run');
  assert.ok(secondBody);
  assert.deepEqual(secondBody.intent.patch.limits, { maxConcurrentRequests: 3 });
  assert.deepEqual(secondBody.base, { revision: 5, hash: 'base-hash' });
  secondGate.resolve(appliedResponse);
  await flush(30);
});

test('Control surfaces auto conflicts and exposes retry, undo, and restore actions', async () => {
  const conflictAuto = {
    schema: 'wings-auto/v1', enabled: true, status: 'pending', runtimeConfirmed: true,
    lastTx: { id: 'tx-1', kind: 'policy', origin: 'panel', auto: true, before: { revision: 5, hash: 'base' }, after: { revision: 6, hash: 'next' } },
    lastGood: { txId: 'tx-1', auto: true, expectedRevision: 6, expectedHash: 'next' },
    undoAvailable: false, restoreAvailable: true,
    conflict: { id: 'conflict-1', kind: 'policy', reason: 'config revision conflict (expected 5, current 7)', intent: { patch: { strategy: 'off' } }, base: { revision: 5, hash: 'base' }, current: { revision: 7, hash: 'external' } },
    stopped: null, history: [],
  };
  const reload = { revision: 0, configRevision: 7, configHash: 'external', watching: true, lastReloadAt: '2026-12-28T00:00:00.000Z', lastReason: 'panel', lastError: null, files: {} };
  const configValue = { config: { root: { path: '/tmp/wings-fixture' }, gate: { summary: { enforce: true } }, warnings: [] }, reload, auto: conflictAuto };
  const appliedAuto = { ...conflictAuto, status: 'applied', conflict: null, undoAvailable: true, restoreAvailable: true };
  const appliedResponse = {
    auto: appliedAuto,
    config: { root: { path: '/tmp/wings-fixture' }, arm: { armed: true, policy: { strategy: 'off', goal: 'auto', seed: 0, ticketMode: 'none' }, gate: { enforce: true } }, gate: { summary: { enforce: true } }, warnings: [] },
    reload: { ...reload, revision: 1, configRevision: 8, configHash: 'applied' },
  };
  const app = bootClient({ responses: { config: configValue, 'settings/apply': appliedResponse, 'settings/undo': appliedResponse, 'settings/restore': appliedResponse } });
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  assert.match(textOf(app.tree), /External change conflict/);
  assert.doesNotMatch(textOf(app.tree), /No issues found/);
  await button('Advanced settings').props.onClick();
  await flush();
  app.requestRender();
  assert.equal(button('Undo last auto change').props.disabled, true);
  assert.equal(button('Restore last good').props.disabled, false);
  assert.ok(button('Retry apply'));
  await button('Retry apply').props.onClick();
  await flush(20);
  app.requestRender();
  const retry = app.fetchCalls.filter((call) => call.url.endsWith('/settings/apply')).at(-1);
  assert.deepEqual(JSON.parse(retry.options.body), { retry: true, confirm: true, auto: true });
  assert.match(textOf(app.tree), /Applied at runtime/);
  assert.equal(button('Retry apply'), undefined);
  assert.equal(button('Undo last auto change').props.disabled, false);
  await button('Undo last auto change').props.onClick();
  await flush(20);
  app.requestRender();
  assert.ok(app.fetchCalls.some((call) => call.url.endsWith('/settings/undo') && call.options?.method === 'POST'));
  await button('Restore last good').props.onClick();
  await flush(20);
  app.requestRender();
  assert.ok(app.fetchCalls.some((call) => call.url.endsWith('/settings/restore') && call.options?.method === 'POST'));
});

test('Control auto-saves preset text only when the editor loses focus', async () => {
  const autoIdle = { schema: 'wings-auto/v1', enabled: true, status: 'idle', runtimeConfirmed: false, lastTx: null, lastGood: null, undoAvailable: false, restoreAvailable: false, conflict: null, stopped: null, history: [] };
  const reload = { revision: 0, configRevision: 2, configHash: 'preset-base', watching: true, lastReloadAt: '2026-12-28T00:00:00.000Z', lastReason: 'panel', lastError: null, files: {} };
  const configValue = { config: { root: { path: '/tmp/wings-fixture' }, gate: { summary: { enforce: true } }, warnings: [] }, reload, auto: autoIdle };
  const appliedResponse = {
    auto: { ...autoIdle, status: 'applied', runtimeConfirmed: true, undoAvailable: true, restoreAvailable: true },
    config: { root: { path: '/tmp/wings-fixture' }, gate: { summary: { enforce: true } }, warnings: [] },
    reload: { ...reload, revision: 1, configRevision: 2, configHash: 'preset-base' },
  };
  const app = bootClient({
    responses: {
      config: configValue,
      'settings/apply': appliedResponse,
      presets: (url, options) => {
        const body = options && options.body ? JSON.parse(options.body) : null;
        if (body && body.action === 'read') return { name: 'mine', text: 'ORIGINAL', mode: 'prepend' };
        return { active: { name: 'mine', editable: true }, items: [{ name: 'mine', editable: true }], editableDir: '' };
      },
    },
  });
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  await button('Advanced settings').props.onClick();
  await flush();
  app.requestRender();
  const textarea = walk(app.tree).find((node) => node.type === 'textarea' && node.props['aria-label'] === STR.en.presets);
  assert.ok(textarea);
  assert.equal(textarea.props.value, 'ORIGINAL');
  textarea.props.onChange({ target: { value: 'UPDATED' } });
  app.requestRender();
  await flush();
  assert.equal(app.fetchCalls.filter((call) => call.url.endsWith('/settings/apply')).length, 0, 'typing must not auto-save');
  const currentTextarea = walk(app.tree).find((node) => node.type === 'textarea' && node.props['aria-label'] === STR.en.presets);
  assert.equal(typeof currentTextarea.props.onBlur, 'function');
  currentTextarea.props.onBlur();
  await flush(20);
  app.requestRender();
  const post = app.fetchCalls.filter((call) => call.url.endsWith('/settings/apply')).at(-1);
  assert.ok(post);
  const body = JSON.parse(post.options.body);
  assert.equal(body.kind, 'preset-save');
  assert.equal(body.intent.name, 'mine');
  assert.equal(body.intent.text, 'UPDATED');
  assert.equal(body.intent.mode, 'prepend');
});

test('Control auto-refreshes insights on entry and after config changes without manual buttons', async () => {
  const autoIdle = { schema: 'wings-auto/v1', enabled: true, status: 'idle', runtimeConfirmed: false, lastTx: null, lastGood: null, undoAvailable: false, restoreAvailable: false, conflict: null, stopped: null, history: [] };
  const reload = { revision: 0, configRevision: 5, configHash: 'base-hash', watching: true, lastReloadAt: '2026-12-28T00:00:00.000Z', lastReason: 'panel', lastError: null, files: {} };
  const configValue = { config: { root: { path: '/tmp/wings-fixture' }, gate: { summary: { enforce: true } }, warnings: [] }, reload, auto: autoIdle };
  const appliedResponse = { auto: { ...autoIdle, status: 'applied', runtimeConfirmed: true }, config: { root: { path: '/tmp/wings-fixture' }, gate: { summary: { enforce: true } }, warnings: [] }, reload: { ...reload, revision: 1, configRevision: 6, configHash: 'next-hash' } };
  const insights = {
    schema: 'wings-insights/v1', generatedAt: '2026-12-28T00:00:01.000Z', plan: { policy: { strategy: 'portable' }, applied: [] }, simulation: {},
    observability: { schema: 'wings-observability/v1', generatedAt: '2026-12-28T00:00:01.000Z', forecast: { costUsd: 1.25, tokens: { total: 100 }, burnRateUsdPerHour: 2.5 }, budgets: [], topScopes: [], slo: { status: 'ok' } },
    limitProposals: [], alerts: [{ id: 'budget:a', level: 'warn', kind: 'budget', key: 'forecastSpend', value: 'a $9/10 (warn)' }], autoApplied: { updated: 0 },
  };
  const app = bootClient({ timers: [], responses: { config: configValue, insights, 'settings/apply': appliedResponse } });
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  assert.ok(app.runTimers(500) >= 1, 'insights debounce timer should be scheduled');
  await flush(30);
  app.requestRender();
  const posts = () => app.fetchCalls.filter((call) => call.url.endsWith('/insights'));
  assert.equal(posts().length, 1);
  assert.equal(posts()[0].options.method, 'POST');
  assert.deepEqual(JSON.parse(posts()[0].options.body), { scope: '' });
  const summary = textOf(app.tree);
  assert.ok(summary.includes('$1.25'));
  assert.ok(summary.includes('$2.5/h'));
  assert.ok(summary.includes('a $9/10 (warn)'));
  assert.ok(!summary.includes('Load policy plan'));
  assert.ok(!summary.includes('Simulate policy'));
  assert.ok(!summary.includes('Load forecast'));
  await button('Advanced settings').props.onClick();
  await flush();
  app.requestRender();
  const policySelect = walk(app.tree).find((node) => node.type === 'select' && walk(node.children).some((option) => option.props.value === 'off'));
  policySelect.props.onChange({ target: { value: 'off' } });
  app.requestRender();
  await flush(30);
  app.requestRender();
  assert.ok(app.runTimers(500) >= 1);
  await flush(30);
  app.requestRender();
  assert.equal(posts().length, 2, 'a config change refreshes insights without a button');
});

test('language selector offers auto and six languages and loads translations on demand', async () => {
  const app = bootClient({ language: 'fr-FR' });
  await flush(20);
  app.requestRender();
  const options = walk(app.tree).filter((node) => node.type === 'option');
  for (const code of ['', 'ko', 'en', 'zh', 'hi', 'es', 'fr']) {
    assert.ok(options.some((option) => option.props.value === code), 'missing language option ' + (code || 'auto'));
  }
  assert.ok(app.fetchCalls.some((call) => call.url.includes('/i18n?lang=fr')));
  assert.match(textOf(app.tree), /Requêtes/);
  assert.match(textOf(app.tree), /Actualiser/);

  const languageSelect = walk(app.tree).find((node) => node.type === 'select' && walk(node.children).some((option) => option.props.value === 'hi'));
  assert.ok(languageSelect, 'language selector missing');
  languageSelect.props.onChange({ target: { value: 'hi' } });
  await flush(20);
  app.requestRender();
  assert.ok(app.fetchCalls.some((call) => call.url.includes('/i18n?lang=hi')));
  assert.match(textOf(app.tree), /अनुरोध/);
  const controlTab = walk(app.tree).find((node) => node.type === 'button' && node.props && node.props.id === 'wf-tab-ctl');
  controlTab.props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  assert.match(textOf(app.tree), /उन्नत सेटिंग्स/);
  assert.match(textOf(app.tree), /कोई समस्या नहीं मिली/);
});

test('Korean loads at runtime and falls back on malformed, partial, or failed locale delivery', async () => {
  const cold = bootClient({ language: 'ko-KR' });
  assert.match(textOf(cold.tree), /Requests/);
  assert.ok(!textOf(cold.tree).includes(STR.ko.tabRequests));
  await flush(20);
  cold.requestRender();
  assert.ok(textOf(cold.tree).includes(STR.ko.tabRequests));
  assert.ok(cold.fetchCalls.some((call) => call.url.includes('/i18n?lang=ko')));
  const controlTab = walk(cold.tree).find((node) => node.type === 'button' && node.props.id === 'wf-tab-ctl');
  controlTab.props.onClick();
  cold.requestRender();
  await flush(20);
  cold.requestRender();
  assert.ok(textOf(cold.tree).includes(STR.ko.advancedSettings));
  assert.ok(textOf(cold.tree).includes(STR.ko.allGood));

  const partial = bootClient({ language: 'ko-KR', responses: { 'i18n?lang=ko': { dict: { tabControl: '설정' } } } });
  await flush(20);
  partial.requestRender();
  assert.ok(textOf(partial.tree).includes('설정'));
  assert.match(textOf(partial.tree), /Requests/);

  const malformed = bootClient({ language: 'ko-KR', responses: { 'i18n?lang=ko': { dict: [] } } });
  await flush(20);
  malformed.requestRender();
  assert.match(textOf(malformed.tree), /Requests/);

  const missing = bootClient({ language: 'ko-KR', responses: { 'i18n?lang=ko': { dict: null } } });
  await flush(20);
  missing.requestRender();
  assert.match(textOf(missing.tree), /Requests/);

  const offline = bootClient({ language: 'ko-KR', responses: { 'i18n?lang=ko': () => { throw new Error('offline'); } } });
  await flush(20);
  offline.requestRender();
  assert.match(textOf(offline.tree), /Requests/);
});

test('rapid language switching ignores a late locale response', async () => {
  const ko = deferred();
  const zh = deferred();
  const app = bootClient({
    language: 'en',
    responses: {
      'i18n?lang=ko': () => ko.promise,
      'i18n?lang=zh': () => zh.promise,
    },
  });
  await flush(20);
  app.requestRender();
  const languageSelect = () => walk(app.tree).find((node) => node.type === 'select' && walk(node.children).some((option) => option.props.value === 'zh'));
  languageSelect().props.onChange({ target: { value: 'ko' } });
  app.requestRender();
  await flush();
  languageSelect().props.onChange({ target: { value: 'zh' } });
  app.requestRender();
  await flush();
  zh.resolve({ lang: 'zh', dict: STR.zh, scenes: SCENES.zh });
  await flush(20);
  app.requestRender();
  assert.ok(textOf(app.tree).includes(STR.zh.tabRequests));
  ko.resolve({ lang: 'ko', dict: STR.ko, scenes: SCENES.ko });
  await flush(20);
  app.requestRender();
  assert.ok(textOf(app.tree).includes(STR.zh.tabRequests));
  assert.ok(!textOf(app.tree).includes(STR.ko.tabRequests));
});

test('instance and scope selectors drive scoped API requests', async () => {
  const app = bootClient();
  await flush(20);
  app.requestRender();
  const instanceSelect = walk(app.tree).find((node) => node.type === 'select' && node.props['aria-label'] === 'Instance');
  assert.ok(instanceSelect, 'instance selector should be visible when multiple instances exist');
  instanceSelect.props.onChange({ target: { value: 'alpha' } });
  await flush(20);
  app.requestRender();
  assert.ok(app.fetchCalls.some((call) => call.url.includes('/state?instance=alpha') || call.url.includes('/wings/status?instance=alpha')));

  const scopeSelect = walk(app.tree).find((node) => node.type === 'select' && node.props['aria-label'] === 'Scope');
  assert.ok(scopeSelect, 'scope selector should be available for audit filters');
  scopeSelect.props.onChange({ target: { value: 'agent:agent-a' } });
  app.requestRender();
  const applyButton = walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === 'Apply');
  await applyButton.props.onClick();
  await flush(20);
  app.requestRender();
  assert.ok(app.fetchCalls.some((call) => call.url.includes('scope=agent-agent-a')));
});

test('scope editor edits limits and shows current usage', async () => {
  const app = bootClient();
  await flush(20);
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  await button('Advanced settings').props.onClick();
  await flush(20);
  app.requestRender();

  const numberInputs = walk(app.tree).filter((node) => node.type === 'input' && node.props.type === 'number' && node.props.max === undefined);
  assert.equal(numberInputs.length, 6);
  const values = ['12', '3', '40', '30', '2048', '2'];
  numberInputs.forEach((input, index) => input.props.onChange({ target: { value: values[index] } }));
  const denySelect = walk(app.tree).find((node) => node.type === 'select' && node.props['aria-label'] === 'Overflow policy');
  assert.ok(denySelect, 'overflow policy selector should be visible');
  denySelect.props.onChange({ target: { value: 'queue' } });
  const scopeInput = walk(app.tree).find((node) => node.type === 'input' && node.props.placeholder === 'agent-id');
  scopeInput.props.onChange({ target: { value: 'agent-limits' } });
  app.requestRender();
  await button('Save scope').props.onClick();
  await flush();
  app.requestRender();

  const post = app.fetchCalls.filter((call) => call.url.endsWith('/scopes') && call.options?.method === 'POST').at(-1);
  const body = JSON.parse(post.options.body);
  assert.equal(body.level, 'agent');
  assert.equal(body.id, 'agent-limits');
  assert.deepEqual(body.limits, {
    requestsPerMinute: 12,
    maxConcurrentRequests: 3,
    maxTargetCallsPerWindow: 40,
    windowSeconds: 30,
    maxBytes: 2048,
    maxConcurrentRuns: 2,
    denyMode: 'queue',
  });
  const text = textOf(app.tree);
  assert.match(text, /Current usage/);
  assert.match(text, /agent-agent-a/);
  assert.match(text, /Requests\/min 8\/10/);
  assert.match(text, /Counters are process-memory only/);
});

test('client polling effects always clear timers', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok((source.match(/clearInterval\(timer\)/g) || []).length >= 1);
  assert.match(source, /return \(\) => clearTimeout\(timer\)/);
  assert.match(source, /visibilitychange/);
  assert.match(source, /4 \* 2 \*\* failures|4000 \* 2 \*\* failures/);
});

test('Control exposes the auto-apply switch, four states, and undo in the simple view', async () => {
  const states = [['saved', STR.en.autoSaved], ['applied', STR.en.autoApplied], ['pending', STR.en.autoPending], ['failed', STR.en.autoFailed]];
  for (const [status, label] of states) {
    const auto = {
      schema: 'wings-auto/v1', enabled: true, status, runtimeConfirmed: status === 'applied',
      lastTx: { at: '2026-12-28T00:00:00.000Z', kind: 'policy', origin: 'panel', auto: true },
      lastGood: null, undoAvailable: true, restoreAvailable: false, conflict: null, stopped: null, exceptions: [], history: [],
    };
    const config = { root: { path: '/tmp/wings-fixture' }, gate: { summary: { enforce: true } }, warnings: [] };
    const reload = { revision: 0, configRevision: 2, configHash: 'hash', watching: true, lastReloadAt: null, lastReason: null, lastError: null, files: {} };
    const app = bootClient({ responses: { config: { config, reload, auto } } });
    await flush(20);
    app.requestRender();
    const button = (text) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === text);
    button('Control').props.onClick();
    app.requestRender();
    await flush(20);
    app.requestRender();
    const toggle = walk(app.tree).find((node) => node.type === 'input' && node.props.role === 'switch');
    assert.ok(toggle, 'auto-apply switch missing');
    assert.equal(toggle.props.checked, true);
    assert.equal(toggle.props['aria-checked'], true);
    assert.ok(textOf(app.tree).includes(STR.en.autoApply));
    const badge = walk(app.tree).find((node) => String(node.props.className || '').includes('wf-badge') && textOf(node).includes(label));
    assert.ok(badge, `auto state ${status} is not visible`);
    const undo = button(STR.en.undoAuto);
    assert.ok(undo, 'undo last auto change is missing from the simple view');
    assert.equal(undo.props.disabled, false);
  }
});

test('turning auto-apply off keeps manual saves and exception management available', async () => {
  const autoIdle = {
    schema: 'wings-auto/v1', enabled: true, status: 'applied', runtimeConfirmed: true,
    lastTx: { at: '2026-12-28T00:00:00.000Z', kind: 'policy', origin: 'panel', auto: true },
    lastGood: null, undoAvailable: true, restoreAvailable: false, conflict: null, stopped: null,
    exceptions: [{ path: 'policy.seed', exists: true }], history: [],
  };
  const reload = { revision: 0, configRevision: 5, configHash: 'base-hash', watching: true, lastReloadAt: '2026-12-28T00:00:00.000Z', lastReason: 'panel', lastError: null, files: {} };
  const config = { root: { path: '/tmp/wings-fixture' }, gate: { summary: { enforce: true } }, warnings: [] };
  const app = bootClient({
    responses: {
      config: { config, reload, auto: autoIdle },
      'settings/undo': { auto: { ...autoIdle, undoAvailable: false, lastTx: null }, config, reload },
      'settings/auto': (url, options) => ({ ...autoIdle, enabled: JSON.parse(options.body).enabled !== false }),
      'settings/exceptions': { ...autoIdle, enabled: false, exceptions: [] },
      policy: { policy: { strategy: 'off' } },
    },
  });
  await flush(20);
  app.requestRender();
  const button = (text) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === text);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  await button(STR.en.undoAuto).props.onClick();
  await flush(20);
  app.requestRender();
  assert.ok(app.fetchCalls.some((call) => call.url.endsWith('/settings/undo') && call.options?.method === 'POST'));
  const toggle = walk(app.tree).find((node) => node.type === 'input' && node.props.role === 'switch');
  toggle.props.onChange({ target: { checked: false } });
  await flush(20);
  app.requestRender();
  const toggleCall = app.fetchCalls.filter((call) => call.url.endsWith('/settings/auto')).at(-1);
  assert.deepEqual(JSON.parse(toggleCall.options.body), { enabled: false });
  assert.equal(walk(app.tree).find((node) => node.type === 'input' && node.props.role === 'switch').props.checked, false);
  await button(STR.en.advancedSettings).props.onClick();
  await flush(20);
  app.requestRender();
  const exception = walk(app.tree).find((node) => node.type === 'button' && textOf(node).includes('policy.seed') && textOf(node).includes(STR.en.allowAuto));
  assert.ok(exception, 'auto-apply exception row missing');
  await exception.props.onClick();
  await flush(20);
  app.requestRender();
  const exceptionCall = app.fetchCalls.filter((call) => call.url.endsWith('/settings/exceptions')).at(-1);
  assert.deepEqual(JSON.parse(exceptionCall.options.body), { path: 'policy.seed', source: 'auto' });
  assert.equal(walk(app.tree).some((node) => node.type === 'button' && textOf(node).includes('policy.seed') && textOf(node).includes(STR.en.allowAuto)), false);
  const policySelect = walk(app.tree).find((node) => node.type === 'select' && walk(node.children).some((option) => option.props.value === 'off'));
  assert.ok(policySelect);
  policySelect.props.onChange({ target: { value: 'off' } });
  await flush(20);
  app.requestRender();
  assert.equal(app.fetchCalls.filter((call) => call.url.endsWith('/settings/apply')).length, 0, 'auto-off blur must not auto-save');
  const save = walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === STR.en.save);
  await save.props.onClick();
  await flush(20);
  app.requestRender();
  assert.ok(app.fetchCalls.some((call) => call.url.endsWith('/policy') && call.options?.method === 'POST'));
});

test('Control exposes labelled controls, keyboard focus targets, and visible focus styles', async () => {
  const auto = {
    schema: 'wings-auto/v1', enabled: true, status: 'applied', runtimeConfirmed: true, lastTx: null, lastGood: null,
    undoAvailable: false, restoreAvailable: false, conflict: null, stopped: null, exceptions: [{ path: 'policy.seed', exists: true }], history: [],
  };
  const config = { root: { path: '/tmp/wings-fixture' }, gate: { summary: { enforce: true } }, warnings: [] };
  const reload = { revision: 0, configRevision: 2, configHash: 'hash', watching: true, lastReloadAt: null, lastReason: null, lastError: null, files: {} };
  const app = bootClient({ responses: { config: { config, reload, auto } } });
  await flush(20);
  app.requestRender();
  const button = (text) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === text);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  const namedButtons = walk(app.tree).filter((node) => node.type === 'button');
  assert.ok(namedButtons.length > 0);
  for (const node of namedButtons) assert.ok(textOf(node).trim() || node.props['aria-label'], 'button without accessible name');
  const switchLabel = walk(app.tree).find((node) => node.type === 'label' && walk(node.children).some((child) => child.props?.role === 'switch'));
  assert.ok(switchLabel, 'auto-apply switch must be wrapped in a label');
  assert.match(textOf(switchLabel), new RegExp(STR.en.autoApply));
  const switchInput = walk(switchLabel).find((node) => node.type === 'input' && node.props.role === 'switch');
  assert.equal(switchInput.props['aria-checked'], true);
  const css = readFileSync(new URL('../lib/client-views/panel.css', import.meta.url), 'utf8');
  assert.match(css, /:focus-visible\{outline:2px solid var\(--a\)/);
  assert.match(css, /\.wf-switch\{/);
});

test('Advanced raw config editor loads and saves the file text with its revision base', async () => {
  const autoIdle = {
    schema: 'wings-auto/v1', enabled: true, status: 'idle', runtimeConfirmed: false, lastTx: null, lastGood: null,
    undoAvailable: false, restoreAvailable: false, conflict: null, stopped: null, exceptions: [], history: [],
  };
  const config = { root: { path: '/tmp/wings-fixture' }, gate: { summary: { enforce: true } }, warnings: [] };
  const reload = { revision: 0, configRevision: 2, configHash: 'base-hash', watching: true, lastReloadAt: null, lastReason: null, lastError: null, files: {} };
  const raw = { text: '{"schemaVersion":3}\n', revision: 2, hash: 'raw-hash' };
  const savedRaw = { text: '{"schemaVersion":3,"policy":{"seed":7}}\n', revision: 3, hash: 'next-hash' };
  const app = bootClient({
    responses: {
      config: { config, reload, auto: autoIdle },
      'config/raw': (url, options) => (options?.method === 'POST'
        ? { auto: { ...autoIdle, status: 'saved' }, config, reload: { ...reload, revision: 1, configRevision: 3, configHash: 'next-hash' }, raw: savedRaw }
        : raw),
    },
  });
  await flush(20);
  app.requestRender();
  const button = (text) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === text);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  await button('Advanced settings').props.onClick();
  await flush(20);
  app.requestRender();
  const textarea = walk(app.tree).find((node) => node.type === 'textarea' && node.props['aria-label'] === STR.en.rawConfig);
  assert.ok(textarea, 'raw config editor missing');
  assert.equal(textarea.props.value, raw.text);
  textarea.props.onChange({ target: { value: savedRaw.text } });
  await flush();
  app.requestRender();
  const saves = walk(app.tree).filter((node) => node.type === 'button' && textOf(node).trim() === STR.en.save);
  assert.ok(saves.length >= 3);
  await saves.at(-1).props.onClick();
  await flush(20);
  app.requestRender();
  const post = app.fetchCalls.filter((call) => call.url.endsWith('/config/raw') && call.options?.method === 'POST').at(-1);
  assert.ok(post, 'raw config save was not sent');
  assert.deepEqual(JSON.parse(post.options.body), { text: savedRaw.text, base: { revision: 2, hash: 'raw-hash' } });
  assert.equal(walk(app.tree).find((node) => node.type === 'textarea' && node.props['aria-label'] === STR.en.rawConfig).props.value, savedRaw.text);
});

test('auto-apply controls use localized labels in all six languages', async () => {
  const auto = {
    schema: 'wings-auto/v1', enabled: true, status: 'applied', runtimeConfirmed: true, lastTx: null, lastGood: null,
    undoAvailable: true, restoreAvailable: false, conflict: null, stopped: null, exceptions: [], history: [],
  };
  const config = { root: { path: '/tmp/wings-fixture' }, gate: { summary: { enforce: true } }, warnings: [] };
  const reload = { revision: 0, configRevision: 2, configHash: 'hash', watching: true, lastReloadAt: null, lastReason: null, lastError: null, files: {} };
  for (const [code] of LANGS) {
    const app = bootClient({ language: code, responses: { config: { config, reload, auto }, 'config/raw': { text: '{"schemaVersion":3}\n', revision: 0, hash: 'hash' } } });
    await flush(20);
    app.requestRender();
    const ctlTab = walk(app.tree).find((node) => node.props?.id === 'wf-tab-ctl');
    ctlTab.props.onClick();
    app.requestRender();
    await flush(20);
    app.requestRender();
    const text = textOf(app.tree);
    assert.ok(text.includes(STR[code].autoApply), `${code} auto-apply label`);
    assert.ok(text.includes(STR[code].autoApplied), `${code} applied state label`);
    assert.ok(text.includes(STR[code].undoAuto), `${code} undo label`);
    const advanced = walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === STR[code].advancedSettings);
    advanced.props.onClick();
    await flush(20);
    app.requestRender();
    const advancedText = textOf(app.tree);
    assert.ok(advancedText.includes(STR[code].autoExceptions), `${code} exceptions label`);
    assert.ok(advancedText.includes(STR[code].rawConfig), `${code} raw config label`);
  }
});

test('preview and manual reload preserve the auto-apply state', async () => {
  const auto = {
    schema: 'wings-auto/v1', enabled: true, status: 'applied', runtimeConfirmed: true,
    lastTx: { id: 'tx-1', at: '2026-12-28T00:00:00.000Z', kind: 'policy', origin: 'panel', auto: true },
    lastGood: null, undoAvailable: true, restoreAvailable: true, conflict: null, stopped: null, exceptions: [], history: [],
  };
  const config = { root: { path: '/tmp/wings-fixture' }, gate: { summary: { enforce: true } }, warnings: [] };
  const reload = { revision: 0, configRevision: 5, configHash: 'base-hash', watching: true, lastReloadAt: '2026-12-28T00:00:00.000Z', lastReason: 'panel', lastError: null, files: {} };
  const app = bootClient({ responses: { config: { config, reload, auto } } });
  await flush(20);
  app.requestRender();
  const button = (text) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === text);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  await button(STR.en.advancedSettings).props.onClick();
  await flush(20);
  app.requestRender();
  await button(STR.en.configPreview).props.onClick();
  await flush(20);
  app.requestRender();
  await button(STR.en.simpleView).props.onClick();
  app.requestRender();
  await flush();
  assert.match(textOf(app.tree), /Applied at runtime/);
  assert.equal(walk(app.tree).find((node) => node.type === 'input' && node.props.role === 'switch').props.checked, true);
  assert.equal(button(STR.en.undoAuto).props.disabled, false);
  await button(STR.en.advancedSettings).props.onClick();
  await flush(20);
  app.requestRender();
  await button(STR.en.configApply).props.onClick();
  await flush(20);
  app.requestRender();
  await button(STR.en.simpleView).props.onClick();
  app.requestRender();
  await flush();
  assert.match(textOf(app.tree), /Applied at runtime/);
  assert.equal(walk(app.tree).find((node) => node.type === 'input' && node.props.role === 'switch').props.checked, true);
  assert.equal(button(STR.en.undoAuto).props.disabled, false);
});

test('control shows the last auto change kind and recent settings history', async () => {
  const auto = {
    schema: 'wings-auto/v1', enabled: true, status: 'applied', runtimeConfirmed: true,
    lastTx: { id: 'tx-1', at: '2026-12-28T00:00:00.000Z', kind: 'limit-proposals', origin: 'auto', auto: true },
    lastGood: null, undoAvailable: true, restoreAvailable: false, conflict: null, stopped: null, exceptions: [],
    history: [{ id: 'tx-1', at: '2026-12-28T00:00:00.000Z', kind: 'limit-proposals', authority: 'auto', status: 'committed' }],
  };
  const config = { root: { path: '/tmp/wings-fixture' }, gate: { summary: { enforce: true } }, warnings: [] };
  const reload = { revision: 0, configRevision: 5, configHash: 'hash', watching: true, lastReloadAt: null, lastReason: null, lastError: null, files: {} };
  const app = bootClient({ responses: { config: { config, reload, auto } } });
  await flush(20);
  app.requestRender();
  const button = (text) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === text);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  assert.match(textOf(app.tree), /Applied at runtime · limit-proposals/);
  await button(STR.en.advancedSettings).props.onClick();
  await flush(20);
  app.requestRender();
  const advanced = textOf(app.tree);
  assert.match(advanced, /Changes: .*limit-proposals \(auto\)/);
});

test('control reloads diagnostics and eval when the effective config changes', async () => {
  const auto = {
    schema: 'wings-auto/v1', enabled: true, status: 'idle', runtimeConfirmed: false, lastTx: null, lastGood: null,
    undoAvailable: false, restoreAvailable: false, conflict: null, stopped: null, exceptions: [], history: [],
  };
  const config = { root: { path: '/tmp/wings-fixture' }, gate: { summary: { enforce: true } }, warnings: [] };
  const reload = { revision: 0, configRevision: 5, configHash: 'base-hash', watching: true, lastReloadAt: null, lastReason: null, lastError: null, files: {} };
  const applied = {
    auto: { ...auto, status: 'applied', runtimeConfirmed: true, undoAvailable: true, lastTx: { id: 'tx-1', at: '2026-12-28T00:00:00.000Z', kind: 'policy', origin: 'panel', auto: true } },
    config, reload: { ...reload, revision: 1, configRevision: 6, configHash: 'next-hash' },
  };
  const app = bootClient({ responses: { config: { config, reload, auto }, 'settings/apply': applied } });
  await flush(20);
  app.requestRender();
  const button = (text) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === text);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  const count = (suffix) => app.fetchCalls.filter((call) => call.url.endsWith(suffix)).length;
  assert.equal(count('/doctor'), 1);
  assert.equal(count('/eval/summary'), 1);
  assert.equal(count('/policy-pack'), 1);
  await button(STR.en.advancedSettings).props.onClick();
  await flush(20);
  app.requestRender();
  const policySelect = walk(app.tree).find((node) => node.type === 'select' && walk(node.children).some((option) => option.props.value === 'off'));
  policySelect.props.onChange({ target: { value: 'off' } });
  await flush(20);
  app.requestRender();
  assert.equal(count('/doctor'), 2);
  assert.equal(count('/eval/summary'), 2);
  assert.equal(count('/policy-pack'), 2);
});

test('stopped recovery exposes a recover action that confirms and clears the stop', async () => {
  const stopped = {
    schema: 'wings-auto/v1', enabled: true, status: 'failed', runtimeConfirmed: false, lastTx: null, lastGood: null,
    undoAvailable: false, restoreAvailable: false, conflict: null,
    stopped: { txId: 'tx-1', phase: 'rollback-failed', error: 'runtime offline' }, exceptions: [], history: [],
  };
  const recoveredAuto = { ...stopped, status: 'idle', stopped: null };
  const config = { root: { path: '/tmp/wings-fixture' }, gate: { summary: { enforce: true } }, warnings: [] };
  const reload = { revision: 0, configRevision: 5, configHash: 'hash', watching: true, lastReloadAt: null, lastReason: null, lastError: null, files: {} };
  const app = bootClient({ responses: { config: { config, reload, auto: stopped }, 'settings/recover': { auto: recoveredAuto, config, reload } } });
  await flush(20);
  app.requestRender();
  const button = (text) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === text);
  button('Control').props.onClick();
  app.requestRender();
  await flush(20);
  app.requestRender();
  assert.match(textOf(app.tree), /runtime offline/);
  await button(STR.en.advancedSettings).props.onClick();
  await flush(20);
  app.requestRender();
  const recover = button(STR.en.recoverSettings);
  assert.ok(recover, 'recover button missing');
  await recover.props.onClick();
  await flush(20);
  app.requestRender();
  const call = app.fetchCalls.filter((item) => item.url.endsWith('/settings/recover')).at(-1);
  assert.deepEqual(JSON.parse(call.options.body), { confirm: true });
  assert.doesNotMatch(textOf(app.tree), /runtime offline/);
});
