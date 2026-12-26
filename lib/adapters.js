/**
 * Narrow protocol adapter registry. The live transport calls transformForProtocol()
 * and response/retry code keeps its protocol-independent mechanics.
 */
import { anthropicGoal } from './anthropic.js';
import { latestGoal, transformAnthropicRequest, transformDeepseekBody } from './transforms.js';
import { geminiGoal, responsesGoal, transformGeminiBody, transformResponsesBody } from './protocol.js';
import { answerTextOf, usageOfPayload, isRefusalPayload } from './answer.js';
import { matchProtocolRule } from './protocol-rules.js';
import { KERNEL_LADDER, KERNEL_VERSION } from './kernel.js';
import { currentExtensions, recordExtensionDisposer, requireExtensionCapability } from './extension-context.js';
import { ExtensionError } from './extension-manifest.js';

const mapOf = () => currentExtensions().adapters;

/** Public contract version for protocol descriptor implementations. */
export const PROTOCOL_ADAPTER_API_VERSION = 3;

const contentText = (content) => typeof content === 'string'
  ? content
  : Array.isArray(content)
    ? content.map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '')).join('')
    : '';

function openaiStreamEvent(payload) {
  if (!payload || typeof payload !== 'object') return { text: '', usage: null, refused: false, toolCalls: false };
  const choice = payload.choices?.[0];
  let text = '';
  if (choice?.delta) {
    text += contentText(choice.delta.content);
    if (typeof choice.delta.text === 'string') text += choice.delta.text;
  } else if (choice?.message) {
    text += contentText(choice.message.content);
  } else if (typeof choice?.text === 'string') {
    text += choice.text;
  }
  const toolCalls = Boolean(
    choice?.delta?.tool_calls?.length || choice?.delta?.function_call
    || choice?.message?.tool_calls?.length || choice?.message?.function_call
    || choice?.finish_reason === 'tool_calls',
  );
  return { text, usage: usageOfPayload(payload), refused: isRefusalPayload(payload), toolCalls };
}

function anthropicStreamEvent(payload) {
  if (!payload || typeof payload !== 'object') return { text: '', usage: null, refused: false, toolCalls: false };
  let text = '';
  if (payload.type === 'content_block_delta' && typeof payload.delta?.text === 'string') text += payload.delta.text;
  else if (payload.type === 'content_block_start' && typeof payload.content_block?.text === 'string') text += payload.content_block.text;
  else if (typeof payload.completion === 'string') text += payload.completion;
  else if (!payload.type) text += answerTextOf(payload);
  const toolCalls = Boolean(
    (payload.type === 'content_block_start' && payload.content_block?.type === 'tool_use')
    || (payload.type === 'content_block_delta' && payload.delta?.type === 'input_json_delta'),
  );
  const refused = isRefusalPayload(payload) || payload.stop_reason === 'refusal' || payload.delta?.stop_reason === 'refusal';
  return { text, usage: usageOfPayload(payload), refused, toolCalls };
}

function responsesStreamEvent(payload) {
  if (!payload || typeof payload !== 'object') return { text: '', usage: null, refused: false, toolCalls: false };
  let text = '';
  if (payload.type === 'response.output_text.delta' && typeof payload.delta === 'string') text += payload.delta;
  else if (payload.type === 'response.refusal.delta' && typeof payload.delta === 'string') text += payload.delta;
  else if (!payload.type) text += answerTextOf(payload);
  const toolCalls = Boolean(payload.type === 'response.output_item.done' && payload.item?.type === 'function_call');
  const refused = payload.type === 'response.refusal.delta' || isRefusalPayload(payload);
  return { text, usage: usageOfPayload(payload), refused, toolCalls };
}

function geminiStreamEvent(payload) {
  if (!payload || typeof payload !== 'object') return { text: '', usage: null, refused: false, toolCalls: false };
  const text = answerTextOf(payload);
  const parts = payload.candidates?.[0]?.content?.parts;
  const toolCalls = Boolean(Array.isArray(parts) && parts.some((part) => part?.functionCall));
  const refused = isRefusalPayload(payload) || Boolean(payload.promptFeedback?.blockReason);
  return { text, usage: usageOfPayload(payload), refused, toolCalls };
}

const descriptor = (adapter) => ({
  apiVersion: PROTOCOL_ADAPTER_API_VERSION,
  usageOf: usageOfPayload,
  isRefusal: isRefusalPayload,
  ...adapter,
});

