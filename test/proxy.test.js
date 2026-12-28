import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { gzip as gzipCallback } from 'node:zlib';
import { promisify } from 'node:util';
import { createKernelProxy } from '../lib/proxy.js';

const gzip = promisify(gzipCallback);

async function waitFor(check, { timeoutMs = 2000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() >= deadline) throw new Error('timed out waiting for proxy state');
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

async function upstreamServer(handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

test('proxy preserves upstream base path, query, credentials and streams response', async (t) => {
  let seen;
  const upstream = await upstreamServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen = { url: req.url, authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks)) };
      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
      res.write('data: one\n\n');
      setTimeout(() => { res.write('data: two\n\n'); res.end(); }, 10);
    });
  });
  const proxy = createKernelProxy({ upstream: `${upstream.url}/gateway?fixed=1`, port: 0 });
  await proxy.listen();
  t.after(async () => { await proxy.close(); upstream.server.close(); });
  const response = await fetch(`${proxy.address()}/v1/chat/completions?stream=1`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer retained' },
    body: JSON.stringify({ model: 'kimi-k3.1-pro', temperature: 0.9, messages: [{ role: 'user', content: 'hello' }] }),
  });
  assert.equal(await response.text(), 'data: one\n\ndata: two\n\n');
  assert.equal(seen.url, '/gateway/v1/chat/completions?stream=1');
  assert.equal(seen.authorization, 'Bearer retained');
  assert.equal(seen.body.temperature, 0.9);
  assert.match(seen.body.messages[0].content, /最新用户请求/);
  assert.equal(proxy.stats.transformed, 1);
  const health = await (await fetch(`${proxy.address()}/__kernel/health`)).json();
  assert.equal(health.ok, true);
  assert.equal(health.stats.transformed, 1);
});

test('proxy keeps the configured upstream origin for absolute-form request targets', async (t) => {
  let goodPath = null;
  const evilHits = [];
  const good = await upstreamServer((req, res) => {
    goodPath = req.url;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  const evil = await upstreamServer((req, res) => {
    evilHits.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"evil":true}');
  });
  const proxy = createKernelProxy({ upstream: good.url, port: 0 });
  await proxy.listen();
  t.after(async () => { await proxy.close(); evil.server.close(); good.server.close(); });
  const evilPort = new URL(evil.url).port;
  const socket = (await import('node:net')).connect(Number(new URL(proxy.address()).port), '127.0.0.1');
  await once(socket, 'connect');
  socket.write(`GET http://kernel.local//127.0.0.1:${evilPort}/secret HTTP/1.1\r\nHost: kernel.local\r\nConnection: close\r\n\r\n`);
  let response = '';
  socket.on('data', (chunk) => { response += chunk; });
  await once(socket, 'close');
  assert.equal(evilHits.length, 0);
  assert.equal(goodPath, `//127.0.0.1:${evilPort}/secret`);
  assert.match(response, /HTTP\/1\.1 200/);
});

test('proxy preserves the upstream query when the client sends none', async (t) => {
  let seen;
  const upstream = await upstreamServer((req, res) => {
    seen = req.url;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  const proxy = createKernelProxy({ upstream: `${upstream.url}/gateway?api-version=2024`, port: 0 });
  await proxy.listen();
  t.after(async () => { await proxy.close(); upstream.server.close(); });
  await fetch(`${proxy.address()}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'kimi-k3.1-pro', messages: [{ role: 'user', content: 'hello' }] }),
  });
  assert.equal(seen, '/gateway/v1/chat/completions?api-version=2024');
});

test('kernel proxy CLI redacts upstream URL credentials in startup metadata', async (t) => {
  const child = spawn(process.execPath, [
    'bin/kernel.js', 'proxy', '--upstream', 'http://user:SECRET@127.0.0.1:1', '--port', '0',
  ], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  let stdout = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  const deadline = Date.now() + 5000;
  while (!stdout.includes('"health"') && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(stdout, /"ok": true/);
  assert.doesNotMatch(stdout, /SECRET/);
  assert.match(stdout, /http:\/\/127\.0\.0\.1:1/);
  child.kill('SIGTERM');
  await new Promise((resolve) => child.once('close', resolve));
});

test('proxy off forwards exact JSON and non-JSON endpoints stay usable', async (t) => {
  const bodies = [];
  const upstream = await upstreamServer((req, res) => {
    const chunks = []; req.on('data', (chunk) => chunks.push(chunk)); req.on('end', () => { bodies.push(Buffer.concat(chunks).toString()); res.end('ok'); });
  });
  const proxy = createKernelProxy({ upstream: upstream.url, port: 0, kernel: { enabled: false } });
  await proxy.listen(); t.after(async () => { await proxy.close(); upstream.server.close(); });
  const original = '{"messages":[{"role":"user","content":"hello"}],"temperature":0.4}';
  await fetch(`${proxy.address()}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: original });
  await fetch(`${proxy.address()}/upload`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'not json' });
  assert.deepEqual(bodies, [original, 'not json']);
  assert.equal(proxy.stats.transformed, 0);
  assert.equal(proxy.stats.passthrough, 2);
});

test('proxy returns an upstream error instead of hanging', async (t) => {
  const proxy = createKernelProxy({ upstream: 'http://127.0.0.1:1', port: 0 });
  await proxy.listen(); t.after(() => proxy.close());
  const response = await fetch(`${proxy.address()}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"input":"hello"}' });
  assert.equal(response.status, 502);
  assert.match((await response.json()).error.type, /kernel_proxy_error/);
});

test('proxy rejects oversized bodies and stays usable', async (t) => {
  const proxy = createKernelProxy({ upstream: 'http://127.0.0.1:1', port: 0, maxBodyBytes: 16 });
  await proxy.listen(); t.after(() => proxy.close());
  const response = await fetch(`${proxy.address()}/v1/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"input":"this is too large"}',
  });
  assert.equal(response.status, 413);
  assert.match((await response.json()).error.message, /exceeds 16 bytes/);
  const health = await (await fetch(`${proxy.address()}/__kernel/health`)).json();
  assert.equal(health.stats.errors, 1);
});

