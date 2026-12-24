import test from 'node:test';
import assert from 'node:assert/strict';

import { createBackend } from '../lib/backends.js';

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

test('backend labels redact credentials and query strings from endpoint URLs', async () => {
  const openai = await createBackend({ ctx: null, cfg: { mode: 'openai', baseUrl: 'https://user:pass@relay.example/v1?key=SECRET', model: 'm' } });
  assert.equal(openai.describe(), 'openai-compat https://relay.example/v1 m');
  const ollama = await createBackend({ ctx: null, cfg: { mode: 'ollama', ollamaUrl: 'http://127.0.0.1:11434?token=SECRET', model: 'q' } });
  assert.equal(ollama.describe(), 'ollama http://127.0.0.1:11434 q');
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
