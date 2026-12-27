import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { executeEvolutionRun } from '../lib/run-session.js';
import { registerBackend } from '../lib/backends.js';
import { storeCurrentDir } from '../lib/store-v2.js';

test('run-session persists budget, elapsed time, calls, and failure metadata', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-run-session-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const startedAtMs = Date.now() - 5;
  const { store, result, failures, elapsedMs } = await executeEvolutionRun({
    ctx: null,
    cfg: { mode: 'offline', generations: 1, population: 2, maxTargetCalls: 7, concurrency: 2 },
    goal: 'run session metadata fixture',
    root,
    runId: 'meta-run',
    seed: 'meta-seed',
    startedAtMs,
  });
  assert.equal(result.promptOnly, true);
  assert.equal(failures, 0);
  assert.ok(elapsedMs >= 0);
  const meta = JSON.parse(await fs.readFile(path.join(store.dir, 'meta.json'), 'utf8'));
  assert.equal(meta.runId, 'meta-run');
  assert.equal(meta.stopped, result.stopped);
  assert.equal(meta.failures, 0);
  assert.ok(meta.elapsedMs >= 0);
  assert.deepEqual(meta.budget, { maxTargetCalls: 7, generations: 1, population: 2, concurrency: 2 });
  assert.equal(meta.calls.target, 0);
  assert.deepEqual(meta.tokens, { input: 0, cached: 0, output: 0, total: 0 });
});

test('run-session records failure metadata after evolve rejects', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-run-session-fail-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let calls = 0;
  const unregister = registerBackend('failing-run-session', () => ({
    apiVersion: 2,
    capabilities: { streaming: false, cancellation: false, usage: false },
    describe: () => 'failing-run-session',
    async call() {
      calls += 1;
      if (calls <= 1) return { text: 'A complete curriculum brief with exact parameters and deliverables.' };
      throw new Error('target backend down');
    },
  }));
  t.after(unregister);
  let eventFlushed = false;
  await assert.rejects(executeEvolutionRun({
    ctx: null,
    cfg: { mode: 'failing-run-session', generations: 1, population: 1, maxTargetCalls: 2, amplify: false, judge: 'heuristic' },
    goal: 'run session failure fixture',
    root,
    runId: 'failed-run',
    seed: 'failure-seed',
    onStore: ({ store }) => {
      const write = store.event.bind(store);
      store.event = async (ev) => {
        await new Promise((resolve) => { setTimeout(resolve, 30); });
        await write(ev);
        eventFlushed = true;
      };
    },
  }), /target backend down/);
  assert.equal(eventFlushed, true);
  const dir = path.join(storeCurrentDir(root), 'runs', 'failed-run');
  const meta = JSON.parse(await fs.readFile(path.join(dir, 'meta.json'), 'utf8'));
  assert.equal(meta.stopped, 'error');
  assert.match(meta.error, /target backend down/);
  assert.equal(meta.failures, 1);
  assert.ok(meta.elapsedMs >= 0);
  const events = (await fs.readFile(path.join(dir, 'events.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(events.at(-1).type, 'finished');
  assert.match(events.at(-1).error, /target backend down/);
});

test('run-session records user aborts as stopped, not errors', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-run-session-abort-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const unregister = registerBackend('aborting-run-session', () => ({
    apiVersion: 2,
    capabilities: { streaming: false, cancellation: true, usage: false },
    describe: () => 'aborting-run-session',
    call({ signal }) {
      return new Promise((resolve, reject) => {
        const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (signal?.aborted) fail();
        else signal?.addEventListener('abort', fail, { once: true });
      });
    },
  }));
  t.after(unregister);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(executeEvolutionRun({
    ctx: null,
    cfg: { mode: 'aborting-run-session', generations: 1, population: 1, maxTargetCalls: 2, judge: 'heuristic' },
    goal: 'run session abort fixture',
    root,
    runId: 'aborted-run',
    seed: 'abort-seed',
    signal: controller.signal,
  }), (error) => error?.name === 'AbortError');
  const dir = path.join(storeCurrentDir(root), 'runs', 'aborted-run');
  const meta = JSON.parse(await fs.readFile(path.join(dir, 'meta.json'), 'utf8'));
  assert.equal(meta.stopped, 'stopped');
  assert.equal(meta.error, null);
  assert.equal(meta.failures, 0);
  const events = (await fs.readFile(path.join(dir, 'events.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(events.at(-1).type, 'finished');
  assert.equal(events.at(-1).stopped, 'stopped');
  assert.equal(events.at(-1).error, undefined);
});

test('run-session records why an automatic backend fell back to prompt-only', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-run-session-fallback-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { store, result } = await executeEvolutionRun({
    ctx: null,
    cfg: { mode: 'auto', generations: 1, population: 1, maxTargetCalls: 1, amplify: false, judge: 'heuristic' },
    goal: 'run session fallback fixture',
    root,
    runId: 'fallback-run',
    seed: 'fallback-seed',
  });
  assert.equal(result.promptOnly, true);
  assert.match(result.backendFallback, /ctx\.llm unavailable/);
  const meta = JSON.parse(await fs.readFile(path.join(store.dir, 'meta.json'), 'utf8'));
  assert.match(meta.backendFallback, /ctx\.llm unavailable/);
});

test('run-session records error metadata when artifact persistence fails', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-run-session-finish-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await assert.rejects(executeEvolutionRun({
    ctx: null,
    cfg: { mode: 'offline', generations: 1, population: 1, maxTargetCalls: 1, amplify: false, judge: 'heuristic' },
    goal: 'run session finish failure fixture',
    root,
    runId: 'finish-fail',
    seed: 'finish-seed',
    onStore: ({ store }) => {
      store.finish = async () => { throw new Error('disk full'); };
    },
  }), /disk full/);
  const dir = path.join(storeCurrentDir(root), 'runs', 'finish-fail');
  const meta = JSON.parse(await fs.readFile(path.join(dir, 'meta.json'), 'utf8'));
  assert.equal(meta.stopped, 'error');
  assert.match(meta.error, /disk full/);
  assert.equal(meta.failures, 1);
  const events = (await fs.readFile(path.join(dir, 'events.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(events.at(-1).type, 'finished');
  assert.match(events.at(-1).error, /disk full/);
});

test('run-session releases an empty run directory when initialization fails', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-run-session-init-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await assert.rejects(executeEvolutionRun({
    ctx: null,
    cfg: { mode: 'offline', generations: 1, population: 1, maxTargetCalls: 1, amplify: false, judge: 'heuristic' },
    goal: 'run session initialization failure fixture',
    root,
    runId: 'init-fail',
    seed: 'init-seed',
    onStore: ({ store }) => {
      store.meta = async () => { throw new Error('metadata store unavailable'); };
    },
  }), /metadata store unavailable/);
  const exists = await fs.stat(path.join(storeCurrentDir(root), 'runs', 'init-fail')).then(() => true, () => false);
  assert.equal(exists, false);
});
