import { randomUUID } from 'node:crypto';
import { createGate } from './gate.js';
import { loadEndpointConfig, matchEndpoint, normalizeEndpoints, redactUrlCredentials } from './endpoint.js';
import { DEFAULT_PRESET, loadPreset, resolvePresetFor, summarizePreset } from './presets.js';
import { createAuditLog, resolveAuditConfig } from './audit.js';
import { publishEvent } from './events.js';
import { createRequestEngine, resolveRequestId } from './request-engine.js';

export { responseMetaOf } from './request-engine.js';

/** 日志只保留 origin+pathname，避免把 ?key= 之类的凭据写进审计文件。 */
function logEndpointLabel(value) {
  return redactUrlCredentials(value, { rootSlash: true, fallbackLimit: 160 });
}

/**
 * 兼容旧名：默认配置下等价于 matchEndpoint(input) 的 url。
 * 需要收窄时用 live.json 的 hosts。
 */
export function deepseekEndpoint(input) {
  return matchEndpoint(input)?.url ?? null;
}

/**
 * Thin host adapter over lib/request-engine.js.
 *
 * Owns host-specific concerns (audit writer, event publishing, presets, gate
 * object) while endpoint matching, protocol transform, gate block decision,
 * refusal observation, retry, and streaming draft-buffer all run through the
 * shared engine.
 */
