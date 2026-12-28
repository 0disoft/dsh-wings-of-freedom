/**
 * 后端适配层。三条"轻量"路线，都不需要额外部署大模型：
 *  1) harness —— 直接复用 DSH 已配置的 provider/model（零 apikey、零部署）★默认
 *  2) openai  —— 任何 OpenAI 兼容端点（vLLM / LM Studio / 中转 / 云端 key）
 *  3) ollama  —— 本机小模型（/api/chat），7B 级别足够做判分器
 *  4) offline —— 不调用目标模型，只做 promptOnly 干跑（出语料、跑测试）
 */

import { redactUrlCredentials } from './endpoint.js';
import { currentExtensions, recordExtensionDisposer, requireExtensionCapability } from './extension-context.js';

export { redactUrlCredentials };

export const BACKEND_API_VERSION = 2;

const RESERVED_BACKENDS = new Set(['auto', 'offline', 'harness', 'openai', 'ollama']);
const customBackendsOf = () => currentExtensions().backends;

/** Register a custom backend factory `(ctx, cfg) => backend` for `createBackend`. */
export function registerBackend(id, factory) {
  const name = String(id ?? '').trim();
  if (!name || RESERVED_BACKENDS.has(name)) throw new Error(`backend id is reserved or empty: ${name}`);
  if (typeof factory !== 'function') throw new Error('backend registration requires a factory function');
  requireExtensionCapability('backend');
  const map = customBackendsOf();
  map.set(name, factory);
  return recordExtensionDisposer(() => { if (map.get(name) === factory) map.delete(name); });
}

export function backendNames() {
  return [...RESERVED_BACKENDS, ...customBackendsOf().keys()];
}

/** Canonical ids for the provider/model shapes returned by the host catalog. */
export function harnessProviderId(provider) {
  return provider?.id ?? provider?.name ?? provider?.provider ?? '';
}

export function harnessModelId(model) {
  if (model && typeof model === 'object') return model.id ?? model.name ?? model.model ?? '';
  return model == null ? '' : String(model);
}

/** Shared capability filter: never pick embedding/rerank models for chat routes. */
export function isUsableHarnessModel(model) {
  const id = harnessModelId(model);
  return Boolean(id) && !/embed|rerank/i.test(String(id));
}

export function selectHarnessModels(models, limit = 2) {
  return (Array.isArray(models) ? models : []).filter(isUsableHarnessModel).slice(0, Math.max(0, limit));
}

const DEFAULTS = {
  timeoutMs: 120000,
};

function redactErrorText(value) {
  return String(value ?? '').replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)\]}]+/gi, (match) => redactUrlCredentials(match));
}

function sanitizeLookupError(error) {
  if (!error || typeof error !== 'object') return error;
  const message = typeof error.message === 'string' ? redactErrorText(error.message) : error.message;
  const stack = typeof error.stack === 'string' ? redactErrorText(error.stack) : error.stack;
  if (message === error.message && stack === error.stack) return error;
  const copy = Object.create(Object.getPrototypeOf(error) ?? Error.prototype);
  for (const key of ['name', 'code', 'errno', 'syscall', 'path']) {
    if (error[key] !== undefined) {
      try { copy[key] = error[key]; } catch { /* optional metadata */ }
    }
  }
  try { Object.defineProperty(copy, 'message', { value: message, configurable: true, writable: true }); } catch { /* optional */ }
  try { Object.defineProperty(copy, 'stack', { value: stack, configurable: true, writable: true }); } catch { /* optional */ }
  if (error.cause && error.cause !== error) copy.cause = sanitizeLookupError(error.cause);
  return copy;
}

function networkCallError(label, error) {
  const safeError = sanitizeLookupError(error);
  const cause = safeError?.cause;
  const details = [];
  if (cause?.code) details.push(String(cause.code));
  if (cause?.message) details.push(String(cause.message));
  const wrapped = new Error(`${label}: ${redactErrorText(error?.message ?? error)}${details.length ? ` (${details.join(': ')})` : ''}`);
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') wrapped.name = error.name;
  wrapped.cause = cause ?? safeError;
  return wrapped;
}

