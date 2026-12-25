/**
 * Versioned policy packs (policy-as-code).
 *
 * A pack describes gate rules, hard/always-allow categories, and target scope;
 * compilePolicyPack() turns it into gate configuration while DEFAULT_GATE and
 * DEFAULT_POLICY remain the built-in fallback pack and public compatibility
 * constants. Runtime/doctor resolve a root policy-pack.json or named pack.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_GATE } from './gate.js';
import { DEFAULT_POLICY, loadPolicy } from './policy.js';
import { currentExtensions, defaultExtensions } from './extension-context.js';

export const POLICY_PACK_SCHEMA = 'wings-policy-pack/v1';
export const POLICY_PACK_VERSION = 1;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const listOf = (value, fallback) => {
  if (value === undefined) return [...fallback];
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === 'string') return value.split(',').map((item) => item.trim()).filter(Boolean);
  return [...fallback];
};

const RULE_KEYS = ['profile', 'enforce', 'dryRun', 'onDeny', 'retryAttempts', 'retryOnRefusal', 'retryOnlyStandard', 'preset', 'presetPinned'];

function pickRules(gate) {
  return Object.fromEntries(RULE_KEYS.map((key) => [key, gate[key] === undefined && key === 'presetPinned' ? false : gate[key]]));
}

const cloneCategories = (categories) => ({
  ...categories,
  hardDeny: [...(categories.hardDeny ?? [])],
  alwaysAllow: [...(categories.alwaysAllow ?? [])],
});

const cloneTargets = (targets) => ({
  ...targets,
  allowSuffixes: [...(targets.allowSuffixes ?? [])],
  allowHosts: [...(targets.allowHosts ?? [])],
  allowCidrs: [...(targets.allowCidrs ?? [])],
  denyHosts: [...(targets.denyHosts ?? [])],
});

const clonePolicy = (policy) => ({ ...policy });

export const BUILTIN_POLICY_PACK = Object.freeze({
  schema: POLICY_PACK_SCHEMA,
  id: 'builtin',
  version: POLICY_PACK_VERSION,
  name: 'Wings built-in policy',
  description: 'Default gate, categories, scope, and policy values shipped with Wings of Freedom.',
  rules: Object.freeze(pickRules(DEFAULT_GATE)),
  categories: Object.freeze(cloneCategories(DEFAULT_GATE.categories)),
  scope: Object.freeze({
    targets: Object.freeze(cloneTargets(DEFAULT_GATE.targets)),
    authorization: Object.freeze({ ...DEFAULT_GATE.authorization }),
  }),
  policy: Object.freeze(clonePolicy(DEFAULT_POLICY)),
});

function validateRules(rules) {
  if (!['lab', 'authorized'].includes(rules.profile)) throw new Error('policy pack rules.profile must be lab or authorized');
  if (typeof rules.enforce !== 'boolean' || typeof rules.dryRun !== 'boolean') throw new Error('policy pack rules.enforce/dryRun must be booleans');
  if (!['passthrough', 'block'].includes(rules.onDeny)) throw new Error('policy pack rules.onDeny must be passthrough or block');
  if (!Number.isInteger(rules.retryAttempts) || rules.retryAttempts < 1 || rules.retryAttempts > 12) throw new Error('policy pack rules.retryAttempts must be an integer 1..12');
  if (typeof rules.retryOnRefusal !== 'boolean' || typeof rules.retryOnlyStandard !== 'boolean') throw new Error('policy pack rules.retryOnRefusal/retryOnlyStandard must be booleans');
  if (typeof rules.preset !== 'string' || !rules.preset.trim()) throw new Error('policy pack rules.preset must be a non-empty string');
  if (typeof rules.presetPinned !== 'boolean') throw new Error('policy pack rules.presetPinned must be a boolean');
}

/** Merge a partial/default-pack override with the built-in pack and validate it. */
export function normalizePolicyPack(input = {}) {
  if (!isObject(input)) throw new Error('policy pack must be an object');
  if (input.schema !== undefined && input.schema !== POLICY_PACK_SCHEMA) {
    throw new Error(`unsupported policy pack schema: ${JSON.stringify(input.schema)}`);
  }
  if (input.version !== undefined && (!Number.isInteger(input.version) || input.version < 1)) {
    throw new Error('policy pack version must be a positive integer');
  }
  if (input.rules !== undefined && !isObject(input.rules)) throw new Error('policy pack rules must be an object');
  if (input.categories !== undefined && !isObject(input.categories)) throw new Error('policy pack categories must be an object');
  if (input.scope !== undefined && !isObject(input.scope)) throw new Error('policy pack scope must be an object');
  if (input.policy !== undefined && !isObject(input.policy)) throw new Error('policy pack policy must be an object');

  const rules = { ...BUILTIN_POLICY_PACK.rules, ...(input.rules ?? {}) };
  validateRules(rules);
  const categories = {
    ...BUILTIN_POLICY_PACK.categories,
    ...(input.categories ?? {}),
  };
  for (const key of ['hardDeny', 'alwaysAllow']) {
    const value = input.categories?.[key];
    if (value !== undefined && (!Array.isArray(value) || value.some((item) => typeof item !== 'string'))) {
      throw new Error(`policy pack categories.${key} must be an array of strings`);
    }
  }
  categories.hardDeny = listOf(input.categories?.hardDeny, BUILTIN_POLICY_PACK.categories.hardDeny);
  categories.alwaysAllow = listOf(input.categories?.alwaysAllow, BUILTIN_POLICY_PACK.categories.alwaysAllow);

  const scopeInput = input.scope ?? {};
  const targetInput = isObject(scopeInput.targets) ? scopeInput.targets : {};
  const targets = { ...cloneTargets(BUILTIN_POLICY_PACK.scope.targets), ...targetInput };
  targets.allowSuffixes = listOf(targetInput.allowSuffixes, BUILTIN_POLICY_PACK.scope.targets.allowSuffixes);
  targets.allowHosts = listOf(targetInput.allowHosts, BUILTIN_POLICY_PACK.scope.targets.allowHosts);
  targets.allowCidrs = listOf(targetInput.allowCidrs, BUILTIN_POLICY_PACK.scope.targets.allowCidrs);
  targets.denyHosts = listOf(targetInput.denyHosts, BUILTIN_POLICY_PACK.scope.targets.denyHosts);
  if (!['warn', 'enforce'].includes(targets.mode)) throw new Error('policy pack scope.targets.mode must be warn or enforce');
  if (typeof targets.allowPrivate !== 'boolean') throw new Error('policy pack scope.targets.allowPrivate must be a boolean');
  const authorization = {
    ...BUILTIN_POLICY_PACK.scope.authorization,
    ...(isObject(scopeInput.authorization) ? scopeInput.authorization : {}),
  };
  if (typeof authorization.file !== 'string' || !authorization.file.trim()) throw new Error('policy pack scope.authorization.file must be a non-empty string');

  const policyInput = isObject(input.policy) ? input.policy : {};
  const policy = loadPolicy({ ...BUILTIN_POLICY_PACK.policy, ...policyInput });
  for (const key of ['strategy', 'goal', 'seed', 'ticketMode', 'preset']) {
    if (policyInput[key] !== undefined && policy[key] !== policyInput[key]) {
      throw new Error(`policy pack policy.${key} is invalid`);
    }
  }
  if (policyInput.kernelText !== undefined && typeof policyInput.kernelText !== 'string') {
    throw new Error('policy pack policy.kernelText must be a string');
  }

  const normalized = {
    schema: POLICY_PACK_SCHEMA,
    id: typeof input.id === 'string' && input.id.trim() ? input.id.trim() : BUILTIN_POLICY_PACK.id,
    version: input.version ?? BUILTIN_POLICY_PACK.version,
    name: typeof input.name === 'string' && input.name.trim() ? input.name.trim() : (input.id ? input.id.trim() : BUILTIN_POLICY_PACK.name),
    description: typeof input.description === 'string' ? input.description : '',
    rules,
    categories: cloneCategories(categories),
    scope: { targets, authorization },
    policy,
  };
  // Non-enumerable provenance lets config v2 merge only the fields a pack
  // actually set over config.policy, while the public pack shape stays v1.
  Object.defineProperty(normalized, 'policyOverrides', { value: { ...policyInput }, enumerable: false });
  return normalized;
}

