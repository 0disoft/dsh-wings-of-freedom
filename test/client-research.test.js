import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function bootClient() {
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
  async function mockFetch(url, options = {}) {
    fetchCalls.push({ url, options });
    const rawPath = (String(url).split('/api/')[1] || '').replace(/^v1\//, '');
    const path = rawPath.replace(/[?&]instance=[^&]+/g, '').replace(/\?$/, '');
    let value = null;
    if (path === 'wings/status') value = { events: [], presets: ['observe'], fallback: 'observe', sessions: {}, gate: true, armed: true };
    else if (path === 'arm') value = { armed: true, policy: { strategy: 'portable', goal: 'auto', seed: 0, ticketMode: 'none' }, section: true };
    else if (path === 'presets') value = { active: { name: 'route' }, items: [], editableDir: '' };
    else if (path === 'state') value = { backends: [{ id: 'auto', label: 'Auto' }, { id: 'offline', label: 'Offline' }], judges: [{ id: 'auto', label: 'Auto' }, { id: 'heuristic', label: 'Heuristic' }], providers: [], models: {}, runs: [] };
    else if (path === 'progress') value = null;
    else if (path.startsWith('profiles')) value = { profiles: [] };
    else if (path === 'profile') value = { id: 'p1' };
    else if (path === 'run') value = { runId: 'r1', status: 'running', generations: 3, generation: 0, history: [], targetCalls: 0 };
    else if (path === 'instances') value = { active: 'default', items: [{ id: 'default', instanceId: 'default', root: '/tmp/wings-fixture', active: true }] };
    else if (path === 'scopes') value = { instance: 'default', scopes: { instance: 'default', levels: {}, entries: [] }, resolved: null, auditScopes: [] };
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
    navigator: { language: 'en', clipboard: { writeText: async () => {} } },
    fetch: mockFetch,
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
  return { get tree() { return tree; }, requestRender, fetchCalls };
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

test('Research form fields update state and collect/run send the entered endpoint', async () => {
  const app = bootClient();
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  app.requestRender();
  const button = (label) => walk(app.tree).find((node) => node.type === 'button' && textOf(node).trim() === label);
  const hasOption = (select, value) => walk(select.children).some((node) => node.type === 'option' && node.props.value === value);
  const inputBy = (predicate) => walk(app.tree).find((node) => node.type === 'input' && predicate(node));

  button('Research').props.onClick();
  const goal = walk(app.tree).find((node) => node.type === 'textarea' && !node.props.readOnly);
  goal.props.onChange({ target: { value: 'collect with a custom endpoint' } });
  const backend = walk(app.tree).find((node) => node.type === 'select' && hasOption(node, 'offline'));
  backend.props.onChange({ target: { value: 'offline' } });
  const judge = walk(app.tree).find((node) => node.type === 'select' && hasOption(node, 'heuristic'));
  judge.props.onChange({ target: { value: 'heuristic' } });
  inputBy((node) => node.props.placeholder === 'https://api.example.com/v1').props.onChange({ target: { value: 'https://openai.example/v1' } });
  inputBy((node) => node.props.placeholder === 'sk-...').props.onChange({ target: { value: 'sk-test' } });
  inputBy((node) => node.props.type === 'number' && node.props.min === 1 && node.props.max === 12).props.onChange({ target: { value: '3' } });
  inputBy((node) => node.props.type === 'number' && node.props.min === 2 && node.props.max === 40).props.onChange({ target: { value: '5' } });
  inputBy((node) => node.props.type === 'number' && node.props.min === 1 && node.props.max === 600).props.onChange({ target: { value: '11' } });
  inputBy((node) => node.props.type === 'number' && node.props.min === 64 && node.props.max === 8192).props.onChange({ target: { value: '1024' } });

  await button('Collect profile').props.onClick();
  const profileCall = app.fetchCalls.find((call) => call.url.endsWith('/profile'));
  assert.ok(profileCall, 'profile endpoint was not called');
  const profilePayload = JSON.parse(profileCall.options.body);
  assert.equal(profilePayload.backend, 'offline');
  assert.equal(profilePayload.baseUrl, 'https://openai.example/v1');
  assert.equal(profilePayload.apiKey, 'sk-test');

  await button('Run').props.onClick();
  const runCall = app.fetchCalls.find((call) => call.url.endsWith('/run'));
  assert.ok(runCall, 'run endpoint was not called');
  const runPayload = JSON.parse(runCall.options.body);
  assert.equal(runPayload.backend, 'offline');
  assert.equal(runPayload.judge, 'heuristic');
  assert.equal(runPayload.generations, 3);
  assert.equal(runPayload.population, 5);
  assert.equal(runPayload.maxTargetCalls, 11);
  assert.equal(runPayload.targetMaxTokens, 1024);
});