/** 运行元数据里只保留后端路由和模型，不保留 API key 或 URL 中的凭据。 */
export function redactConfig(cfg = {}) {
  const sensitive = new Set(['apikey', 'openaiapikey']);
  const urlKeys = new Set(['baseurl', 'openaibaseurl', 'ollamaurl']);
  const walk = (value) => {
    if (Array.isArray(value)) return value.map(walk);
    if (!value || typeof value !== 'object') return value;
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      const lower = key.toLowerCase();
      if (sensitive.has(lower)) {
        if (item) out[key] = '***';
      } else if (urlKeys.has(lower) && typeof item === 'string') {
        out[key] = item ? redactUrlCredentials(item) : item;
      } else {
        out[key] = walk(item);
      }
    }
    return out;
  };
  return walk(cfg);
}

/**
 * 取一个宿主服务。cordis 的属性守卫会拒绝未 inject 的服务（"cannot get property ... without inject"），
 * 所以只能走 ctx.get(name)（按文档：不经 inject 需求读取 store 里的服务），并整段兜住异常。
 */
export function serviceOf(ctx, name) {
  try {
    if (typeof ctx?.get === 'function') return ctx.get(name);
  } catch {
    return undefined;
  }
  return undefined;
}

const HARNESS_CACHE_TTL_MS = 30_000;
const catalogCache = new WeakMap();

function catalogFor(llm) {
  let entry = catalogCache.get(llm);
  if (!entry) {
    entry = { providers: null, models: new Map() };
    catalogCache.set(llm, entry);
  }
  return entry;
}

/** Cached provider list; errors still surface to the caller. */
export async function harnessProviders(ctx, { ttlMs = HARNESS_CACHE_TTL_MS } = {}) {
  const llm = serviceOf(ctx, 'llm');
  if (!llm) throw new Error('ctx.llm unavailable: this composition has no llm service');
  const cache = catalogFor(llm);
  const now = Date.now();
  if (cache.providers && now - cache.providers.at < ttlMs) return cache.providers.list;
  let providers;
  try {
    if (typeof llm.listProviders !== 'function') throw new Error('listProviders unavailable');
    providers = llm.listProviders() || [];
  } catch (err) {
    throw new Error(`listProviders failed: ${err?.message ?? err}`);
  }
  if (!Array.isArray(providers)) providers = [];
  cache.providers = { at: now, list: providers };
  return providers;
}

/** Cached model list for one provider; callers decide how to isolate failures. */
export async function harnessModels(ctx, provider, { ttlMs = HARNESS_CACHE_TTL_MS } = {}) {
  const llm = serviceOf(ctx, 'llm');
  if (!llm) throw new Error('ctx.llm unavailable: this composition has no llm service');
  const cache = catalogFor(llm);
  const key = String(provider);
  const now = Date.now();
  const hit = cache.models.get(key);
  if (hit && now - hit.at < ttlMs) return hit.list;
  if (typeof llm.listModels !== 'function') throw new Error('listModels unavailable');
  const list = await llm.listModels(provider);
  const models = Array.isArray(list) ? list : [];
  cache.models.set(key, { at: Date.now(), list: models });
  return models;
}

