// Self-contained protocol suffix rules for the legacy request transforms.
export const BUILTIN_PROTOCOL_RULES = Object.freeze([
  ['/chat/completions', 'openai'],
  ['/completions', 'openai'],
  ['/messages', 'anthropic'],
  ['/responses', 'responses'],
  [':generatecontent', 'gemini'],
  [':streamgeneratecontent', 'gemini'],
].sort((a, b) => b[0].length - a[0].length));

export function matchProtocolRule(pathname) {
  const target = String(pathname ?? '').toLowerCase();
  for (const [suffix, protocol] of BUILTIN_PROTOCOL_RULES) {
    if (target.endsWith(suffix)) return { suffix, protocol };
  }
  return null;
}

export function detectProtocol(pathname) {
  return matchProtocolRule(pathname)?.protocol ?? 'openai';
}
