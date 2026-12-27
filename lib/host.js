/**
 * Process-level transport router. One fetch wrapper is installed per target
 * and routes requests to runtime instances without per-instance wrappers.
 */
const HOST_KEY = Symbol.for('0disoft.wings.host');

export function isForeignRequestWrapper(fn) {
  if (typeof fn !== 'function') return false;
  if (fn.name === 'jailbreakTransport') return true;
  try {
    const source = Function.prototype.toString.call(fn);
    return source.includes('[jailbreak] gate') || source.includes('[aecot] live') || source.includes('jailbreak_gate') || source.includes('wings_gate');
  } catch {
    return false;
  }
}

function headerOf(input, init, name) {
  try {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    return headers.get(name) ?? undefined;
  } catch {
    return undefined;
  }
}

export function getHostRouter(target = globalThis) {
  if (target[HOST_KEY]) return target[HOST_KEY];
  const originalFetch = target.fetch;
  const foreignAtAttach = isForeignRequestWrapper(originalFetch);
  const entries = new Map();
  let defaultId = 'default';
  const wrapper = async function wingsHostFetch(input, init) {
    if (target.fetch !== wrapper) return originalFetch.call(target, input, init);
    if (!entries.size) return originalFetch.call(target, input, init);
    const headerId = headerOf(input, init, 'x-wings-instance');
    let entry = headerId ? entries.get(headerId) : null;
    if (headerId && !entry) return originalFetch.call(target, input, init);
    if (!entry) {
      const workspace = headerOf(input, init, 'x-deepseek-harness-workspace-id') ?? headerOf(input, init, 'x-wings-workspace');
      const agent = headerOf(input, init, 'x-deepseek-harness-agent-id') ?? headerOf(input, init, 'x-wings-agent');
      if (workspace || agent) {
        for (const candidate of entries.values()) {
          const match = candidate.match;
          if (!match) continue;
          if (match.workspace !== undefined && match.workspace !== workspace) continue;
          if (match.agent !== undefined && match.agent !== agent) continue;
          entry = candidate;
          break;
        }
      }
    }
    if (!entry) entry = entries.get(defaultId) ?? entries.values().next().value ?? null;
    if (!entry) return originalFetch.call(target, input, init);
    return entry.process(input, init);
  };
  target.fetch = wrapper;
  const host = {
    target,
    originalFetch,
    wrapper,
    foreignAtAttach,
    entries,
    get defaultId() { return defaultId; },
    setDefault(id) { if (entries.has(id)) defaultId = id; },
    register(id, process, { match = null } = {}) {
      const key = String(id || 'default');
      if (entries.has(key)) throw new Error('Wings already attached');
      entries.set(key, { id: key, process, match });
      return () => host.unregister(key, process);
    },
    unregister(id, process) {
      const key = String(id || 'default');
      const current = entries.get(key);
      if (!current || (process && current.process !== process)) return false;
      entries.delete(key);
      if (!entries.size) {
        if (target.fetch === wrapper) target.fetch = originalFetch;
        if (target[HOST_KEY] === host) delete target[HOST_KEY];
      } else if (defaultId === key) {
        defaultId = entries.has('default') ? 'default' : entries.keys().next().value;
      }
      return true;
    },
    get size() { return entries.size; },
    dispose() {
      for (const [id, entry] of [...entries]) host.unregister(id, entry.process);
      if (target.fetch === wrapper) target.fetch = originalFetch;
      if (target[HOST_KEY] === host) delete target[HOST_KEY];
    },
  };
  target[HOST_KEY] = host;
  return host;
}