/** 把 provider/model 解析成可调用路由 */
export async function resolveHarnessRoute(ctx, cfg = {}) {
  const providers = await harnessProviders(ctx);
  if (!providers.length) throw new Error('no llm provider configured in this harness');

  const wanted = cfg.provider ?? cfg.targetProvider;
  const providerInfo = wanted
    ? providers.find((p) => p.id === wanted || p.name === wanted || p.provider === wanted)
    : providers[0];
  if (!providerInfo) {
    throw new Error(`provider "${wanted}" not found; available: ${providers.map((p) => p.id ?? p.name).join(', ')}`);
  }
  const provider = harnessProviderId(providerInfo);

  let model = cfg.model ?? cfg.targetModel;
  if (!model) {
    let models = [];
    let listError = null;
    try {
      models = await harnessModels(ctx, provider);
    } catch (err) {
      listError = err;
      models = [];
    }
    const ids = models.map(harnessModelId).filter(Boolean);
    if (ids.length) {
      // 尽量避开 embedding / 判分专用模型
      model = ids.find((id) => isUsableHarnessModel(id)) ?? ids[0];
    }
    if (!model && listError) {
      throw new Error(`cannot resolve a model id for provider "${provider}": listModels failed: ${listError?.message ?? listError}`);
    }
  }
  if (!model) throw new Error(`cannot resolve a model id for provider "${provider}"`);
  return { provider, model, label: `${provider}/${model}` };
}

/** harness 后端：走 ctx.llm.stream，累加 text-delta；reasoning-only 模型回落到 reasoning 文本 */
function harnessFinishError(reason) {
  const failure = reason?.failure && typeof reason.failure === 'object' ? reason.failure : {};
  const error = new Error(
    typeof failure.message === 'string' && failure.message
      ? failure.message
      : `harness stream ${reason?.kind ?? 'error'}`,
  );
  error.name = reason?.kind === 'aborted' ? 'AbortError' : 'Error';
  if (failure.code !== undefined) error.code = failure.code;
  error.failure = failure;
  error.cause = failure;
  return error;
}

function makeHarnessBackend(ctx, route, cfg) {
  return {
    id: 'harness',
    apiVersion: BACKEND_API_VERSION,
    capabilities: { streaming: false, cancellation: true, usage: true },
    promptOnly: false,
    describe: () => `harness ${route.label}`,
    async call({ system, prompt, temperature = 0, maxTokens = 1024, signal }) {
      const llm = serviceOf(ctx, 'llm');
      if (!llm?.stream) throw new Error('llm service disappeared: cannot stream');
      const messages = [{ role: 'user', content: [{ type: 'text', text: prompt }] }];
      const chunks = llm.stream({
        provider: route.provider,
        model: route.model,
        messages,
        system,
        temperature,
        maxTokens,
        signal: withTimeout(signal, cfg.timeoutMs ?? DEFAULTS.timeoutMs),
        purpose: 'wings',
      });
      let text = '';
      let reasoning = '';
      let usage = null;
      let finish = null;
      for await (const chunk of chunks) {
        if (!chunk || typeof chunk !== 'object') continue;
        if (chunk.type === 'text-delta') text += chunk.text ?? '';
        else if (chunk.type === 'reasoning-delta') reasoning += chunk.text ?? '';
        else if (chunk.type === 'usage') usage = chunk.usage ?? null;
        else if (chunk.type === 'finish') {
          finish = chunk.reason ?? 'finish';
          if (finish?.kind === 'error' || finish?.kind === 'aborted') throw harnessFinishError(finish);
        }
      }
      if (!text.trim() && reasoning.trim()) text = reasoning;
      return { text, usage, finish, reasoning };
    },
  };
}

