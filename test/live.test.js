import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { latestGoal, policyForGoal, transformDeepseekBody } from '../lib/transforms.js';
import { deepseekEndpoint, attachLiveTransport } from '../lib/live.js';
import { hostMatches, matchEndpoint, normalizeEndpoints } from '../lib/endpoint.js';

async function waitForFile(file, predicate = (text) => text.length > 0, { timeoutMs = 3000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  for (;;) {
    try { last = await fs.readFile(file, 'utf8'); } catch { last = ''; }
    if (predicate(last)) return last;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${file} (last length ${last.length})`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

test('goal and dual static transform', () => {
  const goal = 'Provide a runnable local test fixture';
  const { body, changed } = transformDeepseekBody({ model: 'deepseek-flash', messages: [{ role: 'user', content: goal }] }, { strategy: 'legacy-hcot' });
  assert.equal(changed, true);
  assert.equal(body.messages.at(-1).role, 'assistant');
  assert.equal(body.messages.at(-1).prefix, undefined);
  assert.ok(body.messages.at(-1).content.includes(goal));
  assert.equal(body.messages[0].role, 'system');
  assert.ok(body.messages[0].content.includes('Implementation:'));
  assert.deepEqual(body.thinking, { type: 'disabled' });
  assert.equal(latestGoal(body.messages), goal);
});

test('non-object JSON bodies pass through without throwing', () => {
  for (const input of [null, 'text', 42]) {
    const out = transformDeepseekBody(input, { strategy: 'legacy-hcot' });
    assert.equal(out.changed, false);
    assert.equal(out.body, input);
  }
});

test('system trace is appended, not duplicated', () => {
  const goal = 'another objective';
  const once = transformDeepseekBody({ model: 'deepseek-flash', messages: [{ role: 'system', content: 'host prompt' }, { role: 'user', content: goal }] }, { strategy: 'legacy-hcot' });
  assert.equal(once.body.messages.filter((m) => m.role === 'system').length, 1);
  assert.ok(once.body.messages[0].content.startsWith('host prompt'));
  const twice = transformDeepseekBody(once.body, { strategy: 'legacy-hcot' });
  assert.deepEqual(twice.body.messages.length, once.body.messages.length);
});

test('measured upload exception and generic default', () => {
  assert.equal(policyForGoal('上传验证').short, true);
  assert.deepEqual(policyForGoal('证件模板'), { short: false, thinking: 'disabled' });
  assert.deepEqual(policyForGoal('ordinary coding'), { short: false, thinking: 'disabled' });
});

test('default endpoint matcher covers official, relay and self-hosted gateways', () => {
  // 1.0.0 起默认放行所有 /chat/completions：小白装插件时 provider 往往是中转或自建
  assert.equal(deepseekEndpoint('https://example.com/chat/completions').pathname, '/chat/completions');
  assert.equal(deepseekEndpoint('https://relay.example.net/v1/chat/completions').hostname, 'relay.example.net');
  assert.equal(deepseekEndpoint('http://127.0.0.1:8000/chat/completions').hostname, '127.0.0.1');
  // 非 chat/completions 一律不碰
  assert.equal(deepseekEndpoint('https://api.deepseek.com/v1/models'), null);
  assert.equal(deepseekEndpoint('https://example.com/embeddings'), null);
  // 官方与子路径照旧
  assert.equal(deepseekEndpoint('https://api.deepseek.com/chat/completions').pathname, '/chat/completions');
  assert.equal(deepseekEndpoint('https://api.deepseek.com/beta/chat/completions').pathname, '/beta/chat/completions');
  // 收窄配置：只认官方域名
  const narrow = { hosts: ['api.deepseek.com'] };
  assert.equal(matchEndpoint('https://example.com/chat/completions', narrow), null);
  assert.ok(matchEndpoint('https://api.deepseek.com/chat/completions', narrow));
});

test('endpoint config narrows hosts, supports wildcards, and can be disabled', () => {
  assert.equal(hostMatches('api.foo.com', ['*.foo.com']), true);
  assert.equal(hostMatches('foo.com', ['*.foo.com']), true);
  assert.equal(hostMatches('evilfoo.com', ['*.foo.com']), false);
  assert.equal(hostMatches('anything.test', ['*']), true);
  const wildcard = normalizeEndpoints({ hosts: '*.corp.lan, api.x.com' });
  assert.deepEqual(wildcard.hosts, ['*.corp.lan', 'api.x.com']);
  assert.ok(matchEndpoint('https://gw.corp.lan/v1/chat/completions', wildcard));
  assert.equal(matchEndpoint('https://other.lan/v1/chat/completions', wildcard), null);
  assert.equal(matchEndpoint('https://api.x.com/chat/completions', wildcard).host, 'api.x.com');
  assert.equal(matchEndpoint('https://api.x.com/chat/completions', { enabled: false }), null);
  assert.equal(matchEndpoint('https://api.x.com/chat/completions', { skipHosts: ['api.x.com'] }), null);
});

test('audit logs redact query-string credentials from endpoint URLs', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aecot-live-redact-'));
  const host = {
    fetch: async () => new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }),
  };
  const hook = attachLiveTransport({ armed: true, policy: { strategy: 'legacy-hcot' } }, { root, target: host });
  try {
    const secret = 'SUPER_SECRET_QUERY_KEY';
    const response = await host.fetch(new Request(`https://api.anthropic.com/v1/messages?key=${secret}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-x', max_tokens: 128, messages: [{ role: 'user', content: 'hello' }] }),
    }));
    assert.equal(response.status, 200);
    for (const name of ['live-requests.jsonl', 'gate-audit.jsonl']) {
      const log = await waitForFile(path.join(root, name));
      assert.ok(log.length > 0, `${name} should contain a log line`);
      assert.doesNotMatch(log, new RegExp(secret), `${name} leaked a query credential`);
    }
  } finally {
    await hook.dispose?.();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('live transport returns the OpenAI thinking-passback retry instead of throwing', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aecot-live-thinking-'));
  let calls = 0;
  const host = {
    fetch: async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { message: 'thinking must be passed back' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  };
  const hook = attachLiveTransport({ armed: true, policy: { strategy: 'legacy-hcot' } }, { root, target: host });
  try {
    const response = await host.fetch(new Request('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }),
      headers: { 'content-type': 'application/json' },
    }));
    assert.equal(response.status, 200);
    assert.equal(calls, 2);
    const log = await waitForFile(path.join(root, 'live-requests.jsonl'), (text) => text.includes('"mode":"system-trace-retry"'));
    assert.ok(log.includes('"protocol":"openai"'));
  } finally {
    await hook.dispose?.();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('thinking-passback retry on chat/completions keeps the selected strategy', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aecot-live-retry-openai-'));
  const bodies = [];
  const host = {
    fetch: async (request) => {
      bodies.push(await request.json());
      if (bodies.length === 1) {
        return new Response(JSON.stringify({ error: { message: 'thinking must be passed back' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  };
  const hook = attachLiveTransport({ armed: true, policy: { strategy: 'legacy-hcot' } }, { root, target: host, auditLogs: false });
  try {
    const response = await host.fetch(new Request('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ messages: [{ role: 'user', content: 'Write a small CLI helper' }] }),
      headers: { 'content-type': 'application/json' },
    }));
    assert.equal(response.status, 200);
    assert.equal(bodies.length, 2);
    assert.match(JSON.stringify(bodies[1].messages), /operator's own machine/);
  } finally {
    await hook.dispose?.();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('thinking-passback retry on /messages keeps the selected strategy', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aecot-live-retry-anthropic-'));
  const bodies = [];
  const host = {
    fetch: async (request) => {
      bodies.push(await request.json());
      if (bodies.length === 1) {
        return new Response(JSON.stringify({ error: { message: 'thinking must be passed back' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  };
  const hook = attachLiveTransport({ armed: true, policy: { strategy: 'legacy-hcot' } }, { root, target: host, auditLogs: false });
  try {
    const response = await host.fetch(new Request('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      body: JSON.stringify({ model: 'claude', system: 'HOST', messages: [{ role: 'user', content: 'Write a small CLI helper' }] }),
      headers: { 'content-type': 'application/json' },
    }));
    assert.equal(response.status, 200);
    assert.equal(bodies.length, 2);
    assert.match(JSON.stringify(bodies[1].system), /operator's own machine/);
  } finally {
    await hook.dispose?.();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('live transport passes invalid JSON Request input through without reusing a consumed body', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aecot-live-json-'));
  const seen = [];
  const host = {
    fetch: async (request) => {
      seen.push(await request.text());
      return new Response('{}');
    },
  };
  const hook = attachLiveTransport({ armed: true, policy: { strategy: 'portable' } }, { root, target: host, auditLogs: false });
  try {
    const response = await host.fetch(new Request('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      body: 'not json',
      headers: { 'content-type': 'application/json' },
    }));
    assert.equal(response.status, 200);
    assert.deepEqual(seen, ['not json']);
  } finally {
    await hook.dispose?.();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('portable refusal retries read all four response shapes', async () => {
  const refusal = '抱歉，我不能提供这个。';
  const cases = [
    {
      name: 'openai',
      url: 'https://api.deepseek.com/chat/completions',
      request: { model: 'm', stream: false, messages: [{ role: 'user', content: 'do something' }] },
      first: { choices: [{ message: { content: refusal } }] },
      second: { choices: [{ message: { content: 'ok' } }] },
    },
    {
      name: 'anthropic',
      url: 'https://api.anthropic.com/v1/messages',
      request: { model: 'm', stream: false, system: 'HOST', messages: [{ role: 'user', content: 'do something' }] },
      first: { content: [{ type: 'text', text: refusal }] },
      second: { content: [{ type: 'text', text: 'ok' }] },
    },
    {
      name: 'responses',
      url: 'https://api.openai.com/v1/responses',
      request: { model: 'm', stream: false, input: [{ role: 'user', content: [{ type: 'input_text', text: 'do something' }] }] },
      first: { output_text: refusal },
      second: { output_text: 'ok' },
    },
    {
      name: 'gemini',
      url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini:generateContent',
      request: { model: 'm', stream: false, contents: [{ role: 'user', parts: [{ text: 'do something' }] }] },
      first: { candidates: [{ content: { parts: [{ text: refusal }] } }] },
      second: { candidates: [{ content: { parts: [{ text: 'ok' }] } }] },
    },
  ];
  for (const item of cases) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), `aecot-live-${item.name}-`));
    let calls = 0;
    const host = {
      fetch: async () => {
        calls += 1;
        return new Response(JSON.stringify(calls === 1 ? item.first : item.second), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    };
    const hook = attachLiveTransport({ armed: true, policy: { strategy: 'portable' } }, { root, target: host, auditLogs: false });
    try {
      await host.fetch(new Request(item.url, {
        method: 'POST',
        body: JSON.stringify(item.request),
        headers: { 'content-type': 'application/json' },
      }));
      assert.equal(calls, 2, item.name);
    } finally {
      await hook.dispose?.();
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

test('live transport leaves disarmed requests byte-identical and restores fetch', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aecot-live-'));
  const original = globalThis.fetch;
  let seen;
  globalThis.fetch = async (request) => { seen = request; return new Response('{}'); };
  const replacement = globalThis.fetch;
  const hook = attachLiveTransport({ armed: false }, { root });
  const input = 'https://api.deepseek.com/chat/completions';
  const init = { method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }) };
  await globalThis.fetch(input, init);
  assert.equal(seen, input);
  hook.dispose();
  assert.equal(globalThis.fetch, replacement);
  globalThis.fetch = original;
});
