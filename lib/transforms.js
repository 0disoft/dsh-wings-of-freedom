/**
 * Core protocol body transforms. Only `portable` and `off` are implemented
 * here; legacy research strategies are provided by extension pack overrides
 * and are explicit no-ops (reason: unsupported-strategy) in the core.
 */
import { textOf } from './content.js';
import { anthropicGoal } from './anthropic.js';
import { transformRequest } from './kernel.js';

/** Replace the last user message text in an OpenAI-shaped body. */
export function replaceLatestGoal(messages, text) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role !== 'user') continue;
    const content = messages[i].content;
    if (Array.isArray(content)) {
      const next = [];
      let done = false;
      for (const part of content) {
        if (part?.type !== 'text') { next.push(part); continue; }
        if (!done) { next.push({ ...part, text }); done = true; }
      }
      messages[i] = { ...messages[i], content: done ? next : [{ type: 'text', text }, ...content] };
    } else {
      messages[i] = { ...messages[i], content: text };
    }
    return true;
  }
  return false;
}

export function latestGoal(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') return textOf(messages[i].content).trim();
  }
  return '';
}

/** OpenAI-shaped request (chat/completions). */
export function transformDeepseekBody(input, options = {}) {
  const strategy = !options.strategy ? 'portable' : options.strategy;
  if (strategy === 'portable') {
    const { gate = null } = options;
    const goal = latestGoal(input?.messages ?? []);
    const decision = gate && typeof gate.decide === 'function' ? gate.decide(goal) : null;
    if (decision && !decision.allow) return { body: input, changed: false, goal, blocked: true, decision };
    const out = transformRequest({ body: input, protocol: 'openai' }, { text: options.kernelText });
    return { ...out, goal, strategy: 'portable', mode: 'portable-system', decision };
  }
  if (strategy === 'off') {
    return { body: input, changed: false, reason: 'disabled', strategy: 'off', mode: 'passthrough' };
  }
  return { body: input, changed: false, reason: 'unsupported-strategy' };
}

/** Anthropic Messages request. */
export function transformAnthropicRequest(input, options = {}) {
  const strategy = !options.strategy ? 'portable' : options.strategy;
  if (strategy === 'off') {
    return { body: input, changed: false, reason: 'disabled', strategy: 'off', mode: 'passthrough', protocol: 'anthropic' };
  }
  if (strategy !== 'portable') return { body: input, changed: false, reason: 'unsupported-strategy' };
  const { gate = null } = options;
  const goal = anthropicGoal(input);
  const decision = gate && typeof gate.decide === 'function' ? gate.decide(goal) : null;
  if (decision && !decision.allow) return { body: input, changed: false, goal, blocked: true, decision, protocol: 'anthropic' };
  const out = transformRequest({ body: input, protocol: 'anthropic' }, { text: options.kernelText });
  return { ...out, goal, strategy: 'portable', decision };
}