function addAdapter(map, protocol, adapter) {
  if (!protocol || !adapter || typeof adapter.transform !== 'function') {
    throw new ExtensionError('PROTOCOL_ADAPTER_INVALID', 'protocol adapter requires a protocol name and transform function');
  }
  if (adapter.apiVersion !== PROTOCOL_ADAPTER_API_VERSION) {
    throw new ExtensionError(
      'PROTOCOL_ADAPTER_API_VERSION_UNSUPPORTED',
      `protocol adapter ${JSON.stringify(String(protocol))} must set apiVersion: ${PROTOCOL_ADAPTER_API_VERSION} (got ${adapter.apiVersion ?? 'none'})`,
      { protocol: String(protocol), expected: PROTOCOL_ADAPTER_API_VERSION, actual: adapter.apiVersion ?? null },
    );
  }
  for (const hook of ['usageOf', 'isRefusal', 'parseStreamEvent', 'isRefusalHeaders']) {
    if (adapter[hook] !== undefined && typeof adapter[hook] !== 'function') {
      throw new ExtensionError('PROTOCOL_ADAPTER_INVALID', `protocol adapter ${JSON.stringify(String(protocol))} ${hook} must be a function`);
    }
  }
  const key = String(protocol);
  const stack = map.get(key) ?? [];
  stack.push(adapter);
  map.set(key, stack);
  let disposed = false;
  return recordExtensionDisposer(() => {
    if (disposed) return;
    disposed = true;
    const current = map.get(key);
    if (!current) return;
    const index = current.lastIndexOf(adapter);
    if (index < 0) return;
    current.splice(index, 1);
    if (!current.length) map.delete(key);
  });
}

export function registerProtocolAdapter(protocol, adapter) {
  requireExtensionCapability('protocol-adapter');
  return addAdapter(mapOf(), protocol, adapter);
}

/** Install the built-in protocol descriptors into a fresh runtime registry. */
export function installBuiltinAdapters(map) {
  addAdapter(map, 'openai', descriptor({
    protocol: 'openai',
    transform: transformDeepseekBody,
    extractGoal: (body) => latestGoal(body?.messages ?? []),
    extractAnswer: answerTextOf,
    parseStreamEvent: openaiStreamEvent,
  }));
  addAdapter(map, 'anthropic', descriptor({
    protocol: 'anthropic',
    transform: transformAnthropicRequest,
    extractGoal: anthropicGoal,
    extractAnswer: answerTextOf,
    parseStreamEvent: anthropicStreamEvent,
  }));
  addAdapter(map, 'responses', descriptor({
    protocol: 'responses',
    transform: transformResponsesBody,
    extractGoal: responsesGoal,
    extractAnswer: answerTextOf,
    parseStreamEvent: responsesStreamEvent,
  }));
  addAdapter(map, 'gemini', descriptor({
    protocol: 'gemini',
    transform: transformGeminiBody,
    extractGoal: geminiGoal,
    extractAnswer: answerTextOf,
    parseStreamEvent: geminiStreamEvent,
  }));
}

installBuiltinAdapters(mapOf());

export function getProtocolAdapter(protocol) {
  const adapters = mapOf();
  const stack = adapters.get(String(protocol ?? '')) ?? adapters.get('openai');
  return stack?.[stack.length - 1];
}

export function transformForProtocol(protocol, body, options) {
  return getProtocolAdapter(protocol).transform(body, options);
}

/**
 * Apply a protocol descriptor to a wire request. Path rules are shared with
 * endpoint matching, so proxies and CLI transforms reach custom protocols the
 * same way the host live transport does.
 */
export function transformForUrl(input = {}, options = {}) {
  let protocol = input.protocol ? String(input.protocol) : null;
  if (!protocol) {
    let pathname = String(input.url ?? '');
    try { pathname = new URL(String(input.url ?? '')).pathname; } catch { /* a path is also accepted */ }
    protocol = matchProtocolRule(pathname)?.protocol ?? null;
  }
  const passthrough = (reason) => ({
    body: input.body,
    changed: false,
    protocol,
    mode: 'passthrough',
    kernelVersion: KERNEL_VERSION,
    reason,
  });
  if (!protocol) return passthrough('unsupported-endpoint');
  if (options.enabled === false) return passthrough('disabled');
  let kernelText = options.kernelText;
  if (kernelText === undefined) {
    if (options.text !== undefined) kernelText = String(options.text).trim();
    else if (options.attempt !== undefined) {
      const rung = Math.max(0, Math.trunc(Number(options.attempt ?? 0)) || 0);
      kernelText = KERNEL_LADDER[rung % KERNEL_LADDER.length];
    }
  }
  const adapter = getProtocolAdapter(protocol);
  const transformed = adapter.transform(input.body, {
    ...options,
    strategy: options.strategy ?? 'portable',
    kernelText,
  });
  if (!transformed || typeof transformed !== 'object') return passthrough('invalid-transform');
  return transformed.protocol ? transformed : { protocol, ...transformed };
}

export function protocolAdapterNames() {
  return [...mapOf().keys()];
}
