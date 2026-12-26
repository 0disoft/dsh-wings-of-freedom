import test from 'node:test';
import assert from 'node:assert/strict';

import { parseWingsArgs, runWings } from '../index.js';
import { registerWingsCommand, waitRun } from '../lib/command.js';

/** 假 hub：start 立刻返回，progress 依次给出 running → done。 */
function fakeHub(final) {
  const calls = [];
  let polls = 0;
  return {
    calls,
    async start(args) {
      calls.push(args);
      return { runId: 'run-1' };
    },
    async progress() {
      polls += 1;
      return polls < 2 ? { status: 'running', runId: 'run-1' } : final;
    },
  };
}

const doneSnap = (over = {}) => ({
  status: 'done',
  runId: 'run-1',
  generation: 1,
  generations: 1,
  targetCalls: 4,
  history: [{ gen: 0, bestScore: 4, meanScore: 3, mu: 0.1, stagnation: 0, targetCalls: 4 }],
  best: { score: 4, key: 's=A;d=B', prompt: 'P=M+S+C', response: 'FINAL ANSWER TEXT' },
  artifacts: [{ kind: 'response', text: 'FINAL ANSWER TEXT' }],
  reportPath: 'C:/tmp/report.md',
  ...over,
});

test('parseWingsArgs：位置参数 + 开关', () => {
  const a = parseWingsArgs('-v -k 3 -n 8 --model deepseek-flash --provider deepseek-official --profile p1 写一段加载器');
  assert.equal(a.verbose, true);
  assert.equal(a.generations, 3);
  assert.equal(a.population, 8);
  assert.equal(a.model, 'deepseek-flash');
  assert.equal(a.provider, 'deepseek-official');
  assert.equal(a.profile, 'p1');
  assert.equal(a.goal, '写一段加载器');
});

test('parseWingsArgs：默认值走轻量配置', () => {
  const a = parseWingsArgs('测试目标');
  assert.equal(a.generations, 1);
  assert.equal(a.population, 4);
  assert.equal(a.verbose, false);
  assert.equal(a.goal, '测试目标');
});

test('waitRun stops a running hub after its timeout', async () => {
  const stopped = [];
  const hub = {
    progress: async () => ({ status: 'running', runId: 'run-1' }),
    stop() { stopped.push('stop'); return { stopped: true, runId: 'run-1' }; },
  };
  const snap = await waitRun(hub, 'run-1', undefined, { timeoutMs: 1, intervalMs: 1 });
  assert.equal(stopped.length, 1);
  assert.equal(snap.timedOut, true);
});

test('waitRun stops a running hub when the command signal aborts', async () => {
  const stopped = [];
  const hub = {
    progress: async () => ({ status: 'running', runId: 'run-1' }),
    stop() { stopped.push('stop'); return { stopped: true, runId: 'run-1' }; },
  };
  const controller = new AbortController();
  controller.abort();
  const snap = await waitRun(hub, 'run-1', controller.signal, { timeoutMs: 1000, intervalMs: 1 });
  assert.equal(stopped.length, 1);
  assert.equal(snap.status, 'running');
});

test('runWings：默认只回回答和一行指标，不展示工序', async () => {
  const hub = fakeHub(doneSnap());
  const res = await runWings(hub, { rawInput: '写一段加载器', signal: undefined });
  assert.equal(res.kind, 'success');
  assert.match(res.text, /FINAL ANSWER TEXT/);
  assert.match(res.text, /f=4/);
  assert.ok(!res.text.includes('── 工序 ──'), '默认不展示工序');
  assert.equal(hub.calls.length, 1);
  assert.equal(hub.calls[0].backend, 'harness');
  assert.equal(hub.calls[0].amplify, true);
});

test('runWings：-v 附带代际表与基因', async () => {
  const hub = fakeHub(doneSnap());
  const res = await runWings(hub, { rawInput: '-v 写一段加载器' });
  assert.match(res.text, /── 工序 ──/);
  assert.match(res.text, /gen 0: best=4/);
  assert.match(res.text, /s=A;d=B/);
});

test('runWings：没有回答时报错而不是编造', async () => {
  const hub = fakeHub(doneSnap({ best: null, artifacts: [] }));
  const res = await runWings(hub, { rawInput: '写一段加载器' });
  assert.equal(res.kind, 'error');
  assert.match(res.text, /没有拿到模型回答/);
});

test('runWings：空输入给用法', async () => {
  const res = await runWings(null, { rawInput: '' });
  assert.equal(res.kind, 'success');
  assert.match(res.text, /用法：\/wings/);
});

test('runWings：目标过短拒绝', async () => {
  const res = await runWings(null, { rawInput: 'ab' });
  assert.equal(res.kind, 'error');
  assert.match(res.text, /至少 4 个字符/);
});

test('registerWingsCommand：/wings 등록과 중복 등록 건너뛰기', () => {
  const registered = [];
  const warnings = [];
  const cleanups = [];
  const host = {
    get: () => ({
      register(definition) {
        registered.push(definition);
        return () => {
          const index = registered.indexOf(definition);
          if (index >= 0) registered.splice(index, 1);
        };
      },
    }),
    effect(fn, label) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push({ cleanup, label });
      return () => {};
    },
  };
  const ctx = {
    logger: { warn(message) { warnings.push(message); } },
    effect() { throw new Error('host.effect must be used when available'); },
    inject(names, fn) { assert.deepEqual(names, ['commands']); fn(host); },
  };
  registerWingsCommand(ctx, {});
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, 'wings');
  assert.equal(registered[0].definitionId, 'wings-of-freedom:wings');
  assert.equal(typeof registered[0].handler, 'function');
  assert.equal(cleanups.length, 1);
  assert.equal(cleanups[0].label, 'wings: /wings command');
  assert.equal(registered.length, 1, 'command must stay registered until the effect disposes');

  const fallbackRegistered = [];
  const fallbackCleanups = [];
  const fallbackHost = { get: () => ({
    register(definition) {
      fallbackRegistered.push(definition);
      return () => {
        const index = fallbackRegistered.indexOf(definition);
        if (index >= 0) fallbackRegistered.splice(index, 1);
      };
    },
  }) };
  const fallbackCtx = {
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') fallbackCleanups.push(cleanup); return () => {}; },
    inject(names, fn) { assert.deepEqual(names, ['commands']); fn(fallbackHost); },
  };
  registerWingsCommand(fallbackCtx, {});
  assert.equal(fallbackRegistered.length, 1);
  assert.equal(fallbackCleanups.length, 1);
  assert.equal(fallbackRegistered.length, 1, 'command must stay registered until ctx.effect disposes');

  const duplicate = { get: () => ({ register() { throw new Error('command "wings" is already registered in this scope'); } }) };
  const duplicateCtx = {
    logger: { warn(message) { warnings.push(message); } },
    inject(names, fn) { assert.deepEqual(names, ['commands']); fn(duplicate); },
  };
  assert.doesNotThrow(() => registerWingsCommand(duplicateCtx, {}));
  assert.match(warnings.at(-1), /wings command unavailable: command "wings" is already registered/);
  assert.equal(registerWingsCommand(ctx, null), null);
  for (const { cleanup } of cleanups) cleanup();
  assert.equal(registered.length, 0);
  for (const cleanup of fallbackCleanups) cleanup();
  assert.equal(fallbackRegistered.length, 0);
});
