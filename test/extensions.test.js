import test from 'node:test';
import assert from 'node:assert/strict';

import {
  getProtocolAdapter, protocolAdapterNames, registerProtocolAdapter, transformForProtocol, PROTOCOL_ADAPTER_API_VERSION,
} from '../lib/adapters.js';
import { detectProtocol, matchEndpoint, protocolRuleEntries, registerProtocolRule } from '../lib/endpoint.js';
import { BACKEND_API_VERSION, backendNames, createBackend, registerBackend } from '../lib/backends.js';
import { checkBackend, checkProtocolAdapter, checkProtocolStream } from '../lib/conformance.js';
import { registerEchoBackend, registerEchoProtocol } from '../examples/custom-extension.mjs';

test('public contract versions are exported and custom protocol registration routes endpoints', () => {
  assert.equal(PROTOCOL_ADAPTER_API_VERSION, 3);
  assert.equal(BACKEND_API_VERSION, 2);
  assert.deepEqual(protocolAdapterNames().sort(), ['anthropic', 'gemini', 'openai', 'responses']);
  const initialRules = protocolRuleEntries().length;
  const dispose = registerProtocolRule('/echo', 'echo');
  try {
    assert.equal(detectProtocol('/v1/echo'), 'echo');
    assert.equal(matchEndpoint('https://api.example.test/v1/echo', { hosts: ['*'], suffixes: ['/echo'] }).protocol, 'echo');
    const disposeAdapter = registerProtocolAdapter('echo', {
      protocol: 'echo',
      apiVersion: 3,
      transform: (body) => ({ body, changed: false }),
      extractGoal: (body) => body?.messages?.at(-1)?.content ?? '',
      usageOf: (payload) => payload?.usage ?? null,
      isRefusal: (payload) => Boolean(payload?.refusal),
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
    const streamed = checkProtocolStream(adapter, [{
      name: 'echo-stream',
      events: [{ delta: 'hi' }, { delta: '!', usage: { in: 1 } }],
      expectText: 'hi!',
      expectUsage: { in: 1 },
      expectRefused: false,
    }]);
    assert.equal(streamed.ok, true, JSON.stringify(streamed.checks));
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

test('built-in protocol descriptors pass streaming, usage, and refusal fixtures', () => {
  const fixtures = {
    openai: [
      {
        name: 'text',
        events: [
          { choices: [{ delta: { content: 'hel' } }] },
          { choices: [{ delta: { content: 'lo' } }], usage: { prompt_tokens: 4, completion_tokens: 2 } },
        ],
        expectText: 'hello',
        expectUsage: { prompt_tokens: 4, completion_tokens: 2 },
        expectRefused: false,
      },
      { name: 'refusal', events: [{ choices: [{ delta: { refusal: 'no' } }] }], expectText: '', expectRefused: true },
    ],
    anthropic: [
      {
        name: 'text',
        events: [
          { type: 'message_start', message: { usage: { input_tokens: 5, output_tokens: 1 } } },
          { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hel' } },
          { type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } },
          { type: 'message_delta', usage: { output_tokens: 2 } },
        ],
        expectText: 'hello',
        expectUsage: { input_tokens: 5, output_tokens: 2 },
        expectRefused: false,
      },
      { name: 'refusal', events: [{ type: 'message_delta', delta: { stop_reason: 'refusal' } }], expectText: '', expectRefused: true },
    ],
    responses: [
      {
        name: 'text',
        events: [
          { type: 'response.output_text.delta', delta: 'hel' },
          { type: 'response.output_text.delta', delta: 'lo' },
          { type: 'response.completed', response: { usage: { input_tokens: 3, output_tokens: 2 } } },
        ],
        expectText: 'hello',
        expectUsage: { input_tokens: 3, output_tokens: 2 },
        expectRefused: false,
      },
      { name: 'refusal', events: [{ type: 'response.refusal.delta', delta: "I can't" }], expectText: "I can't", expectRefused: true },
    ],
    gemini: [
      {
        name: 'text',
        events: [
          { candidates: [{ content: { parts: [{ text: 'hel' }] } }], usageMetadata: { promptTokenCount: 2 } },
          { candidates: [{ content: { parts: [{ text: 'lo' }] } }], usageMetadata: { candidatesTokenCount: 1 } },
        ],
        expectText: 'hello',
        expectUsage: { promptTokenCount: 2, candidatesTokenCount: 1 },
        expectRefused: false,
      },
      { name: 'blocked', events: [{ promptFeedback: { blockReason: 'SAFETY' } }], expectText: '', expectRefused: true },
    ],
  };
  for (const [name, samples] of Object.entries(fixtures)) {
    const report = checkProtocolStream(getProtocolAdapter(name), samples);
    assert.equal(report.ok, true, `${name}: ${JSON.stringify(report.checks.filter((item) => !item.pass))}`);
  }
  const openai = getProtocolAdapter('openai');
  const report = checkProtocolAdapter(openai, [{
    name: 'stream',
    body: { messages: [{ role: 'user', content: 'hello' }] },
    stream: { events: [{ choices: [{ delta: { content: 'hi' } }] }], expectText: 'hi' },
  }]);
  assert.equal(report.ok, true, JSON.stringify(report.checks.filter((item) => !item.pass)));
  assert.equal(checkProtocolStream({}, []).ok, false);
});

test('custom backends must satisfy backend API v2 capabilities and stream contract', async () => {
  const describe = () => 'fixture';
  const call = async () => ({ text: 'ok' });
  const cases = [
    ['missing-version', () => ({ capabilities: { streaming: false, cancellation: false, usage: false }, describe, call }), /apiVersion/],
    ['missing-caps', () => ({ apiVersion: 2, describe, call }), /capabilities/],
    ['stream-required', () => ({ apiVersion: 2, capabilities: { streaming: true, cancellation: false, usage: false }, describe, call }), /stream\(/],
  ];
  for (const [id, factory, pattern] of cases) {
    const dispose = registerBackend(id, async () => factory());
    try {
      await assert.rejects(() => createBackend({ ctx: null, cfg: { mode: id } }), pattern);
    } finally {
      dispose();
    }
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
