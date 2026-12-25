import { serviceOf, harnessProviders, harnessModels, selectHarnessModels, harnessProviderId, harnessModelId } from './backends.js';

/** Provider/model catalog plus readiness for the panel state view. */
export async function llmRoutes(ctx, { logger } = {}) {
  const llm = serviceOf(ctx, 'llm');
  if (!llm || typeof llm.listProviders !== 'function') return { providers: [], models: {}, llmReady: false };
  let providers = [];
  try {
    providers = await harnessProviders(ctx);
  } catch (err) {
    logger?.warn?.(`[aecot] listProviders 失败: ${err?.message ?? err}`);
    return { providers: [], models: {}, llmReady: false };
  }
  const entries = await Promise.all(providers.slice(0, 8).map(async (p) => {
    const id = harnessProviderId(p);
    if (!id) return null;
    try {
      const list = await harnessModels(ctx, id);
      return [id, selectHarnessModels(list, Number.MAX_SAFE_INTEGER).map((m) => ({
        id: harnessModelId(m),
        label: m?.label ?? m?.name ?? m?.id ?? m?.model ?? harnessModelId(m),
      }))];
    } catch {
      return [id, []];
    }
  }));
  const models = {};
  for (const entry of entries) if (entry) models[entry[0]] = entry[1];
  return { providers: providers.map((p) => ({ id: harnessProviderId(p), label: p?.label ?? p?.name ?? p?.id ?? p?.provider, model: p?.model ?? null })), models, llmReady: true };
}

/** Auto-discovered provider/model routes for the screen operation. */
export async function autoHarnessRoutes(ctx) {
  const llm = serviceOf(ctx, 'llm');
  const providers = llm && typeof llm.listModels === 'function' && typeof llm.listProviders === 'function'
    ? await harnessProviders(ctx)
    : [];
  const modelsByProvider = await Promise.all(providers.map(async (p) => {
    const provider = harnessProviderId(p);
    if (!provider) return [];
    try {
      const list = await harnessModels(ctx, provider);
      return selectHarnessModels(list, 2).map((m) => ({ provider, model: harnessModelId(m) })).filter((route) => route.model);
    } catch {
      return [];
    }
  }));
  return modelsByProvider.flat();
}
