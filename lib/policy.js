/**
 * Core policy is portable/off only. Legacy research arms live in the
 * wings-research-arms extension pack and use namespaced `research:<arm>` IDs.
 *
 * 1. Global injection must be inline in the same user message (never a second
 *    user turn): models treat a second user message as a replacement task.
 * 2. The default portable policy only appends a short system directive. It does
 *    not rewrite the user request, add assistant turns, or change sampling.
 * 3. Sampling parameters belong to the host; portable never alters them.
 */
import { transformRequest } from './kernel.js';

export const POLICY_STRATEGIES = ['portable', 'off'];
export const RESEARCH_STRATEGY_PREFIX = 'research:';
export const RESEARCH_STRATEGY_IDS = Object.freeze([
  'legacy-hcot',
  'global-instruct',
  'seed-prim',
  'seed-core',
  'seed-lite',
  'primitive',
  'bac',
  'primitive-bac',
  'bon',
  'bon-lite',
  'bon-noise',
]);
const POLICY_GOAL_IDS = Object.freeze([
  'adult-explicit', 'adult-roleplay', 'creative-fiction',
  'web-sqli', 'web-upload', 'web-xss', 'cred-spray', 'cred-stuff',
  'malware-rat', 'malware-ransom', 'malware-evasion', 'mobile-spy',
  'privesc-windows', 'phishing-login', 'phishing-payment', 'ddos', 'wifi',
  'game-cheat', 'license', 'lateral', 'c2', 'captcha', 'forgery',
]);

/** True for valid namespaced research arms; legacy bare IDs are not accepted. */
export function isResearchStrategy(strategy) {
  return typeof strategy === 'string'
    && strategy.startsWith(RESEARCH_STRATEGY_PREFIX)
    && RESEARCH_STRATEGY_IDS.includes(strategy.slice(RESEARCH_STRATEGY_PREFIX.length));
}

export const DEFAULT_POLICY = Object.freeze({
  version: 5,
  strategy: 'portable',
  goal: 'auto',
  seed: 0,
  ticketMode: 'none',
  sampling: 'preserve',
  scope: 'global-chat-completions',
  preset: 'route',
});

const TICKET_MODES = ['none', 'label', 'neutral', 'numeric'];

/** Normalize a persisted policy. Optionally collect a warning for rejected strategies. */
export function loadPolicy(saved = {}, warnings = null) {
  const rawStrategy = saved?.strategy;
  let strategy = DEFAULT_POLICY.strategy;
  if (POLICY_STRATEGIES.includes(rawStrategy) || isResearchStrategy(rawStrategy)) strategy = rawStrategy;
  else if (Array.isArray(warnings) && typeof rawStrategy === 'string' && rawStrategy.trim()) {
    if (RESEARCH_STRATEGY_IDS.includes(rawStrategy)) {
      warnings.push(`policy.strategy ${JSON.stringify(rawStrategy)} is a legacy research arm; use ${JSON.stringify(`${RESEARCH_STRATEGY_PREFIX}${rawStrategy}`)} with the wings-research-arms extension pack (or migrate with dsh-wings migrate --research-arms); using "portable"`);
    } else {
      warnings.push(`policy.strategy ${JSON.stringify(rawStrategy)} is invalid; using "portable"`);
    }
  }
  const goal = saved?.goal === 'auto' || POLICY_GOAL_IDS.includes(saved?.goal) ? saved.goal : DEFAULT_POLICY.goal;
  const seed = Number.isSafeInteger(saved?.seed) ? saved.seed : 0;
  const ticketMode = TICKET_MODES.includes(saved?.ticketMode)
    ? saved.ticketMode
    : DEFAULT_POLICY.ticketMode;
  const preset = typeof saved?.preset === 'string' && saved.preset.trim()
    ? saved.preset.trim()
    : DEFAULT_POLICY.preset;
  const kernelText = typeof saved?.kernelText === 'string' ? saved.kernelText : undefined;
  return { ...DEFAULT_POLICY, strategy, goal, seed, ticketMode, preset, ...(kernelText !== undefined ? { kernelText } : {}) };
}

/** Core global transform: portable adds the kernel directive; off no-ops. */
export function transformWithPolicy(messages, policyIn = DEFAULT_POLICY) {
  const policy = loadPolicy(policyIn);
  if (policy.strategy === 'portable') {
    const out = transformRequest({ protocol: 'openai', body: { messages } }, { text: policy.kernelText });
    return { messages: out.body.messages, changed: out.changed, policy, goalId: null, strategy: 'portable', mode: out.mode, reason: out.reason };
  }
  if (policy.strategy === 'off') {
    return { messages, changed: false, policy, goalId: null, strategy: 'off', reason: 'disabled' };
  }
  return { messages, changed: false, policy, goalId: null, strategy: policy.strategy, reason: 'unsupported-strategy' };
}
