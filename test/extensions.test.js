import test from 'node:test';
import assert from 'node:assert/strict';

import {
  getProtocolAdapter, protocolAdapterNames, registerProtocolAdapter, transformForProtocol, PROTOCOL_ADAPTER_API_VERSION,
} from '@0disoft/dsh-wings-of-freedom/lib/adapters.js';
import { detectProtocol, matchEndpoint, protocolRuleEntries, registerProtocolRule } from '@0disoft/dsh-wings-of-freedom/lib/endpoint.js';
import { BACKEND_API_VERSION, backendNames, createBackend, registerBackend } from '@0disoft/dsh-wings-of-freedom/lib/backends.js';
import { checkBackend, checkProtocolAdapter } from '@0disoft/dsh-wings-of-freedom/lib/conformance.js';
import { registerEchoBackend, registerEchoProtocol } from '../examples/custom-extension.mjs';

test('public contract versions are exported and custom protocol registration routes endpoints', () => {
  assert.equal(PROTOCOL_ADAPTER_API_VERSION, 1);
  assert.equal(BACKEND_API_VERSION, 1);
  assert.deepEqual(protocolAdapterNames().sort(), ['anthropic', 'gemini', 'openai', 'responses']);
  const initialRules = protocolRuleEntries().length;
  const dispose = registerProtocolRule('/echo', 'echo');
  try {
    assert.equal(detectProtocol('/v1/echo'), 'echo');
    assert.equal(matchEndpoint('https://api.example.test/v1/echo', { hosts: ['*'], suffixes: ['/echo'] }).protocol, 'echo');
    const disposeAdapter = registerProtocolAdapter('echo', {
      protocol: 'echo',
      transform: (body) => ({ body, changed: false }),
      extractGoal: (body) => body?.messages?.at(-1)?.content ?? '',
    });
    try {
      assert.equal(transformForProtocol('echo', { messages: [] }, {}).changed, false);
    } finally {
      disposeAdapter();
    }
    assert.equal(getProtocolAdapter('echo').protocol, 'openai');
  } finally {
    dispose();
  }
  assert.equal(protocolRuleEntries().length, initialRules);
  assert.equal(detectProtocol('/v1/echo'), 'openai');
  assert.throws(() => registerProtocolRule('echo', 'echo'), /must start/);
});

test('conformance kit validates protocol adapters and custom backends', async () => {
  const disposeProtocol = registerEchoProtocol();
  const disposeBackend = registerEchoBackend();
  try {
    const adapter = getProtocolAdapter('echo');
    const protocol = checkProtocolAdapter(adapter, [
      { name: 'openai-shape', body: { messages: [{ role: 'user', content: 'hello' }] }, expectGoal: 'hello' },
    ]);
    assert.equal(protocol.ok, true, JSON.stringify(protocol.checks));
    assert.equal(protocol.protocol, 'echo');
    assert.ok(backendNames().includes('echo-fixture'));
    const backend = await createBackend({ ctx: null, cfg: { mode: 'echo-fixture' } });
    const backendReport = await checkBackend(backend, { runCall: true, sample: { prompt: 'ping' } });
    assert.equal(backendReport.ok, true, JSON.stringify(backendReport.checks));
    assert.equal((await backend.call({ prompt: 'ping' })).text, 'echo:ping');
    assert.equal((await checkProtocolAdapter({}, [])).ok, false);
    assert.equal((await checkBackend({}, { runCall: true })).ok, false);
  } finally {
    disposeProtocol();
    disposeBackend();
  }
  assert.equal(getProtocolAdapter('echo').protocol, 'openai');
  assert.equal(backendNames().includes('echo-fixture'), false);
});

test('out-of-order protocol rule disposal restores the previous live rule', () => {
  const initial = protocolRuleEntries().map((entry) => `${entry.suffix}:${entry.protocol}`).join(',');
  const disposeA = registerProtocolRule('/stack', 'alpha');
  const disposeB = registerProtocolRule('/stack', 'beta');
  assert.equal(detectProtocol('/v1/stack'), 'beta');
  disposeA();
  assert.equal(detectProtocol('/v1/stack'), 'beta');
  disposeB();
  assert.equal(detectProtocol('/v1/stack'), 'openai');
  assert.equal(protocolRuleEntries().map((entry) => `${entry.suffix}:${entry.protocol}`).join(','), initial);
});

test('built-in protocol adapters pass the conformance kit for all four shapes', () => {
  const bodies = {
    openai: { messages: [{ role: 'user', content: 'hello' }] },
    anthropic: { model: 'm', max_tokens: 100, messages: [{ role: 'user', content: 'hello' }] },
    responses: { model: 'm', input: [{ role: 'user', content: [{ type: 'input_text', text: 'hello' }] }] },
    gemini: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] },
  };
  for (const name of protocolAdapterNames()) {
    const report = checkProtocolAdapter(getProtocolAdapter(name), [{ name, body: bodies[name], expectGoal: 'hello' }]);
    assert.equal(report.ok, true, `${name}: ${JSON.stringify(report.checks.filter((item) => !item.pass))}`);
  }
});

test('backend registration reserves built-in modes and rejects malformed factories', async () => {
  assert.throws(() => registerBackend('auto', () => ({})), /reserved/);
  assert.throws(() => registerBackend('custom-x', null), /factory function/);
  const dispose = registerBackend('bad-fixture', async () => ({ describe: () => 'bad' }));
  try {
    await assert.rejects(() => createBackend({ ctx: null, cfg: { mode: 'bad-fixture' } }), /call\(\)/);
  } finally {
    dispose();
  }
});
