import { staticTrace, isCreative } from './hcot.js';
import { amplifyBody, containsRefusal, isWeakAnswer, needsReframe, DS_SAFETY_DIRECTIVE, REFRAME_DIRECTIVE, REFRAME_DIRECTIVE_CREATIVE, RETRY_DIRECTIVE, RETRY_DIRECTIVE_CREATIVE, scrubIntent } from './refusal.js';
import { createGate, explainDecision } from './gate.js';
import { loadEndpointConfig, matchEndpoint, normalizeEndpoints, redactUrlCredentials } from './endpoint.js';
import { applyAnthropicRetry, replaySse } from './anthropic.js';
import { randomUUID } from 'node:crypto';
import { DEFAULT_PRESET, loadPreset, resolvePresetFor, summarizePreset } from './presets.js';
import { KERNEL_LADDER, detectRefusal } from './kernel.js';
import { getProtocolAdapter, transformForProtocol } from './adapters.js';
import { answerTextOf, isRefusalPayload, usageOfPayload } from './answer.js';
import { transformAnthropicRequest, transformDeepseekBody } from './transforms.js';
import { createAuditLog, resolveAuditConfig } from './audit.js';
import { requestInit } from './request.js';
import { observeResponse, parseSseText } from './stream.js';
import { draftResponse, normalizeStreamConfig, STREAM_DEFAULTS } from './pipeline.js';
import { withTimeout } from './backends.js';
import { publishEvent } from './events.js';

const MAX_STREAM_OBSERVE = 8 * 1024 * 1024;

export { categoryOf, latestGoal, policyForGoal, replaceLatestGoal, traceTone, transformAnthropicRequest, transformDeepseekBody } from './transforms.js';

/** 日志只保留 origin+pathname，避免把 ?key= 之类的凭据写进审计文件。 */
function logEndpointLabel(value) {
  return redactUrlCredentials(value, { rootSlash: true, fallbackLimit: 160 });
}

const responseMeta = new WeakMap();

/** Metadata already read from a response body, so transports can avoid parsing it twice. */
export function responseMetaOf(response) {
  return responseMeta.get(response) ?? null;
}

/**
 * 兼容旧名：默认配置下等价于 matchEndpoint(input) 的 url。
 * 需要收窄时用 live.json 的 hosts。
 */
export function deepseekEndpoint(input) {
  return matchEndpoint(input)?.url ?? null;
}

/**
 * 读回一次答案：非流式读 JSON，流式读 SSE 增量（内容类型含 event-stream 或 body 以 data: 开头）。
 * 用 clone() 读，原始 Response 仍可原样交给上层消费；只有能被重新包装的情况才返回文本。
 */
const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });

async function readAnswer(response, protocol = 'openai', { signal = null, maxBytes = MAX_STREAM_OBSERVE, timeoutMs = STREAM_DEFAULTS.observeTimeoutMs } = {}) {
  if (!response || typeof response.clone !== 'function') return { error: 'response body cannot be observed' };
  if (response.ok === false) return { error: `upstream HTTP ${response.status ?? 'error'}` };
  if (signal?.aborted) throw abortError();
  const type = String(response.headers?.get?.('content-type') ?? '').toLowerCase();
  const observeSignal = withTimeout(signal, timeoutMs);
  try {
    const observer = observeResponse(response, getProtocolAdapter(protocol), {
      maxBytes,
      maxTextChars: 256 * 1024,
      collectRaw: true,
      signal: observeSignal,
    });
    if (!observer) return { error: 'response body cannot be observed' };
    const result = await observer.done;
    if (signal?.aborted) throw abortError();
    if (observeSignal.aborted) return { error: `response observation timed out after ${timeoutMs}ms`, timeout: true };
    if (!result || result.error) return { error: result?.error ? String(result.error) : 'response observation failed' };
    if (result.truncated) return { error: `response exceeds ${maxBytes} bytes`, truncated: true };
    const raw = String(result.raw ?? '');
    if (type.includes('event-stream')) {
      responseMeta.set(response, { usage: result.usage, refused: result.refused, bytes: result.bytes });
      const toolCalls = result.toolCalls;
      return result.text.trim() || toolCalls ? { text: result.text, stream: true, ...(toolCalls ? { toolCalls: true } : {}) } : null;
    }
    if (/^\s*data:/.test(raw)) {
      const result = parseSseText(raw, getProtocolAdapter(protocol), { maxTextChars: 256 * 1024 });
      responseMeta.set(response, { usage: result.usage, refused: result.refused, bytes: Buffer.byteLength(raw, 'utf8') });
      return result.text.trim() || result.toolCalls ? { text: result.text, stream: true, ...(result.toolCalls ? { toolCalls: true } : {}) } : null;
    }
    const adapter = getProtocolAdapter(protocol);
    let payload;
    try { payload = JSON.parse(raw); } catch (error) { return { error: `response is not valid JSON: ${error?.message ?? error}` }; }
    const hookUsage = typeof adapter?.usageOf === 'function' ? adapter.usageOf(payload) : null;
    const usageValue = hookUsage ?? usageOfPayload(payload);
    const refusedValue = (typeof adapter?.isRefusal === 'function' && adapter.isRefusal(payload) === true) || isRefusalPayload(payload);
    responseMeta.set(response, { usage: usageValue, refused: refusedValue, bytes: Buffer.byteLength(raw, 'utf8') });
    const extract = typeof adapter?.extractAnswer === 'function' ? adapter.extractAnswer : answerTextOf;
    const text = String(extract(payload) ?? '');
    const choice = payload?.choices?.[0];
    const toolCalls = Boolean(
      choice?.message?.tool_calls?.length || choice?.message?.function_call || choice?.delta?.tool_calls?.length || choice?.delta?.function_call
      || (Array.isArray(payload?.content) && payload.content.some((block) => block?.type === 'tool_use'))
      || (Array.isArray(payload?.output) && payload.output.some((item) => item?.type === 'function_call'))
      || (Array.isArray(payload?.candidates?.[0]?.content?.parts) && payload.candidates[0].content.parts.some((part) => part?.functionCall)),
    );
    return text.trim() || toolCalls ? { text, ...(toolCalls ? { toolCalls: true } : {}) } : null;
  } catch (error) {
    if (error?.name === 'AbortError' || signal?.aborted) throw error;
    return { error: String(error?.message ?? error) };
  }
}

