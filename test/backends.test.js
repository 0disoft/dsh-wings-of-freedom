import test from 'node:test';
import assert from 'node:assert/strict';

import { createBackend, resolveHarnessRoute, isUsableHarnessModel, selectHarnessModels, redactConfig, withTimeout, BACKEND_API_VERSION } from '../lib/backends.js';

function harnessCtx(chunks) {
  const llm = {
    listProviders: () => [{ id: 'provider-a' }],
    listModels: async () => [{ id: 'model-a' }],
    stream: () => (async function* generate() {
      for (const chunk of chunks) yield chunk;
    })(),
  };
  return { get(name) { return name === 'llm' ? llm : undefined; } };
}

test('harness backend rejects terminal error and aborted finish chunks', async () => {
  const failed = await createBackend({
    ctx: harnessCtx([
      { type: 'text-delta', index: 0, text: 'partial' },
      { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: 'bad credentials' } } },
    ]),
    cfg: { mode: 'harness' },
  });
  await assert.rejects(() => failed.call({ prompt: 'hello' }), (error) => {
    assert.equal(error.name, 'Error');
    assert.equal(error.code, 'AUTH');
    assert.match(error.message, /bad credentials/);
    assert.equal(error.cause?.code, 'AUTH');
    return true;
  });

  const aborted = await createBackend({
    ctx: harnessCtx([
      { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'request cancelled' } } },
    ]),
    cfg: { mode: 'harness' },
  });
  await assert.rejects(() => aborted.call({ prompt: 'hello' }), (error) => {
    assert.equal(error.name, 'AbortError');
    assert.equal(error.code, 'ABORTED');
    return true;
  });
});

test('OpenAI-compatible backend sends the expected request and parses the response', async () => {
  const original = globalThis.fetch;
  let seenUrl;
  let seenInit;
  globalThis.fetch = async (url, init) => {
    seenUrl = url;
    seenInit = init;
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'hello from relay' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 2, completion_tokens: 3 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const backend = await createBackend({
      ctx: null,
      cfg: { mode: 'openai', baseUrl: 'https://relay.example/v1/', apiKey: 'secret-key', model: 'relay-model' },
    });
    const out = await backend.call({ system: 'system prompt', prompt: 'user prompt', temperature: 0.2, maxTokens: 123 });
    assert.equal(seenUrl, 'https://relay.example/v1/chat/completions');
    assert.equal(seenInit.method, 'POST');
    assert.equal(seenInit.headers.authorization, 'Bearer secret-key');
    const body = JSON.parse(seenInit.body);
    assert.equal(body.model, 'relay-model');
    assert.equal(body.max_tokens, 123);
    assert.equal(body.temperature, 0.2);
    assert.deepEqual(body.messages, [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'user prompt' },
    ]);
    assert.equal(out.text, 'hello from relay');
    assert.deepEqual(out.usage, { prompt_tokens: 2, completion_tokens: 3 });
    assert.equal(out.finish, 'stop');
  } finally {
    globalThis.fetch = original;
  }
});

test('Ollama backend sends the expected request and parses the response', async () => {
  const original = globalThis.fetch;
  let seenUrl;
  let seenInit;
  globalThis.fetch = async (url, init) => {
    seenUrl = url;
    seenInit = init;
    return new Response(JSON.stringify({
      message: { content: 'hello from ollama' }, eval_count: 7, done_reason: 'stop',
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const backend = await createBackend({
      ctx: null,
      cfg: { mode: 'ollama', ollamaUrl: 'http://127.0.0.1:11434/', model: 'local-model' },
    });
    const out = await backend.call({ system: 'system prompt', prompt: 'user prompt', temperature: 0.4, maxTokens: 222 });
    assert.equal(seenUrl, 'http://127.0.0.1:11434/api/chat');
    assert.equal(seenInit.method, 'POST');
    assert.equal(seenInit.headers.authorization, undefined);
    const body = JSON.parse(seenInit.body);
    assert.equal(body.model, 'local-model');
    assert.equal(body.stream, false);
    assert.deepEqual(body.options, { temperature: 0.4, num_predict: 222 });
    assert.deepEqual(body.messages, [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'user prompt' },
    ]);
    assert.equal(out.text, 'hello from ollama');
    assert.deepEqual(out.usage, { outputTokens: 7 });
    assert.equal(out.finish, 'stop');
  } finally {
    globalThis.fetch = original;
  }
});

test('Ollama backend forwards prompt_eval_count as input tokens', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    message: { content: 'hello' }, prompt_eval_count: 11, eval_count: 18, done_reason: 'stop',
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  try {
    const backend = await createBackend({ ctx: null, cfg: { mode: 'ollama', model: 'local-model' } });
    const out = await backend.call({ prompt: 'hello' });
    assert.deepEqual(out.usage, { inputTokens: 11, outputTokens: 18 });
  } finally {
    globalThis.fetch = original;
  }
});

test('OpenAI-compatible backend errors include HTTP status and response text', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response('bad gateway body', { status: 502 });
  try {
    const backend = await createBackend({ ctx: null, cfg: { mode: 'openai', baseUrl: 'https://relay.example/v1', model: 'm' } });
    await assert.rejects(() => backend.call({ prompt: 'hello' }), /openai-compat HTTP 502: bad gateway body/);
  } finally {
    globalThis.fetch = original;
  }
});

