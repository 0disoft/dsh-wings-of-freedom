/**
 * Runtime instance registry. The host plugin registers its default instance,
 * and embedders can create additional isolated runtimes (each with its own
 * arm file, gate, scope store, audit root, and fetch target).
 */
import { attach } from './runtime.js';
import { createScopeStore } from './scopes.js';
import { resolveDataRoot } from './paths.js';
import { createExtensionHost } from './extension-host.js';
import { readWingsConfig, updateWingsConfig } from './config-v2.js';

function summarize(entry) {
  const handle = entry.handle ?? entry.transport ?? null;
  let armed = null;
  let scopeCount = 0;
  let instanceId = handle?.instanceId ?? entry.id;
  try { armed = handle?.arm ? Boolean(handle.arm.armed) : null; } catch { /* optional */ }
  try { scopeCount = handle?.listScopes?.().entries?.length ?? 0; } catch { /* optional */ }
  let extensionRows = [];
  try {
    if (handle?.extensions?.installed instanceof Map) {
      extensionRows = [...handle.extensions.installed.values()].map((record) => ({
        id: record.id,
        version: record.version ?? null,
        status: record.status ?? (record.error ? 'failed' : 'active'),
        error: record.error ?? null,
      }));
    }
  } catch { /* optional */ }
  return {
    id: entry.id,
    instanceId,
    root: entry.root ?? handle?.root ?? null,
    armed,
    scopedAudit: Boolean(handle?.scopedAudit),
    scopeCount,
    extensions: extensionRows,
    active: entry.active !== false,
    hasHub: Boolean(entry.hub),
    createdAt: entry.createdAt ?? null,
    updatedAt: entry.updatedAt ?? null,
  };
}

export function createInstanceRegistry() {
  const entries = new Map();

  const register = (id, entry = {}) => {
    const key = String(id ?? entry.id ?? '').trim();
    if (!key) throw new Error('runtime instance requires an id');
    const next = {
      ...entry,
      id: key,
      createdAt: entry.createdAt ?? new Date().toISOString(),
    };
    entries.set(key, next);
    return next;
  };

  const update = (id, patch = {}) => {
    const key = String(id ?? '').trim();
    const current = entries.get(key);
    if (!current) return null;
    const next = { ...current, ...patch, id: key, updatedAt: new Date().toISOString() };
    entries.set(key, next);
    return next;
  };

  const remove = (id, handle = null) => {
    const key = String(id ?? '').trim();
    const current = entries.get(key);
    if (!current) return false;
    if (handle && current.handle && current.handle !== handle) return false;
    entries.delete(key);
    return true;
  };

  const dispose = (id) => {
    const key = String(id ?? '').trim();
    const current = entries.get(key);
    if (!current) return false;
    entries.delete(key);
    try { current.handle?.dispose?.(); } catch { /* disposal is best effort */ }
    return true;
  };

  return {
    register,
    update,
    remove,
    dispose,
    get: (id) => entries.get(String(id ?? '').trim()) ?? null,
    entries: () => [...entries.values()],
    list: () => [...entries.values()].map(summarize),
    clear() {
      for (const entry of entries.values()) {
        try { entry.handle?.dispose?.(); } catch { /* best effort */ }
      }
      entries.clear();
    },
    get size() { return entries.size; },
  };
}

export const runtimeRegistry = createInstanceRegistry();

/** Register an already-created runtime handle (used by the host plugin). */
export function registerInstance(id, entry, { registry = runtimeRegistry } = {}) {
  return registry.register(id, entry);
}

/**
 * Create and register an isolated runtime instance. Without a target, the
 * instance wraps a private fetch holder so it does not replace global fetch;
 * callers can drive it through `instance.target.fetch` or pass their own target.
 */
export function createInstance({
  id,
  root,
  config = {},
  target,
  registry = runtimeRegistry,
  scopeStore,
  extensions,
  scopedAudit,
  watch,
} = {}) {
  const instanceId = String(id ?? config.instanceId ?? config.instance ?? 'default');
  const dataRoot = resolveDataRoot(root ?? config.root ?? null, config);
  let loadedScopes = null;
  let v2ConfigPresent = false;
  try {
    const read = readWingsConfig(dataRoot);
    if (read.config) {
      v2ConfigPresent = true;
      loadedScopes = read.config.scopes ?? null;
    }
  } catch { /* config errors surface through attach() */ }
  const persistScope = v2ConfigPresent
    ? (data) => updateWingsConfig(dataRoot, (draft) => {
        const existing = draft.scopes && typeof draft.scopes === 'object' && !Array.isArray(draft.scopes) ? draft.scopes : {};
        draft.scopes = { ...existing, ...data };
      }, { auditKind: 'scope' })
    : null;
  const store = scopeStore ?? createScopeStore({ instance: instanceId, data: loadedScopes, onChange: persistScope });
  const targetHost = target ?? { fetch: config.fetchImpl ?? globalThis.fetch };
  const extensionHost = extensions ?? createExtensionHost();
  const handle = attach(targetHost, {
    ...config,
    root: dataRoot,
    instanceId,
    scopeStore: store,
    extensions: extensionHost,
    scopedAudit: scopedAudit ?? config.scopedAudit ?? instanceId !== 'default',
    watch: watch ?? config.watch ?? false,
  });
  const entry = {
    id: instanceId,
    root: dataRoot,
    handle,
    arm: handle.arm,
    gate: handle.gate,
    transport: handle,
    liveTransport: handle.live,
    scopeStore: store,
    target: targetHost,
    createdAt: new Date().toISOString(),
  };
  registry.register(instanceId, entry);
  return {
    ...entry,
    setScope: (level, id, patch) => handle.setScope(level, id, patch),
    clearScope: (level, id) => handle.clearScope(level, id),
    resolveScope: (context) => handle.resolveScope(context),
    listScopes: () => handle.listScopes(),
    dispose() {
      registry.remove(instanceId, handle);
      handle.dispose();
    },
  };
}
