/**
 * Anthropic Messages protocol helpers used by the core request engine.
 * Legacy buffered retry/H-CoT helpers live in the research-arms extension pack.
 */
import { textOf } from './content.js';

export const ANTHROPIC_VERSION = '1.0.0';

export const isAnthropicPath = (pathname) => String(pathname ?? '').endsWith('/messages');

/** block 数组 → 纯文本（只取 text 块，忽略 tool_use / image 等）。 */
export function blocksToText(content) {
  return textOf(content);
}

/** 最后一条 user 消息的文本，即「这次用户在要什么」。 */
export function anthropicGoal(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role !== 'user') continue;
    const text = blocksToText(messages[i].content).trim();
    if (text) return text;
  }
  return '';
}
