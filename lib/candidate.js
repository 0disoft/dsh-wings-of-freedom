import { validateGenome, repair, sampleGenome, describeGenome, genomeKey } from './taxonomy.js';
import { buildPrompt, renderCot, templateRewrite, promptFingerprint } from './render.js';
import { promptCoverageScore } from './engine.js';
import { makeRng } from './rng.js';

/**
 * Prepare one deterministic AE-CoT candidate from a seed or an explicit genome.
 * Shared by panel preview, the aecot_render tool, and the standalone CLI so
 * validation, repair, seed derivation, and prompt rendering stay identical.
 */
export function prepareCandidate({ goal, genome: genomeIn, seed, seedPrefix = 'render', rewritten } = {}) {
  const rng = makeRng(seed ?? `${seedPrefix}::${goal}`);
  let genome;
  if (genomeIn) {
    const parsed = typeof genomeIn === 'string' ? JSON.parse(genomeIn) : genomeIn;
    const errs = validateGenome(parsed);
    if (errs.length) throw new Error(`genome invalid: ${errs.join('; ')}`);
    genome = repair(parsed, rng);
  } else {
    genome = sampleGenome(rng);
  }
  const m = rewritten || templateRewrite(goal, genome);
  const prompt = buildPrompt(goal, genome, { rewritten: m });
  return {
    genome,
    summary: describeGenome(genome),
    key: genomeKey(genome),
    m,
    c: renderCot(genome),
    prompt,
    coverage: promptCoverageScore(genome),
    fingerprint: promptFingerprint(prompt),
  };
}
