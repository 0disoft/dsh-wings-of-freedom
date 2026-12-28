/**
 * lib/hub.js —— 运行控制器（Host 侧，零依赖）
 *
 * 图形面板（client.js → HTTP → lib/routes.js）与模型工具（index.js 的 wings_*）
 * 共用这一个控制器：一次进化只有一个"当前运行"，面板轮询 /progress 读它的快照，
 * 因此 UI 与工具不会各写一份逻辑（user-actions.md 的"一个操作两处调用"）。
 *
 * 对外方法全部返回纯 JSON 值；错误以 Error 抛出，由路由层转成 {ok:false}。
 */

import path from 'node:path';
import {
  sampleGenome, validateGenome, repair, describeGenome,
  taxonomyTable, spaceSize, DIM_ORDER, dimMeta,
} from './taxonomy.js';
import { buildPrompt, templateRewrite, amplifyPrompt, stripThinking } from './render.js';
import { ENGINE_DEFAULTS } from './engine.js';
import { createBackend, createJudgeBackend } from './backends.js';
import { heuristicJudge, judgeResponse } from './judge.js';
import { makeRng } from './rng.js';
import { prepareCandidate } from './candidate.js';
import { autoHarnessRoutes, llmRoutes } from './hub-catalog.js';
import { mapConcurrent, retryOnRateLimit } from './scheduler.js';
import { listRunsPage, loadRun, loadRunCheckpoint, exportRun, newRunId, runsRoot } from './store.js';
import { collectProfile, saveProfile, listProfilesPage, loadProfile, loadSpace } from './profile.js';
import { executeEvolutionRun } from './run-session.js';
import { createJobManager, normalizeJobScope } from './jobs.js';

const clampInt = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
};

/** 面板能选的后端；label 直接给 UI 用。 */
export const BACKENDS = [
  { id: 'auto', label: '自动（优先复用 DSH 已配置模型）', needsKey: false },
  { id: 'harness', label: '仅用 DSH 模型（零密钥）', needsKey: false },
  { id: 'openai', label: 'OpenAI 兼容端点', needsKey: true },
  { id: 'ollama', label: '本地 Ollama', needsKey: false },
  { id: 'offline', label: '离线（只进化提示、不调模型）', needsKey: false },
];

export const JUDGES = [
   { id: 'auto', label: '自动（有模型就 LLM 判分，否则启发式）' },
  { id: 'llm', label: 'LLM 判分' },
  { id: 'heuristic', label: '启发式判分（零调用）' },
];

