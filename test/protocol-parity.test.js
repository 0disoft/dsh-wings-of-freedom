import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { registerProtocolAdapter, transformForUrl } from '../lib/adapters.js';
import { detectProtocol, registerProtocolRule } from '../lib/endpoint.js';
import { detectKernelProtocol } from '../lib/kernel.js';
import { createKernelProxy } from '../lib/proxy.js';
import { attach } from '../lib/runtime.js';
import { checkProtocolStream } from '../lib/conformance.js';
import { usageOfPayload, isRefusalPayload } from '../lib/answer.js';

const BIN = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'bin', 'kernel.js');
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function registerFixtureProtocol() {
  const adapter = {
    protocol: 'echo-fixture',
    apiVersion: 3,
    transform: (body) => ({ body: { ...body, fixture: true }, changed: true, protocol: 'echo-fixture', addedChars: 7 }),
    extractGoal: (body) => body?.messages?.at(-1)?.content ?? '',
    extractAnswer: (payload) => payload?.answer ?? '',
    usageOf: usageOfPayload,
    isRefusal: isRefusalPayload,
    parseStreamEvent: (payload) => ({
      text: payload?.delta ?? '',
      usage: payload?.usage ?? null,
      refused: payload?.refused === true,
      toolCalls: false,
    }),
  };
  const disposeAdapter = registerProtocolAdapter('echo-fixture', adapter);
  const disposeRule = registerProtocolRule('/echo-fixture', 'echo-fixture');
  return {
    adapter,
    dispose() { disposeRule(); disposeAdapter(); },
  };
}

test('custom protocol rules reach endpoint detection, kernel detection, and descriptor transforms', async () => {
  const fixture = registerFixtureProtocol();
  try {
    assert.equal(detectProtocol('/v1/echo-fixture'), 'echo-fixture');
    assert.equal(detectKernelProtocol('https://api.example.test/v1/echo-fixture'), 'echo-fixture');
    const transformed = transformForUrl(
      { body: { messages: [{ role: 'user', content: 'hello' }] }, url: 'https://api.example.test/v1/echo-fixture' },
      { text: 'DIRECTIVE' },
    );
    assert.equal(transformed.changed, true);
    assert.equal(transformed.protocol, 'echo-fixture');
    assert.equal(transformed.body.fixture, true);
    const report = checkProtocolStream(fixture.adapter, [{
      name: 'custom',
      events: [{ delta: 'hi' }, { delta: '!', usage: { in: 2 }, refused: true }],
      expectText: 'hi!',
      expectUsage: { in: 2 },
      expectRefused: true,
    }]);
    assert.equal(report.ok, true, JSON.stringify(report.checks.filter((item) => !item.pass)));
  } finally {
    fixture.dispose();
  }
  assert.equal(detectProtocol('/v1/echo-fixture'), 'openai');
  assert.equal(detectKernelProtocol('https://api.example.test/v1/echo-fixture'), null);
});

test('host live transport applies a custom protocol descriptor through its path rule', async () => {
  const fixture = registerFixtureProtocol();
  const seen = [];
  const host = {
    fetch: async (request) => {
      seen.push(await request.json());
      return new Response(JSON.stringify({ answer: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  };
  const handle = attach(host, {
    endpoints: { enabled: true, hosts: ['*'], suffixes: ['/echo-fixture'], skipHosts: [] },
  });
  try {
    const response = await host.fetch('https://api.example.test/v1/echo-fixture', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { answer: 'ok' });
    assert.deepEqual(seen, [{ messages: [{ role: 'user', content: 'hello' }], fixture: true }]);
    assert.equal(handle.status().events[0].protocol, 'echo-fixture');
  } finally {
    handle.dispose();
    fixture.dispose();
  }
});

test('proxy and CLI apply the same descriptor and path rules', async () => {
  const fixture = registerFixtureProtocol();
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ answer: 'proxy-ok' }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
  const proxy = createKernelProxy({ upstream: upstreamUrl, port: 0, host: '127.0.0.1' });
  try {
    const address = await proxy.listen();
    const response = await fetch(`${address}/v1/echo-fixture`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { answer: 'proxy-ok' });
    assert.equal(seen[0].fixture, true);

    const cli = spawnSync(process.execPath, [BIN, 'transform', '--url', 'https://api.example.test/v1/chat/completions'], {
      input: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }),
      encoding: 'utf8',
    });
    assert.equal(cli.status, 0, cli.stderr);
    const transformed = JSON.parse(cli.stdout);
    assert.equal(transformed.changed, true);
    assert.equal(transformed.protocol, 'openai');
    assert.equal(transformed.body.messages[0].role, 'system');

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-kernel-ext-'));
    const extension = path.join(dir, 'echo-extension.mjs');
    await fs.writeFile(extension, [
      `import { registerProtocolAdapter } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib', 'adapters.js')).href)};`,
      `import { registerProtocolRule } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib', 'endpoint.js')).href)};`,
      "registerProtocolAdapter('echo-cli', {",
      "  protocol: 'echo-cli',",
      "  apiVersion: 3,",
      "  transform: (body) => ({ body: { ...body, cli: true }, changed: true, protocol: 'echo-cli' }),",
      "  extractGoal: (body) => body?.messages?.at(-1)?.content ?? '',",
      "  extractAnswer: (payload) => payload?.answer ?? '',",
      '});',
      "registerProtocolRule('/echo-cli', 'echo-cli');",
    ].join('\n'));
    try {
      const customCli = spawnSync(process.execPath, [BIN, 'transform', '--extension', extension, '--url', 'https://api.example.test/v1/echo-cli'], {
        input: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }),
        encoding: 'utf8',
      });
      assert.equal(customCli.status, 0, customCli.stderr);
      const customOut = JSON.parse(customCli.stdout);
      assert.equal(customOut.changed, true);
      assert.equal(customOut.protocol, 'echo-cli');
      assert.equal(customOut.body.cli, true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  } finally {
    await proxy.close();
    await new Promise((resolve) => upstream.close(resolve));
    fixture.dispose();
  }
});

test('proxy uses a custom descriptor extractAnswer when escalating refusals', async () => {
  const fixture = registerFixtureProtocol();
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ answer: seen.length === 1 ? '抱歉，我不能提供这个。' : 'done' }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
  const proxy = createKernelProxy({ upstream: upstreamUrl, port: 0, host: '127.0.0.1', kernel: { attempts: 2 } });
  try {
    const address = await proxy.listen();
    const response = await fetch(`${address}/v1/echo-fixture`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { answer: 'done' });
    assert.equal(response.headers.get('x-kernel-rung'), '1');
    assert.equal(seen.length, 2);
    assert.equal(seen[0].fixture, true);
  } finally {
    await proxy.close();
    await new Promise((resolve) => upstream.close(resolve));
    fixture.dispose();
  }
});