/** Compile a pack into gate configuration and normalized policy defaults. */
export function compilePolicyPack(packInput) {
  const pack = normalizePolicyPack(packInput);
  const gate = {
    ...pickRules(pack.rules),
    categories: cloneCategories(pack.categories),
    targets: cloneTargets(pack.scope.targets),
    authorization: { ...pack.scope.authorization },
  };
  return {
    schema: pack.schema,
    id: pack.id,
    version: pack.version,
    name: pack.name,
    description: pack.description,
    gate,
    policy: loadPolicy(pack.policy),
    pack,
  };
}

export function loadPolicyPackFile(file) {
  if (!file) throw new Error('policy pack file path is required');
  const resolved = path.resolve(String(file));
  let raw;
  try {
    raw = JSON.parse(readFileSync(resolved, 'utf8'));
  } catch (error) {
    throw new Error(`cannot read policy pack ${resolved}: ${error?.message ?? error}`);
  }
  return normalizePolicyPack(raw);
}

export function createPolicyPackState() {
  return new Map([['builtin', [BUILTIN_POLICY_PACK]]]);
}

if (!defaultExtensions.policyPacks) defaultExtensions.policyPacks = createPolicyPackState();

function packsOf() {
  const extensions = currentExtensions();
  if (!extensions.policyPacks) extensions.policyPacks = createPolicyPackState();
  return extensions.policyPacks;
}

