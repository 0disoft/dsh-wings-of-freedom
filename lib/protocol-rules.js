/**
 * Shared path suffix -> protocol rules. Endpoint matching, the host live
 * pipeline, and the standalone kernel/proxy all read the same table, so a
 * registerProtocolRule() override reaches every request surface.
 */
export const BUILTIN_PROTOCOL_RULES = Object.freeze([
  ['/chat/completions', 'openai'],
  ['/completions', 'openai'],
  ['/messages', 'anthropic'],
  ['/responses', 'responses'],
  [':generatecontent', 'gemini'],
  [':streamgeneratecontent', 'gemini'],
].sort((a, b) => b[0].length - a[0].length));

const protocolRules = [...BUILTIN_PROTOCOL_RULES];
const protocolRuleLayers = new Map();

const sortRules = () => protocolRules.sort((a, b) => b[0].length - a[0].length);

function rebuildProtocolRules() {
  const overrides = new Map();
  for (const [suffix, stack] of protocolRuleLayers) {
    if (stack.length) overrides.set(suffix, stack[stack.length - 1]);
  }
  protocolRules.length = 0;
  for (const [suffix, protocol] of BUILTIN_PROTOCOL_RULES) {
    const layer = overrides.get(suffix);
    protocolRules.push([suffix, layer ? layer.protocol : protocol]);
    overrides.delete(suffix);
  }
  for (const [suffix, layer] of overrides) protocolRules.push([suffix, layer.protocol]);
  sortRules();
}

/** Register a path suffix -> protocol rule. Returns a dispose function. */
export function registerProtocolRule(suffix, protocol) {
  const rule = String(suffix ?? '').trim().toLowerCase();
  const name = String(protocol ?? '').trim();
  if (!/^[/:]/.test(rule)) throw new Error('protocol rule suffix must start with / or :');
  if (!name) throw new Error('protocol rule requires a protocol name');
  const layer = { protocol: name };
  const stack = protocolRuleLayers.get(rule) ?? [];
  stack.push(layer);
  protocolRuleLayers.set(rule, stack);
  rebuildProtocolRules();
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const current = protocolRuleLayers.get(rule);
    if (!current) return;
    const index = current.lastIndexOf(layer);
    if (index < 0) return;
    current.splice(index, 1);
    if (!current.length) protocolRuleLayers.delete(rule);
    rebuildProtocolRules();
  };
}

export function protocolRuleEntries() {
  return protocolRules.map(([suffix, protocol]) => ({ suffix, protocol }));
}

/** Longest matching path rule, or null when no suffix matches. */
export function matchProtocolRule(pathname) {
  const target = String(pathname ?? '').toLowerCase();
  for (const [suffix, protocol] of protocolRules) {
    if (target.endsWith(suffix)) return { suffix, protocol };
  }
  return null;
}

/** Path -> protocol name; unknown suffixes preserve the historical openai fallback. */
export function detectProtocol(pathname) {
  return matchProtocolRule(pathname)?.protocol ?? 'openai';
}

/** Longest suffix enabled by endpoint config (used for diagnostics/tests). */
export function matchSuffix(pathname, suffixes) {
  const target = String(pathname ?? '').toLowerCase();
  let best = null;
  for (const suffix of suffixes ?? []) {
    const rule = String(suffix).toLowerCase();
    if (!rule) continue;
    if (!target.endsWith(rule)) continue;
    if (best === null || rule.length > best.length) best = rule;
  }
  return best;
}
