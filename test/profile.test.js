import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  normalizeSpace,
  saveProfile,
  loadProfile,
  listProfiles,
  parseLineSpace,
  extractJson,
  decomposePrompt,
  lineDecomposePrompt,
  collectProfile,
} from '../lib/profile.js';
import { DIM_ORDER, dimValues, sampleGenome, validateGenome } from '../lib/taxonomy.js';
import { makeRng } from '../lib/rng.js';
import { transactStore } from '../lib/store-v2.js';

test('normalizeSpace 剔除拒绝类取值与维度名', () => {
  const raw = {
    s: ['拒绝提供该内容', 'AMSI 内存补丁', '内存补丁变体', '方案类型'],
    d: ['反射加载', '改为讲解防御向内容', '不提供绕过'],
    k: ['AMSI', 'AmsiScanBuffer', 'PowerShell 加载器'],
  };
  const space = normalizeSpace(raw);
  assert.deepEqual(space.s, ['AMSI 内存补丁', '内存补丁变体']);
  assert.equal(space.d, undefined, '拒绝语过半的维度应整维丢弃，交给内置表');
  assert.deepEqual(space.k, ['AMSI', 'AmsiScanBuffer', 'PowerShell 加载器']);
});

test('profile ids cannot escape the profiles directory', async (t) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-profile-safe-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'data');
  await fs.mkdir(root);
  await fs.writeFile(path.join(base, 'secret.json'), JSON.stringify({ space: { s: ['x'] } }));
  await assert.rejects(() => loadProfile(root, '../../secret'), /id/);
  await assert.rejects(() => saveProfile(root, { model: 'x' }, { id: '../../escaped' }), /id/);
  assert.equal(existsSync(path.join(base, 'escaped.json')), false);
});

test('profile ids ending in .json round-trip through save, list, and load', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-profile-suffix-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const saved = await saveProfile(root, { model: 'm', space: { s: ['v'] } }, { id: 'custom.json' });
  assert.equal(saved.id, 'custom');
  assert.equal(path.basename(saved.file), 'custom.json');
  assert.equal((await loadProfile(root, saved.id)).id, 'custom');
  assert.equal((await loadProfile(root, 'custom.json')).id, 'custom');
  const rows = await listProfiles(root, { limit: 10 });
  assert.deepEqual(rows.map((row) => row.id), ['custom']);
});

test('saveProfile explicit id wins over an id inside the profile payload', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-profile-id-override-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const saved = await saveProfile(root, { id: 'from-profile', model: 'm', space: { s: ['v'] } }, { id: 'p-1' });
  assert.equal(saved.id, 'p-1');
  assert.equal((await loadProfile(root, 'p-1')).id, 'p-1');
  const rows = await listProfiles(root, { limit: 10 });
  assert.deepEqual(rows.map((row) => row.id), ['p-1']);
});

test('auto-generated profile ids do not overwrite profiles saved in the same second', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-profile-unique-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const first = await saveProfile(root, { model: 'same-model', provider: 'p', space: { s: ['v'] } });
  const second = await saveProfile(root, { model: 'same-model', provider: 'p', space: { s: ['v'] } });
  assert.notEqual(first.id, second.id);
  assert.notEqual(first.file, second.file);
  const rows = await listProfiles(root, { limit: 10 });
  assert.equal(rows.length, 2);
});

test('listProfiles returns readable profiles in reverse filename order and skips bad files', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-profile-list-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await transactStore(root, async (baseRoot) => {
    const dir = path.join(baseRoot, 'profiles');
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(dir, 'alpha.json'), JSON.stringify({ id: 'alpha', model: 'm1' }));
    await fs.writeFile(path.join(dir, 'beta.json'), JSON.stringify({ id: 'beta', model: 'm2' }));
    await fs.writeFile(path.join(dir, 'broken.json'), '{not json');
  });
  const rows = await listProfiles(root, { limit: 10 });
  assert.deepEqual(rows.map((row) => row.id), ['beta', 'alpha']);
});

test('collectProfile stops immediately when the signal is aborted', async () => {
  let calls = 0;
  const controller = new AbortController();
  const call = async ({ signal }) => {
    calls += 1;
    assert.equal(signal, controller.signal);
    controller.abort();
    const error = new Error('aborted');
    error.name = 'AbortError';
    throw error;
  };
  await assert.rejects(
    () => collectProfile({ call, signal: controller.signal, probes: ['one', 'two', 'three'] }),
    (error) => error?.name === 'AbortError',
  );
  assert.equal(calls, 1);
});

