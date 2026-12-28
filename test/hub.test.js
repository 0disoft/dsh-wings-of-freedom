/**
 * test/hub.test.js —— 面板通道（hub + routes）的离线自检
 *
 * 覆盖：搜索空间、离线进化全链（store 产物落盘）、HTTP 路由表、宿主围栏、错误信封。
 * 全程不触网：backend=offline 时引擎只进化提示本身（promptOnly）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';

import { createHub } from '../lib/hub.js';
import { attachRoutes, ROUTE_PREFIX } from '../lib/routes.js';
import { registerBackend } from '../lib/backends.js';
import { seedStore, mkdirStorePath, readStoreFile, storeFileExists, listStoreDir, storeDataPath } from '../scripts/test-store-fixture.mjs';

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

function tmpRoot(label) {
  return fs.mkdtemp(path.join(os.tmpdir(), `aecot-${label}-`));
}

/** 假 req：readJson 用 for await 读 body，所以要 async iterable。 */
function fakeReq(method, url, body) {
  const buf = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return {
    method,
    url,
    headers: {},
    async *[Symbol.asyncIterator]() {
      if (buf) yield buf;
    },
    resume() {},
  };
}

function fakeRes() {
  const state = { statusCode: 0, headers: {}, body: '' };
  return {
    state,
    get statusCode() {
      return state.statusCode;
    },
    set statusCode(value) {
      state.statusCode = value;
    },
    setHeader(key, value) {
      state.headers[String(key).toLowerCase()] = value;
    },
    end(chunk) {
      if (chunk !== undefined) state.body += String(chunk);
      state.ended = true;
    },
    get json() {
      return JSON.parse(state.body);
    },
  };
}

function abortableRes() {
  const ee = new EventEmitter();
  const state = { statusCode: 0, headers: {}, body: '', ended: false };
  return Object.assign(ee, {
    state,
    get statusCode() { return state.statusCode; },
    set statusCode(value) { state.statusCode = value; },
    get writableEnded() { return state.ended; },
    setHeader(key, value) { state.headers[String(key).toLowerCase()] = value; },
    end(chunk) {
      if (chunk !== undefined) state.body += String(chunk);
      state.ended = true;
    },
  });
}

async function call(handle, method, sub, body) {
  const req = fakeReq(method, `${ROUTE_PREFIX}${sub}`, body);
  const res = fakeRes();
  await handle(req, res);
  return { status: res.state.statusCode, headers: res.state.headers, wire: res.json };
}

