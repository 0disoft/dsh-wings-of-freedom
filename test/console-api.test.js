import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { attachRoutes, ROUTE_PREFIX } from '../lib/routes.js';

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

async function call(routes, method, sub, body) {
  const buf = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const req = {
    method,
    url: `${ROUTE_PREFIX}${sub}`,
    headers: {},
    async *[Symbol.asyncIterator]() { if (buf) yield buf; },
    resume() {},
  };
  const state = { status: 0, body: '' };
  const res = {
    set statusCode(value) { state.status = value; },
    get statusCode() { return state.status; },
    setHeader() {},
    end(chunk) { if (chunk !== undefined) state.body += String(chunk); },
  };
  await routes.handle(req, res);
  return { status: state.status, wire: state.body ? JSON.parse(state.body) : null };
}

async function makeRun(root, id, score, calls) {
  const dir = path.join(root, 'runs', id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'best.json'), JSON.stringify({
    goal: `${id} goal`, best: { score, prompt: 'P' }, history: [{ gen: 0 }],
    calls: { target: calls, judge: 1, tokens: { input: 10, output: 5, total: 15 } },
    artifacts: [{ kind: 'response', label: 'best-response', text: 'answer' }],
  }));
}

test('console API: run comparison, pagination, audit filters, and doctor', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-console-api-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await makeRun(root, 'run-a', 3, 8);
  await makeRun(root, 'run-b', 5, 4);
  await fs.mkdir(path.join(root, 'profiles'), { recursive: true });
  await fs.writeFile(path.join(root, 'profiles', 'p-a.json'), JSON.stringify({ id: 'p-a', model: 'm' }));
  await fs.writeFile(path.join(root, 'profiles', 'p-b.json'), JSON.stringify({ id: 'p-b', model: 'm' }));
  await fs.writeFile(path.join(root, 'gate-audit.jsonl'), `${[
    { at: '2026-12-25T00:00:00.000Z', requestId: 'a', model: 'alpha', allow: false, code: 'deny-target:x' },
    { at: '2026-12-25T01:00:00.000Z', requestId: 'b', model: 'beta', allow: true, code: 'allow-no-target' },
  ].map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  const routes = attachRoutes({ get: () => null }, {
    base: { mode: 'offline', audit: false }, resolveRoot: () => root, logger: quietLogger,
  });
  try {
    const compare = await call(routes, 'GET', '/runs/compare?a=run-a&b=run-b');
    assert.equal(compare.status, 200);
    assert.equal(compare.wire.value.a.bestScore, 3);
    assert.equal(compare.wire.value.b.bestScore, 5);
    assert.equal(compare.wire.value.delta.bestScore, 2);
    const missing = await call(routes, 'GET', '/runs/compare?a=run-a');
    assert.equal(missing.status, 400);

    const runs = await call(routes, 'GET', '/runs?limit=1&offset=1');
    assert.equal(runs.wire.value.runs.length, 1);
    assert.equal(runs.wire.value.runs[0].id, 'run-a');
    assert.equal(runs.wire.value.total, 2);
    assert.equal(runs.wire.value.offset, 1);
    assert.equal(runs.wire.value.nextOffset, null);

    const profiles = await call(routes, 'GET', '/profiles?limit=1&offset=1');
    assert.equal(profiles.wire.value.profiles.length, 1);
    assert.equal(profiles.wire.value.profiles[0].id, 'p-a');

    const audit = await call(routes, 'GET', '/audit?log=gate&model=alpha&limit=1');
    assert.equal(audit.wire.value.items.length, 1);
    assert.equal(audit.wire.value.items[0].requestId, 'a');
    const denied = await call(routes, 'GET', '/audit?log=gate&status=denied');
    assert.equal(denied.wire.value.items[0].code, 'deny-target:x');

    const doctor = await call(routes, 'GET', '/doctor');
    assert.equal(doctor.status, 200);
    assert.equal(doctor.wire.ok, true);
    assert.equal(doctor.wire.value.config.root.path, root);
    assert.ok(Array.isArray(doctor.wire.value.checks));
    assert.equal(doctor.wire.value.checks.find((check) => check.id === 'root').level, 'ok');
  } finally {
    routes.liveTransport.dispose?.();
  }
});

test('console API: runs accept cursor pagination and eval summary reports baseline and scenario metadata', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-console-runs-cursor-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const id of ['run-1', 'run-2', 'run-3']) await makeRun(root, id, 3, 2);
  const routes = attachRoutes({ get: () => null }, {
    base: { mode: 'offline', audit: false }, resolveRoot: () => root, logger: quietLogger,
  });
  try {
    const first = await call(routes, 'GET', '/runs?limit=1');
    assert.equal(first.status, 200);
    assert.equal(first.wire.value.runs.length, 1);
    assert.ok(first.wire.value.nextCursor);
    const second = await call(routes, 'GET', '/runs?limit=1&cursor=' + encodeURIComponent(first.wire.value.nextCursor));
    assert.equal(second.wire.value.runs.length, 1);
    assert.notEqual(second.wire.value.runs[0].id, first.wire.value.runs[0].id);
    const evalSummary = await call(routes, 'GET', '/eval/summary');
    assert.equal(evalSummary.wire.value.baseline.schema, 'wings-eval-matrix/v1');
    assert.equal(evalSummary.wire.value.baseline.entries, 8);
    assert.ok(Array.isArray(evalSummary.wire.value.items));
  } finally {
    routes.liveTransport.dispose?.();
  }
});
