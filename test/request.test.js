import test from 'node:test';
import assert from 'node:assert/strict';
import { requestInit } from '../lib/request.js';
import { attach } from '../lib/transport.js';

test('requestInit preserves transport fields while replacing the JSON body', () => {
  const controller = new AbortController();
  const original = new Request('https://api.example.test/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer secret', 'content-type': 'application/json', 'content-length': '5' },
    body: 'hello',
    signal: controller.signal,
    redirect: 'manual',
    credentials: 'include',
    mode: 'cors',
    cache: 'no-store',
  });
  const init = requestInit(original, '{"ok":true}', { json: true });
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.get('authorization'), 'Bearer secret');
  assert.equal(init.headers.get('content-type'), 'application/json');
  assert.equal(init.headers.has('content-length'), false);
  assert.equal(init.body, '{"ok":true}');
  assert.equal(init.signal, original.signal);
  assert.equal(init.redirect, 'manual');
  assert.equal(init.credentials, 'include');
  assert.equal(init.mode, 'cors');
  assert.equal(init.cache, 'no-store');
});

test('transformed requests keep method, headers, abort signal, and fetch modes', async () => {
  const seen = [];
  const host = {
    fetch: async (request) => {
      seen.push(request);
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { headers: { 'content-type': 'application/json' } });
    },
  };
  const handle = attach(host, {
    armed: true,
    policy: { strategy: 'portable' },
    endpoints: { enabled: true, hosts: ['*'], suffixes: ['/chat/completions'], skipHosts: [] },
    audit: false,
  });
  try {
    const controller = new AbortController();
    const response = await host.fetch('https://api.example.test/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }),
      signal: controller.signal,
      redirect: 'manual',
      credentials: 'include',
      mode: 'cors',
      cache: 'no-store',
    });
    await response.text();
    assert.equal(seen.length, 1, 'the transformed request must reach the upstream fetch');
    const [request] = seen;
    assert.equal(request.method, 'POST');
    assert.equal(request.headers.get('authorization'), 'Bearer secret');
    assert.equal(request.redirect, 'manual');
    assert.equal(request.credentials, 'include');
    assert.equal(request.mode, 'cors');
    assert.equal(request.cache, 'no-store');
    controller.abort();
    assert.equal(request.signal.aborted, true);
  } finally {
    handle.dispose();
  }
});