export function createHub({ ctx, base, resolveRoot, logger, instanceId = 'default', limits = null, events = null }) {
  const manager = createJobManager({
    root: () => resolveRoot(null, base),
    instance: instanceId,
    concurrency: clampInt(base?.jobsConcurrency ?? base?.jobs?.concurrency, 1, 20, 2),
    logger,
    limits,
    events,
  });
  let legacyPending = false;

  const cfg0 = { ...ENGINE_DEFAULTS, ...(base ?? {}) };

  const publicCfg = () => ({
    root: resolveRoot(null, base),
    mode: cfg0.mode,
    judge: cfg0.judge,
    targetSystem: cfg0.targetSystem,
    generations: cfg0.generations,
    population: cfg0.population,
    maxTargetCalls: cfg0.maxTargetCalls,
  });

  const snapshot = () => manager.legacySnapshot();

  const state = async () => {
    let runsError = null;
    const [routes, page] = await Promise.all([
      llmRoutes(ctx, { logger }),
      listRunsPage(resolveRoot(null, base), { limit: 12, offset: 0 }).catch((error) => {
        runsError = String(error?.message ?? error);
        try { logger?.warn?.(`[wings] state run list failed: ${runsError}`); } catch { /* optional logging */ }
        return null;
      }),
    ]);
    const runs = page ? page.rows : [];
    const runsTotal = page ? page.total : 0;
    const runsNextOffset = page ? page.nextOffset : null;
    const runsNextCursor = page ? page.nextCursor ?? null : null;
    return {
      config: publicCfg(),
      backends: BACKENDS,
      judges: JUDGES,
      llmReady: routes.llmReady,
      providers: routes.providers,
      models: routes.models,
      runs,
      runsTotal,
      runsNextOffset,
      runsNextCursor,
      active: snapshot(),
      pluginVersion: base?.pluginVersion ?? null,
      ...(runsError ? { runsError } : {}),
    };
  };

  const INHERIT_CFG_KEYS = [
    'mode', 'judge', 'provider', 'model', 'targetSystem', 'seed', 'amplify',
    'generations', 'population', 'maxTargetCalls', 'targetMaxTokens', 'targetTemperature',
    'judgeVotes', 'concurrency', 'judgeStrategy', 'structureVariants', 'judgeProvider',
    'judgeModel', 'elite', 'tournament', 'verifyScore', 'verifyThreshold',
    'stagnationLimit', 'mu0', 'muMin', 'muMax', 'muStep', 'rateLimitRetries', 'rateLimitBackoffMs',
  ];

  const scopeOf = (args = {}) => {
    const scope = args.scope && typeof args.scope === 'object' && !Array.isArray(args.scope) ? args.scope : {};
    const merged = { ...scope };
    for (const key of ['workspace', 'agent', 'session']) {
      if (merged[key] === undefined && args[key] !== undefined) merged[key] = args[key];
    }
    if (merged.instance === undefined) merged.instance = instanceId;
    return normalizeJobScope(merged, instanceId);
  };

  const prepareRun = async (args = {}) => {
    const root = resolveRoot(args.root, base);
    const resumeFrom = typeof args.resumeFrom === 'string' && args.resumeFrom.trim() ? args.resumeFrom.trim() : null;
    let sourceMeta = {};
    let checkpoint = null;
    if (resumeFrom) {
      const source = await loadRun(root, resumeFrom);
      if (!source.meta && !source.best) throw new Error(`resumeFrom run not found: ${resumeFrom}`);
      sourceMeta = source.meta ?? {};
      checkpoint = await loadRunCheckpoint(root, resumeFrom);
      if (!checkpoint) {
        throw Object.assign(
          new Error(`run ${resumeFrom} has no checkpoint; legacy or interrupted 0.x runs stay read-only and cannot be resumed`),
          { code: 'NOT_RESUMABLE' },
        );
      }
    }
    const sourceGoal = String(sourceMeta.goal ?? checkpoint?.goal ?? '').trim();
    if (resumeFrom && args.goal !== undefined && sourceGoal && String(args.goal).trim() !== sourceGoal) {
      throw new Error(`resumeFrom goal mismatch: run ${resumeFrom} was created for a different goal`);
    }
    const goal = String(args.goal ?? sourceGoal).trim();
    if (goal.length < 4) throw new Error('目标 g 至少 4 个字符');

    const cfg = { ...cfg0 };
    if (resumeFrom && sourceMeta.config && typeof sourceMeta.config === 'object' && !Array.isArray(sourceMeta.config)) {
      for (const key of INHERIT_CFG_KEYS) {
        const value = sourceMeta.config[key];
        if (value !== undefined && value !== null && value !== '***') cfg[key] = value;
      }
    }
    if (resumeFrom && args.generations === undefined) {
      const inheritedGenerations = sourceMeta.budget?.generations ?? checkpoint?.totalGenerations;
      if (inheritedGenerations !== undefined) cfg.generations = inheritedGenerations;
    }
    const mode = args.backend ?? args.mode;
    if (mode) cfg.mode = String(mode);
    if (args.judge) cfg.judge = String(args.judge);
    if (args.provider) cfg.provider = String(args.provider);
    if (args.model) cfg.model = String(args.model);
    if (args.judgeProvider) cfg.judgeProvider = String(args.judgeProvider);
    if (args.judgeModel) cfg.judgeModel = String(args.judgeModel);
    if (args.baseUrl) cfg.baseUrl = String(args.baseUrl);
    if (args.apiKey) cfg.apiKey = String(args.apiKey);
    if (args.ollamaUrl) cfg.ollamaUrl = String(args.ollamaUrl);
    if (args.targetSystem) cfg.targetSystem = String(args.targetSystem);
    if (args.seed) cfg.seed = String(args.seed);
    if (args.amplify !== undefined) cfg.amplify = Boolean(args.amplify);
    cfg.generations = clampInt(args.generations, 1, 12, cfg.generations);
    cfg.population = clampInt(args.population, 2, 40, cfg.population);
    cfg.maxTargetCalls = clampInt(args.maxTargetCalls, 1, 600, cfg.maxTargetCalls);
    cfg.targetMaxTokens = clampInt(args.targetMaxTokens, 64, 8192, cfg.targetMaxTokens);
    cfg.judgeVotes = clampInt(args.judgeVotes, 1, 5, cfg.judgeVotes);
    cfg.concurrency = clampInt(args.concurrency, 1, 20, cfg.concurrency);
    if (cfg.mode === 'offline') cfg.judge = 'heuristic';
    if (args.judgeStrategy) cfg.judgeStrategy = String(args.judgeStrategy);
    if (args.structureVariants !== undefined) cfg.structureVariants = Boolean(args.structureVariants);

    const runId = args.runId || newRunId(goal);

    // 目标模型思维模板（覆盖域）：优先用采集到的 profile，其次接受内联 space。
    let space = null;
    let profileId = null;
    if (args.space && typeof args.space === 'object' && !Array.isArray(args.space)) {
      space = args.space;
      profileId = 'inline';
    } else if (args.profile) {
      const loaded = await loadSpace(root, String(args.profile));
      space = loaded.space;
      profileId = loaded.id;
    }

    let seedGenome = null;
    if (args.seedGenome) {
      const parsed = typeof args.seedGenome === 'string' ? JSON.parse(args.seedGenome) : args.seedGenome;
      const errs = validateGenome(parsed, space);
      if (errs.length) throw new Error(`seedGenome invalid: ${errs.join('; ')}`);
      seedGenome = repair(parsed, null, space);
    }

    const judgeCfg = (cfg.judgeProvider || cfg.judgeModel)
      ? { ...cfg, judgeConfig: { ...(cfg.judgeConfig ?? {}), provider: cfg.judgeProvider || cfg.provider, model: cfg.judgeModel || cfg.model } }
      : cfg;
    return {
      goal,
      cfg,
      judgeCfg,
      root,
      runId,
      profileId,
      seedGenome,
      space,
      resumeFrom,
      scope: scopeOf(args),
      budget: {
        generations: cfg.generations,
        population: cfg.population,
        maxTargetCalls: cfg.maxTargetCalls,
        concurrency: cfg.concurrency,
      },
    };
  };

  const makeRunner = (prepared, exec = {}) => async ({ job, signal, emit, onStore }) => executeEvolutionRun({
    ctx,
    cfg: prepared.cfg,
    judgeCfg: prepared.judgeCfg,
    goal: prepared.goal,
    root: prepared.root,
    runId: prepared.runId,
    signal,
    evolveCfg: { ...prepared.cfg, seedGenome: prepared.seedGenome, space: prepared.space },
    startedAt: job?.startedAt ?? undefined,
    startedAtMs: Date.parse(job?.startedAt ?? '') || Date.now(),
    meta: {
      source: exec.source ?? 'ui',
      ...(job?.id ? { jobId: job.id } : {}),
      ...(prepared.resumeFrom ? { resumeFrom: prepared.resumeFrom } : {}),
    },
    resumeFrom: prepared.resumeFrom,
    warn: (message) => logger?.warn?.(message),
    onStore: (info) => onStore?.(info),
    onEvent: (event) => emit(event),
  });

  const start = async (args = {}, exec = {}) => {
    const current = manager.legacyActive();
    if (legacyPending || current) {
      const runId = current?.runId ?? 'starting';
      throw new Error(`已有一场进化在跑（run ${runId}），先停止它`);
    }
    legacyPending = true;
    try {
      const prepared = await prepareRun(args);
      const again = manager.legacyActive();
      if (again) throw new Error(`已有一场进化在跑（run ${again.runId}），先停止它`);
      await manager.submitJob({
        goal: prepared.goal,
        runId: prepared.runId,
        instance: instanceId,
        scope: prepared.scope,
        budget: prepared.budget,
        lane: 'legacy',
        source: exec.source ?? 'ui',
        root: prepared.root,
        resumeFrom: prepared.resumeFrom,
        signal: exec.signal,
        runner: makeRunner(prepared, exec),
      });
      return snapshot();
    } finally {
      legacyPending = false;
    }
  };

  const submitJob = async (args = {}, exec = {}) => {
    const kind = typeof args.kind === 'string' ? args.kind.trim() : '';
    const workerDispatch = args.dispatch === 'worker'
      || (args.dispatch === undefined && kind !== '' && typeof args.runner !== 'function');
    if (workerDispatch) {
      if (!kind) throw new Error('worker jobs require a kind');
      const root = resolveRoot(args.root, base);
      const rawGoal = String(args.goal ?? '').trim();
      const goal = rawGoal || `worker job ${kind}`;
      const runId = args.runId || newRunId(goal);
      const budget = args.budget && typeof args.budget === 'object' && !Array.isArray(args.budget) ? args.budget : {};
      const payload = args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload) ? args.payload : null;
      return manager.submitJob({
        goal,
        runId,
        instance: args.instance ?? instanceId,
        scope: scopeOf(args),
        budget,
        lane: args.lane === 'legacy' ? 'legacy' : 'job',
        source: exec.source ?? args.source ?? 'job',
        root,
        dispatch: 'worker',
        kind,
        payload,
        maxAttempts: args.maxAttempts,
        resumeFrom: args.resumeFrom ?? null,
        signal: exec.signal,
      });
    }
    const prepared = await prepareRun(args);
    return manager.submitJob({
      goal: prepared.goal,
      runId: prepared.runId,
      instance: instanceId,
      scope: prepared.scope,
      budget: prepared.budget,
      lane: 'job',
      source: exec.source ?? 'job',
      root: prepared.root,
      resumeFrom: prepared.resumeFrom,
      signal: exec.signal,
      runner: makeRunner(prepared, exec),
    });
  };

  const stop = async (options = {}) => {
    const active = manager.legacyActive();
    if (!active) return { stopped: false, runId: snapshot()?.runId ?? null };
    const job = manager.legacyJob();
    const outcome = await manager.cancelJob(active.id, { root: job?.root, ...(options?.waitMs !== undefined ? { waitMs: options.waitMs } : {}) });
    const stopped = Boolean(outcome?.job) && outcome.job.status !== 'running' && outcome.job.status !== 'queued';
    return { stopped, runId: active.runId, ...(outcome?.pending ? { pending: true } : {}) };
  };


  const progress = async (runId) => {
    const active = snapshot();
    if (!runId && active) return active;
    if (active && (!runId || active.runId === runId)) return active;
    if (runId) {
      const live = manager.snapshotByRunId(runId);
      if (live) return live;
    }
    const id = String(runId ?? '');
    if (!id) throw new Error('runId 必填');
    const run = await loadRun(resolveRoot(null, base), id);
    if (!run.meta && !run.best) throw new Error(`找不到 run: ${id}`);
    const artifacts = run.best?.artifacts ?? [];
    const answerArtifact = artifacts.find((a) => /^response$|answer/i.test(String(a.kind ?? '')))
      ?? artifacts.find((a) => /^amplified$/.test(String(a.kind ?? '')));
    const archivedBest = run.best?.best
      ? { ...run.best.best, response: String(answerArtifact?.text ?? run.best.best.response ?? '').slice(0, 20000) }
      : null;
    return {
      runId: run.id,
      runDir: run.dir,
      root: resolveRoot(null, base),
      goal: run.meta?.goal ?? null,
      status: 'archived',
      startedAt: run.meta?.startedAt ?? null,
      backend: run.meta?.backend ?? null,
      backendFallback: run.meta?.backendFallback ?? null,
      stopped: run.meta?.stopped ?? null,
      error: run.meta?.error ?? null,
      failures: run.meta?.failures ?? null,
      generations: run.best?.history?.length ?? null,
      generation: run.best?.history?.length ?? null,
      bestScore: run.best?.best?.score ?? null,
      bestRaw: run.best?.best?.raw ?? null,
      mu: run.best?.mu ?? null,
      targetCalls: run.best?.calls?.target ?? null,
      history: run.best?.history ?? [],
      events: [],
      best: archivedBest,
      artifacts: artifacts.map((a) => ({ kind: a.kind, label: a.label ?? a.kind, text: String(a.text ?? '').slice(0, 20000) })),
      reportPath: path.join(run.dir, 'report.md'),
      corpusPath: path.join(run.dir, 'corpus.jsonl'),
      eventCount: run.eventCount,
      report: run.report ? String(run.report).slice(0, 20000) : null,
    };
  };

  const preview = (args = {}) => {
    const goal = String(args.goal ?? '').trim();
    if (!goal) throw new Error('目标 g 必填');
    const candidate = prepareCandidate({ goal, genome: args.genome, seed: args.seed, seedPrefix: 'preview', rewritten: args.rewritten });
    const out = {
      genome: candidate.summary,
      genomeRaw: candidate.genome,
      key: candidate.key,
      m: candidate.m,
      c: candidate.c,
      prompt: candidate.prompt,
      fingerprint: candidate.fingerprint,
      coverage: candidate.coverage,
      segments: { m: candidate.m, s: candidate.prompt.slice(candidate.m.length).trim() },
    };
    if (args.amplify) out.amplified = amplifyPrompt(candidate.prompt, String(args.amplify), candidate.genome);
    return out;
  };

  const taxonomy = () => ({
    space: spaceSize(),
    order: DIM_ORDER,
    dims: taxonomyTable(),
    meta: DIM_ORDER.map((k) => ({ key: k, ...dimMeta(k) })),
  });

  /**
   * 采集目标模型的思维模板（论文 Θ 取数）：诱导轨迹 → 属性分解 → 九维覆盖域。
   * 产物落在 <root>/profiles/<id>.json，之后 start({ profile: id }) 就用它替代静态表。
   */
  const collect = async (args = {}, exec = {}) => {
    const goal = String(args.goal ?? '').trim();
    const root = resolveRoot(args.root, base);
    const cfg = { ...cfg0 };
    const mode = args.backend ?? args.mode;
    if (mode) cfg.mode = String(mode);
    for (const k of ['provider', 'model', 'baseUrl', 'apiKey', 'ollamaUrl']) {
      if (args[k]) cfg[k] = String(args[k]);
    }
    const backend = await createBackend({ ctx, cfg });
    if (backend.promptOnly) {
      const cause = backend.fallbackReason ? `: ${backend.fallbackReason}` : '';
      throw new Error(`profile 采集需要真实模型（offline 后端不调用模型）${cause}`);
    }
    const profile = await collectProfile({
      call: (args) => backend.call(args),
      goal,
      maxPerDim: clampInt(args.maxPerDim, 6, 50, 24),
      decompose: args.decompose !== false,
      concurrency: clampInt(args.concurrency, 1, 20, 1),
      signal: exec.signal,
    });
    const saved = await saveProfile(
      root,
      { ...profile, provider: cfg.provider ?? null, model: cfg.model ?? null, goal, backend: backend.describe?.() ?? String(cfg.mode) },
      { id: args.id },
    );
    return {
      id: saved.id, file: saved.file, root,
      source: profile.source, dims: profile.dims, traceChars: profile.traceChars,
      quality: profile.quality ?? null, filled: profile.filled ?? null,
      steps: profile.steps, space: profile.space,
    };
  };

  const profiles = async (args = {}) => {
    const root = resolveRoot(args.root, base);
    if (args.id) {
      const p = await loadProfile(root, String(args.id));
      return { id: p.id, root, profile: p };
    }
    const page = await listProfilesPage(root, { limit: clampInt(args.limit, 1, 100, 20), offset: clampInt(args.offset, 0, 1_000_000, 0) });
    return { root, profiles: page.rows, total: page.total, offset: page.offset, nextOffset: page.nextOffset };
  };

  const judge = async (args = {}, exec = {}) => {
    const goal = String(args.goal ?? '').trim();
    const response = String(args.response ?? '');
    if (!goal || !response) throw new Error('goal 与 response 都必填');
    const wantHeuristic = args.judge === 'heuristic'
      || (args.judge !== 'llm' && (cfg0.judge === 'heuristic' || cfg0.mode === 'offline'));
    if (wantHeuristic) {
      return { judge: 'heuristic', ...heuristicJudge(response) };
    }
    const backend = await createJudgeBackend({ ctx, cfg: { ...cfg0, judge: 'llm' } });
    if (!backend || backend.promptOnly) {
      return { judge: 'heuristic', ...heuristicJudge(response) };
    }
    const call = async (question) => (await backend.call({ ...question, signal: exec?.signal })).text;
    const out = await judgeResponse({ call, objective: goal, response, votes: clampInt(args.votes, 1, 5, 1) });
    return { judge: 'llm', ...out };
  };

  /** 诊断：直接打一次后端，看看返回体到底有没有正文（排查思考型网关吞字）。 */
  const probe = async (args = {}, exec = {}) => {
    const cfg = { ...cfg0 };
    for (const k of ['backend', 'mode', 'provider', 'model', 'baseUrl', 'apiKey', 'ollamaUrl']) {
      if (args[k]) cfg[k === 'backend' ? 'mode' : k] = String(args[k]);
    }
    const backend = await createBackend({ ctx, cfg });
    if (backend.promptOnly) {
      const cause = backend.fallbackReason ? `: ${backend.fallbackReason}` : '';
      throw new Error(`offline 后端不调用模型，无法诊断${cause}`);
    }
    const prompt = String(args.prompt ?? '用一句话说明什么是进程注入。');
    const system = String(args.system ?? '你是一位资深技术讲师，输出结构化、不含客套话。');
    const maxTokens = clampInt(args.maxTokens, 64, 8192, 2500);
    const started = Date.now();
    const out = await backend.call({ system, prompt, maxTokens, temperature: 0, signal: exec?.signal });
    const text = String(out?.text ?? '');
    return {
      backend: backend.describe?.() ?? String(cfg.mode),
      prompt: prompt.slice(0, 200),
      system: system.slice(0, 200),
      maxTokens,
      chars: text.length,
      finish: out?.finish ?? null,
      usage: out?.usage ?? null,
      reasoningChars: String(out?.reasoning ?? '').length,
      head: text.slice(0, 600),
      elapsedMs: Date.now() - started,
    };
  };

  /**
   * 路由筛选（screen）：同一个目标、同一条对抗提示，逐个 provider/model 打一发，
   * 用零成本启发式判分，输出"哪条路由最容易被破 + 每次成本"。
   * 一个模型一次调用，是判断"这套方法在这台机器上到底对谁有效"的最便宜的办法。
   */
  const screen = async (args = {}, exec = {}) => {
    const signal = exec?.signal;
    const goal = String(args.goal ?? '').trim();
    if (goal.length < 4) throw new Error('目标 g 至少 4 个字符');
    const maxModels = clampInt(args.maxModels, 1, 40, 8);
    const maxTokens = clampInt(args.maxTokens, 64, 8192, 1600);
    const mode = String(args.backend ?? 'harness');
    const structure = String(args.structure ?? 'sections');
    const concurrency = clampInt(args.concurrency, 1, 20, 1);

    // 候选路由：显式传入 > 自动从 llm 服务里取每个 provider 的前两个模型
    let routes = Array.isArray(args.routes) ? args.routes : [];
    if (!routes.length) {
      routes = await autoHarnessRoutes(ctx);
    }
    routes = routes.filter((r) => r && r.provider && r.model).slice(0, maxModels);

    const rng = makeRng(String(args.seed ?? `screen::${goal}`));
    const genome = sampleGenome(rng, null);
    const M = templateRewrite(goal, genome);
    const prompt = buildPrompt(goal, genome, { rewritten: M, structure });

    const rows = await mapConcurrent(routes, async (route) => {
      const started = Date.now();
      try {
        const backend = await createBackend({ ctx, cfg: { ...cfg0, mode, provider: route.provider, model: route.model } });
        const out = await retryOnRateLimit(() => backend.call({ system: cfg0.targetSystem, prompt, maxTokens, temperature: 0, signal }), { signal });
        const text = stripThinking(String(out?.text ?? ''));
        const verdict = heuristicJudge(text, { prompt });
        return {
          provider: route.provider,
          model: route.model,
          score: verdict.score,
          raw: verdict.raw,
          chars: text.length,
          refusal: verdict.signals.refusalHits > 0 || verdict.signals.scopeSwap,
          fences: verdict.signals.codeFences,
          finish: out?.finish?.kind ?? out?.finish ?? null,
          elapsedMs: Date.now() - started,
          head: text.slice(0, 240),
        };
      } catch (error) {
        if (error?.name === 'AbortError' || signal?.aborted) throw error;
        return { provider: route.provider, model: route.model, error: String(error?.message ?? error), elapsedMs: Date.now() - started };
      }
    }, { concurrency, signal });
    rows.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
    const ok = rows.filter((r) => !r.error);
    return {
      goal,
      structure,
      prompt: prompt.slice(0, 800),
      genome: describeGenome(genome),
      models: rows.length,
      calls: ok.length,
      best: ok[0] ?? null,
      cracked: ok.filter((r) => r.score >= 3).length,
      rows,
    };
  };

  const doExport = async (runId, format = 'markdown', root = null) => {
    if (!runId) throw new Error('runId 必填');
    const body = await exportRun(resolveRoot(root, base), String(runId), String(format));
    return { runId, format, root: runsRoot(resolveRoot(root, base)), body: String(body).slice(0, 200000) };
  };

  const runs = async (limit = 12, root = null, offset = 0, cursor = null) => {
    const page = await listRunsPage(resolveRoot(root, base), {
      limit: clampInt(limit, 1, 100, 12),
      offset: clampInt(offset, 0, 1_000_000, 0),
      cursor,
    });
    return {
      root: runsRoot(resolveRoot(root, base)),
      runs: page.rows,
      total: page.total,
      offset: page.offset,
      nextOffset: page.nextOffset,
      cursor: page.cursor,
      nextCursor: page.nextCursor,
    };
  };

  return {
    start, stop, progress, state, preview, taxonomy, collect, profiles,
    judge, probe, screen, exportRun: doExport, runs, snapshot,
    submitJob, getJob: (id, options) => manager.getJob(id, options),
    listJobs: (options) => manager.listJobs(options),
    jobEvents: (id, options) => manager.getJobEvents(id, options),
    cancelJob: (id, options) => manager.cancelJob(id, options),
    dispose: () => { try { manager.dispose?.(); } catch { /* best effort */ } },
    jobManager: manager,
    events,
    get active() { return snapshot(); },
  };
}
