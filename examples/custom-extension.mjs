/** Example external protocol + backend extension; not auto-registered. */
import { registerProtocolAdapter } from '../lib/adapters.js';
import { registerProtocolRule } from '../lib/endpoint.js';
import { registerBackend } from '../lib/backends.js';
import { answerTextOf, usageOfPayload, isRefusalPayload } from '../lib/answer.js';

const echoAdapter = {
  protocol: 'echo',
  apiVersion: 3,
  transform: (body) => ({ body: { ...body, system: 'echo-fixture' }, changed: true }),
  extractGoal: (body) => body?.messages?.at(-1)?.content ?? '',
  extractAnswer: answerTextOf,
  usageOf: usageOfPayload,
  isRefusal: isRefusalPayload,
  parseStreamEvent: (payload) => ({
    text: payload?.choices?.[0]?.delta?.content ?? payload?.delta ?? '',
    usage: payload?.usage ?? null,
    refused: Boolean(payload?.refusal),
    toolCalls: false,
  }),
};

const echoBackendFactory = async () => ({
  id: 'echo-fixture',
  apiVersion: 2,
  capabilities: { streaming: false, cancellation: false, usage: true },
  promptOnly: false,
  describe: () => 'echo-fixture',
  async call({ prompt }) {
    return { text: `echo:${prompt}`, usage: { prompt_tokens: 1, completion_tokens: 1 } };
  },
});

export function registerEchoProtocol() {
  const disposeAdapter = registerProtocolAdapter('echo', echoAdapter);
  const disposeRule = registerProtocolRule('/echo', 'echo');
  return () => { disposeRule(); disposeAdapter(); };
}

export function registerEchoBackend() {
  return registerBackend('echo-fixture', echoBackendFactory);
}

/** Manifest activation hook used by `extensions install examples`. */
export function activate(extensions) {
  const disposeAdapter = extensions.registerProtocolAdapter('echo', echoAdapter);
  const disposeRule = extensions.registerProtocolRule('/echo', 'echo');
  const disposeBackend = extensions.registerBackend('echo-fixture', echoBackendFactory);
  return () => { disposeBackend(); disposeRule(); disposeAdapter(); };
}