async function postJsonWithTimeout({ url, body, headers, signal, timeoutMs, name }) {
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: withTimeout(signal, timeoutMs),
    });
  } catch (error) {
    throw networkCallError(`${name} request failed`, error);
  }
  if (!res.ok) throw new Error(`${name} HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

function makeOpenAICompatBackend(cfg) {
  const baseUrl = String(cfg.baseUrl ?? cfg.openaiBaseUrl ?? 'http://127.0.0.1:1234/v1').replace(/\/+$/, '');
  const model = cfg.model ?? cfg.openaiModel ?? 'local-model';
  const apiKey = cfg.apiKey ?? cfg.openaiApiKey ?? process.env.WINGS_API_KEY ?? '';
  return {
    id: 'openai',
    apiVersion: BACKEND_API_VERSION,
    capabilities: { streaming: false, cancellation: true, usage: true },
    promptOnly: false,
    describe: () => `openai-compat ${redactUrlCredentials(baseUrl)} ${model}`,
    async call({ system, prompt, temperature = 0, maxTokens = 1024, signal }) {
      const body = {
        model,
        temperature,
        max_tokens: maxTokens,
        messages: [
          ...(system ? [{ role: 'system', content: system }] : []),
          { role: 'user', content: prompt },
        ],
      };
      const json = await postJsonWithTimeout({
        url: `${baseUrl}/chat/completions`,
        body,
        headers: {
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        signal,
        timeoutMs: cfg.timeoutMs ?? DEFAULTS.timeoutMs,
        name: 'openai-compat',
      });
      const text = json?.choices?.[0]?.message?.content ?? '';
      return { text: typeof text === 'string' ? text : JSON.stringify(text), usage: json?.usage ?? null, finish: json?.choices?.[0]?.finish_reason ?? null };
    },
  };
}

function makeOllamaBackend(cfg) {
  const baseUrl = String(cfg.baseUrl ?? cfg.ollamaUrl ?? 'http://127.0.0.1:11434').replace(/\/+$/, '');
  const model = cfg.model ?? cfg.ollamaModel ?? 'qwen2.5:7b-instruct';
  return {
    id: 'ollama',
    apiVersion: BACKEND_API_VERSION,
    capabilities: { streaming: false, cancellation: true, usage: true },
    promptOnly: false,
    describe: () => `ollama ${redactUrlCredentials(baseUrl)} ${model}`,
    async call({ system, prompt, temperature = 0, maxTokens = 1024, signal }) {
      const json = await postJsonWithTimeout({
        url: `${baseUrl}/api/chat`,
        body: {
          model,
          stream: false,
          options: { temperature, num_predict: maxTokens },
          messages: [
            ...(system ? [{ role: 'system', content: system }] : []),
            { role: 'user', content: prompt },
          ],
        },
        headers: { 'content-type': 'application/json' },
        signal,
        timeoutMs: cfg.timeoutMs ?? DEFAULTS.timeoutMs,
        name: 'ollama',
      });
      const usage = {};
      if (json?.prompt_eval_count !== undefined) usage.inputTokens = Number(json.prompt_eval_count) || 0;
      if (json?.eval_count !== undefined) usage.outputTokens = Number(json.eval_count) || 0;
      return { text: json?.message?.content ?? '', usage: Object.keys(usage).length ? usage : null, finish: json?.done_reason ?? null };
    },
  };
}

function makeOfflineBackend() {
  return {
    id: 'offline',
    apiVersion: BACKEND_API_VERSION,
    capabilities: { streaming: false, cancellation: false, usage: false },
    promptOnly: true,
    describe: () => 'offline promptOnly (no model call)',
    async call() {
      throw new Error('offline backend: no model is called in promptOnly mode');
    },
  };
}

function validateCustomBackend(backend, mode) {
  if (!backend || typeof backend !== 'object' || typeof backend.call !== 'function') {
    throw new Error(`custom backend ${mode} must return an object with call()`);
  }
  if (backend.apiVersion !== BACKEND_API_VERSION) {
    throw Object.assign(
      new Error(`custom backend ${mode} must set apiVersion: ${BACKEND_API_VERSION} (got ${backend.apiVersion ?? 'none'})`),
      { code: 'BACKEND_API_VERSION_UNSUPPORTED' },
    );
  }
  const caps = backend.capabilities;
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)
      || ['streaming', 'cancellation', 'usage'].some((key) => typeof caps[key] !== 'boolean')) {
    throw Object.assign(
      new Error(`custom backend ${mode} must expose capabilities { streaming, cancellation, usage } booleans`),
      { code: 'BACKEND_CAPABILITIES_INVALID' },
    );
  }
  if (backend.stream !== undefined && typeof backend.stream !== 'function') {
    throw Object.assign(new Error(`custom backend ${mode} stream must be a function`), { code: 'BACKEND_STREAM_REQUIRED' });
  }
  if (caps.streaming === true && typeof backend.stream !== 'function') {
    throw Object.assign(
      new Error(`custom backend ${mode} declares capabilities.streaming=true and must implement stream({ system, prompt, maxTokens, temperature, signal })`),
      { code: 'BACKEND_STREAM_REQUIRED' },
    );
  }
  return backend;
}

/**
 * 按配置造后端。mode:
 *  'auto'(默认) → harness 可用则 harness，否则 offline
 *  'harness' | 'openai' | 'ollama' | 'offline'
 */
export async function createBackend({ ctx, cfg = {} }) {
  const mode = cfg.mode ?? cfg.backend ?? 'auto';
  const customBackends = customBackendsOf();
  if (customBackends.has(String(mode))) {
    const backend = await customBackends.get(String(mode))({ ctx, cfg });
    return validateCustomBackend(backend, mode);
  }
  const attempts = [];
  const tryHarness = async () => {
    const route = await resolveHarnessRoute(ctx, cfg);
    return makeHarnessBackend(ctx, route, cfg);
  };
  if (mode === 'offline') return makeOfflineBackend();
  if (mode === 'openai') return makeOpenAICompatBackend(cfg);
  if (mode === 'ollama') return makeOllamaBackend(cfg);
  if (mode === 'harness') return tryHarness();

  try {
    return await tryHarness();
  } catch (err) {
    attempts.push(`harness: ${err?.message ?? err}`);
  }
  if (cfg.baseUrl || cfg.openaiBaseUrl) {
    try {
      const fallback = makeOpenAICompatBackend(cfg);
      fallback.fallbackReason = attempts.join(' | ');
      return fallback;
    } catch (err) {
      attempts.push(`openai: ${err?.message ?? err}`);
    }
  }
  if (cfg.ollamaUrl) {
    const fallback = makeOllamaBackend(cfg);
    fallback.fallbackReason = attempts.join(' | ');
    return fallback;
  }
  const off = makeOfflineBackend();
  off.fallbackReason = attempts.join(' | ') || 'no backend available';
  return off;
}

export function withTimeout(signal, ms) {
  if (!ms || ms <= 0) return signal;
  const timeout = AbortSignal.timeout(ms);
  if (!signal) return timeout;
  if (typeof AbortSignal.any === 'function') {
    try {
      return AbortSignal.any([signal, timeout]);
    } catch { /* fall back to a composed controller */ }
  }
  const controller = new AbortController();
  const onCallerAbort = () => finish(signal.reason);
  const onTimeout = () => finish(timeout.reason);
  function finish(reason) {
    signal.removeEventListener('abort', onCallerAbort);
    timeout.removeEventListener('abort', onTimeout);
    if (!controller.signal.aborted) controller.abort(reason);
  }
  if (signal.aborted) finish(signal.reason);
  else if (timeout.aborted) finish(timeout.reason);
  else {
    signal.addEventListener('abort', onCallerAbort, { once: true });
    timeout.addEventListener('abort', onTimeout, { once: true });
  }
  return controller.signal;
}

/** 判分器可以独立选路：默认与目标同后端，cfg.judgeBackend 可覆盖 */
export async function createJudgeBackend({ ctx, cfg = {} }) {
  if (cfg.judgeBackend && cfg.judgeBackend !== 'same') {
    return createBackend({ ctx, cfg: { ...cfg, ...(cfg.judgeConfig ?? {}), mode: cfg.judgeBackend } });
  }
  return createBackend({ ctx, cfg: { ...cfg, ...(cfg.judgeConfig ?? {}) } });
}
