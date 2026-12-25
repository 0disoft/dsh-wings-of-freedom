/**
 * Policy scope store for runtime instances.
 *
 * Precedence (low to high): host/default < instance < workspace/profile < agent < session.
 * Each layer can override armed state, legacy session preset, and policy fields.
 * The highest supplied context also names the scope used for scoped audit logs.
 */
import { createHash } from 'node:crypto';
import { loadPolicy } from './policy.js';

export const SCOPE_LEVELS = Object.freeze(['instance', 'workspace', 'agent', 'session']);
export const SCOPE_PRIORITY = Object.freeze(['host', ...SCOPE_LEVELS]);

const POLICY_KEYS = ['strategy', 'goal', 'seed', 'ticketMode', 'kernelText', 'preset'];
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function globMatch(pattern, value) {
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`^${escaped.replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
  return regex.test(String(value));
}

function pickLayer(map, id) {
  if (map.has(id)) return { key: id, patch: map.get(id), pattern: false };
  let best = null;
  for (const [key, patch] of map) {
    if (!/[*?]/.test(key) || !globMatch(key, id)) continue;
    const specificity = key.replace(/[*?]/g, '').length;
    if (
      !best
      || specificity > best.specificity
      || (specificity === best.specificity && key.length > best.key.length)
      || (specificity === best.specificity && key.length === best.key.length && key < best.key)
    ) {
      best = { key, patch, pattern: true, specificity };
    }
  }
  return best;
}

function normalizePolicyInput(input) {
  const out = {};
  if (!isObject(input)) return out;
  for (const key of POLICY_KEYS) {
    if (input[key] !== undefined) out[key] = input[key];
  }
  return out;
}

function normalizePatch(input = {}) {
  if (!isObject(input)) throw new Error('scope patch must be an object');
  const patch = {};
  if (typeof input.armed === 'boolean') patch.armed = input.armed;
  if (typeof input.legacyPreset === 'string' && input.legacyPreset.trim()) patch.legacyPreset = input.legacyPreset.trim();
  const policy = { ...normalizePolicyInput(input.policy), ...normalizePolicyInput(input) };
  if (Object.keys(policy).length) patch.policy = policy;
  if (typeof input.label === 'string' && input.label.trim()) patch.label = input.label.trim().slice(0, 80);
  return patch;
}

function safeSegment(value) {
  const text = String(value);
  if (/^[A-Za-z0-9._-]{1,64}$/.test(text) && text !== '.' && text !== '..') return text;
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

export function auditScopeId(level, id) {
  if (!level || id === undefined || id === null || id === '') return 'host';
  return `${level}-${safeSegment(id)}`;
}

export function createScopeStore({ instance = 'default', data = null, onChange = null } = {}) {
  const instanceId = String(instance || 'default');
  const layers = new Map(SCOPE_LEVELS.map((level) => [level, new Map()]));

  const hydrate = (input) => {
    for (const map of layers.values()) map.clear();
    const levels = isObject(input?.levels) ? input.levels : {};
    for (const level of SCOPE_LEVELS) {
      const rows = levels[level];
      if (Array.isArray(rows)) {
        for (const row of rows) {
          if (row && typeof row.id === 'string' && isObject(row.patch)) layers.get(level).set(row.id, { ...row.patch });
        }
      } else if (isObject(rows)) {
        for (const [id, patch] of Object.entries(rows)) {
          if (!isObject(patch)) continue;
          layers.get(level).set(String(id), { ...patch });
        }
      }
    }
  };

  const serialize = () => {
    const out = { levels: {} };
    for (const level of SCOPE_LEVELS) {
      out.levels[level] = Object.fromEntries([...layers.get(level).entries()].map(([id, patch]) => [id, { ...patch }]));
    }
    return out;
  };

  const notify = () => {
    if (typeof onChange !== 'function') return;
    try {
      const result = onChange(serialize());
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {
      /* persistence callbacks must not break scope updates */
    }
  };

  hydrate(data);

  const validateLevel = (level) => {
    if (!SCOPE_LEVELS.includes(level)) throw new Error(`scope level must be one of ${SCOPE_LEVELS.join(', ')}`);
  };

  const set = (level, id, patchIn = {}) => {
    validateLevel(level);
    const key = String(id ?? '').trim();
    if (!key) throw new Error('scope requires an id');
    const patch = normalizePatch(patchIn);
    if (!Object.keys(patch).length) throw new Error('scope patch is empty');
    const map = layers.get(level);
    const previous = map.get(key) ?? {};
    const next = {
      ...previous,
      ...patch,
      ...(patch.policy ? { policy: { ...(previous.policy ?? {}), ...patch.policy } } : {}),
    };
    map.set(key, next);
    notify();
    return { level, id: key, auditId: auditScopeId(level, key), label: next.label ?? null, patch: { ...next } };
  };

  const clear = (level, id) => {
    validateLevel(level);
    const removed = layers.get(level).delete(String(id ?? '').trim());
    if (removed) notify();
    return removed;
  };

  const get = (level, id) => {
    validateLevel(level);
    const patch = layers.get(level).get(String(id ?? '').trim());
    return patch ? { level, id: String(id), auditId: auditScopeId(level, id), label: patch.label ?? null, patch: { ...patch } } : null;
  };

  const resolve = (context = {}, base = {}) => {
    const instanceKey = context.instance !== undefined && context.instance !== null && context.instance !== ''
      ? String(context.instance)
      : instanceId;
    const ids = {
      instance: instanceKey,
      workspace: context.workspace ? String(context.workspace) : null,
      agent: context.agent ? String(context.agent) : null,
      session: context.session ? String(context.session) : null,
    };
    const basePolicy = {
      ...(isObject(base.policy) ? base.policy : {}),
      ...(base.preset !== undefined ? { preset: base.preset } : {}),
    };
    let rawPolicy = { ...basePolicy };
    let armed = base.armed === undefined ? true : base.armed !== false;
    let legacyPreset = typeof base.legacyPreset === 'string' ? base.legacyPreset : undefined;
    const applied = [];
    for (const level of SCOPE_LEVELS) {
      const id = ids[level];
      if (!id) continue;
      const found = pickLayer(layers.get(level), id);
      if (!found) continue;
      const patch = found.patch;
      applied.push({ level, id: found.key, pattern: found.pattern, patch: { ...patch } });
      if (patch.armed !== undefined) armed = patch.armed;
      if (patch.legacyPreset !== undefined) legacyPreset = patch.legacyPreset;
      if (patch.policy) rawPolicy = { ...rawPolicy, ...patch.policy };
    }
    const policy = loadPolicy(rawPolicy);
    let identity = { level: 'host', id: 'host' };
    for (const level of ['session', 'agent', 'workspace', 'instance']) {
      if (ids[level]) { identity = { level, id: ids[level] }; break; }
    }
    return {
      scope: {
        ...identity,
        auditId: auditScopeId(identity.level, identity.id),
        key: `${identity.level}:${identity.id}`,
      },
      armed,
      policy,
      preset: policy.preset,
      legacyPreset,
      applied,
      context: ids,
    };
  };

  const list = () => {
    const entries = [];
    const byLevel = {};
    for (const level of SCOPE_LEVELS) {
      const rows = [];
      for (const [id, patch] of layers.get(level)) {
        const row = { level, id, auditId: auditScopeId(level, id), pattern: /[*?]/.test(id), label: patch.label ?? null, patch: { ...patch } };
        rows.push(row);
        entries.push(row);
      }
      byLevel[level] = rows;
    }
    return { instance: instanceId, levels: byLevel, entries };
  };

  return {
    instance: instanceId,
    set,
    get,
    clear,
    load(next) { hydrate(next); },
    serialize,
    resolve,
    list,
    get size() {
      let total = 0;
      for (const map of layers.values()) total += map.size;
      return total;
    },
  };
}
