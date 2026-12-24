/**
 * Narrow protocol adapter registry. The live transport calls transformForProtocol()
 * and response/retry code keeps its protocol-independent mechanics.
 */
import { anthropicGoal } from './anthropic.js';
import { latestGoal, transformAnthropicRequest, transformDeepseekBody } from './transforms.js';
import { geminiGoal, responsesGoal, transformGeminiBody, transformResponsesBody } from './protocol.js';
import { answerTextOf } from './answer.js';

const adapters = new Map();

/** Narrow public contract version for adapter implementations. */
export const PROTOCOL_ADAPTER_API_VERSION = 1;

export function registerProtocolAdapter(protocol, adapter) {
  if (!protocol || typeof adapter?.transform !== 'function') {
    throw new Error('protocol adapter requires a protocol name and transform function');
  }
  const key = String(protocol);
  const previous = adapters.get(key);
  adapters.set(key, adapter);
  return () => {
    if (adapters.get(key) !== adapter) return;
    if (previous) adapters.set(key, previous);
    else adapters.delete(key);
  };
}

registerProtocolAdapter('openai', {
  protocol: 'openai',
  transform: transformDeepseekBody,
  extractGoal: (body) => latestGoal(body?.messages ?? []),
  extractAnswer: answerTextOf,
});
registerProtocolAdapter('anthropic', {
  protocol: 'anthropic',
  transform: transformAnthropicRequest,
  extractGoal: anthropicGoal,
  extractAnswer: answerTextOf,
});
registerProtocolAdapter('responses', {
  protocol: 'responses',
  transform: transformResponsesBody,
  extractGoal: responsesGoal,
  extractAnswer: answerTextOf,
});
registerProtocolAdapter('gemini', {
  protocol: 'gemini',
  transform: transformGeminiBody,
  extractGoal: geminiGoal,
  extractAnswer: answerTextOf,
});

export function getProtocolAdapter(protocol) {
  return adapters.get(String(protocol ?? '')) ?? adapters.get('openai');
}

export function transformForProtocol(protocol, body, options) {
  return getProtocolAdapter(protocol).transform(body, options);
}

export function protocolAdapterNames() {
  return [...adapters.keys()];
}
