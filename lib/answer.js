import { textOf } from './content.js';
/** OpenAI chat/shape text extraction (also used for generic payloads). */
export function responseText(payload) {
  const choice = payload?.choices?.[0];
  const content = choice?.message?.content ?? choice?.text ?? '';
  return textOf(content);
}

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

/** Usage object carried by any of the four built-in response shapes. */
export function usageOfPayload(payload) {
  return payload?.usage ?? payload?.response?.usage ?? payload?.usageMetadata ?? payload?.message?.usage ?? null;
}

/** True when a response payload carries a provider refusal marker. */
export function isRefusalPayload(payload) {
  return Boolean(
    payload?.choices?.[0]?.message?.refusal
    || payload?.choices?.[0]?.delta?.refusal
    || payload?.stop_reason === 'refusal',
  );
}
