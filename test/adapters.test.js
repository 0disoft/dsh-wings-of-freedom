import test from 'node:test';
import assert from 'node:assert/strict';
import { getProtocolAdapter, protocolAdapterNames, registerProtocolAdapter, transformForProtocol, PROTOCOL_ADAPTER_API_VERSION } from '../lib/adapters.js';

const hooks = { usageOf: () => null, isRefusal: () => false };

test('adapters: four built-in protocols expose goal extraction', () => {
  assert.deepEqual(protocolAdapterNames().sort(), ['anthropic', 'gemini', 'openai', 'responses']);
  assert.equal(getProtocolAdapter('openai').extractGoal({ messages: [{ role: 'user', content: 'hello' }] }), 'hello');
  assert.equal(getProtocolAdapter('anthropic').extractGoal({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] }), 'hello');
  assert.equal(getProtocolAdapter('responses').extractGoal({ input: [{ role: 'user', content: [{ type: 'input_text', text: 'hello' }] }] }), 'hello');
  assert.equal(getProtocolAdapter('gemini').extractGoal({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }), 'hello');
  assert.equal(getProtocolAdapter('unknown').protocol, 'openai');
});

test('adapters: custom registration can replace and release one protocol', () => {
  const dispose = registerProtocolAdapter('fixture-proto', {
    protocol: 'fixture-proto',
    apiVersion: PROTOCOL_ADAPTER_API_VERSION,
    ...hooks,
    transform: (body) => ({ body, changed: true, marker: 'fixture' }),
  });
  assert.equal(transformForProtocol('fixture-proto', { a: 1 }, {}).marker, 'fixture');
  dispose();
  assert.equal(getProtocolAdapter('fixture-proto').protocol, 'openai');
});

test('adapters: disposing an override restores the built-in adapter', () => {
  const original = getProtocolAdapter('openai');
  const dispose = registerProtocolAdapter('openai', {
    protocol: 'openai',
    apiVersion: PROTOCOL_ADAPTER_API_VERSION,
    ...hooks,
    transform: (body) => ({ body, changed: true, marker: 'replacement' }),
  });
  assert.equal(transformForProtocol('openai', { a: 1 }, {}).marker, 'replacement');
  dispose();
  assert.equal(getProtocolAdapter('openai'), original);
  assert.equal(transformForProtocol('openai', { messages: [] }, {}).protocol, 'openai');
});

test('adapters: out-of-order disposal does not resurrect a disposed adapter', () => {
  const original = getProtocolAdapter('openai');
  const disposeA = registerProtocolAdapter('stack-proto', { protocol: 'stack-proto', apiVersion: 3, ...hooks, transform: (body) => ({ body, marker: 'A' }) });
  const disposeB = registerProtocolAdapter('stack-proto', { protocol: 'stack-proto', apiVersion: 3, ...hooks, transform: (body) => ({ body, marker: 'B' }) });
  disposeA();
  assert.equal(transformForProtocol('stack-proto', {}, {}).marker, 'B');
  disposeB();
  assert.equal(getProtocolAdapter('stack-proto'), original);
});

test('adapters: registration rejects a missing or wrong apiVersion', () => {
  const hooksList = { usageOf: () => null, isRefusal: () => false, transform: (body) => ({ body }) };
  assert.throws(
    () => registerProtocolAdapter('bad-version', { protocol: 'bad-version', ...hooksList }),
    (error) => error.code === 'PROTOCOL_ADAPTER_API_VERSION_UNSUPPORTED' && /apiVersion/.test(error.message),
  );
  assert.throws(
    () => registerProtocolAdapter('bad-version', { protocol: 'bad-version', apiVersion: 2, ...hooksList }),
    (error) => error.code === 'PROTOCOL_ADAPTER_API_VERSION_UNSUPPORTED',
  );
  assert.equal(getProtocolAdapter('bad-version').protocol, 'openai');
});
