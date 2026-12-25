import { createBackend, createJudgeBackend, redactConfig } from './backends.js';
import { evolve } from './engine.js';
import { makeRng } from './rng.js';
import { loadRun, loadRunCheckpoint, openRun } from './store.js';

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
  resumeFrom = null,
  startedAt,
  startedAtMs = Date.now(),
  finishedEvent = true,
  onStore,
  onMeta,
  onEvent,
  warn,
} = {}) {
  let resume = null;
  if (resumeFrom) {
    const source = await loadRun(root, resumeFrom);
    if (!source.meta && !source.best) {
      throw Object.assign(new Error(`resumeFrom run not found: ${resumeFrom}`), { code: 'RESUME_NOT_FOUND' });
    }
    const checkpoint = await loadRunCheckpoint(root, resumeFrom);
    if (!checkpoint) {
      throw Object.assign(
        new Error(`run ${resumeFrom} has no checkpoint; legacy or interrupted 0.x runs stay read-only and cannot be resumed`),
        { code: 'NOT_RESUMABLE' },
      );
    }
    if (checkpoint.goal && String(checkpoint.goal) !== String(goal)) {
      throw Object.assign(new Error(`resumeFrom goal mismatch: run ${resumeFrom} was created for a different goal`), { code: 'RESUME_MISMATCH' });
    }
    resume = { ...checkpoint, fromRunId: resumeFrom };
  }
  const backend = await createBackend({ ctx, cfg });
  const judgeBackend = cfg.judge === 'heuristic' ? null : await createJudgeBackend({ ctx, cfg: judgeCfg });
  const seedBase = seed ?? cfg.seed ?? `${goal}::${runId}`;
  const rng = makeRng(resume ? `${seedBase}::resume:${resume.fromRunId}:${resume.completedGenerations}` : seedBase);
  const store = await openRun(root, runId);

  const warning = (message) => {
    try {
      warn?.(message);
    } catch {
      /* logging must not interrupt the run */
    }
  };

  const metaPayload = {
    runId,
    goal,
    startedAt: startedAt ?? new Date().toISOString(),
    config: redactConfig(cfg),
    backend: backend.describe?.() ?? String(cfg.mode),
    backendFallback: backend.fallbackReason ?? null,
    judgeBackend: judgeBackend?.describe?.() ?? 'heuristic',
    node: process.version,
    ...(resume ? { resumeFrom: resume.fromRunId, resumedGeneration: resume.completedGenerations } : {}),
    ...meta,
  };
  try {
    onStore?.({ store, backend, judgeBackend });
    await store.meta(metaPayload);
  } catch (error) {
    try { await store.release?.(); } catch { /* best-effort rollback */ }
    throw error;
  }
  onMeta?.({ store, backend, judgeBackend });

  let chain = Promise.resolve();
  let failures = 0;
  const budget = {
    maxTargetCalls: cfg.maxTargetCalls ?? null,
    generations: cfg.generations ?? null,
    population: cfg.population ?? null,
    concurrency: cfg.concurrency ?? null,
  };
  let result;
  try {
    result = await evolve({
      goal,
      cfg: evolveCfg,
      backend,
      judgeBackend,
      rng,
      signal,
      resume,
      onCheckpoint: (state) => {
        chain = chain.then(() => store.checkpoint(state)).catch((err) => {
          warning(`[aecot] run ${runId} checkpoint write failed: ${err?.message ?? err}`);
        });
        return chain;
      },
      onEvent: (ev) => {
        if (ev && (ev.error || /(?:^|[-_])failed$/.test(String(ev.type ?? '')) || String(ev.type ?? '').endsWith('-failed'))) failures += 1;
        onEvent?.(ev);
        chain = chain.then(() => store.event(ev)).catch((err) => {
          warning(`[aecot] run ${runId} event log write failed: ${err?.message ?? err}`);
        });
      },
    });
  } catch (error) {
    await chain;
    const elapsedMs = Date.now() - startedAtMs;
    const aborted = error?.name === 'AbortError' && signal?.aborted === true;
    try {
      await store.meta({
        ...metaPayload,
        elapsedMs,
        stopped: aborted ? 'stopped' : 'error',
        error: aborted ? null : String(error?.message ?? error),
        calls: null,
        tokens: null,
        failures: aborted ? failures : failures + 1,
        budget,
      });
    } catch (err) {
      warning(`[aecot] run ${runId} meta update failed: ${err?.message ?? err}`);
    }
    if (finishedEvent) {
      try {
        await store.event({ type: 'finished', elapsedMs, ...(aborted ? { stopped: 'stopped' } : { error: String(error?.message ?? error) }) });
      } catch (err) {
        warning(`[aecot] run ${runId} finished event write failed: ${err?.message ?? err}`);
      }
    }
    await store.releaseClaim?.();
    throw error;
  }
  await chain;
  const elapsedMs = Date.now() - startedAtMs;
  try {
    await store.meta({
      ...metaPayload,
      elapsedMs,
      stopped: result.stopped,
      calls: result.calls ?? null,
      tokens: result.calls?.tokens ?? null,
      failures,
      budget,
    });
  } catch (err) {
    warning(`[aecot] run ${runId} meta update failed: ${err?.message ?? err}`);
  }
  try {
    await store.finish(result);
  } catch (error) {
    const message = String(error?.message ?? error);
    try {
      await store.meta({
        ...metaPayload,
        elapsedMs,
        stopped: 'error',
        error: message,
        calls: result.calls ?? null,
        tokens: result.calls?.tokens ?? null,
        failures: failures + 1,
        budget,
      });
    } catch (metaError) {
      warning(`[aecot] run ${runId} failure metadata write failed: ${metaError?.message ?? metaError}`);
    }
    if (finishedEvent) {
      try {
        await store.event({ type: 'finished', elapsedMs, error: message });
      } catch (eventError) {
        warning(`[aecot] run ${runId} finished event write failed: ${eventError?.message ?? eventError}`);
      }
    }
    await store.releaseClaim?.();
    throw error;
  }
  if (finishedEvent) {
    try {
      await store.event({ type: 'finished', elapsedMs });
    } catch (err) {
      warning(`[aecot] run ${runId} finished event write failed: ${err?.message ?? err}`);
    }
  }
  return {
    store,
    result,
    backend,
    judgeBackend,
    elapsedMs,
    failures,
    resumeFrom: resume?.fromRunId ?? null,
    resumedGeneration: resume?.completedGenerations ?? null,
  };
}
