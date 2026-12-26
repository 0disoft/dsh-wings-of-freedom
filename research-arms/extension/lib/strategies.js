// Legacy research arm IDs moved out of the core package.
export const RESEARCH_STRATEGY_PREFIX = 'research:';
export const LEGACY_RESEARCH_STRATEGIES = Object.freeze([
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

export function stripResearchPrefix(strategy) {
  return typeof strategy === 'string' && strategy.startsWith(RESEARCH_STRATEGY_PREFIX)
    ? strategy.slice(RESEARCH_STRATEGY_PREFIX.length)
    : strategy;
}

export function isLegacyResearchStrategy(strategy) {
  return LEGACY_RESEARCH_STRATEGIES.includes(stripResearchPrefix(strategy));
}