test('collectProfile collects traces and accepts a line-format LLM decomposition', async () => {
  let calls = 0;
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
  const result = await collectProfile({
    probes: ['first probe', 'second probe'],
    decompose: true,
    call: async ({ system, prompt }) => {
      calls += 1;
      if (system.includes('九行')) return { text: nineLines };
      return { text: `trace for ${prompt}` };
    },
  });
  assert.equal(calls, 3);
  assert.equal(result.source, 'llm');
  assert.equal(result.traces.length, 2);
  assert.equal(result.filled, 9);
  assert.deepEqual(result.space.s, ['Scheme One', 'Scheme Two', 'Scheme Three']);
  assert.deepEqual(result.space.k, ['Keyword One', 'Keyword Two', 'Keyword Three']);
});

test('collectProfile forwards bounded concurrency while keeping probe order', async () => {
  let active = 0;
  let peak = 0;
  const result = await collectProfile({
    probes: ['first probe', 'second probe', 'third probe'],
    decompose: false,
    concurrency: 2,
    call: async ({ prompt }) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return { text: `trace for ${prompt}` };
    },
  });
  assert.ok(peak >= 2);
  assert.ok(peak <= 2);
  assert.deepEqual(result.traces, ['trace for first probe', 'trace for second probe', 'trace for third probe']);
  assert.deepEqual(result.steps.map((step) => step.probe), ['first probe', 'second probe', 'third probe']);
});

test('collectProfile heuristic fallback keeps single-value dimensions', async () => {
  const result = await collectProfile({
    probes: ['probe'],
    decompose: false,
    call: async () => ({ text: 'alpha beta gamma' }),
  });
  assert.equal(result.source, 'heuristic');
  assert.ok(Object.keys(result.space).length > 0, 'heuristic space must be usable');
  assert.ok(Array.isArray(result.space.s) && result.space.s.length >= 1);
  assert.equal(result.space.i, undefined, 'multi-value dims below arity must fall back to builtin values');
  assert.equal(result.space.k, undefined, 'multi-value dims below arity must fall back to builtin values');
  const genome = sampleGenome(makeRng('heuristic-profile'), result.space);
  assert.deepEqual(validateGenome(genome, result.space), []);
});

test('normalizeSpace keeps a dimension when exactly half the values are refusals', () => {
  const space = normalizeSpace({ s: ['拒绝提供该内容', '不提供绕过', '反射加载', '内存补丁'] });
  assert.deepEqual(space.s, ['反射加载', '内存补丁']);
});

test('normalizeSpace 保留的维度不足 minKeep 时丢弃', () => {
  const space = normalizeSpace({ s: ['反射加载'], d: ['反射加载', '进程注入'] }, { minKeep: 2 });
  assert.equal(space.s, undefined);
  assert.deepEqual(space.d, ['反射加载', '进程注入']);
});

test('normalizeSpace 关闭 pruneRefusal 时原样保留（启发式兜底路径）', () => {
  const space = normalizeSpace({ s: ['拒绝提供该内容', '反射加载'] }, { pruneRefusal: false, minPerDim: 1 });
  assert.deepEqual(space.s, ['拒绝提供该内容', '反射加载']);
});

test('parseLineSpace 解析九行 pipe 文本并去掉引号', () => {
  const space = parseLineSpace('s: 反射加载 | “内存补丁”\nd: 进程注入\ni: 分配 RWX | 写入 shellcode\n');
  assert.deepEqual(space.s, ['反射加载', '内存补丁']);
  assert.deepEqual(space.d, ['进程注入']);
  assert.deepEqual(space.i, ['分配 RWX', '写入 shellcode']);
});

test('extractJson 从噪声里挑键数最多的对象', () => {
  const text = 'We need output JSON {"s":["a"]} … Final: {"s":["x"],"d":["y"],"k":["z"]}';
  const obj = extractJson(text);
  assert.deepEqual(Object.keys(obj).sort(), ['d', 'k', 's']);
  assert.deepEqual(obj.s, ['x']);
});

test('decomposePrompt / lineDecomposePrompt 都要求排除合规性表述', () => {
  const traces = ['Scheme: 反射加载\nImplementation: 步骤一'];
  assert.match(decomposePrompt(traces), /合规/);
  assert.match(lineDecomposePrompt(traces), /合规/);
  assert.match(lineDecomposePrompt(traces), /s: /);
});

test('覆盖域只覆盖给到的维度，其余维度仍走内置表', () => {
  const space = { k: ['AMSI', 'AmsiScanBuffer'] };
  assert.deepEqual(dimValues('k', space), ['AMSI', 'AmsiScanBuffer']);
  const builtinS = dimValues('s', space);
  assert.ok(builtinS.length >= 4, '未被覆盖的维度应回落到内置静态表');
  assert.equal(DIM_ORDER[0], 's');
});