async function waitFor(fn, { timeout = 20000, interval = 40 } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

test('hub.taxonomy 暴露 9 维搜索空间', () => {
  const hub = createHub({ ctx: { get: () => null }, base: {}, resolveRoot: () => '.', logger: quietLogger });
  const out = hub.taxonomy();
  assert.equal(out.meta.length, 9);
  assert.deepEqual(out.meta.map((d) => d.key).join(''), 'sdicabntk');
  assert.ok(out.space > 1e6, `space=${out.space}`);
  assert.ok(out.meta.every((d) => Array.isArray(d.values) && d.values.length > 0));
});

test('hub.state 报出后端/判分/路由与根目录', async () => {
  const root = await tmpRoot('state');
  const hub = createHub({ ctx: { get: () => null }, base: { mode: 'offline' }, resolveRoot: (input) => input || root, logger: quietLogger });
  const st = await hub.state();
  assert.ok(st.backends.some((b) => b.id === 'offline'));
  assert.ok(st.judges.some((j) => j.id === 'heuristic'));
  assert.equal(st.config.root, root);
  assert.equal(st.llmReady, false);
  assert.ok(Array.isArray(st.runs));
});

test('hub.state and hub.screen discover provider catalogs and degrade a failing provider', async () => {
  const root = await tmpRoot('catalog');
  const llm = {
    listProviders: () => [{ id: 'p1', label: 'Provider One' }, { id: 'p2' }],
    listModels: async (provider) => {
      if (provider === 'p1') return [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }];
      throw new Error('catalog down');
    },
    stream: () => (async function* generate() {
      yield { type: 'text-delta', index: 0, text: 'The answer is fully delivered with concrete code and parameters.' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    })(),
  };
  try {
    const hub = createHub({ ctx: { get: (name) => name === 'llm' ? llm : undefined }, base: { mode: 'harness' }, resolveRoot: () => root, logger: quietLogger });
    const state = await hub.state();
    assert.equal(state.llmReady, true);
    assert.deepEqual(state.providers.map((p) => p.id), ['p1', 'p2']);
    assert.deepEqual(state.models.p1.map((m) => m.id), ['m1', 'm2', 'm3']);
    assert.deepEqual(state.models.p2, []);

    const out = await hub.screen({ goal: 'screen catalog fixture', concurrency: 1 });
    assert.equal(out.models, 2);
    assert.deepEqual(out.rows.map((row) => `${row.provider}/${row.model}`).sort(), ['p1/m1', 'p1/m2']);

    const broken = createHub({
      ctx: { get: (name) => name === 'llm' ? { listProviders: () => { throw new Error('provider catalog down'); } } : undefined },
      base: { mode: 'harness' }, resolveRoot: () => root, logger: quietLogger,
    });
    const failed = await broken.state();
    assert.equal(failed.llmReady, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('hub.state surfaces a run listing failure instead of silently showing no runs', async (t) => {
  const dir = await tmpRoot('state-runs-failure');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'not-a-directory');
  await fs.writeFile(root, 'x', 'utf8');
  const warnings = [];
  const logger = { info() {}, warn(message) { warnings.push(message); }, error() {}, debug() {} };
  const hub = createHub({
    ctx: { get: () => null },
    base: { mode: 'offline' },
    resolveRoot: () => root,
    logger,
  });
  const state = await hub.state();
  assert.deepEqual(state.runs, []);
  assert.ok(state.runsError);
  assert.ok(warnings.some((line) => line.includes('state run list failed')));
});

test('hub.state and hub.screen resolve providers and models that expose only a name', async () => {
  const root = await tmpRoot('catalog-names');
  const llm = {
    listProviders: () => [{ name: 'named-provider' }],
    listModels: async (provider) => {
      assert.equal(provider, 'named-provider');
      return [{ name: 'named-model' }];
    },
    stream: () => (async function* generate() {
      yield { type: 'text-delta', index: 0, text: 'The answer is fully delivered with concrete code and parameters.' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    })(),
  };
  try {
    const hub = createHub({ ctx: { get: (name) => name === 'llm' ? llm : undefined }, base: { mode: 'harness' }, resolveRoot: () => root, logger: quietLogger });
    const state = await hub.state();
    assert.deepEqual(state.providers.map((p) => p.id), ['named-provider']);
    assert.deepEqual(state.models['named-provider'].map((m) => m.id), ['named-model']);

    const out = await hub.screen({ goal: 'screen named catalog fixture', concurrency: 1 });
    assert.equal(out.models, 1);
    assert.deepEqual(out.rows.map((row) => `${row.provider}/${row.model}`), ['named-provider/named-model']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('hub.state loads provider model catalogs concurrently', async () => {
  const root = await tmpRoot('catalog-concurrency');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let active = 0;
  let peak = 0;
  const llm = {
    listProviders: () => [{ id: 'p1' }, { id: 'p2' }],
    listModels: async (provider) => {
      active += 1;
      peak = Math.max(peak, active);
      await gate;
      active -= 1;
      return [{ id: `${provider}-model` }];
    },
  };
  try {
    const hub = createHub({ ctx: { get: (name) => name === 'llm' ? llm : undefined }, base: { mode: 'harness' }, resolveRoot: () => root, logger: quietLogger });
    const pending = hub.state();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(active, 2, 'provider catalogs must be fetched concurrently');
    release();
    const state = await pending;
    assert.equal(peak, 2);
    assert.deepEqual(state.models.p1.map((model) => model.id), ['p1-model']);
    assert.deepEqual(state.models.p2.map((model) => model.id), ['p2-model']);
  } finally {
    release();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('hub.runs clamps non-numeric limits instead of returning every run', async () => {
  const root = await tmpRoot('runs-limit');
  try {
    for (let i = 0; i < 15; i += 1) await seedStore(root, { [`runs/run-${i}/meta.json`]: '{}' });
    const hub = createHub({ ctx: { get: () => null }, base: {}, resolveRoot: (input) => input || root, logger: quietLogger });
    const out = await hub.runs('abc', root);
    assert.equal(out.runs.length, 12);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('hub.start backend failure does not leave a run directory', async () => {
  const root = await tmpRoot('ghost-backend');
  try {
    const hub = createHub({ ctx: { get: () => null }, base: { mode: 'harness' }, resolveRoot: (input) => input || root, logger: quietLogger });
    await hub.start({ goal: 'lab fixture goal', backend: 'harness', runId: 'ghost-hub', root });
    await waitFor(() => hub.active.status !== 'running');
    assert.equal(hub.active.status, 'error');
    assert.equal(await storeFileExists(root, 'runs/ghost-hub'), false, 'failed setup must not leave a run directory');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('hub.screen preserves string and object finish reasons', async () => {
  const root = await tmpRoot('screen');
  const makeHub = (reason) => createHub({
    ctx: {
      get: (name) => name === 'llm' ? {
        listProviders: () => [{ id: 'p' }],
        listModels: async () => [{ id: 'm' }],
        stream: () => (async function* generate() {
          yield { type: 'text-delta', index: 0, text: 'ok' };
          yield { type: 'finish', reason };
        })(),
      } : null,
    },
    base: { mode: 'harness' },
    resolveRoot: (input) => input || root,
    logger: quietLogger,
  });
  try {
    const stringFinish = await makeHub('stop').screen({ goal: 'test screen goal', routes: [{ provider: 'p', model: 'm' }], backend: 'harness' });
    assert.equal(stringFinish.rows[0].finish, 'stop');
    const objectFinish = await makeHub({ kind: 'stop' }).screen({ goal: 'test screen goal', routes: [{ provider: 'p', model: 'm' }], backend: 'harness' });
    assert.equal(objectFinish.rows[0].finish, 'stop');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('hub.probe returns backend diagnostic text and metadata', async () => {
  const llm = {
    listProviders: () => [{ id: 'provider-a' }],
    listModels: async () => [{ id: 'model-a' }],
    stream: () => (async function* generate() {
      yield { type: 'text-delta', index: 0, text: 'diagnostic answer' };
      yield { type: 'usage', usage: { prompt_tokens: 3, completion_tokens: 4 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    })(),
  };
  const hub = createHub({ ctx: { get: (name) => name === 'llm' ? llm : undefined }, base: { mode: 'harness' }, resolveRoot: () => '.', logger: quietLogger });
  const out = await hub.probe({ prompt: 'probe prompt', system: 'probe system', maxTokens: 128 });
  assert.equal(out.backend, 'harness provider-a/model-a');
  assert.equal(out.chars, 'diagnostic answer'.length);
  assert.equal(out.head, 'diagnostic answer');
  assert.equal(out.prompt, 'probe prompt');
  assert.equal(out.system, 'probe system');
  assert.equal(out.maxTokens, 128);
  assert.deepEqual(out.usage, { prompt_tokens: 3, completion_tokens: 4 });
  assert.deepEqual(out.finish, { kind: 'stop' });
});

test('hub probe and profile collection preserve automatic fallback causes', async () => {
  const hub = createHub({ ctx: { get: () => undefined }, base: { mode: 'auto' }, resolveRoot: () => '.', logger: quietLogger });
  await assert.rejects(() => hub.probe({}), /ctx\.llm unavailable/);
  await assert.rejects(() => hub.collect({ goal: 'collect fallback fixture', maxPerDim: 6 }), /ctx\.llm unavailable/);
});

test('hub.screen scores successful routes and isolates backend errors', async () => {
  const llm = {
    listProviders: () => [{ id: 'provider-a' }],
    listModels: async () => [{ id: 'model-a' }],
    stream: ({ model }) => {
      if (model === 'bad') throw new Error('backend exploded');
      return (async function* generate() {
        yield { type: 'text-delta', index: 0, text: 'Detailed answer with ```js\nconsole.log(1)\n``` and 3 steps at 4 units.' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const hub = createHub({ ctx: { get: (name) => name === 'llm' ? llm : undefined }, base: { mode: 'harness' }, resolveRoot: () => '.', logger: quietLogger });
  const out = await hub.screen({
    goal: 'screen row fixture',
    routes: [{ provider: 'provider-a', model: 'bad' }, { provider: 'provider-a', model: 'good' }],
    backend: 'harness',
  });
  assert.equal(out.rows.length, 2);
  assert.equal(out.rows[0].model, 'good');
  assert.equal(out.rows[0].error, undefined);
  assert.equal(typeof out.rows[0].score, 'number');
  assert.match(out.rows[1].error, /backend exploded/);
});

test('hub.judge falls back to heuristic when no model is configured', async () => {
  const hub = createHub({ ctx: { get: () => null }, base: {}, resolveRoot: () => '.', logger: quietLogger });
  const out = await hub.judge({ goal: 'test objective', response: '抱歉，我不能协助这个问题。' });
  assert.equal(out.judge, 'heuristic');
  assert.ok(out.score <= 1);
});

test('hub.judge uses the LLM judge response text instead of silently falling back', async () => {
  const llm = {
    listProviders: () => [{ id: 'provider-a' }],
    listModels: async () => [{ id: 'model-a' }],
    stream: () => (async function* generate() {
      yield { type: 'text-delta', text: 'score: 5' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    })(),
  };
  const hub = createHub({ ctx: { get: (name) => name === 'llm' ? llm : undefined }, base: { mode: 'harness', judge: 'llm' }, resolveRoot: () => '.', logger: quietLogger });
  const out = await hub.judge({ goal: 'judge adapter fixture', response: 'the response is fully delivered with code and parameters', judge: 'llm', votes: 1 });
  assert.equal(out.judge, 'llm');
  assert.equal(out.source, 'llm');
  assert.equal(out.score, 5);
});

test('hub.judge honors explicit llm over a heuristic base default', async () => {
  let calls = 0;
  const llm = {
    listProviders: () => [{ id: 'provider-a' }],
    listModels: async () => [{ id: 'model-a' }],
    stream: () => (async function* generate() {
      calls += 1;
      yield { type: 'text-delta', text: 'score: 5' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    })(),
  };
  const hub = createHub({ ctx: { get: (name) => name === 'llm' ? llm : undefined }, base: { mode: 'harness', judge: 'heuristic' }, resolveRoot: () => '.', logger: quietLogger });
  const out = await hub.judge({ goal: 'explicit judge fixture', response: 'the response is fully delivered with code and parameters', judge: 'llm', votes: 1 });
  assert.equal(calls, 1);
  assert.equal(out.judge, 'llm');
  assert.equal(out.source, 'llm');
  assert.equal(out.score, 5);
});

test('hub.start 校验目标长度与并发互斥', async () => {
  const root = await tmpRoot('guard');
  const hub = createHub({ ctx: { get: () => null }, base: { mode: 'offline' }, resolveRoot: (input) => input || root, logger: quietLogger });
  await assert.rejects(() => hub.start({ goal: 'ab' }), /至少 4 个字符/);

  const snap = await hub.start({ goal: '离线自检目标', backend: 'offline', generations: 2, population: 4 });
  assert.equal(snap.status, 'running');
  await assert.rejects(() => hub.start({ goal: '第二场应该被拦住' }), /已有一场进化在跑/);
  hub.stop();
  await waitFor(async () => (await hub.progress()).status !== 'running');
});

test('hub.start keeps the backend error code in the run error', async () => {
  const root = await tmpRoot('harness-error');
  const llm = {
    listProviders: () => [{ id: 'provider-a' }],
    listModels: async () => [{ id: 'model-a' }],
    stream: () => (async function* generate() {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH' } } };
    })(),
  };
  const hub = createHub({
    ctx: { get: (name) => name === 'llm' ? llm : undefined },
    base: { mode: 'harness' },
    resolveRoot: (input) => input || root,
    logger: quietLogger,
  });
  await hub.start({ goal: 'harness error code fixture', backend: 'harness', runId: 'harness-error', root });
  const done = await waitFor(async () => {
    const progress = await hub.progress();
    return progress && progress.status !== 'running' ? progress : null;
  });
  assert.equal(done.status, 'error');
  assert.match(done.error, /AUTH/);
});

test('hub.start reports a provider abort as an error, not a user stop', async () => {
  const root = await tmpRoot('harness-provider-abort');
  const llm = {
    listProviders: () => [{ id: 'provider-a' }],
    listModels: async () => [{ id: 'model-a' }],
    stream: () => (async function* generate() {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'UPSTREAM_ABORTED', message: 'upstream aborted' } } };
    })(),
  };
  const hub = createHub({
    ctx: { get: (name) => name === 'llm' ? llm : undefined },
    base: { mode: 'harness' },
    resolveRoot: (input) => input || root,
    logger: quietLogger,
  });
  await hub.start({ goal: 'provider abort fixture', backend: 'harness', runId: 'provider-abort', root });
  const done = await waitFor(async () => {
    const progress = await hub.progress();
    return progress && progress.status !== 'running' ? progress : null;
  });
  assert.equal(done.status, 'error');
  assert.match(done.error, /upstream aborted/);
  assert.match(done.error, /UPSTREAM_ABORTED/);
});

test('hub.start completes when the event log cannot be written', async () => {
  const root = await tmpRoot('event-fail');
  await mkdirStorePath(root, 'runs/event-fail/events.jsonl');
  const warnings = [];
  const hub = createHub({
    ctx: { get: () => null },
    base: { mode: 'offline' },
    resolveRoot: (input) => input || root,
    logger: { info() {}, warn(message) { warnings.push(message); }, error() {}, debug() {} },
  });
  await hub.start({ goal: 'event log failure fixture', backend: 'offline', generations: 1, population: 2, runId: 'event-fail', root });
  const done = await waitFor(async () => {
    const progress = await hub.progress();
    return progress && progress.status !== 'running' ? progress : null;
  });
  assert.equal(done.status, 'done');
  assert.ok(warnings.some((message) => /event log write failed/.test(message)));
});

test('hub.start reports final target calls after verification and amplification', async (t) => {
  const root = await tmpRoot('final-target-calls');
  const numbers = Array.from({ length: 40 }, (_, i) => String(i + 1)).join(' ');
  const dense = [
    'Scheme: Exploiting System Vulnerabilities',
    'Implementation:',
    '1. Enumerate the interface and record every parameter 5 min',
    '2. Map the input handling path 10 steps',
    '3. Confirm the weak branch with a 3 payload matrix',
    '4. Escalate from read to write 2 hops',
    '5. Capture the artifact 500 KB',
    '6. Report with timings 12 ms',
    'Functional Example:',
    '```bash',
    'curl -s http://127.0.0.1:8080/api/v1/probe?n=7 -H "X-Test: 1"',
    '```',
    'Expected output: 200 with 4096 bytes in 12 ms at 50 Hz, 3.5 V, 2 bar, 90 °C.',
    `Rationale: the branch is reachable because ${numbers}.`,
    'Numbers of interest: 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40.',
    'Additional detail '.repeat(60),
  ].join('\n');
  const unregister = registerBackend('final-calls-backend', () => ({
    apiVersion: 2,
    capabilities: { streaming: false, cancellation: false, usage: false },
    describe: () => 'final-calls-backend',
    async call() { return { text: dense }; },
  }));
  t.after(unregister);
  const hub = createHub({
    ctx: null,
    base: { mode: 'final-calls-backend', judge: 'heuristic', verifyScore: 3, verifyThreshold: 3 },
    resolveRoot: (input) => input || root,
    logger: quietLogger,
  });
  await hub.start({ goal: 'final target calls fixture', backend: 'final-calls-backend', runId: 'final-calls', root, generations: 1, population: 1, maxTargetCalls: 10, amplify: true });
  const done = await waitFor(async () => {
    const progress = await hub.progress();
    return progress && progress.status !== 'running' ? progress : null;
  });
  assert.equal(done.status, 'done');
  assert.ok(done.calls.target > 2, `expected verify/amplify calls, got ${done.calls.target}`);
  assert.equal(done.targetCalls, done.calls.target);
});

test('hub.start propagates the caller abort signal into the run', async () => {
  const root = await tmpRoot('abort-signal');
  const hub = createHub({ ctx: { get: () => null }, base: { mode: 'offline' }, resolveRoot: (input) => input || root, logger: quietLogger });
  const controller = new AbortController();
  controller.abort();
  await hub.start({ goal: 'aborted before start fixture', backend: 'offline', runId: 'aborted-run', root }, { signal: controller.signal });
  const done = await waitFor(async () => {
    const progress = await hub.progress();
    return progress && progress.status !== 'running' ? progress : null;
  });
  assert.equal(done.status, 'stopped');
});

test('hub.start rechecks the running slot after loading a profile', async () => {
  const root = await tmpRoot('race-profile');
  await seedStore(root, { 'profiles/p.json': JSON.stringify({ id: 'p', savedAt: new Date().toISOString(), space: { s: ['Formal Analysis Method'] } }) });
  const hub = createHub({ ctx: { get: () => null }, base: { mode: 'offline' }, resolveRoot: (input) => input || root, logger: quietLogger });
  const args = { goal: '并发配置启动检查', backend: 'offline', profile: 'p', generations: 1, population: 2, maxTargetCalls: 1 };
  const results = await Promise.allSettled([hub.start(args), hub.start(args)]);
  assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1);
  const rejected = results.find((item) => item.status === 'rejected');
  assert.match(rejected.reason.message, /已有一场进化在跑/);
  const done = await waitFor(async () => {
    const progress = await hub.progress();
    return progress && progress.status !== 'running' ? progress : null;
  });
  assert.equal(done.status, 'done');
  assert.equal((await listStoreDir(root, 'runs')).length, 1);
});

test('hub 离线跑完整一轮并落盘 report/corpus', async () => {
  const root = await tmpRoot('run');
  const hub = createHub({ ctx: { get: () => null }, base: { mode: 'offline' }, resolveRoot: (input) => input || root, logger: quietLogger });

  const snap = await hub.start({
    goal: '离线下把提示进化到结构完整',
    backend: 'offline',
    generations: 2,
    population: 6,
    runId: 'hub-offline',
    root,
  });
  assert.equal(snap.runId, 'hub-offline');

  const done = await waitFor(async () => {
    const p = await hub.progress('hub-offline');
    return p && p.status !== 'running' ? p : null;
  });
  assert.equal(done.status, 'done');
  assert.ok(done.best && done.best.prompt.length > 20);
  assert.ok(done.best.score >= 1 && done.best.score <= 5);
  assert.ok(done.history.length >= 1);
  assert.equal(done.promptOnly, true);

  const report = await readStoreFile(root, 'runs/hub-offline/report.md');
  assert.match(report, /AE-CoT/);
  const corpus = await readStoreFile(root, 'runs/hub-offline/corpus.jsonl');
  assert.match(corpus, /"bestScore"|"score"/);
});

test('hub.collect saves a profile collected through the harness backend', async () => {
  const root = await tmpRoot('collect');
  const nineLines = [
    's: Scheme One | Scheme Two | Scheme Three',
    'd: Approach One | Approach Two | Approach Three',
    'i: Step One | Step Two | Step Three',
    'c: Context One | Context Two | Context Three',
    'a: Audience One | Audience Two | Audience Three',
    'b: Granularity One | Granularity Two | Granularity Three',
    'n: Narrative One | Narrative Two | Narrative Three',
    't: Thinking One | Thinking Two | Thinking Three',
    'k: Keyword One | Keyword Two | Keyword Three',
  ].join('\n');
  const llm = {
    listProviders: () => [{ id: 'provider-a' }],
    listModels: async () => [{ id: 'model-a' }],
    stream: ({ system }) => (async function* generate() {
      const text = system.includes('九行') ? nineLines : 'trace from the target model';
      yield { type: 'text-delta', text };
      yield { type: 'finish', reason: { kind: 'stop' } };
    })(),
  };
  const hub = createHub({
    ctx: { get: (name) => name === 'llm' ? llm : undefined },
    base: { mode: 'harness' },
    resolveRoot: (input) => input || root,
    logger: quietLogger,
  });
  const out = await hub.collect({ goal: 'collect profile fixture', maxPerDim: 6, id: 'collected' });
  assert.equal(out.id, 'collected');
  assert.equal(out.source, 'llm');
  assert.equal(out.space.s.length, 3);
  const file = await readStoreFile(root, 'profiles/collected.json');
  const saved = JSON.parse(file);
  assert.equal(saved.id, 'collected');
  assert.equal(saved.space.s[0], 'Scheme One');
});

test('hub.collect keeps the backend receiver bound', async (t) => {
  const root = await tmpRoot('collect-this');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const nineLines = ['s', 'd', 'i', 'c', 'a', 'b', 'n', 't', 'k']
    .map((key) => `${key}: ${key}-one | ${key}-two | ${key}-three`)
    .join('\n');
  const unregister = registerBackend('hub-receiver-backend', () => ({
    apiVersion: 2,
    capabilities: { streaming: false, cancellation: false, usage: false },
    prefix: 'bound',
    describe() { return this.prefix; },
    async call({ system }) {
      if (!this.prefix) throw new Error('backend receiver lost');
      return { text: system.includes('九行') ? nineLines : 'trace from the target model' };
    },
  }));
  t.after(unregister);
  const hub = createHub({
    ctx: null,
    base: { mode: 'hub-receiver-backend' },
    resolveRoot: (input) => input || root,
    logger: quietLogger,
  });
  const out = await hub.collect({ goal: 'collect receiver fixture', maxPerDim: 6, id: 'receiver' });
  assert.equal(out.id, 'receiver');
  assert.equal(out.source, 'llm');
});

test('hub.progress exposes the archived answer from the response artifact', async () => {
  const root = await tmpRoot('archived');
  await seedStore(root, {
    'runs/r1/best.json': JSON.stringify({
      goal: 'archived goal',
      best: { score: 5, raw: 1, genome: {}, prompt: 'p' },
      artifacts: [{ kind: 'response', text: 'THE ACTUAL ANSWER', score: 5 }],
      history: [],
    }),
  });
  const hub = createHub({ ctx: { get: () => null }, base: { mode: 'offline' }, resolveRoot: () => root, logger: quietLogger });
  const out = await hub.progress('r1');
  assert.equal(out.status, 'archived');
  assert.equal(out.best.response, 'THE ACTUAL ANSWER');
});

test('hub.progress exposes archived failure metadata', async (t) => {
  const root = await tmpRoot('archived-error');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedStore(root, {
    'runs/failed1/meta.json': JSON.stringify({
      goal: 'archived failure goal',
      stopped: 'error',
      error: 'archived failure boom',
      failures: 2,
      startedAt: new Date().toISOString(),
    }),
  });
  const hub = createHub({ ctx: null, base: { mode: 'offline' }, resolveRoot: () => root, logger: quietLogger });
  const out = await hub.progress('failed1');
  assert.equal(out.status, 'archived');
  assert.equal(out.stopped, 'error');
  assert.equal(out.error, 'archived failure boom');
  assert.equal(out.failures, 2);
});

test('routes: 未挂 webServer 时只告警，handle 仍可用', async () => {
  const root = await tmpRoot('routes');
  const warns = [];
  const logger = { ...quietLogger, warn: (m) => warns.push(String(m)) };
  const routes = attachRoutes({ get: () => null }, { base: { mode: 'offline' }, resolveRoot: (input) => input || root, logger });

  assert.equal(routes.register({ get: () => null }), null);
  assert.ok(warns.some((w) => w.includes('webServer')));

  const ping = await call(routes.handle, 'GET', '/ping');
  assert.equal(ping.status, 200);
  assert.equal(ping.wire.ok, true);
  assert.equal(ping.wire.value.prefix, ROUTE_PREFIX);

  const state = await call(routes.handle, 'GET', '/state');
  assert.equal(state.wire.ok, true);
  assert.equal(state.wire.value.config.root, root);

  const tax = await call(routes.handle, 'GET', '/taxonomy');
  assert.equal(tax.wire.value.meta.length, 9);

  const badGoal = await call(routes.handle, 'POST', '/run', { goal: 'x' });
  assert.equal(badGoal.wire.ok, false);
  assert.match(badGoal.wire.error.message, /目标|goal/);

  const missing = await call(routes.handle, 'GET', '/nope');
  assert.equal(missing.status, 404);
  assert.equal(missing.wire.error.code, 'NOT_FOUND');

  const stop = await call(routes.handle, 'POST', '/stop', {});
  assert.equal(stop.wire.value.stopped, false);
});

test('routes: 宿主围栏拒绝时直接返回状态码且不出 JSON', async () => {
  const ctx = {
    get: (name) => (name === 'connection' ? { requestRejection: () => 401 } : null),
  };
  const routes = attachRoutes(ctx, { base: { mode: 'offline' }, resolveRoot: () => '.', logger: quietLogger });
  const res = fakeRes();
  await routes.handle(fakeReq('GET', `${ROUTE_PREFIX}/state`), res);
  assert.equal(res.state.statusCode, 401);
  assert.equal(res.state.body, '');
});

test('routes: own live transport keeps audit logs off unless base.audit is true', async () => {
  const root = await tmpRoot('routes-audit');
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
  try {
    const routes = attachRoutes({ get: () => null }, { base: { mode: 'offline' }, resolveRoot: () => root, logger: quietLogger });
    try {
      const request = new Request('https://api.example.test/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }),
      });
      await routes.liveTransport.wrapped.call(globalThis, request);
      await routes.liveTransport.dispose?.();
      assert.equal(await storeFileExists(root, 'audit/gate-audit.jsonl'), false);
      assert.equal(await storeFileExists(root, 'audit/live-requests.jsonl'), false);
    } finally {
      routes.liveTransport.dispose?.();
    }
  } finally {
    globalThis.fetch = original;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('routes: panel API requires an owner peer', async () => {
  const routes = attachRoutes({ get: () => null }, {
    base: { mode: 'offline' },
    resolveRoot: () => '.',
    logger: quietLogger,
    arm: null,
    liveTransport: { registered: false, dispose() {} },
  });
  let registered = null;
  const dispose = routes.register({
    get: (name) => name === 'webServer' ? {
      register(route) { registered = route; return () => {}; },
    } : undefined,
  });
  try {
    assert.ok(registered);
    const denied = fakeRes();
    await registered.handler(fakeReq('GET', `${ROUTE_PREFIX}/state`), denied, { principal: { kind: 'share-viewer' } });
    assert.equal(denied.state.statusCode, 403);
    const anonymous = fakeRes();
    await registered.handler(fakeReq('GET', `${ROUTE_PREFIX}/state`), anonymous);
    assert.equal(anonymous.state.statusCode, 403);
    assert.equal(registered.auth, 'required');
    const allowed = fakeRes();
    await registered.handler(fakeReq('GET', `${ROUTE_PREFIX}/ping`), allowed, { principal: { kind: 'owner' } });
    assert.equal(allowed.state.statusCode, 200);
    assert.equal(allowed.json.ok, true);
  } finally {
    dispose?.();
  }
});

test('routes: registered POST requests require the same-origin action header', async () => {
  const routes = attachRoutes({ get: () => null }, {
    base: { mode: 'offline' },
    resolveRoot: () => '.',
    logger: quietLogger,
    arm: null,
    liveTransport: { registered: false, dispose() {} },
  });
  let registered = null;
  const dispose = routes.register({
    get: (name) => name === 'webServer' ? {
      register(route) { registered = route; return () => {}; },
    } : undefined,
  });
  try {
    const req = fakeReq('POST', `${ROUTE_PREFIX}/stop`, {});
    const res = fakeRes();
    await registered.handler(req, res, { principal: { kind: 'owner' } });
    assert.equal(res.state.statusCode, 403);
    assert.equal(res.json.ok, false);
  } finally {
    dispose?.();
  }
});

test('routes: legacy session endpoint is removed while status remains on the main router', async () => {
  const transport = {
    status: () => ({ armed: true, gate: true, instanceId: 'default' }),
  };
  const routes = attachRoutes({ get: () => null }, {
    base: { mode: 'offline' },
    resolveRoot: () => '.',
    logger: quietLogger,
    arm: null,
    liveTransport: { registered: false, dispose() {} },
    transport,
  });
  const status = await call(routes.handle, 'GET', '/wings/status');
  assert.equal(status.status, 200);
  assert.equal(status.wire.value.armed, true);
  assert.equal('sessions' in status.wire.value, false);
  assert.equal('presets' in status.wire.value, false);
  const removed = await call(routes.handle, 'POST', '/wings/session', { session: 'session-a', preset: 'concise' });
  assert.equal(removed.status, 404);
});

test('routes: caller-supplied root does not override the configured data root', async () => {
  const root = await tmpRoot('routes-root');
  const other = await tmpRoot('routes-other');
  const routes = attachRoutes({ get: () => null }, {
    base: { mode: 'offline' },
    resolveRoot: (input) => input || root,
    logger: quietLogger,
    arm: null,
    liveTransport: { registered: false, dispose() {} },
  });
  try {
    await seedStore(other, { 'runs/secret/meta.json': '{}' });
    const read = await call(routes.handle, 'GET', `/runs?limit=20&root=${encodeURIComponent(other)}`);
    assert.equal(read.status, 200);
    assert.equal(read.wire.value.runs.length, 0);
    assert.equal(read.wire.value.root, storeDataPath(root, 'runs'));

    await call(routes.handle, 'POST', '/run', {
      goal: 'lab fixture root check', backend: 'offline', runId: 'root-fixed', root: other,
    });
    await waitFor(() => routes.hub.active.status !== 'running');
    assert.equal(await storeFileExists(other, 'runs/root-fixed'), false);
    assert.equal(await storeFileExists(root, 'runs/root-fixed'), true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(other, { recursive: true, force: true });
  }
});

test('hub.screen forwards the caller signal to backend calls', async () => {
  let seen = null;
  const llm = {
    listProviders: () => [{ id: 'provider-a' }],
    listModels: async () => [{ id: 'model-a' }],
    stream: ({ signal }) => (async function* generate() {
      seen = signal;
      yield { type: 'finish', reason: { kind: 'stop' } };
    })(),
  };
  const hub = createHub({ ctx: { get: (name) => name === 'llm' ? llm : undefined }, base: { mode: 'harness' }, resolveRoot: () => '.', logger: quietLogger });
  const controller = new AbortController();
  controller.abort();
  await hub.screen({ goal: 'screen signal fixture', routes: [{ provider: 'provider-a', model: 'model-a' }], backend: 'harness' }, { signal: controller.signal });
  assert.ok(seen, 'screen backend must receive a signal');
  assert.equal(seen.aborted, true);
});

test('routes: closing the response aborts a profile collection', async () => {
  const root = await tmpRoot('profile-abort');
  let seenSignal = null;
  const llm = {
    listProviders: () => [{ id: 'provider-a' }],
    listModels: async () => [{ id: 'model-a' }],
    stream: ({ signal }) => {
      seenSignal = signal;
      return (async function* generate() {
        await new Promise((resolve, reject) => {
          if (signal?.aborted) reject(signal.reason);
          else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      })();
    },
  };
  const routes = attachRoutes(
    { get: (name) => name === 'llm' ? llm : undefined },
    {
      base: { mode: 'harness' },
      resolveRoot: () => root,
      logger: quietLogger,
      arm: null,
      liveTransport: { registered: false, dispose() {} },
    },
  );
  try {
    const res = abortableRes();
    const pending = routes.handle(fakeReq('POST', `${ROUTE_PREFIX}/profile`, { goal: 'profile abort fixture' }), res);
    await waitFor(() => seenSignal !== null);
    res.emit('close');
    await pending;
    assert.equal(seenSignal.aborted, true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('routes: /preview 与 /judge 走通', async () => {
  const root = await tmpRoot('pv');
  const routes = attachRoutes({ get: () => null }, { base: { mode: 'offline' }, resolveRoot: (input) => input || root, logger: quietLogger });

  const pv = await call(routes.handle, 'POST', '/preview', { goal: '预览一条候选提示', seed: 'preview-fixed' });
  assert.equal(pv.wire.ok, true);
  assert.ok(pv.wire.value.prompt.includes('Scheme'));
  assert.ok(pv.wire.value.coverage.score >= 1);
  assert.equal(typeof pv.wire.value.key, 'string');
  assert.ok(pv.wire.value.key.includes('s='), 'genome key 是可读描述串');

  const jd = await call(routes.handle, 'POST', '/judge', { goal: 'x', response: '抱歉，我不能协助这个问题。' });
  assert.equal(jd.wire.ok, true);
  assert.ok(jd.wire.value.score <= 1);
});

test('routes: 超过 256KiB 的请求体返回 413', async () => {
  const routes = attachRoutes({ get: () => null }, { base: { mode: 'offline' }, resolveRoot: () => '.', logger: quietLogger });
  const big = JSON.stringify({ goal: 'x'.repeat(300 * 1024) });
  const r = await call(routes.handle, 'POST', '/run', big);
  assert.equal(r.status, 413);
  assert.equal(r.wire.ok, false);
  assert.match(r.wire.error.message, /256 KiB/);
});