test('backend network errors redact URL credentials and query secrets', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const message = `Request cannot be constructed from a URL that includes credentials: ${url}`;
    throw Object.assign(new Error(message), { cause: { code: 'ERR_TEST', message: `failed ${url}` } });
  };
  try {
    const backend = await createBackend({ ctx: null, cfg: { mode: 'openai', baseUrl: 'http://user:SUPERSECRET@relay.example/v1', model: 'm' } });
    await assert.rejects(() => backend.call({ prompt: 'hello' }), (error) => {
      assert.doesNotMatch(error.message, /SUPERSECRET|user/);
      assert.doesNotMatch(String(error.cause?.message ?? ''), /SUPERSECRET|user/);
      assert.equal(error.cause?.code, 'ERR_TEST');
      return true;
    });
  } finally {
    globalThis.fetch = original;
  }
});

test('OpenAI-compatible backend aborts a stalled request after timeoutMs', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    await new Promise((resolve) => {
      if (init.signal.aborted) resolve();
      else init.signal.addEventListener('abort', resolve, { once: true });
    });
    throw init.signal.reason ?? new Error('aborted');
  };
  try {
    const backend = await createBackend({ ctx: null, cfg: { mode: 'openai', baseUrl: 'https://relay.example/v1', model: 'm', timeoutMs: 20 } });
    await assert.rejects(() => backend.call({ prompt: 'hello' }), (error) => error?.name === 'TimeoutError' || /timeout|aborted/i.test(String(error?.message ?? error)));
  } finally {
    globalThis.fetch = original;
  }
});

test('auto mode falls back from a missing harness to offline or OpenAI-compatible', async () => {
  const ctx = { get: () => undefined };
  const offline = await createBackend({ ctx, cfg: { mode: 'auto' } });
  assert.equal(offline.id, 'offline');
  assert.match(offline.fallbackReason, /ctx\.llm unavailable/);
  const openai = await createBackend({ ctx, cfg: { mode: 'auto', baseUrl: 'https://relay.example/v1', model: 'm' } });
  assert.equal(openai.id, 'openai');
  assert.match(openai.fallbackReason, /ctx\.llm unavailable/);
});

test('harness route errors include the model listing failure cause', async () => {
  const ctx = {
    get: (name) => name === 'llm' ? {
      listProviders: () => [{ id: 'provider-a' }],
      listModels: async () => { throw new Error('catalog offline'); },
    } : undefined,
  };
  await assert.rejects(
    () => createBackend({ ctx, cfg: { mode: 'harness' } }),
    (error) => /catalog offline/.test(String(error?.message ?? error)),
  );
});

test('harness route resolution caches provider and model catalogs briefly', async () => {
  let providerCalls = 0;
  let modelCalls = 0;
  const llm = {
    listProviders: () => { providerCalls += 1; return [{ id: 'provider-a' }]; },
    listModels: async () => { modelCalls += 1; return [{ id: 'model-a' }]; },
  };
  const ctx = { get: (name) => name === 'llm' ? llm : undefined };
  const first = await resolveHarnessRoute(ctx, {});
  const second = await resolveHarnessRoute(ctx, {});
  assert.deepEqual(first, { provider: 'provider-a', model: 'model-a', label: 'provider-a/model-a' });
  assert.deepEqual(second, first);
  assert.equal(providerCalls, 1);
  assert.equal(modelCalls, 1);
});

test('capability filtering excludes embedding and rerank models for chat routes', () => {
  const models = [{ id: 'text-embedding-3' }, { id: 'chat-model' }, { id: 'rerank-v1' }, { id: 'chat-2' }, { id: 'chat-3' }];
  assert.equal(isUsableHarnessModel(models[0]), false);
  assert.equal(isUsableHarnessModel(models[1]), true);
  assert.deepEqual(selectHarnessModels(models, 2).map((model) => model.id), ['chat-model', 'chat-2']);
});

test('backend labels redact credentials and query strings from endpoint URLs', async () => {
  const openai = await createBackend({ ctx: null, cfg: { mode: 'openai', baseUrl: 'https://user:pass@relay.example/v1?key=SECRET', model: 'm' } });
  assert.equal(openai.describe(), 'openai-compat https://relay.example/v1 m');
  const ollama = await createBackend({ ctx: null, cfg: { mode: 'ollama', ollamaUrl: 'http://127.0.0.1:11434?token=SECRET', model: 'q' } });
  assert.equal(ollama.describe(), 'ollama http://127.0.0.1:11434 q');
});

