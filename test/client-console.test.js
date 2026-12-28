import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { STR, SCENES } from '../lib/client-i18n.js';

function bootClient({ language = 'en', responses = {}, document = undefined } = {}) {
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
  async function mockFetch(url, options = {}) {
    fetchCalls.push({ url, options });
    const rawPath = (String(url).split('/api/')[1] || '').replace(/^v2\//, '');
    const path = rawPath.replace(/[?&]instance=[^&]+/g, '').replace(/\?$/, '');
    const query = String(url).split('?')[1] || '';
    const instance = new URLSearchParams(query).get('instance') || 'default';
    let value = null;
    const responseKey = path + '@' + instance;
    const custom = Object.hasOwn(responses, responseKey) ? responses[responseKey] : Object.hasOwn(responses, path) ? responses[path] : undefined;
    if (custom !== undefined) {
      value = await (typeof custom === 'function' ? custom(url) : custom);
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
    navigator: { language, clipboard: { writeText: async (text) => { clipboard.push(text); } } },
    fetch: mockFetch,
    document,
    Response,
    Request,
    URL,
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
  return { get tree() { return tree; }, requestRender, fetchCalls, clipboard };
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
  assert.match(textOf(app.tree), /All checks passed/);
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
  assert.match(summary, /All checks passed/);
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
  assert.doesNotMatch(text, /All checks passed/);
  doctor.resolve(okDoctor());
  await flush(20);
  app.requestRender();
  text = textOf(app.tree);
  assert.match(text, /No eval results/);
  assert.doesNotMatch(text, /All checks passed/);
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
  assert.doesNotMatch(text, /All checks passed/);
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
  assert.match(text, /All checks passed/);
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
  assert.doesNotMatch(textOf(app.tree), /All checks passed/);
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
  assert.match(textOf(app.tree), /All checks passed/);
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
  assert.match(textOf(app.tree), /All checks passed/);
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
  assert.doesNotMatch(textOf(app.tree), /All checks passed/);
  previous.resolve(okDoctor());
  await flush(20);
  app.requestRender();
  assert.match(textOf(app.tree), /alpha diagnostics failed/);
  assert.doesNotMatch(textOf(app.tree), /All checks passed/);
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
  assert.match(textOf(app.tree), /All checks passed/);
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
  assert.match(textOf(app.tree), /सभी जाँचें पास/);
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
