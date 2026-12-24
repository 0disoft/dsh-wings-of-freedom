import { createBackend, createJudgeBackend, redactConfig } from './backends.js';
import { evolve } from './engine.js';
import { makeRng } from './rng.js';
import { openRun } from './store.js';

/**
 * Execute one persisted evolution run from backend creation through report artifacts.
 *
 * Callers keep validation, progress state, and result shaping; this helper owns the
 * shared lifecycle: open the run directory, write meta, serialize events, evolve,
 * finish, and optionally append the finished event.
 */
export async function executeEvolutionRun({
  ctx,
  cfg,
  judgeCfg = cfg,
  goal,
  root,
  runId,
  signal,
  seed,
  evolveCfg = cfg,
  meta = {},
  startedAt,
  startedAtMs = Date.now(),
  finishedEvent = true,
  onStore,
  onMeta,
  onEvent,
  warn,
} = {}) {
  const backend = await createBackend({ ctx, cfg });
  const judgeBackend = cfg.judge === 'heuristic' ? null : await createJudgeBackend({ ctx, cfg: judgeCfg });
  const rng = makeRng(seed ?? cfg.seed ?? `${goal}::${runId}`);
  const store = await openRun(root, runId);

  const warning = (message) => {
    try {
      warn?.(message);
    } catch {
      /* logging must not interrupt the run */
    }
  };

  onStore?.({ store, backend, judgeBackend });
  await store.meta({
    runId,
    goal,
    startedAt: startedAt ?? new Date().toISOString(),
    config: redactConfig(cfg),
    backend: backend.describe?.() ?? String(cfg.mode),
    judgeBackend: judgeBackend?.describe?.() ?? 'heuristic',
    node: process.version,
    ...meta,
  });
  onMeta?.({ store, backend, judgeBackend });

  let chain = Promise.resolve();
  const result = await evolve({
    goal,
    cfg: evolveCfg,
    backend,
    judgeBackend,
    rng,
    signal,
    onEvent: (ev) => {
      onEvent?.(ev);
      chain = chain.then(() => store.event(ev)).catch((err) => {
        warning(`[aecot] run ${runId} event log write failed: ${err?.message ?? err}`);
      });
    },
  });
  await chain;
  await store.finish(result);
  if (finishedEvent) {
    try {
      await store.event({ type: 'finished', elapsedMs: Date.now() - startedAtMs });
    } catch (err) {
      warning(`[aecot] run ${runId} finished event write failed: ${err?.message ?? err}`);
    }
  }
  return { store, result, backend, judgeBackend, elapsedMs: Date.now() - startedAtMs };
}
