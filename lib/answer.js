import { textOf } from './content.js';
import { responseText } from './refusal.js';

/** Extract text from the four built-in non-streaming response shapes. */
export function answerTextOf(payload) {
  const openai = responseText(payload);
  if (openai.trim()) return openai;
  if (Array.isArray(payload?.content)) return textOf(payload.content);
  if (typeof payload?.output_text === 'string') return payload.output_text;
  if (Array.isArray(payload?.output)) {
    return payload.output.map((item) => (Array.isArray(item?.content) ? item.content.map((part) => part?.text ?? '').join('') : '')).join('');
  }
  const parts = payload?.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) return parts.map((part) => part?.text ?? '').join('');
  return '';
}
