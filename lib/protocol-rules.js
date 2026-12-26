/**
 * Shared path suffix -> protocol rules, scoped to the current runtime extension
 * state. Endpoint matching, the host pipeline, and the proxy/CLI all read the
 * same table for the active runtime.
 */
import { currentExtensions, defaultExtensions, recordExtensionDisposer, requireExtensionCapability } from './extension-context.js';

export const BUILTIN_PROTOCOL_RULES = Object.freeze([
  ['/chat/completions', 'openai'],
  ['/completions', 'openai'],
  ['/messages', 'anthropic'],
  ['/responses', 'responses'],
  [':generatecontent', 'gemini'],
  [':streamgeneratecontent', 'gemini'],
].sort((a, b) => b[0].length - a[0].length));

const sortRules = (rules) => rules.sort((a, b) => b[0].length - a[0].length);

export function createRuleState() {
  return { rules: [...BUILTIN_PROTOCOL_RULES], layers: new Map() };
}

function stateOf() {
  const extensions = currentExtensions();
  if (!extensions.rules) extensions.rules = createRuleState();
  return extensions.rules;
}

function rebuildProtocolRules(state) {
  const overrides = new Map();
  for (const [suffix, stack] of state.layers) {
    if (stack.length) overrides.set(suffix, stack[stack.length - 1]);
  }
  state.rules.length = 0;
  for (const [suffix, protocol] of BUILTIN_PROTOCOL_RULES) {
    const layer = overrides.get(suffix);
    state.rules.push([suffix, layer ? layer.protocol : protocol]);
    overrides.delete(suffix);
  }
  for (const [suffix, layer] of overrides) state.rules.push([suffix, layer.protocol]);
  sortRules(state.rules);
}

if (!defaultExtensions.rules) defaultExtensions.rules = createRuleState();

/** Register a path suffix -> protocol rule for the active runtime. */
export function registerProtocolRule(suffix, protocol) {
  requireExtensionCapability('protocol-rule');
  const state = stateOf();
  const rule = String(suffix ?? '').trim().toLowerCase();
  const name = String(protocol ?? '').trim();
  if (!/^[/:]/.test(rule)) throw new Error('protocol rule suffix must start with / or :');
  if (!name) throw new Error('protocol rule requires a protocol name');
  const layer = { protocol: name };
  const stack = state.layers.get(rule) ?? [];
  stack.push(layer);
  state.layers.set(rule, stack);
  rebuildProtocolRules(state);
  let disposed = false;
  return recordExtensionDisposer(() => {
    if (disposed) return;
    disposed = true;
    const current = state.layers.get(rule);
    if (!current) return;
    const index = current.lastIndexOf(layer);
    if (index < 0) return;
    current.splice(index, 1);
    if (!current.length) state.layers.delete(rule);
    rebuildProtocolRules(state);
  });
}

export function protocolRuleEntries(state = stateOf()) {
  return state.rules.map(([suffix, protocol]) => ({ suffix, protocol }));
}

/** Longest matching path rule, or null when no suffix matches. */
export function matchProtocolRule(pathname, state = stateOf()) {
  const target = String(pathname ?? '').toLowerCase();
  for (const [suffix, protocol] of state.rules) {
    if (target.endsWith(suffix)) return { suffix, protocol };
  }
  return null;
}

/** Path -> protocol name; unknown suffixes preserve the historical openai fallback. */
export function detectProtocol(pathname, state = stateOf()) {
  return matchProtocolRule(pathname, state)?.protocol ?? 'openai';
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