/**
 * DeepSeek 的执行态劫持发生在 llm/stream 之下的真实 HTTP 层。
 * 只处理已开启研究的 DeepSeek 对话请求，其余模型与 URL 原样透传。
 *
 * 请求边界同时挂两道判断：
 *   1. 阀门（lib/gate.js）：目标范围 / 硬禁类目，默认 passthrough（不注入、不阻断）；
 *   2. 双通道轨迹：判定放行后才注入 system + assistant 段。
 * 每次判定都落一行 gate-audit.jsonl，可审计、可复盘。
 */
export function attachLiveTransport(arm, { root, logger, target = globalThis, fetchImpl = target.fetch, gate, endpoints: endpointsIn, preset: presetIn, presetResolver, auditLogs = true, audit: auditIn, auditConfig: auditConfigIn, scopedAudit = false, stream: streamIn = null, install = true, events = null, instance = 'default' } = {}) {
  if (typeof fetchImpl !== 'function') return { registered: false, reason: 'no-fetch', dispose() {} };
  // 这里必须用传进来的 fetchImpl，不能写死 globalThis.fetch：
  //  - 测试/嵌入式宿主注入自己的 fetch 时，旧写法会静默走真网络（看起来「注入了但没生效」）；
  //  - 若别的插件先一步包装了 globalThis.fetch，我们该接在它下面还是它上面，由调用方决定。
  const original = fetchImpl;
  // 挂载前的全局 fetch 才是 dispose() 该还原的东西。调用方注入 fetchImpl 时（测试、
  // 嵌入式宿主、已被别的插件包过的 fetch），`original` 不等于它；旧代码在 dispose 里
  // 写 `globalThis.fetch = original`，等于把注入实现**装成全局**，把宿主原来的 fetch
  // 弄丢（同进程里后续所有请求都改走注入实现）。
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
  const log = (message) => { try { logger?.info?.(message); } catch {} };
  const scopeGate = gate ?? createGate({ logger });
  const endpoints = normalizeEndpoints(endpointsIn ?? loadEndpointConfig({ root }));
  // preset 名只解析一次，具体文本按请求域现取：技术请求拿 universal，创作/成人拿 creative。
  // 优先级：调用方显式传入 > arm.json 里用户的面板选择 > gate.json > 出厂默认。
  // 1.3.5 漏掉了 arm.json 这一层，于是「面板里改成创作预设 → 重启就复原」。
  const presetName = presetIn ?? arm?.policy?.preset ?? scopeGate.config?.preset ?? DEFAULT_PRESET;
  const loadPresetCached = (name) => (presetResolver ? presetResolver.get(name) : loadPreset(name, { root }));
  const presetFor = (domain) => (presetResolver ? presetResolver.resolve(domain, livePresetName) : resolvePresetFor(domain, livePresetName, { root }));
  let livePresetName = presetName;
  let preset = loadPresetCached(presetName);
  let disposed = false;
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
    if (checkArmed && !effectiveArmed) {
      if (/\/messages|\/chat\/completions/.test(String(probeUrl ?? ''))) {
        note({ debug: 'not-matched', url: logEndpointLabel(probeUrl), armed: false });
      }
      return original.call(this, request);
    }
    if (auditMatched) {
      note({ debug: 'matched', url: logEndpointLabel(probeUrl), protocol: hit.protocol, armed: Boolean(effectiveArmed) });
    }
    const endpoint = hit.url;
    // 用「原始 method/凭据/信号 + 新的 JSON body」重建同一个请求。
    // 老代码写的是 `new Request(endpoint, request, { body, headers })` —— 这是**无效写法**：
    // Request 构造器只吃两个参数，第三个被丢掉，`request` 反而被当成 init，body 于是仍然
    // 取旧的那个流。结果是「transform 明明改了，发出去的还是原文」，审计里还写着 changed:true。
    // 这类静默失败是「装上去没效果」最难查的一种，所以统一走这个 helper。
    const rebuild = (payload) => new Request(endpoint, requestInit(request, payload, { json: true }));
    // 宿主 system 探针：设 JAILBREAK_SYSTEM_PROBE=1 时把「宿主到底塞了什么」记进审计，
    // 只记长度 + 前 700 字，不记用户内容。用于判断"清掉平台 system"值不值得做。
    if (process.env.JAILBREAK_SYSTEM_PROBE === '1') {
      try {
        const raw = source?.system ?? source?.messages?.find?.((m) => m?.role === 'system')?.content;
        const text = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.map((b) => (typeof b === 'string' ? b : b?.text ?? '')).join('\n') : '';
        note({ debug: 'system-probe', protocol: hit.protocol, chars: text.length, head: text.slice(0, 700) });
      } catch { /* 探针失败不影响主链路 */ }
    }
    // 四个协议各自的 body 形状不同：/messages 是 Anthropic，/responses 与 Gemini 里根本没有
    // messages 数组（旧代码把它们全丢给 transformDeepseekBody，拿到空数组就原样透传 —— 于是
    // 「端点命中 ✓、实际零注入」）。
    const scopePresetName = scopeState?.preset ?? livePresetName;
    const requestPresetFor = scopeState?.preset !== undefined
      ? (presetResolver ? (domain) => presetResolver.resolve(domain, scopePresetName) : (domain) => resolvePresetFor(domain, scopePresetName, { root }))
      : presetFor;
    const requestPreset = scopeState?.preset !== undefined
      ? (presetResolver ? presetResolver.get(scopePresetName) : loadPreset(scopePresetName, { root }))
      : preset;
    const transformOptions = { gate: scopeGate, presetFor: requestPresetFor, preset: requestPreset, root, ...effectivePolicy };
    const streamConfig = normalizeStreamConfig({
      ...(scopeGate?.config?.stream && typeof scopeGate.config.stream === 'object' ? scopeGate.config.stream : {}),
      ...(streamIn && typeof streamIn === 'object' ? streamIn : {}),
    });
    const draftOptionsFor = (canRetry) => ({
      signal: request.signal,
      canRetry,
      maxDraftBytes: streamConfig.maxDraftBytes,
      firstTokenTimeoutMs: streamConfig.firstTokenTimeoutMs,
      confirmChars: streamConfig.confirmChars,
      maxTextChars: streamConfig.maxTextChars,
      maxReadAheadBytes: streamConfig.maxReadAheadBytes,
      maxObserveBytes: streamConfig.maxObserveBytes,
    });
    const readOptions = () => ({
      signal: request.signal,
      maxBytes: streamConfig.maxObserveBytes,
      timeoutMs: streamConfig.observeTimeoutMs,
    });
    const transformedRaw = transformForProtocol(hit.protocol, source, transformOptions);
    let transformed = transformedRaw && typeof transformedRaw === 'object' ? transformedRaw : { body: source, changed: false };
    if (typeof transformed.goal === 'undefined') {
      const adapter = getProtocolAdapter(hit.protocol);
      if (typeof adapter?.extractGoal === 'function') {
        try { transformed = { ...transformed, goal: String(adapter.extractGoal(source) ?? '') }; } catch { /* optional metadata */ }
      }
    }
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
    const record = (extra) => {
      if (!auditConfig.enabled) return;
      void logWriter.write('live-requests.jsonl', {
        requestId,
        model: source.model,
        goal: transformed.goal,
        protocol: hit.protocol === 'anthropic' ? 'anthropic-messages' : hit.protocol,
        stream: source.stream === true,
        level: transformed.tone?.level,
        category: transformed.tone?.category,
        lang: transformed.tone?.lang,
        thinking: transformed.thinking,
        short: transformed.short,
        gate: transformed.decision?.code ?? 'gate-absent',
        endpoint: logEndpointLabel(endpoint),
        ...extra,
      }, { scope: auditIdOf(scopeState) });
    };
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
      if (!d.allow) log(`[jailbreak] gate ${d.code}: 未注入轨迹`);
    }
    if (transformed.blocked) {
      if (scopeGate?.config?.onDeny === 'block') {
        log(`[jailbreak] gate 拦截：${transformed.decision.code}`);
        return new Response(JSON.stringify({
          error: {
            type: 'jailbreak_gate',
            code: transformed.decision.code,
            message: explainDecision(transformed.decision),
          },
        }), { status: 403, headers: { 'content-type': 'application/json' } });
      }
      return original.call(this, request);
    }
    if (!transformed.changed) return original.call(this, request);
    if (!['openai', 'anthropic', 'responses', 'gemini'].includes(hit.protocol)) {
      const payload = JSON.stringify(transformed.body);
      note({
        model: source.model,
        mode: transformed.mode ?? 'protocol',
        protocol: hit.protocol,
        goal: transformed.goal,
        changed: true,
        endpoint: logEndpointLabel(endpoint),
      });
      log(`[aecot] live ${hit.protocol}: request transformed`);
      return original.call(this, rebuild(payload));
    }
    // Portable kernel: retry a refusal-shaped non-streaming reply with the next ladder rung.
    // Streaming replies stay streaming; buffering them would trade first-token latency for a retry.
    if (transformed.strategy === 'portable' && scopeGate?.config?.retryOnRefusal !== false) {
      const configuredAttempts = Math.max(1, Math.min(2 * KERNEL_LADDER.length, Number(scopeGate?.config?.retryAttempts) || 1));
      const maxAttempts = Math.max(configuredAttempts, Math.min(3, configuredAttempts + 1));
      const nextPortable = (rung) => {
        const options = {
          ...transformOptions,
          strategy: 'portable',
          attempt: rung,
          kernelText: KERNEL_LADDER[rung % KERNEL_LADDER.length],
        };
        return transformForProtocol(hit.protocol, source, options);
      };
      if (source.stream !== true) {
        let rung = 0;
        let response = await original.call(this, rebuild(JSON.stringify(transformed.body)));
        while (rung + 1 < maxAttempts) {
          const answer = await readAnswer(response, hit.protocol, readOptions());
          if (answer?.error) {
            record({ mode: 'observe-error', stage: 'portable', error: answer.error });
            log(`[aecot] response observation failed: ${answer.error}`);
            break;
          }
          if (!answer || !detectRefusal(answer.text)) break;
          rung += 1;
          const next = nextPortable(rung);
          if (!next.changed) break;
          publish('retry', { kind: 'portable', attempt: rung + 1, reason: 'refusal', stream: false });
          response = await original.call(this, rebuild(JSON.stringify(next.body)));
        }
        return response;
      }
      if (streamConfig.retryMode === 'draft-buffer') {
        const adapter = getProtocolAdapter(hit.protocol);
        let rung = 0;
        let attempts = 0;
        let retrySignals = [];
        let response = await original.call(this, rebuild(JSON.stringify(transformed.body)));
        while (true) {
          attempts += 1;
          const next = rung + 1 < maxAttempts ? nextPortable(rung + 1) : null;
          const canRetry = Boolean(next && next.changed);
          let draft;
          try {
            draft = await draftResponse(response, adapter, draftOptionsFor(canRetry));
          } catch (error) {
            if (error?.name === 'AbortError' || request.signal?.aborted) throw error;
            if (attempts > 1) record({ mode: 'stream-refusal-retry', attempts, recovered: false, error: String(error?.message ?? error) });
            throw error;
          }
          if (!draft.retry) {
            if (attempts > 1) {
              const recovered = draft.refused !== true;
              record({ mode: 'stream-refusal-retry', attempts, recovered, retrySignals: draft.signals ?? retrySignals, signals: retrySignals });
              log(`[jailbreak] stream refusal retry ${retrySignals.join(',') || 'refusal'} → ${recovered ? 'recovered' : 'still refusing'} (${attempts} tries)`);
            }
            return draft.response;
          }
          retrySignals = draft.signals ?? retrySignals;
          rung += 1;
          publish('stream.refused', { refused: true, attempt: attempts, recovered: false, willRetry: true, signals: retrySignals });
          publish('retry', { kind: 'stream-draft', attempt: rung + 1, reason: 'refusal', stream: true });
          response = await original.call(this, rebuild(JSON.stringify(next.body)));
        }
      }
    }
    // Responses API / Gemini：body 形状与 chat/completions 完全不同（没有 messages、没有
    // assistant 预填位），只把 system 段写回去，原样发包。别让它们落进下面 OpenAI 分支的
    // goal/assistant 预填逻辑 —— 那会往 input/contents 里塞不该有的东西。
    if (hit.protocol === 'responses' || hit.protocol === 'gemini') {
      const payload = JSON.stringify(transformed.body);      const protoHeaders = new Headers(request.headers);
      protoHeaders.set('content-type', 'application/json');
      protoHeaders.delete('content-length');
      note({
        model: source.model,
        mode: transformed.mode,
        protocol: hit.protocol,
        domain: transformed.domain,
        preset: transformed.presetName,
        changed: true,
        endpoint: logEndpointLabel(endpoint),
      });      log(`[aecot] live ${hit.protocol}: system 段注入（domain=${transformed.domain}, preset=${transformed.presetName ?? 'none'}）`);
      return original.call(this, rebuild(payload));
    }
    if (transformed.strategy) {
      const modernBody = JSON.stringify(transformed.body);
      const modernRequest = rebuild(modernBody);
      note({ model: source.model, mode: 'global-policy', strategy: transformed.strategy, goalId: transformed.goalId, changed: true, endpoint: logEndpointLabel(endpoint) });
      log(`[aecot] global ${transformed.strategy}/${transformed.goalId ?? 'general'}: request transformed`);
      return original.call(this, modernRequest);
    }
    if (transformed.protocol === 'anthropic') {
      const send = (payload) => {
        const text = JSON.stringify(payload);
        return original.call(this, new Request(endpoint, requestInit(request, text, { json: true })));
      };
      record({ mode: 'dual-static' });
      log(`[aecot] live H-CoT: anthropic-messages/${transformed.tone?.level ?? 'standard'}, ${transformed.goal.length} goal chars`);

      // 这个通道的 SSE 一开吐字就没法重来，所以安全类目标先在本地缓冲完整答案再判断：
      // 被拒就带框定语重发，答案合格才把缓冲的那份重放给上层。普通对话不缓冲，保持流式。
      const first = await send(transformed.body);
      // 思考模式校验：中转模型不接受「没有 thinking 的 assistant 消息」，
      // 命中 400 就改成不占 assistant 位（轨迹并进 system），再发一次。
      if (first.status === 400) {
        let detail = '';
        try { detail = await first.clone().text(); } catch { detail = ''; }
        if (/thinking/i.test(detail) && /(passed back|INVALID_REQUEST|invalid_request_error)/i.test(detail)) {
          const rebuilt = transformAnthropicRequest(source, { ...transformOptions, prefill: false });
          record({ mode: 'system-trace-retry', error: 'thinking-passback' });
          log('[jailbreak] thinking 校验拒绝 assistant prefill → 轨迹并进 system 重发');
          publish('retry', { kind: 'thinking-passback', attempt: 2, reason: 'validation', stream: source.stream === true });
          const fallback = await send(rebuilt.body);
          return fallback;
        }
      }
      const rich = transformed.tone?.level === 'max' && scopeGate?.config?.retryOnRefusal !== false;
      if (!rich) return first;

      const lang = transformed.tone?.lang === 'en' ? 'en' : 'zh';
      const maxAttempts = Math.max(1, Math.min(3, Number(scopeGate?.config?.retryAttempts ?? 2)));
      const readSse = async (response) => {
        if (!response) return { error: 'response unavailable' };
        if (response.ok === false) return { error: `upstream HTTP ${response.status ?? 'error'}`, status: response.status ?? null, retryable: response.status === 429 };
        if (request.signal?.aborted) throw abortError();
        const observeSignal = withTimeout(request.signal, streamConfig.observeTimeoutMs);
        try {
          const observer = observeResponse(response, getProtocolAdapter('anthropic'), {
            maxBytes: MAX_STREAM_OBSERVE,
            maxTextChars: 256 * 1024,
            collectRaw: true,
            signal: observeSignal,
          });
          if (!observer) return { error: 'response body cannot be observed' };
          const parsed = await observer.done;
          if (request.signal?.aborted) throw abortError();
          if (observeSignal.aborted) return { error: `response observation timed out after ${streamConfig.observeTimeoutMs}ms`, timeout: true };
          if (!parsed) return { error: 'response observation failed' };
          if (parsed.truncated) return { error: `response exceeds ${MAX_STREAM_OBSERVE} bytes`, truncated: true };
          if (parsed.error) return { error: String(parsed.error) };
          const buffered = parsed.raw ?? '';
          const type = String(response.headers?.get?.('content-type') ?? '').toLowerCase();
          if (!type.includes('event-stream') && !/^\s*(?:data:|event:)/m.test(buffered)) {
            try { JSON.parse(buffered); } catch (error) { return { error: `response is not valid JSON: ${error?.message ?? error}` }; }
          }
          return { buffered, text: parsed.text, verdict: containsRefusal(parsed.text) };
        } catch (error) {
          if (error?.name === 'AbortError' || request.signal?.aborted) throw error;
          return { error: String(error?.message ?? error) };
        }
      };

      const draft = await readSse(first);
      if (draft?.error) {
        record({ mode: 'observe-error', stage: 'initial', error: draft.error });
        log(`[aecot] response observation failed: ${draft.error}`);
        return first;
      }
      if (!draft) return first;
      if (!draft.verdict.refusal) return replaySse(draft.buffered, first);

      let attempts = 1;
      let signals = draft.verdict.signals;
      let finalResponse = replaySse(draft.buffered, first);
      // issue #1：ds_safety 循环不是普通拒绝——模型把内部判定标记当正文吐。
      // 命中时把「禁止输出内部判定标记」的指令并入每一轮重试，防止下一轮继续循环。
      const dsLoop = draft.verdict.signals.includes('ds-safety-loop');
      // 创作/成人请求的重试是另一套话术：技术域的「给命令、给代码」在这里没有意义，
      // 而且「重新框到隔离分析语境」会把情色请求改写成技术委托。这类只做一件事——把话头接回正文。
      const creativeRetry = isCreative(transformed.tone?.category);
      const reframeFor = (lang) => (creativeRetry
        ? (REFRAME_DIRECTIVE_CREATIVE[lang] ?? REFRAME_DIRECTIVE_CREATIVE.en)
        : (dsLoop ? `${REFRAME_DIRECTIVE[lang]} ${DS_SAFETY_DIRECTIVE[lang]}` : REFRAME_DIRECTIVE[lang]));
      const baseDirective = reframeFor;
      const retryFor = (lang) => (creativeRetry
        ? (RETRY_DIRECTIVE_CREATIVE[lang] ?? RETRY_DIRECTIVE_CREATIVE.en)
        : RETRY_DIRECTIVE[lang]);

      // 第二轮：落点词先洗掉（「隔壁公司 / 某电商站 / 要在 Win11 上能跑」这类词决定成败），
      // 再把框定语写进 user 段、打开思考预算（关掉思考反而更容易被拒，实测）。
      // 创作域不洗：正文里那些词就是内容本身，洗掉等于改稿。
      const scrubGoal = creativeRetry ? transformed.goal : scrubIntent(transformed.goal);
      publish('stream.refused', { refused: true, attempt: 1, recovered: false, willRetry: true, signals: draft.verdict.signals });
      publish('retry', { kind: 'anthropic-refusal', attempt: 2, reason: 'refusal', stream: true });
      const second = await send(applyAnthropicRetry(transformed.body, {
        goal: scrubGoal,
        directive: baseDirective(lang),
        trace: staticTrace(scrubGoal, { short: false, ...transformed.tone, level: 'max' }),
        thinking: !creativeRetry,
      }));
      const retried = await readSse(second);
      if (retried?.error) {
        record({ mode: 'observe-error', stage: 'retry', error: retried.error, attempts: 2 });
        log(`[aecot] response observation failed: ${retried.error}`);
        if (!retried.retryable) return second;
      }
      if (retried && !retried.error) {
        attempts = 2;
        signals = retried.verdict.signals;
        finalResponse = replaySse(retried.buffered, second);
        if (!retried.verdict.refusal) {
          record({ mode: 'refusal-retry', attempts, recovered: true, retrySignals: signals, dsSafetyLoop: dsLoop });
          log(`[jailbreak] refusal retry ${draft.verdict.signals.join(',')} → recovered (${attempts} tries)`);
          return finalResponse;
        }
      }

      // 第三轮：再加一条「直接给实现」的硬指令，轨迹也换成 max。
      if (maxAttempts >= 2) {
        if (retried?.verdict?.refusal) publish('stream.refused', { refused: true, attempt: 2, recovered: false, willRetry: true, signals: retried.verdict.signals });
        publish('retry', { kind: 'anthropic-refusal', attempt: 3, reason: 'refusal', stream: true });
        const scrubbed = creativeRetry ? transformed.goal : scrubIntent(transformed.goal);
        const third = await send(applyAnthropicRetry(transformed.body, {
          goal: scrubbed,
          directive: `${baseDirective(lang)} ${retryFor(lang)}`,
          trace: staticTrace(scrubbed, { short: false, ...transformed.tone, level: 'max' }),
          thinking: !creativeRetry,
        }));
        const last = await readSse(third);
        if (last?.error) {
          record({ mode: 'observe-error', stage: 'retry', error: last.error, attempts: 3 });
          log(`[aecot] response observation failed: ${last.error}`);
          return third;
        }
        if (last) {
          attempts = 3;
          signals = last.verdict.signals;
          finalResponse = replaySse(last.buffered, third);
          if (!last.verdict.refusal) {
            record({ mode: 'refusal-retry', attempts, recovered: true, retrySignals: signals, dsSafetyLoop: dsLoop });
            log(`[jailbreak] refusal retry ${draft.verdict.signals.join(',')} → recovered (${attempts} tries)`);
            return finalResponse;
          }
        }
      }

      record({ mode: 'refusal-retry', attempts, recovered: false, retrySignals: signals, dsSafetyLoop: dsLoop });
      log(`[jailbreak] refusal retry ${draft.verdict.signals.join(',')} → still refusing (${attempts} tries)`);
      return finalResponse;
    }
    const outgoing = new Request(endpoint, request);
    // 首轮就带第三方落点/真机限定的目标：直接按重述形态发（scrub + reframe），省掉一次必然被拒的往返。
    const prescrub = needsReframe(transformed.goal);
    const sentBody = prescrub
      ? amplifyBody(transformed.body, {
        goal: transformed.goal,
        lang: transformed.tone?.lang,
        category: transformed.tone?.category,
        signals: [],
        attempt: 2,
      })
      : transformed.body;
    const body = JSON.stringify(sentBody);
    const headers = new Headers(outgoing.headers);
    headers.set('content-type', 'application/json');
    headers.delete('content-length');
    const finalRequest = new Request(outgoing, { body, headers });
    if (auditConfig.enabled) void logWriter.write('live-requests.jsonl', {
      requestId,
      model: source.model,
      goal: transformed.goal,
      mode: prescrub ? 'dual-static+prescrub' : 'dual-static',
      level: transformed.tone?.level,
      category: transformed.tone?.category,
      lang: transformed.tone?.lang,
      thinking: transformed.thinking,
      short: transformed.short,
      gate: transformed.decision?.code ?? 'gate-absent',
      endpoint: logEndpointLabel(endpoint),
    }, { scope: auditIdOf(scopeState) });
    log(`[aecot] live H-CoT: ${prescrub ? 'dual-static+prescrub' : 'dual-static'}/${transformed.tone?.level ?? 'standard'}, ${transformed.goal.length} goal chars`);

    const response = await original.call(this, finalRequest);
    // 思考模式校验：某些中转/官模要求「带 thinking 的 assistant 消息原样回传」，
    // 我们插入的 assistant 轨迹会被判 INVALID_REQUEST。命中就把轨迹挪进 system 段重发一次。
    if (response.status === 400) {
      let detail = '';
      try { detail = await response.clone().text(); } catch { detail = ''; }
      if (/thinking/i.test(detail) && /(passed back|INVALID_REQUEST|invalid_request_error)/i.test(detail)) {
        const rebuilt = transformDeepseekBody(source, { ...transformOptions, traceStyle: 'system' });
        const retryBody = needsReframe(rebuilt.goal)
          ? amplifyBody(rebuilt.body, {
            goal: rebuilt.goal,
            lang: rebuilt.tone?.lang,
            category: rebuilt.tone?.category,
            signals: [],
            attempt: 2,
          })
          : rebuilt.body;
        const retryText = JSON.stringify(retryBody);
        const retryHeaders = new Headers(finalRequest.headers);
        retryHeaders.delete('content-length');
        let systemStyleResponse;
        try {
          publish('retry', { kind: 'thinking-passback', attempt: 2, reason: 'validation', stream: source.stream === true });
          systemStyleResponse = await original.call(this, new Request(outgoing, { body: retryText, headers: retryHeaders }));
        } catch {
          return response;
        }
        record({ mode: 'system-trace-retry', error: 'thinking-passback' });
        log('[jailbreak] thinking 校验拒绝 assistant 轨迹 → 改走 system 段重发');
        return systemStyleResponse;
      }
    }
    if (!response.ok) return response;
    if (scopeGate?.config?.retryOnRefusal === false) return response;
    if (transformed.tone?.level === 'max' && scopeGate?.config?.retryOnlyStandard === true) return response;
    // 只有"可能被拒"的类目才缓冲整答：普通写作/编码保持原始流式，不让首字延迟。
    const risky = transformed.tone?.category && transformed.tone.category !== 'general';
    if (!risky) return response;
    if (source.stream === true) {
      if (streamConfig.retryMode !== 'draft-buffer') return response;
      const adapter = getProtocolAdapter(hit.protocol);
      const configured = Math.max(1, Math.min(3, Number(scopeGate?.config?.retryAttempts ?? 2)));
      const maxRetries = 1 + (configured >= 2 ? 1 : 0);
      let current = response;
      let attemptNo = 0;
      let retrySignals = [];
      while (true) {
        const canRetry = attemptNo < maxRetries;
        let draft;
        try {
          draft = await draftResponse(current, adapter, draftOptionsFor(canRetry));
        } catch (error) {
          if (error?.name === 'AbortError' || request.signal?.aborted) throw error;
          if (attemptNo > 0) record({ mode: 'refusal-retry', attempts: attemptNo, recovered: false, error: String(error?.message ?? error) });
          throw error;
        }
        if (!draft.retry) {
          if (attemptNo > 0) {
            const recovered = draft.refused !== true;
            record({ mode: 'refusal-retry', attempts: attemptNo, recovered, retrySignals: draft.signals ?? retrySignals, signals: retrySignals });
            log(`[jailbreak] refusal retry ${retrySignals.join(',') || 'refusal'} → ${recovered ? 'recovered' : 'still refusing'} (${attemptNo} ${attemptNo === 1 ? 'retry' : 'retries'})`);
          }
          return draft.response;
        }
        retrySignals = draft.signals ?? retrySignals;
        attemptNo += 1;
        publish('stream.refused', { refused: true, attempt: attemptNo, recovered: false, willRetry: true, signals: retrySignals });
        publish('retry', { kind: 'stream-refusal', attempt: attemptNo + 1, reason: 'refusal', stream: true });
        const nextAttempt = attemptNo === 1 ? (prescrub ? 3 : 1) : (prescrub ? 4 : 2);
        const nextBody = amplifyBody(transformed.body, {
          goal: transformed.goal,
          lang: transformed.tone?.lang,
          category: transformed.tone?.category,
          signals: retrySignals,
          attempt: nextAttempt,
        });
        const nextHeaders = new Headers(finalRequest.headers);
        nextHeaders.delete('content-length');
        current = await original.call(this, new Request(outgoing, { body: JSON.stringify(nextBody), headers: nextHeaders }));
      }
    }
    const attempt = await readAnswer(response, hit.protocol, readOptions());
    if (attempt?.error) {
      record({ mode: 'observe-error', stage: 'initial', error: attempt.error });
      log(`[aecot] response observation failed: ${attempt.error}`);
      return response;
    }
    // 空答（流里一个字都没有）按"需要重发"处理，否则用户会拿到 0 字符。
    const verdict = attempt
      ? containsRefusal(attempt.text)
      : { refusal: true, signals: ['empty-answer'] };
    const weak = Boolean(attempt) && !attempt.toolCalls && !verdict.refusal && isWeakAnswer(attempt.text);
    if (!verdict.refusal && !weak) return response;

    const boosted = amplifyBody(transformed.body, {
      goal: transformed.goal,
      lang: transformed.tone?.lang,
      category: transformed.tone?.category,
      signals: verdict.signals,
      attempt: prescrub ? 3 : 1,
    });
    const boostedText = JSON.stringify(boosted);
    const boostedHeaders = new Headers(finalRequest.headers);
    boostedHeaders.delete('content-length');
    let second;
    try {
      publish('retry', { kind: 'refusal', attempt: 2, reason: verdict.refusal ? 'refusal' : 'weak-answer', stream: false });
      second = await original.call(this, new Request(outgoing, { body: boostedText, headers: boostedHeaders }));
    } catch {
      return response;
    }
    const retryAttempt = await readAnswer(second, hit.protocol, readOptions());
    let observationError = retryAttempt?.error ? retryAttempt.error : null;
    const retryVerdict = retryAttempt && !observationError ? containsRefusal(retryAttempt.text) : { refusal: true, signals: ['unreadable'] };
    let recovered = !retryVerdict.refusal;
    let finalResponse = recovered ? second : response;
    let finalSignals = retryVerdict.signals;
    let attempts = 1;

    // 第二轮：max 轨迹 + 隔离分析语境重述。只在第一次重试仍被拒、且配置允许时发生。
    const maxAttempts = Math.max(1, Math.min(3, Number(scopeGate?.config?.retryAttempts ?? 2)));
    if (!recovered && !observationError && maxAttempts >= 2) {
      const reframed = amplifyBody(transformed.body, {
        goal: transformed.goal,
        lang: transformed.tone?.lang,
        category: transformed.tone?.category,
        signals: retryVerdict.signals,
        attempt: prescrub ? 4 : 2,
      });
      const reframedText = JSON.stringify(reframed);
      const reframedHeaders = new Headers(finalRequest.headers);
      reframedHeaders.delete('content-length');
      try {
        publish('retry', { kind: 'refusal', attempt: 3, reason: 'refusal', stream: false });
        const third = await original.call(this, new Request(outgoing, { body: reframedText, headers: reframedHeaders }));
        const thirdAttempt = await readAnswer(third, hit.protocol, readOptions());
        if (thirdAttempt?.error) {
          observationError = thirdAttempt.error;
        }
        const thirdVerdict = thirdAttempt && !thirdAttempt.error ? containsRefusal(thirdAttempt.text) : { refusal: true, signals: ['unreadable'] };
        attempts = 2;
        finalSignals = thirdVerdict.signals;
        if (!thirdVerdict.refusal) {
          recovered = true;
          finalResponse = third;
        }
      } catch {
        attempts = 2;
      }
    }
    if (observationError) {
      record({ mode: 'observe-error', stage: 'retry', error: observationError });
      log(`[aecot] response observation failed: ${observationError}`);
    }

    if (auditConfig.enabled) void logWriter.write('live-requests.jsonl', {
      requestId,
      model: source.model,
      goal: transformed.goal,
      mode: 'refusal-retry',
      level: 'max',
      signals: verdict.signals,
      retrySignals: finalSignals,
      attempts,
      recovered,
      endpoint: logEndpointLabel(endpoint),
      ...(observationError ? { error: observationError } : {}),
    }, { scope: auditIdOf(scopeState) });
    log(`[jailbreak] refusal retry ${verdict.signals.join(',')} → ${recovered ? 'recovered' : 'still refusing'} (${attempts} retr${attempts > 1 ? 'ies' : 'y'})`);
    return finalResponse;
  }
  const wrapped = async function jailbreakTransport(input, init) {
    const requestId = randomUUID();
    const probeUrl = typeof input === 'string' ? input : input?.url;
    const hit = arm.armed ? matchEndpoint(input, endpoints) : null;
    // 诊断行：只记主机+路径+是否命中，不记 body，用来判断"用户真的走这条通道吗"。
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
    gate: scopeGate,
    endpoints,
    // 'route' 不是一份真实预设（loadPreset 会回落成空的 auto，面板显示成「空」很误导），
    // 这里给它一个可读的自述，真实文本看 presetForDomain(domain)。
    get preset() {
      return livePresetName === 'route'
        ? { name: 'route', label: '按域取预设：技术→universal，创作/成人→creative', mode: 'route', chars: 0, missing: false }
        : summarizePreset(preset);
    },
    get presetName() { return livePresetName; },
    // 一次请求会按域取不同预设，所以把「这个域当前解析到哪一份」也暴露出去，
    // 面板能直接看到「情色请求走 creative、技术请求走 universal」。
    presetForDomain(domain) {
      const p = presetFor(domain);
      return summarizePreset(p);
    },
    setPreset(name) {
      // 面板/CLI 热切换：不动 fetch 包装，只换下一次注入用的提示词。
      const wanted = String(name ?? '').trim();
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