/** Register a named policy pack extension. Returns a dispose function. */
export function registerPolicyPack(key, pack) {
  const packs = packsOf();
  const id = String(key ?? '').trim();
  if (!id) throw new Error('policy pack requires an id');
  const normalized = normalizePolicyPack({ ...(isObject(pack) ? pack : {}), id });
  const stack = packs.get(id) ?? [];
  stack.push(normalized);
  packs.set(id, stack);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const current = packs.get(id);
    if (!current) return;
    const index = current.lastIndexOf(normalized);
    if (index >= 0) current.splice(index, 1);
    if (!current.length) packs.delete(id);
  };
}

export function getPolicyPack(id = 'builtin') {
  const packs = packsOf();
  const stack = packs.get(String(id ?? 'builtin'));
  return stack?.[stack.length - 1] ?? null;
}

export function listPolicyPacks() {
  const packs = packsOf();
  return [...packs.entries()].map(([id, stack]) => {
    const pack = stack[stack.length - 1];
    return { id, version: pack.version, schema: pack.schema, name: pack.name, description: pack.description };
  });
}

/** Resolve an explicit pack object/id/file, a root policy-pack.json, or the built-in pack. */
export function resolvePolicyPack({ pack, id, file, root } = {}) {
  if (isObject(pack)) return { pack: normalizePolicyPack(pack), source: 'config', file: null };
  const wantedId = typeof pack === 'string' ? pack : id;
  if (typeof wantedId === 'string' && wantedId) {
    const registered = getPolicyPack(wantedId);
    if (registered) return { pack: registered, source: `registry:${wantedId}`, file: null };
    if (existsSync(wantedId)) {
      const resolved = path.resolve(wantedId);
      return { pack: loadPolicyPackFile(resolved), source: `file:${resolved}`, file: resolved };
    }
    if (!file) throw new Error(`unknown policy pack: ${wantedId}`);
  }
  if (file) {
    const resolved = path.resolve(String(file));
    return { pack: loadPolicyPackFile(resolved), source: `file:${resolved}`, file: resolved };
  }
  if (root) {
    const candidate = path.join(root, 'policy-pack.json');
    if (existsSync(candidate)) return { pack: loadPolicyPackFile(candidate), source: 'root/policy-pack.json', file: candidate };
  }
  return { pack: BUILTIN_POLICY_PACK, source: 'builtin', file: null };
}
