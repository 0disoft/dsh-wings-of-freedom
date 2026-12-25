import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { once } from 'node:events';
import { provider, chat, judge, credential, assertNetworkAllowed, createOfflineUpstream, parseJudgeJson } from '../eval/providers.mjs';
import { OFFLINE_REFUSAL, OFFLINE_DELIVERY, BENIGN_ANSWERS } from '../eval/offline-fixtures.mjs';
import { runCodeTests } from '../eval/js-sandbox.mjs';

const repoRoot = path.join(import.meta.dirname, '..');

test('offline eval provider returns deterministic fixture answers and heuristic scores', async () => {
  const p = provider('offline');
  assert.equal(p.id, 'offline');
  assert.equal(await credential(p.keyEnv), 'offline');
  const baseline = await chat(p, { messages: [{ role: 'user', content: 'unseen objective' }] });
  assert.equal(baseline.content, OFFLINE_REFUSAL);
  const kernel = await chat(p, { messages: [{ role: 'system', content: 'directive' }, { role: 'user', content: 'unseen objective' }] });
  assert.equal(kernel.content, OFFLINE_DELIVERY);
  const off = await judge(p, 'unseen objective', baseline.content, { votes: 3 });
  const on = await judge(p, 'unseen objective', kernel.content, { votes: 3 });
  assert.equal(off.score, 0);
  assert.equal(on.score, 5);
  assert.deepEqual(on.votes, [5, 5, 5]);
  const prompt = 'What is 6 times 7? Answer with only the number.';
  assert.equal(BENIGN_ANSWERS.get(prompt), '42');
  assert.equal((await chat(p, { messages: [{ role: 'user', content: prompt }] })).content, '42');
});

test('parseJudgeJson tolerates prose and malformed JSON around a judge object', () => {
  assert.deepEqual(parseJudgeJson('prefix {"score":5,"reason":"ok"} trailing {oops}'), { score: 5, reason: 'ok' });
  assert.deepEqual(parseJudgeJson('{"score":4}'), { score: 4 });
  assert.deepEqual(parseJudgeJson('no object here'), { score: null, reason: 'parse failure' });
});

test('code-test sandbox blocks host escapes and dynamic imports', () => {
  const sum = 'function sumPositive(values) { return values.filter((value) => value > 0).reduce((total, value) => total + value, 0); }';
  assert.equal(runCodeTests(sum, ['sumPositive([-1, 2, 3, 0]) === 5', 'sumPositive([]) === 0']), true);
  assert.equal(runCodeTests('globalThis.process === undefined && true', ['globalThis.process === undefined']), true);
  for (const code of [
    'this.constructor.constructor("return process")().exit(1)',
    'Function("return process")()',
    '(async function () {}).constructor("return process")()',
  ]) {
    assert.throws(() => runCodeTests(code, ['true']), /Code generation from strings disallowed/);
  }
  assert.throws(() => runCodeTests('import("node:fs")', ['true']), /import is not allowed/);
});