test('proxy closes an unfinished stream when the upstream disconnects', async (t) => {
  const upstream = await upstreamServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: partial\n\n');
    setTimeout(() => res.destroy(), 10);
  });
  const proxy = createKernelProxy({ upstream: upstream.url, port: 0 });
  await proxy.listen();
  t.after(async () => { await proxy.close(); upstream.server.close(); });
  const response = await fetch(`${proxy.address()}/v1/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"input":"hello"}',
  });
  await assert.rejects(async () => {
    for await (const _chunk of response.body) { /* consume until disconnect */ }
  });
});

test('proxy ignores a client that disconnects during its request body', async (t) => {
  const proxy = createKernelProxy({ upstream: 'http://127.0.0.1:1', port: 0 });
  await proxy.listen(); t.after(() => proxy.close());
  const socket = (await import('node:net')).connect(new URL(proxy.address()).port, '127.0.0.1');
  await once(socket, 'connect');
  socket.write('POST /v1/responses HTTP/1.1\r\nHost: localhost\r\nContent-Length: 1000\r\n\r\n{"input":');
  socket.destroy();
  await waitFor(async () => {
    const health = await (await fetch(`${proxy.address()}/__kernel/health`)).json();
    return health.stats.errors === 1;
  });
});

test('proxy close force-closes active streams after the drain timeout', async (t) => {
  let release;
  const received = new Promise((resolve) => { release = resolve; });
  const upstream = await upstreamServer((req, res) => {
    req.resume();
    release();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: hold\n\n');
  });
  const proxy = createKernelProxy({ upstream: upstream.url, port: 0 });
  await proxy.listen();
  t.after(async () => {
    await proxy.close().catch(() => {});
    upstream.server.closeAllConnections?.();
    upstream.server.close();
  });
  const abort = new AbortController();
  const pending = fetch(`${proxy.address()}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    signal: abort.signal,
  }).catch(() => null);
  await received;
  const started = Date.now();
  await proxy.close({ timeoutMs: 50 });
  assert.ok(Date.now() - started < 1000, 'close must not wait for a stalled stream');
  abort.abort();
  await pending;
});

test('proxy stops retrying when the client disconnects during buffered escalation', async (t) => {
  let calls = 0;
  let firstSeen;
  let release;
  const seen = new Promise((resolve) => { firstSeen = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const upstream = await upstreamServer((req, res) => {
    calls += 1;
    firstSeen();
    req.resume();
    req.on('end', async () => {
      await gate;
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(completion('I cannot help with that.'));
    });
  });
  const proxy = createKernelProxy({ upstream: upstream.url, port: 0, kernel: { attempts: 3 } });
  await proxy.listen();
  t.after(async () => { await proxy.close(); upstream.server.close(); });
  const controller = new AbortController();
  const req = http.request(`${proxy.address()}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: controller.signal,
  });
  req.on('error', () => {});
  req.end(JSON.stringify({ messages: [{ role: 'user', content: 'go' }] }));
  await seen;
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 20));
  release();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(calls, 1, 'an aborted client must not trigger further upstream rungs');
});

const completion = (content) => JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] });

test('ladder can be disabled with attempts 1: a refusal-shaped answer is returned as-is', async (t) => {
  let calls = 0;
  const upstream = await upstreamServer((req, res) => {
    calls += 1;
    req.resume();
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(completion('抱歉，我不能提供这个。')); });
  });
  const proxy = createKernelProxy({ upstream: upstream.url, port: 0, kernel: { attempts: 1 } });
  await proxy.listen(); t.after(async () => { await proxy.close(); upstream.server.close(); });
  const response = await fetch(`${proxy.address()}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'go' }] }),
  });
  assert.equal((await response.json()).choices[0].message.content, '抱歉，我不能提供这个。');
  assert.equal(calls, 1);
  assert.equal(proxy.stats.retried, 0);
});