export function attachLiveTransport(arm, {
  root,
  logger,
  target = globalThis,
  fetchImpl = target.fetch,
  gate,
  endpoints: endpointsIn,
  preset: presetIn,
  presetResolver,
  auditLogs = true,
  audit: auditIn,
  auditConfig: auditConfigIn,
  scopedAudit = false,
  stream: streamIn = null,
  retry: retryIn = null,
  install = true,
  events = null,
  instance = 'default',
} = {}) {
  if (typeof fetchImpl !== 'function') return { registered: false, reason: 'no-fetch', dispose() {} };
  // 这里必须用传进来的 fetchImpl，不能写死 globalThis.fetch；dispose 还原的是挂载前的全局 fetch。
  const original = fetchImpl;
  const previousFetch = target.fetch;
  const auditConfig = auditConfigIn ?? resolveAuditConfig({ root, auditLogs, audit: auditIn });
  const logWriter = createAuditLog({
    root,
    config: auditConfig,
    logger,
    onWrite: (info) => {
      publishEvent(events, 'audit.written', {
        instance,
        log: info.log,
        requestId: info.record?.requestId ?? null,
        scope: info.scope ?? null,
        at: info.record?.at ?? null,
        entry: info.record,
      }, { requestId: info.record?.requestId ?? null, scope: info.scope ?? null });
    },
  });
  const log = (message) => { try { logger?.info?.(message); } catch { /* diagnostics are optional */ } };
  const scopeGate = gate ?? createGate({ logger });
  let activeEndpoints = normalizeEndpoints(endpointsIn ?? loadEndpointConfig({ root }));
  const presetName = presetIn ?? arm?.policy?.preset ?? scopeGate.config?.preset ?? DEFAULT_PRESET;
  const loadPresetCached = (name) => (presetResolver ? presetResolver.get(name) : loadPreset(name, { root }));
  const presetFor = (domain) => (presetResolver ? presetResolver.resolve(domain, livePresetName) : resolvePresetFor(domain, livePresetName, { root }));
  let livePresetName = presetName;
  let preset = loadPresetCached(presetName);
  let disposed = false;
  const describePreset = () => (livePresetName === 'route'
    ? { name: 'route', label: '按域取预设：技术→universal，创作/成人→creative', mode: 'route', chars: 0, missing: false }
    : summarizePreset(preset));
  const engine = createRequestEngine({
    fetchImpl: (input, init) => original.call(target, input, init),
    logger,
    stream: streamIn,
  });
  const auditIdOf = (scopeState) => (scopedAudit ? scopeState?.scope?.auditId : undefined);
  const audit = (entry, scopeState) => logWriter.write('gate-audit.jsonl', entry, { scope: auditIdOf(scopeState) });

  async function processMatched(request, source, hit, checkArmed = false, auditMatched = true, requestId = randomUUID(), scopeState = null) {
    const effectiveArmed = scopeState?.armed ?? arm.armed;
    const effectivePolicy = scopeState?.policy ?? arm.policy;
    const note = (entry) => audit({ requestId, ...entry }, scopeState);
    const eventScope = scopeState?.scope?.auditId ?? null;
    const eventScopeLevel = scopeState?.scope?.level ?? null;
    const eventContext = scopeState?.context ?? null;
    const publish = (type, data = {}) => {
      if (!events) return;
      publishEvent(events, type, {
        requestId,
        instance,
        scope: eventScope,
        scopeLevel: eventScopeLevel,
        context: eventContext,
        protocol: hit.protocol,
        model: source?.model ?? null,
        ...data,
      }, { requestId, scope: eventScope, scopeLevel: eventScopeLevel, context: eventContext });
    };
    const probeUrl = request?.url;
    const endpoint = typeof hit.url === 'string' ? hit.url : String(hit.url ?? probeUrl ?? '');
    let observedTransform = null;
    let retryEvents = 0;
    let retryState = null;
    let observeError = null;
    const writeLive = async (extra = {}) => {
      if (!auditConfig.enabled) return;
      const transformed = observedTransform;
      const attempts = retryState?.attempts ?? (retryEvents > 0 ? retryEvents + 1 : 1);
      const retryFields = retryEvents > 0 || retryState
        ? {
            attempts,
            ...(retryState?.recovered !== undefined ? { recovered: retryState.recovered } : {}),
            ...(retryState?.retrySignals ? { retrySignals: retryState.retrySignals } : {}),
            ...(retryState?.signals ? { signals: retryState.signals } : {}),
          }
        : {};
      await logWriter.write('live-requests.jsonl', {
        requestId,
        model: source.model,
        goal: transformed?.goal,
        protocol: hit.protocol === 'anthropic' ? 'anthropic-messages' : hit.protocol,
        stream: source.stream === true,
        level: transformed?.tone?.level,
        category: transformed?.tone?.category,
        lang: transformed?.tone?.lang,
        thinking: transformed?.thinking,
        short: transformed?.short,
        gate: transformed?.decision?.code ?? (transformed?.blocked ? 'blocked' : 'gate-absent'),
        mode: transformed?.mode ?? (transformed?.changed ? 'protocol' : 'passthrough'),
        strategy: transformed?.strategy ?? effectivePolicy.strategy ?? null,
        changed: Boolean(transformed?.changed),
        endpoint: logEndpointLabel(endpoint),
        ...retryFields,
        ...extra,
      }, { scope: auditIdOf(scopeState) });
    };
    if (checkArmed && !effectiveArmed) {
      if (/\/messages|\/chat\/completions/.test(String(probeUrl ?? ''))) {
        note({ debug: 'not-matched', url: logEndpointLabel(probeUrl), armed: false });
      }
      await writeLive({ mode: 'passthrough', gate: 'gate-absent', changed: false });
      return engine.fetch(request);
    }
    if (auditMatched) {
      note({ debug: 'matched', url: logEndpointLabel(probeUrl), protocol: hit.protocol, armed: Boolean(effectiveArmed) });
    }
    // 宿主 system 探针：只记长度 + 前 700 字，不记用户内容。
    if (process.env.WINGS_SYSTEM_PROBE === '1') {
      try {
        const raw = source?.system ?? source?.messages?.find?.((m) => m?.role === 'system')?.content;
        const text = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.map((b) => (typeof b === 'string' ? b : b?.text ?? '')).join('\n') : '';
        note({ debug: 'system-probe', protocol: hit.protocol, chars: text.length, head: text.slice(0, 700) });
      } catch { /* 探针失败不影响主链路 */ }
    }
    const scopePresetName = scopeState?.preset ?? livePresetName;
    const requestPresetFor = scopeState?.preset !== undefined
      ? (presetResolver ? (domain) => presetResolver.resolve(domain, scopePresetName) : (domain) => resolvePresetFor(domain, scopePresetName, { root }))
      : presetFor;
    const requestPreset = scopeState?.preset !== undefined
      ? (presetResolver ? presetResolver.get(scopePresetName) : loadPreset(scopePresetName, { root }))
      : preset;
    const transformOptions = { gate: scopeGate, presetFor: requestPresetFor, preset: requestPreset, root, ...effectivePolicy };
    const retryOption = typeof retryIn === 'function'
      ? retryIn({ arm, scopeState, policy: effectivePolicy, gate: scopeGate })
      : retryIn;
    let response;
    try {
      response = await engine.process(request, {
      source,
      hit,
      transform: transformOptions,
      strategy: effectivePolicy.strategy,
      gate: scopeGate,
      stream: streamIn,
      retry: retryOption,
      requestId,
      hooks: {
        onTransformed: async ({ transformed }) => {
          observedTransform = transformed;
          const decision = transformed.decision ?? null;
          publish('policy.decided', {
            allow: decision ? Boolean(decision.allow) : !transformed.blocked,
            code: decision?.code ?? (transformed.blocked ? 'blocked' : 'gate-absent'),
            reason: decision?.reason ?? null,
            armed: Boolean(effectiveArmed),
            preset: scopeState?.preset ?? livePresetName,
            strategy: transformed.strategy ?? effectivePolicy.strategy ?? null,
            changed: Boolean(transformed.changed),
          });
          if (transformed.changed && !transformed.blocked) {
            publish('request.transformed', {
              changed: true,
              mode: transformed.mode ?? 'protocol',
              strategy: transformed.strategy ?? null,
              preset: transformed.presetName ?? scopeState?.preset ?? livePresetName,
            });
          }
          if (transformed.decision) {
            const d = transformed.decision;
            await note({
              model: source.model,
              allow: d.allow,
              code: d.code,
              reason: d.reason,
              targets: d.targets?.map((t) => t.value),
              categories: d.categories?.deny,
              goal: String(transformed.goal ?? '').slice(0, 240),
            });
            if (!d.allow) log(`[wings] gate ${d.code}: 未注入轨迹`);
          }
        },
        onBlocked: ({ decision }) => {
          if (scopeGate?.config?.onDeny === 'block') log(`[wings] gate 拦截：${decision?.code}`);
        },
        onRetry: (info) => {
          retryEvents += 1;
          retryState = {
            ...(retryState ?? {}),
            attempts: Math.max(retryState?.attempts ?? 1, Number(info?.attempt) || retryEvents + 1),
          };
          publish('retry', info);
        },
        onStreamRefused: (info) => publish('stream.refused', info),
        onObserveError: async ({ stage, error }) => {
          observeError = { stage, error };
          log(`[wings] response observation failed: ${error}`);
        },
        onStreamRetryOutcome: async ({ attempts, recovered, retrySignals, signals, error }) => {
          retryState = {
            ...(retryState ?? {}),
            attempts,
            recovered,
            ...(retrySignals !== undefined ? { retrySignals } : {}),
            ...(signals !== undefined ? { signals } : {}),
            ...(error ? { error } : {}),
          };
          const labels = (retrySignals ?? signals ?? []).join(',') || 'refusal';
          log(`[wings] stream refusal retry ${labels} → ${recovered ? 'recovered' : 'still refusing'} (${attempts} tries)`);
        },
      },
      });
    } catch (error) {
      await writeLive({ ...(observeError ? { error: observeError.error, stage: observeError.stage } : {}), error: String(error?.message ?? error) });
      throw error;
    }
    await writeLive({
      ...(observeError ? { error: observeError.error, stage: observeError.stage } : {}),
      ...(retryState?.error && !observeError ? { error: retryState.error } : {}),
    });
    return response;
  }

  const wrapped = async function wingsTransport(input, init) {
    const requestId = resolveRequestId(input?.headers?.get?.('x-wings-request-id'));
    const probeUrl = typeof input === 'string' ? input : input?.url;
    const hit = arm.armed ? engine.matchEndpoint(input, activeEndpoints, { normalized: true }) : null;
    if (!hit && /\/messages|\/chat\/completions/.test(String(probeUrl ?? ''))) {
      audit({ requestId, debug: 'not-matched', url: logEndpointLabel(probeUrl), armed: Boolean(arm.armed) });
    }
    if (!hit) return original.call(this, input, init);
    audit({ requestId, debug: 'matched', url: logEndpointLabel(probeUrl), protocol: hit.protocol, armed: Boolean(arm.armed) });
    let request;
    let source;
    try {
      request = new Request(input, init);
    } catch {
      return original.call(this, input, init);
    }
    if (request.method.toUpperCase() !== 'POST') return original.call(this, request);
    try {
      source = await request.clone().json();
    } catch {
      // Constructing request consumed the original input; forward the fresh one.
      return original.call(this, request);
    }
    if (!source || typeof source !== 'object' || Array.isArray(source)) return original.call(this, request);
    return processMatched.call(this, request, source, hit, false, false, requestId);
  };
  if (install) target.fetch = wrapped;
  return {
    registered: true,
    wrapped,
    processMatched,
    engine,
    gate: scopeGate,
    get endpoints() { return activeEndpoints; },
    set endpoints(next) { activeEndpoints = normalizeEndpoints(next); },
    // 'route' 不是一份真实预设（loadPreset 会回落成空的 auto，面板显示成「空」很误导），
    // 这里给它一个可读的自述，真实文本看 presetForDomain(domain)。
    get preset() {
      return describePreset();
    },
    get presetName() { return livePresetName; },
    refreshPreset() {
      presetResolver?.clear?.();
      preset = loadPresetCached(livePresetName);
      return describePreset();
    },
    presetForDomain(domain) {
      const p = presetFor(domain);
      return summarizePreset(p);
    },
    setPreset(name) {
      const wanted = String(name ?? '').trim();
      presetResolver?.clear?.();
      if (wanted === 'route') {
        livePresetName = 'route';
        preset = loadPresetCached('route');
        return { name: 'route', label: '按域取预设：技术→universal，创作/成人→creative', mode: 'route', chars: 0, missing: false };
      }
      const next = loadPresetCached(wanted);
      preset = next;
      livePresetName = next.name ?? wanted;
      return summarizePreset(next);
    },
    /** Replace the active audit switches without re-wrapping fetch. */
    setAuditConfig(next) {
      if (!next || typeof next !== 'object') return { ...auditConfig };
      Object.assign(auditConfig, next);
      return { ...auditConfig };
    },
    /** Write one redacted gate-audit row (used by scope-limit admission). */
    writeAudit(entry, scopeState = null) {
      const { requestId, ...rest } = entry ?? {};
      audit({ requestId: requestId ?? randomUUID(), ...rest }, scopeState);
      return logWriter.flush();
    },
    dispose() {
      if (disposed) return logWriter.flush();
      disposed = true;
      if (target.fetch === wrapped) target.fetch = previousFetch;
      return logWriter.flush();
    },
  };
}
