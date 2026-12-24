/**
 * Shared text extraction for chat message content.
 *
 * Most channels join text parts with newlines and coerce other scalar content with
 * String(); domain/policy helpers only accept strings and text-part arrays.
 */

function partsText(content) {
  return content
    .filter((part) => part?.type === 'text')
    .map((part) => part.text ?? '')
    .join('\n');
}

/** Text parts joined by newline; non-array content is stringified. */
export function textOf(content) {
  return Array.isArray(content) ? partsText(content) : String(content ?? '');
}

/** Text parts joined by newline; strings pass through and other values become ''. */
export function strictTextOf(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? partsText(content) : '';
}
