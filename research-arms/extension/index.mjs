/**
 * wings-research-arms — legacy research arm protocol overrides.
 *
 * The core package only owns portable/off. This pack captures the built-in
 * adapters through the extension host API, then registers overrides for the
 * four wire protocols. `research:<old>` strategies run the moved legacy
 * transform; portable/off and anything else delegate to the captured core.
 */
import { transformAnthropicRequest, transformDeepseekBody } from './lib/transforms.js';
import { transformGeminiBody, transformResponsesBody } from './lib/protocol.js';
import { LEGACY_RESEARCH_STRATEGIES, RESEARCH_STRATEGY_PREFIX } from './lib/strategies.js';

const PROTOCOLS = ['openai', 'anthropic', 'responses', 'gemini'];
const LEGACY_TRANSFORMS = {
  openai: transformDeepseekBody,
  anthropic: transformAnthropicRequest,
  responses: transformResponsesBody,
  gemini: transformGeminiBody,
};

function captureCoreAdapter(extensions, protocol) {
  if (typeof extensions.getProtocolAdapter === 'function') {
    const adapter = extensions.getProtocolAdapter(protocol);
    if (adapter) return adapter;
  }
  const stack = extensions?.adapters?.get?.(String(protocol));
  return Array.isArray(stack) && stack.length ? stack[stack.length - 1] : null;
}

function overrideFor(protocol, core) {
  return {
    protocol,
    apiVersion: 3,
    transform(body, options = {}) {
      const requested = options?.strategy;
      if (typeof requested === 'string' && requested.startsWith(RESEARCH_STRATEGY_PREFIX)) {
        const legacy = requested.slice(RESEARCH_STRATEGY_PREFIX.length);
        if (LEGACY_RESEARCH_STRATEGIES.includes(legacy)) {
          return LEGACY_TRANSFORMS[protocol](body, { ...options, strategy: legacy });
        }
      }
      return core.transform(body, options);
    },
    extractGoal: core.extractGoal,
    extractAnswer: core.extractAnswer,
    usageOf: core.usageOf,
    isRefusal: core.isRefusal,
    parseStreamEvent: core.parseStreamEvent,
    ...(typeof core.isRefusalHeaders === 'function' ? { isRefusalHeaders: core.isRefusalHeaders } : {}),
  };
}

export async function activate(extensions) {
  if (!extensions || typeof extensions.registerProtocolAdapter !== 'function') {
    throw new Error('wings-research-arms requires an extension host');
  }
  const core = {};
  for (const protocol of PROTOCOLS) {
    const adapter = captureCoreAdapter(extensions, protocol);
    if (!adapter || typeof adapter.transform !== 'function') {
      throw new Error(`wings-research-arms cannot capture the built-in ${protocol} adapter`);
    }
    core[protocol] = adapter;
  }
  const disposers = [];
  try {
    for (const protocol of PROTOCOLS) {
      disposers.push(extensions.registerProtocolAdapter(protocol, overrideFor(protocol, core[protocol])));
    }
  } catch (error) {
    for (const dispose of disposers.reverse()) { try { dispose(); } catch { /* best effort */ } }
    throw error;
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    for (const dispose of disposers.reverse()) { try { dispose(); } catch { /* best effort */ } }
  };
}

export function deactivate() {}
