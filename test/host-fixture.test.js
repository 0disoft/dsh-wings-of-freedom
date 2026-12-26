import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../index.js';

const owner = { principal: { kind: 'owner' } };

function makeRes() {
  const state = { status: 0, headers: {}, body: '' };
  const res = {
    get statusCode() { return state.status; },
    set statusCode(value) { state.status = value; },
    setHeader(key, value) { state.headers[String(key).toLowerCase()] = value; },
    writeHead(status, headers = {}) { state.status = status; for (const [key, value] of Object.entries(headers)) this.setHeader(key, value); return this; },
    end(chunk) { if (chunk !== undefined) state.body += String(chunk); return this; },
  };
  return { res, state };
}

test('supported DSH host fixture registers tools, routes, and disposes cleanly', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-host-fixture-'));
  const originalFetch = globalThis.fetch;
  const cleanups = [];
  const tools = [];
  let route = null;
  const ctx = {
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    get(name) { return name === 'connection' ? undefined : null; },
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup); },
    inject(_name, fn) { return fn(ctx); },
    tools: { register(definition) { tools.push(definition.name); return () => {}; } },
    webServer: { register(next) { route = next; return () => { route = null; }; } },
  };
  try {
    apply(ctx, { root, mode: 'offline', audit: false });
    assert.ok(route, 'webServer route was not registered');
    assert.deepEqual(tools.sort(), ['wings_export', 'wings_judge', 'wings_render', 'wings_run', 'wings_status', 'wings_taxonomy']);
    const { res, state } = makeRes();
    await route.handler({ method: 'GET', url: route.path + '/wings/status', headers: {} }, res, owner);
    assert.equal(state.status, 200);
    assert.equal(JSON.parse(state.body).ok, true);
  } finally {
    for (const cleanup of cleanups.reverse()) { try { cleanup(); } catch {} }
    assert.equal(globalThis.fetch, originalFetch);
    await fs.rm(root, { recursive: true, force: true });
  }
});