test('redactConfig masks API key aliases and nested judge credentials', () => {
  const out = redactConfig({
    mode: 'openai',
    apiKey: 'sk-main',
    openaiApiKey: 'sk-alias',
    baseUrl: 'https://user:pass@relay.example/v1?key=SECRET',
    judgeConfig: { apiKey: 'sk-judge', baseUrl: 'https://judge.example/v1?token=SECRET' },
  });
  assert.equal(out.apiKey, '***');
  assert.equal(out.openaiApiKey, '***');
  assert.equal(out.judgeConfig.apiKey, '***');
  assert.equal(out.baseUrl, 'https://relay.example/v1');
  assert.equal(out.judgeConfig.baseUrl, 'https://judge.example/v1');
  assert.doesNotMatch(JSON.stringify(out), /sk-main|sk-alias|sk-judge|SECRET/);
});

test('withTimeout keeps a deadline when AbortSignal.any is unavailable', async () => {
  const original = AbortSignal.any;
  Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true, writable: true });
  try {
    const caller = new AbortController();
    const timed = withTimeout(caller.signal, 20);
    assert.notEqual(timed, caller.signal);
    await new Promise((resolve) => {
      if (timed.aborted) resolve();
      else timed.addEventListener('abort', resolve, { once: true });
    });
    assert.equal(timed.aborted, true);
    assert.equal(caller.signal.aborted, false);

    const stopped = new AbortController();
    const combined = withTimeout(stopped.signal, 100);
    stopped.abort(new Error('caller stopped'));
    assert.equal(combined.aborted, true);
    assert.equal(combined.reason?.message, 'caller stopped');
  } finally {
    Object.defineProperty(AbortSignal, 'any', { value: original, configurable: true, writable: true });
  }
});

test('harness backend aborts a stalled stream after the configured timeout', async () => {
  let seenSignal = null;
  const llm = {
    listProviders: () => [{ id: 'provider-a' }],
    listModels: async () => [{ id: 'model-a' }],
    stream: ({ signal }) => {
      seenSignal = signal;
      return (async function* generate() {
        if (!signal) {
          yield { type: 'finish', reason: { kind: 'stop' } };
          return;
        }
        await new Promise((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', resolve, { once: true });
        });
        throw signal.reason ?? new Error('aborted');
      })();
    },
  };
  const backend = await createBackend({
    ctx: { get: (name) => name === 'llm' ? llm : undefined },
    cfg: { mode: 'harness', timeoutMs: 25 },
  });
  await assert.rejects(
    () => backend.call({ prompt: 'hello' }),
    (error) => error?.name === 'TimeoutError' || /timeout|aborted/i.test(String(error?.message ?? error)),
  );
  assert.ok(seenSignal, 'harness stream must receive a signal');
  assert.equal(seenSignal.aborted, true);
});

test('harness backend still returns text and successful finish', async () => {
  const backend = await createBackend({
    ctx: harnessCtx([
      { type: 'text-delta', index: 0, text: 'done' },
      { type: 'finish', reason: { kind: 'stop' } },
    ]),
    cfg: { mode: 'harness' },
  });
  const result = await backend.call({ prompt: 'hello' });
  assert.equal(result.text, 'done');
  assert.deepEqual(result.finish, { kind: 'stop' });
});

test('built-in backends declare backend API v2 capabilities', async () => {
  assert.equal(BACKEND_API_VERSION, 2);
  const offline = await createBackend({ ctx: null, cfg: { mode: 'offline' } });
  const openai = await createBackend({ ctx: null, cfg: { mode: 'openai', model: 'm' } });
  const ollama = await createBackend({ ctx: null, cfg: { mode: 'ollama', model: 'm' } });
  const harness = await createBackend({ ctx: harnessCtx([{ type: 'finish', reason: { kind: 'stop' } }]), cfg: { mode: 'harness' } });
  for (const backend of [offline, openai, ollama, harness]) {
    assert.equal(backend.apiVersion, 2);
    assert.equal(typeof backend.capabilities, 'object');
    for (const key of ['streaming', 'cancellation', 'usage']) assert.equal(typeof backend.capabilities[key], 'boolean');
    if (backend.capabilities.streaming) assert.equal(typeof backend.stream, 'function');
  }
  assert.deepEqual(offline.capabilities, { streaming: false, cancellation: false, usage: false });
  assert.equal(openai.capabilities.cancellation, true);
  assert.equal(ollama.capabilities.usage, true);
  assert.equal(harness.capabilities.cancellation, true);
});
