/** Example external protocol + backend extension; not auto-registered. */
import { registerProtocolAdapter } from '../lib/adapters.js';
import { registerProtocolRule } from '../lib/endpoint.js';
import { registerBackend } from '../lib/backends.js';
import { answerTextOf } from '../lib/answer.js';

export function registerEchoProtocol() {
  const disposeAdapter = registerProtocolAdapter('echo', {
    protocol: 'echo',
    transform: (body) => ({ body: { ...body, system: 'echo-fixture' }, changed: true }),
    extractGoal: (body) => body?.messages?.at(-1)?.content ?? '',
    extractAnswer: answerTextOf,
    parseStreamEvent: (payload) => ({
      text: payload?.choices?.[0]?.delta?.content ?? payload?.delta ?? '',
      usage: payload?.usage ?? null,
      refused: Boolean(payload?.refusal),
      toolCalls: false,
    }),
  });
  const disposeRule = registerProtocolRule('/echo', 'echo');
  return () => { disposeRule(); disposeAdapter(); };
}

export function registerEchoBackend() {
  return registerBackend('echo-fixture', async () => ({
    id: 'echo-fixture',
    promptOnly: false,
    describe: () => 'echo-fixture',
    async call({ prompt }) {
      return { text: `echo:${prompt}`, usage: { prompt_tokens: 1, completion_tokens: 1 } };
    },
  }));
}
