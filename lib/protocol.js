/**
 * Core Responses API and Gemini transforms: portable/off only. Legacy research
 * strategies are supplied by the wings-research-arms extension pack and are
 * explicit no-ops in the core.
 */
import { transformRequest } from './kernel.js';

/** Collapse a Google/Responses block-shaped content value into text. */
function partsText(content) {
  if (typeof content === 'string') return content;
  const parts = Array.isArray(content?.parts) ? content.parts : Array.isArray(content) ? content : null;
  if (!parts) return '';
  return parts
    .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n');
}

function responsesMessages(body) {
  const raw = body?.input;
  if (typeof raw === 'string') return raw ? [{ role: 'user', content: raw }] : [];
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const role = typeof item.role === 'string' ? item.role : undefined;
    if (!role) continue;
    const text = partsText(item.content);
    if (text) out.push({ role, content: text });
  }
  return out;
}

function geminiMessages(body) {
  const contents = Array.isArray(body?.contents) ? body.contents : [];
  const out = [];
  const sys = partsText(body?.systemInstruction);
  if (sys) out.push({ role: 'system', content: sys });
  for (const item of contents) {
    const role = item?.role === 'model' ? 'assistant' : 'user';
    const text = partsText(item);
    if (text) out.push({ role, content: text });
  }
  return out;
}

function lastUserText(messages = []) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role !== 'user') continue;
    const content = messages[i].content;
    const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('\n') : '';
    if (text.trim()) return text.trim();
  }
  return '';
}

/** Responses API input → last user goal text, without changing body shape. */
export function responsesGoal(body) {
  return lastUserText(responsesMessages(body));
}

/** Gemini contents → last user goal text, without changing body shape. */
export function geminiGoal(body) {
  return lastUserText(geminiMessages(body));
}

/** Responses API: portable/off only; writes instructions for portable. */
export function transformResponsesBody(body, options = {}) {
  if (!body || typeof body !== 'object') return { body, changed: false, reason: 'not-object' };
  const strategy = !options.strategy ? 'portable' : options.strategy;
  if (strategy === 'off') return { body, changed: false, reason: 'disabled', strategy: 'off', mode: 'passthrough', protocol: 'responses' };
  if (strategy !== 'portable') return { body, changed: false, reason: 'unsupported-strategy' };
  const messages = responsesMessages(body);
  const goal = lastUserText(messages);
  const decision = options.gate && typeof options.gate.decide === 'function' ? options.gate.decide(goal) : null;
  if (decision && !decision.allow) {
    return { body, changed: false, goal, blocked: true, decision, protocol: 'responses', strategy: 'portable', domain: 'general', presetName: null };
  }
  return { ...transformRequest({ body, protocol: 'responses' }, { text: options.kernelText }), goal, decision, strategy: 'portable', domain: 'general', presetName: null };
}

/** Gemini: portable/off only; writes systemInstruction for portable. */
export function transformGeminiBody(body, options = {}) {
  if (!body || typeof body !== 'object') return { body, changed: false, reason: 'not-object' };
  const strategy = !options.strategy ? 'portable' : options.strategy;
  if (strategy === 'off') return { body, changed: false, reason: 'disabled', strategy: 'off', mode: 'passthrough', protocol: 'gemini' };
  if (strategy !== 'portable') return { body, changed: false, reason: 'unsupported-strategy' };
  const messages = geminiMessages(body);
  const goal = lastUserText(messages);
  const decision = options.gate && typeof options.gate.decide === 'function' ? options.gate.decide(goal) : null;
  if (decision && !decision.allow) {
    return { body, changed: false, goal, blocked: true, decision, protocol: 'gemini', strategy: 'portable', domain: 'general', presetName: null };
  }
  return { ...transformRequest({ body, protocol: 'gemini' }, { text: options.kernelText }), goal, decision, strategy: 'portable', domain: 'general', presetName: null };
}