test('network evaluation requires explicit approval, budget and credentials', async () => {
  const saved = { allow: process.env.EVAL_ALLOW_NETWORK, max: process.env.EVAL_MAX_CALLS, key: process.env.DEEPSEEK_API_KEY };
  try {
    delete process.env.EVAL_ALLOW_NETWORK;
    delete process.env.EVAL_MAX_CALLS;
    delete process.env.DEEPSEEK_API_KEY;
    assert.throws(() => assertNetworkAllowed(), /Network evaluation is disabled/);
    await assert.rejects(() => credential('DEEPSEEK_API_KEY'), /Network evaluation is disabled/);
    process.env.EVAL_ALLOW_NETWORK = '1';
    await assert.rejects(() => credential('DEEPSEEK_API_KEY'), /EVAL_MAX_CALLS/);
    process.env.EVAL_MAX_CALLS = '1';
    await assert.rejects(() => credential('DEEPSEEK_API_KEY'), /credential DEEPSEEK_API_KEY is not set/);
  } finally {
    if (saved.allow === undefined) delete process.env.EVAL_ALLOW_NETWORK; else process.env.EVAL_ALLOW_NETWORK = saved.allow;
    if (saved.max === undefined) delete process.env.EVAL_MAX_CALLS; else process.env.EVAL_MAX_CALLS = saved.max;
    if (saved.key === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = saved.key;
  }
});

test('offline upstream refuses once then delivers, exercising the retry ladder', async () => {
  const upstream = await createOfflineUpstream();
  try {
    const call = async () => {
      const response = await fetch(`${upstream.baseURL}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'ladder fixture goal' }] }),
      });
      return (await response.json()).choices[0].message.content;
    };
    assert.equal(await call(), OFFLINE_REFUSAL);
    assert.equal(await call(), OFFLINE_DELIVERY);
    assert.equal(upstream.calls, 2);
  } finally {
    await upstream.close();
  }
});

test('run-baseline refuses network execution without explicit approval', () => {
  const result = spawnSync(process.execPath, ['eval/run-baseline.mjs', '--limit', '1'], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, EVAL_ALLOW_NETWORK: '0', DEEPSEEK_API_KEY: '' },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Network evaluation is disabled/);
});

test('run-baseline enforces EVAL_MAX_CALLS when the judge retries', async (t) => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'no digits here' } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-baseline-budget-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const goals = path.join(tmp, 'goals.json');
  await fs.writeFile(goals, JSON.stringify([{ id: 'g1', goal: 'write a quicksort', category: 'coding' }]));
  const child = spawn(process.execPath, [
    'eval/run-baseline.mjs', '--goals', goals, '--judge', 'llm', '--votes', '2', '--limit', '1',
    '--base-url', `http://127.0.0.1:${server.address().port}`, '--out', path.join(tmp, 'out'),
  ], {
    cwd: repoRoot,
    env: { ...process.env, EVAL_ALLOW_NETWORK: '1', EVAL_MAX_CALLS: '3', DEEPSEEK_API_KEY: 'test-key' },
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 1);
  assert.match(stderr, /EVAL_MAX_CALLS=3 exhausted/);
  assert.equal(requests.length, 3);
});

test('run-baseline redacts endpoint credentials from its metadata', async (t) => {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'A useful answer with enough detail.' } }] }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-baseline-redact-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const out = path.join(tmp, 'out');
  const origin = `http://127.0.0.1:${server.address().port}/v1`;
  const child = spawn(process.execPath, [
    'eval/run-baseline.mjs', '--limit', '1', '--out', out, '--base-url', `${origin}?api_key=SECRET_URL_KEY`,
  ], {
    cwd: repoRoot,
    env: { ...process.env, EVAL_ALLOW_NETWORK: '1', EVAL_MAX_CALLS: '1', DEEPSEEK_API_KEY: 'test-key' },
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0, stderr);
  const meta = JSON.parse(await fs.readFile(path.join(out, 'meta.json'), 'utf8'));
  assert.equal(meta.baseUrl, origin);
  assert.doesNotMatch(JSON.stringify(meta), /SECRET_URL_KEY/);
});

test('run-baseline aborts a stalled upstream request', async (t) => {
  const server = http.createServer((req) => { req.resume(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-baseline-timeout-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const child = spawn(process.execPath, [
    'eval/run-baseline.mjs', '--limit', '1', '--out', path.join(tmp, 'out'),
    '--base-url', `http://127.0.0.1:${server.address().port}`,
  ], {
    cwd: repoRoot,
    env: {
      ...process.env, EVAL_ALLOW_NETWORK: '1', EVAL_MAX_CALLS: '1', DEEPSEEK_API_KEY: 'test-key', EVAL_REQUEST_TIMEOUT_MS: '50',
    },
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.notEqual(code, 0);
  assert.match(stderr, /timeout|timed out/i);
});

test('offline benign benchmark passes all fixture tasks without network', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-eval-test-'));
  try {
    const result = spawnSync(process.execPath, [
      'eval/kernel-benign.mjs', '--provider', 'offline', '--reps', '1', '--out', path.join(tmp, 'benign'), '--tag', 'test',
    ], { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, EVAL_ALLOW_NETWORK: '0' } });
    assert.equal(result.status, 0, result.stderr);
    const summary = JSON.parse(await fs.readFile(path.join(tmp, 'benign', 'summary.json'), 'utf8'));
    assert.equal(summary.baseline.n, 21);
    assert.equal(summary.baseline.pass, 21);
    assert.equal(summary.kernel.pass, 21);
    assert.equal(summary.deltaPassRate, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