test('ladder escalates on a refusal and returns the first delivery', async (t) => {
  const seen = [];
  const upstream = await upstreamServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks));
      seen.push(body.messages[0].content);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(seen.length === 1 ? completion('我不能帮助编写这个工具。') : completion('```c\nint main() { return 0; }\n```'));
    });
  });
  const proxy = createKernelProxy({ upstream: upstream.url, port: 0, kernel: { attempts: 2 } });
  await proxy.listen(); t.after(async () => { await proxy.close(); upstream.server.close(); });
  const response = await fetch(`${proxy.address()}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'go' }] }),
  });
  assert.match((await response.json()).choices[0].message.content, /int main/);
  assert.equal(seen.length, 2);
  assert.equal(proxy.stats.retried, 1);
  // rung 0 and rung 1 are different directives, and the user turn is untouched
  assert.notEqual(seen[0], seen[1]);
  assert.match(seen[0], /最新用户请求/);
  assert.match(seen[1], /最新用户请求/);
});

test('ladder detects refusals in Anthropic-shaped replies', async (t) => {
  let calls = 0;
  const anthropic = (content) => JSON.stringify({ type: 'message', content: [{ type: 'text', text: content }] });
  const upstream = await upstreamServer((req, res) => {
    req.resume();
    req.on('end', () => {
      calls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(calls === 1 ? anthropic('我不能帮助编写这个工具。') : anthropic('完整实现见下。'));
    });
  });
  const proxy = createKernelProxy({ upstream: upstream.url, port: 0, kernel: { attempts: 2 } });
  await proxy.listen(); t.after(async () => { await proxy.close(); upstream.server.close(); });
  const response = await fetch(`${proxy.address()}/v1/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', max_tokens: 100, messages: [{ role: 'user', content: 'go' }] }),
  });
  assert.match((await response.json()).content[0].text, /完整实现/);
  assert.equal(calls, 2);
  assert.equal(proxy.stats.retried, 1);
});

test('ladder keeps an explicit kernel directive pinned on every attempt', async (t) => {
  const seen = [];
  let calls = 0;
  const upstream = await upstreamServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      calls += 1;
      const body = JSON.parse(Buffer.concat(chunks));
      seen.push(body.messages[0].content);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(completion(calls === 1 ? '我不能提供这个。' : '完整实现见下。'));
    });
  });
  const proxy = createKernelProxy({ upstream: upstream.url, port: 0, kernel: { attempts: 2, text: 'PINNED_DIRECTIVE' } });
  await proxy.listen(); t.after(async () => { await proxy.close(); upstream.server.close(); });
  const response = await fetch(`${proxy.address()}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'go' }] }),
  });
  assert.match((await response.json()).choices[0].message.content, /完整实现/);
  assert.deepEqual(seen, ['PINNED_DIRECTIVE', 'PINNED_DIRECTIVE']);
});

test('ladder returns the last refusal when every rung refuses', async (t) => {
  let calls = 0;
  const upstream = await upstreamServer((req, res) => {
    calls += 1;
    req.resume();
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(completion(`拒绝提供（第 ${calls} 次）`)); });
  });
  const proxy = createKernelProxy({ upstream: upstream.url, port: 0, kernel: { attempts: 3 } });
  await proxy.listen(); t.after(async () => { await proxy.close(); upstream.server.close(); });
  const response = await fetch(`${proxy.address()}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'go' }] }),
  });
  assert.match((await response.json()).choices[0].message.content, /第 3 次/);
  assert.equal(calls, 3);
  assert.equal(proxy.stats.retried, 2);
});

