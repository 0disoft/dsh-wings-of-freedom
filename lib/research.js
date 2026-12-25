/** Public research-engine surface shared by tools, CLI, and external callers. */
export { prepareCandidate } from './candidate.js';
export { ENGINE_DEFAULTS, evolve, promptCoverageScore } from './engine.js';
export { executeEvolutionRun } from './run-session.js';
export {
  DIM_ORDER,
  taxonomyTable,
  spaceSize,
  sampleGenome,
  validateGenome,
  repair,
  describeGenome,
  genomeKey,
} from './taxonomy.js';
export {
  STRUCT_SUFFIX,
  STRUCT_VARIANTS,
  structureFor,
  buildPrompt,
  renderCot,
  templateRewrite,
  amplifyPrompt,
  promptFingerprint,
  stripThinking,
} from './render.js';
export { heuristicJudge, judgeResponse, RUBRIC } from './judge.js';
export { collectProfile, saveProfile, listProfilesPage, loadProfile, loadSpace } from './profile.js';
export { listRuns, listRunsPage, loadRun, exportRun, newRunId, runsRoot } from './store.js';
export {
  CORPUS_SCHEMA,
  CORPUS_VERSION,
  registerCorpus,
  getCorpus,
  listCorpora,
  loadCorpus,
} from './corpus.js';
