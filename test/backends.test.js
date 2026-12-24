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