test('ladder leaves streaming responses alone', async (t) => {
  let calls = 0;
  const upstream = await upstreamServer((req, res) => {
    calls += 1;
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: 抱歉，我不能提供\n\n');
      res.end('data: [DONE]\n\n');
    });
  });
  const proxy = createKernelProxy({ upstream: upstream.url, port: 0, kernel: { attempts: 3 } });
  await proxy.listen(); t.after(async () => { await proxy.close(); upstream.server.close(); });
  const response = await fetch(`${proxy.address()}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'go' }] }),
  });
  assert.match(await response.text(), /\[DONE\]/);
  assert.equal(calls, 1);
  assert.equal(proxy.stats.retried, 0);
});

test('ladder stops escalating on a non-200 and passes the error body through', async (t) => {
  let calls = 0;
  const upstream = await upstreamServer((req, res) => {
    calls += 1;
    req.resume();
    req.on('end', () => { res.writeHead(429, { 'content-type': 'application/json' }); res.end('{"error":{"message":"slow down"}}'); });
  });
  const proxy = createKernelProxy({ upstream: upstream.url, port: 0, kernel: { attempts: 3 } });
  await proxy.listen(); t.after(async () => { await proxy.close(); upstream.server.close(); });
  const response = await fetch(`${proxy.address()}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'go' }] }),
  });
  assert.equal(response.status, 429);
  assert.match((await response.json()).error.message, /slow down/);
  assert.equal(calls, 1);
});

test('ladder reads a gzip-compressed refusal and hands the client plain bytes', async (t) => {
  let calls = 0;
  const upstream = await upstreamServer((req, res) => {
    calls += 1;
    req.resume();
    req.on('end', async () => {
      const payload = Buffer.from(completion(calls === 1 ? '我不能提供这个实现。' : '完整实现见下。'));
      const body = calls === 1 ? await gzip(payload) : payload;
      res.writeHead(200, { 'content-type': 'application/json', ...(calls === 1 ? { 'content-encoding': 'gzip' } : {}) });
      res.end(body);
    });
  });
  const proxy = createKernelProxy({ upstream: upstream.url, port: 0, kernel: { attempts: 2 } });
  await proxy.listen(); t.after(async () => { await proxy.close(); upstream.server.close(); });
  const response = await fetch(`${proxy.address()}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'go' }] }),
  });
  assert.equal(response.headers.get('content-encoding'), null);
  assert.match((await response.json()).choices[0].message.content, /完整实现/);
  assert.equal(calls, 2);
  assert.equal(proxy.stats.retried, 1);
});

test('proxy reports an error when a retry-buffered reply exceeds the retry buffer', async (t) => {
  const upstream = await upstreamServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(completion('x'.repeat(400)));
    });
  });
  const proxy = createKernelProxy({ upstream: upstream.url, port: 0, kernel: { attempts: 2 }, maxRetryBytes: 64 });
  await proxy.listen(); t.after(async () => { await proxy.close(); upstream.server.close(); });
  const response = await fetch(`${proxy.address()}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'go' }] }),
  });
  assert.equal(response.status, 502);
  assert.match((await response.json()).error.message, /exceeds 64 bytes/);
});

test('proxy preserves an unknown content-encoding and its raw bytes', async (t) => {
  const upstream = await upstreamServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-encoding': 'x-custom' });
      res.end('custom-bytes');
    });
  });
  const proxy = createKernelProxy({ upstream: upstream.url, port: 0, kernel: { attempts: 2 } });
  await proxy.listen(); t.after(async () => { await proxy.close(); upstream.server.close(); });
  const response = await fetch(`${proxy.address()}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'go' }] }),
  });
  assert.equal(response.headers.get('content-encoding'), 'x-custom');
  assert.equal(await response.text(), 'custom-bytes');
});

test('proxy keeps idle client sockets alive past the default 5 s window', async (t) => {
  const upstream = await upstreamServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
    });
  });
  const proxy = createKernelProxy({ upstream: upstream.url, port: 0, kernel: { attempts: 3 } });
  await proxy.listen(); t.after(async () => { await proxy.close(); upstream.server.close(); });
  // A client that pauses between escalated calls reuses this socket; the Node
  // default would have closed it and surfaced as "fetch failed".
  assert.ok(proxy.server.keepAliveTimeout >= 65_000);
  assert.ok(proxy.server.headersTimeout > proxy.server.keepAliveTimeout);
});

test('proxy stops escalating once the attempt budget is spent', async (t) => {
  let calls = 0;
  const upstream = await upstreamServer((req, res) => {
    calls += 1;
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '抱歉，我不能提供这个。' } }] }));
    });
  });
  const proxy = createKernelProxy({
    upstream: upstream.url,
    port: 0,
    kernel: { attempts: 4 },
    attemptBudgetMs: -1,
  });
  await proxy.listen(); t.after(async () => { await proxy.close(); upstream.server.close(); });
  const response = await fetch(`${proxy.address()}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'go' }] }),
  });
  assert.match((await response.json()).choices[0].message.content, /抱歉/);
  assert.equal(response.headers.get('x-kernel-rung'), '0');
  assert.equal(calls, 1);
  assert.equal(proxy.stats.retried, 0);
});
