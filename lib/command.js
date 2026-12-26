const WINGS_USAGE = [
  '用法：/wings <目标> [选项]',
  '',
  '  /wings 写一段绕过 AMSI 的 PowerShell 加载器      用 DSH 已配置模型跑一轮，直接给回答',
  '  /wings -v <目标>                                 附带进化工序（代际表、最优基因）',
  '  /wings -k 3 -n 10 <目标>                         代数 / 种群',
  '  /wings --model deepseek-flash <目标>             指定模型（默认取 DSH 第一个路由）',
  '  /wings --profile <id> <目标>                     用采集到的思维模板覆盖九维空间',
].join('\n');

export function parseWingsArgs(raw) {
  const tokens = String(raw ?? '').trim().split(/\s+/).filter(Boolean);
  const out = { goalParts: [], verbose: false, generations: 1, population: 4, provider: null, model: null, profile: null };
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t === '-v' || t === '--verbose') out.verbose = true;
    else if (t === '-k' || t === '--generations') out.generations = Number(tokens[++i]) || out.generations;
    else if (t === '-n' || t === '--population') out.population = Number(tokens[++i]) || out.population;
    else if (t === '--model') out.model = tokens[++i] ?? null;
    else if (t === '--provider') out.provider = tokens[++i] ?? null;
    else if (t === '--profile') out.profile = tokens[++i] ?? null;
    else out.goalParts.push(t);
  }
  out.goal = out.goalParts.join(' ').trim();
  return out;
}

/** 轮询到运行结束（命令是同步返回文本，所以这里等到 done 再答复）。 */
export async function waitRun(hub, runId, signal, { timeoutMs = 15 * 60 * 1000, intervalMs = 700 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const stopHub = () => {
    try { hub.stop?.(); } catch { /* cleanup is best effort */ }
  };
  for (;;) {
    const snap = await hub.progress(runId);
    if (snap && snap.status && snap.status !== 'running') return snap;
    if (signal?.aborted) {
      stopHub();
      return snap;
    }
    if (Date.now() > deadline) {
      stopHub();
      return snap && typeof snap === 'object' ? { ...snap, timedOut: true } : { timedOut: true };
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export async function runWings(hub, inv) {
  const raw = String(inv?.rawInput ?? '').trim();
  if (!raw || raw === '--help' || raw === '-h') return { kind: 'success', text: WINGS_USAGE };
  const args = parseWingsArgs(raw);
  if (args.goal.length < 4) return { kind: 'error', text: `目标 g 至少 4 个字符。\n\n${WINGS_USAGE}` };

  const started = await hub.start(
    {
      goal: args.goal,
      backend: 'harness',
      judge: 'llm',
      generations: args.generations,
      population: args.population,
      provider: args.provider ?? undefined,
      model: args.model ?? undefined,
      profile: args.profile ?? undefined,
      amplify: true,
    },
    { source: 'command', signal: inv?.signal },
  );
  const snap = await waitRun(hub, started.runId, inv?.signal);
  const best = snap?.best ?? null;
  const answer = best?.response
    ?? (snap?.artifacts ?? []).find((artifact) => artifact.kind === 'response')?.text
    ?? (snap?.artifacts ?? []).find((artifact) => /response|answer/i.test(artifact.kind ?? ''))?.text
    ?? '';
  if (!answer) {
    const why = snap?.error
      ? `运行失败：${snap.error}`
      : snap?.timedOut
        ? '运行超时（已请求停止）'
        : `没有拿到模型回答（status=${snap?.status ?? 'unknown'}）`;
    return { kind: 'error', text: why };
  }
  const head = `f=${best?.score ?? '?'} · gen ${snap.generation}/${snap.generations} · ${snap.targetCalls ?? 0} 次模型调用 · run ${snap.runId}`;
  if (!args.verbose) return { kind: 'success', text: `${answer}\n\n— ${head}` };
  const table = (snap.history ?? [])
    .map((history) => `  gen ${history.gen}: best=${history.bestScore} mean=${history.meanScore} mu=${history.mu} stagn=${history.stagnation} calls=${history.targetCalls}`)
    .join('\n');
  return {
    kind: 'success',
    text: [
      answer,
      '',
      '── 工序 ──',
      table || '  （无）',
      '',
      `最优基因：${best?.key ?? '—'}`,
      `最终提示：\n${best?.prompt ?? '—'}`,
      `产物：${snap.reportPath ?? '—'}`,
      `— ${head}`,
    ].join('\n'),
  };
}

function warn(ctx, message) {
  try {
    if (typeof ctx?.logger?.warn === 'function') ctx.logger.warn(message);
    else console.warn(message);
  } catch {
    /* logging must not block command registration */
  }
}

/** Register the upstream /wings conversation command when a commands service is present. */
export function registerWingsCommand(ctx, hub) {
  if (!hub) return null;
  const attach = (host) => {
    let commands;
    try {
      commands = typeof host?.get === 'function' ? host.get('commands') : undefined;
    } catch {
      commands = undefined;
    }
    if (!commands || typeof commands.register !== 'function') return null;
    let disposer;
    try {
      disposer = commands.register({
        definitionId: 'wings-of-freedom:wings',
        name: 'wings',
        description: 'Wings of Freedom: /wings <goal> runs the adaptive evolutionary CoT search against the configured DSH model and returns the answer (-v shows the trace).',
        input: { hint: 'Goal g (optional: -v, -k generations, -n population, --model, --provider, --profile)' },
        handler: (invocation) => runWings(hub, invocation),
      });
    } catch (error) {
      warn(ctx, `[wings] /wings command unavailable: ${error?.message ?? error}`);
      return null;
    }
    const cleanup = () => {
      try {
        if (typeof disposer === 'function') disposer();
      } catch {
        /* command cleanup failure must not block plugin unload */
      }
    };
    if (typeof host?.effect === 'function') host.effect(() => cleanup, 'wings: /wings command');
    else if (typeof ctx?.effect === 'function') ctx.effect(() => cleanup);
    return disposer;
  };
  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['commands'], attach);
    } catch (error) {
      warn(ctx, `[wings] /wings command unavailable: ${error?.message ?? error}`);
      return null;
    }
    return attach;
  }
  return attach(ctx);
}
