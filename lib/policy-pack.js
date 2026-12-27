/**
 * Versioned policy packs (policy-as-code).
 *
 * A pack describes gate rules, hard/always-allow categories, and target scope;
 * compilePolicyPack() turns it into gate configuration while DEFAULT_GATE and
 * DEFAULT_POLICY remain the built-in fallback pack and public compatibility
 * constants. Runtime/doctor resolve a root policy-pack.json or named pack.
 */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { DEFAULT_GATE } from './gate.js';
import { DEFAULT_POLICY, loadPolicy } from './policy.js';
import { currentExtensions, defaultExtensions, recordExtensionDisposer, requireExtensionCapability } from './extension-context.js';
import { normalizeLimits } from './limits.js';
import { storeCurrentDir } from './store-v2.js';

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
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const canonical = (value) => {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value ?? null);
};
export function policyPackDigest(pack) {
  return sha256(canonical({
    schema: pack.schema,
    id: pack.id,
    version: pack.version,
    rules: pack.rules,
    categories: pack.categories,
    scope: pack.scope,
    policy: pack.policy,
    ...(pack.limits ? { limits: pack.limits } : {}),
  }));
}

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

const MERGE_FIELDS = ['rules', 'categories', 'scope', 'policy', 'limits'];

function isMetaOnlyRef(ref) {
  return isObject(ref) && typeof ref.id === 'string' && Object.keys(ref).every((key) => key === 'id' || key === 'version');
}

function mergePackFields(target, patch) {
  if (!isObject(patch)) return target;
  if (isObject(patch.rules)) target.rules = { ...target.rules, ...patch.rules };
  if (isObject(patch.categories)) target.categories = { ...target.categories, ...patch.categories };
  if (isObject(patch.scope)) {
    target.scope = {
      ...target.scope,
      ...patch.scope,
      targets: isObject(patch.scope.targets)
        ? { ...(target.scope?.targets ?? {}), ...patch.scope.targets }
        : target.scope?.targets,
      authorization: isObject(patch.scope.authorization)
        ? { ...(target.scope?.authorization ?? {}), ...patch.scope.authorization }
        : target.scope?.authorization,
    };
  }
  if (isObject(patch.policy)) target.policy = { ...target.policy, ...patch.policy };
  if (isObject(patch.limits)) target.limits = { ...(target.limits ?? {}), ...patch.limits };
  return target;
}

function resolvePackBoundaryFile(resolved, context, { requireExistingFile = false } = {}) {
  const boundary = context.boundaryRoot;
  if (!boundary) return resolved;
  const root = path.resolve(String(boundary));
  const canonicalRoot = (() => { try { return realpathSync(root); } catch { return root; } })();
  const canonicalFile = (() => { try { return realpathSync(resolved); } catch { return path.resolve(resolved); } })();
  const relative = path.relative(canonicalRoot, canonicalFile);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`policy pack extension escapes pack root: ${resolved}`);
  }
  const rel = relative.split(path.sep).join('/');
  const allowedFiles = context.allowedFiles;
  const listed = allowedFiles && typeof allowedFiles.has === 'function'
    ? allowedFiles.has(rel)
    : allowedFiles && Object.prototype.hasOwnProperty.call(allowedFiles, rel);
  if (!listed) throw new Error(`policy pack extension is not listed in pack files: ${rel}`);
  if (requireExistingFile) {
    let stat = null;
    try { stat = statSync(canonicalFile); } catch { stat = null; }
    if (!stat || !stat.isFile()) throw new Error(`policy pack file not found: ${resolved}`);
  }
  return canonicalFile;
}

function resolveExtendRef(ref, context) {
  const baseDir = context.baseDir ?? context.root ?? process.cwd();
  const stack = context.stack ?? [];
  const nestedContext = (resolved) => ({
    baseDir: path.dirname(resolved),
    root: context.root,
    stack: [...stack, resolved],
    boundaryRoot: context.boundaryRoot,
    allowedFiles: context.allowedFiles,
  });
  const fileRef = isObject(ref) && (typeof ref.file === 'string' || typeof ref.path === 'string')
    ? (ref.file ?? ref.path)
    : null;
  if (fileRef) {
    const resolved = resolvePackBoundaryFile(path.isAbsolute(fileRef) ? fileRef : path.resolve(baseDir, fileRef), context);
    if (stack.includes(resolved)) throw new Error(`policy pack extends cycle: ${[...stack, resolved].join(' -> ')}`);
    let raw;
    try {
      raw = JSON.parse(readFileSync(resolved, 'utf8'));
    } catch (error) {
      throw new Error(`cannot read policy pack extension ${resolved}: ${error?.message ?? error}`);
    }
    const pack = normalizePolicyPack(raw, nestedContext(resolved));
    return { pack, key: resolved };
  }
  if (typeof ref === 'string' || isMetaOnlyRef(ref)) {
    const wanted = typeof ref === 'string' ? ref : ref.id;
    if (stack.includes(wanted)) throw new Error(`policy pack extends cycle: ${[...stack, wanted].join(' -> ')}`);
    const registered = getPolicyPack(wanted);
    if (registered) return { pack: registered, key: wanted };
    if (typeof ref === 'string') {
      let resolved = path.isAbsolute(ref) ? ref : path.resolve(baseDir, ref);
      if (context.boundaryRoot) {
        if (!existsSync(resolved)) throw new Error(`unknown policy pack extension: ${wanted}`);
        resolved = resolvePackBoundaryFile(resolved, context);
      }
      if (existsSync(resolved)) {
        if (stack.includes(resolved)) throw new Error(`policy pack extends cycle: ${[...stack, resolved].join(' -> ')}`);
        const raw = JSON.parse(readFileSync(resolved, 'utf8'));
        const pack = normalizePolicyPack(raw, nestedContext(resolved));
        return { pack, key: resolved };
      }
    }
    throw new Error(`unknown policy pack extension: ${wanted}`);
  }
  if (isObject(ref)) {
    const inlineKey = typeof ref.id === 'string' ? `inline:${ref.id}` : null;
    if (inlineKey && stack.includes(inlineKey)) throw new Error(`policy pack extends cycle: ${[...stack, inlineKey].join(' -> ')}`);
    const pack = normalizePolicyPack(ref, {
      baseDir,
      root: context.root,
      stack: inlineKey ? [...stack, inlineKey] : stack,
      boundaryRoot: context.boundaryRoot,
      allowedFiles: context.allowedFiles,
    });
    return { pack, key: inlineKey ?? '<inline>' };
  }
  throw new Error('policy pack extends entries must be strings or objects');
}

/** Merge optional extends/overrides with the built-in pack and validate it. */
export function normalizePolicyPack(input = {}, context = {}) {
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
  if (input.limits !== undefined && !isObject(input.limits)) throw new Error('policy pack limits must be an object');
  if (isObject(input.limits)) normalizeLimits(input.limits, { fillDefaults: false });
  if (input.extends !== undefined && !Array.isArray(input.extends)) throw new Error('policy pack extends must be an array');
  if (input.overrides !== undefined && !isObject(input.overrides)) throw new Error('policy pack overrides must be an object');
  if (isObject(input.overrides)) {
    if (Object.hasOwn(input.overrides, 'extends')) throw new Error('policy pack overrides must not contain extends');
    for (const key of Object.keys(input.overrides)) {
      if (!MERGE_FIELDS.includes(key)) throw new Error(`policy pack overrides.${key} is not supported`);
      if (!isObject(input.overrides[key])) throw new Error(`policy pack overrides.${key} must be an object`);
    }
  }

  const ownId = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : null;
  const stack = [...(context.stack ?? [])];
  if (ownId && !stack.includes(ownId)) stack.push(ownId);
  const merged = {
    rules: { ...BUILTIN_POLICY_PACK.rules },
    categories: cloneCategories(BUILTIN_POLICY_PACK.categories),
    scope: {
      targets: cloneTargets(BUILTIN_POLICY_PACK.scope.targets),
      authorization: { ...BUILTIN_POLICY_PACK.scope.authorization },
    },
    policy: { ...BUILTIN_POLICY_PACK.policy },
    limits: {},
  };
  const provided = {};
  const chain = [];
  for (const ref of input.extends ?? []) {
    const result = resolveExtendRef(ref, { ...context, stack });
    const explicit = result.pack.providedFields ?? result.pack;
    mergePackFields(merged, explicit);
    mergePackFields(provided, explicit);
    const chainEntry = { id: result.pack.id, version: result.pack.version, key: result.key };
    if (typeof result.key === 'string' && path.isAbsolute(result.key) && existsSync(result.key)) {
      try { chainEntry.sha256 = sha256(readFileSync(result.key)); } catch { chainEntry.sha256 = policyPackDigest(result.pack); }
    } else {
      chainEntry.sha256 = policyPackDigest(result.pack);
    }
    chain.push(chainEntry);
    for (const nested of Array.isArray(result.pack.composition?.extends) ? result.pack.composition.extends : []) {
      chain.push({ ...nested });
    }
  }
  const own = Object.fromEntries(Object.entries(input).filter(([key]) => MERGE_FIELDS.includes(key)));
  mergePackFields(merged, own);
  mergePackFields(provided, own);
  if (isObject(input.overrides)) {
    mergePackFields(merged, input.overrides);
    mergePackFields(provided, input.overrides);
  }
  const policyOverrides = isObject(provided.policy) ? { ...provided.policy } : {};

  const rules = { ...merged.rules };
  validateRules(rules);
  const categories = {
    ...merged.categories,
  };
  for (const key of ['hardDeny', 'alwaysAllow']) {
    const value = merged.categories?.[key];
    if (value !== undefined && (!Array.isArray(value) || value.some((item) => typeof item !== 'string'))) {
      throw new Error(`policy pack categories.${key} must be an array of strings`);
    }
  }
  categories.hardDeny = listOf(merged.categories?.hardDeny, BUILTIN_POLICY_PACK.categories.hardDeny);
  categories.alwaysAllow = listOf(merged.categories?.alwaysAllow, BUILTIN_POLICY_PACK.categories.alwaysAllow);

  const scopeInput = merged.scope ?? {};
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
  if (context.boundaryRoot && isObject(provided.scope?.authorization) && provided.scope.authorization.file !== undefined) {
    const explicit = provided.scope.authorization.file;
    const resolved = path.isAbsolute(explicit) ? explicit : path.resolve(String(context.boundaryRoot), explicit);
    authorization.file = resolvePackBoundaryFile(resolved, context, { requireExistingFile: true });
  }

  const policyInput = isObject(merged.policy) ? merged.policy : {};
  const policy = loadPolicy({ ...BUILTIN_POLICY_PACK.policy, ...policyInput });
  for (const key of ['strategy', 'goal', 'seed', 'ticketMode', 'preset']) {
    if (policyInput[key] !== undefined && policy[key] !== policyInput[key]) {
      throw new Error(`policy pack policy.${key} is invalid`);
    }
  }
  if (policyInput.kernelText !== undefined && typeof policyInput.kernelText !== 'string') {
    throw new Error('policy pack policy.kernelText must be a string');
  }
  const hasLimits = provided.limits !== undefined;
  let limits = null;
  if (hasLimits) {
    try {
      limits = normalizeLimits(merged.limits, { fillDefaults: true });
    } catch (error) {
      throw new Error(`policy pack limits is invalid: ${error?.message ?? error}`);
    }
  }

  const normalized = {
    schema: POLICY_PACK_SCHEMA,
    id: ownId ?? (input.id === 'builtin' ? 'builtin' : 'custom'),
    version: input.version ?? BUILTIN_POLICY_PACK.version,
    name: typeof input.name === 'string' && input.name.trim() ? input.name.trim() : (ownId ?? (input.id === 'builtin' ? BUILTIN_POLICY_PACK.name : 'Custom policy pack')),
    description: typeof input.description === 'string' ? input.description : '',
    rules,
    categories: cloneCategories(categories),
    scope: { targets, authorization },
    policy,
    ...(hasLimits ? { limits } : {}),
  };
  // Non-enumerable provenance lets config v2 merge only the fields a pack
  // actually set over config.policy, while the public pack shape stays v1.
  Object.defineProperty(normalized, 'policyOverrides', { value: { ...policyOverrides }, enumerable: false });
  Object.defineProperty(normalized, 'providedFields', { value: provided, enumerable: false });
  Object.defineProperty(normalized, 'composition', {
    value: { extends: chain, hasOverrides: isObject(input.overrides), policyOverrides: { ...policyOverrides } },
    enumerable: false,
  });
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

export function loadPolicyPackFile(file, context = {}) {
  if (!file) throw new Error('policy pack file path is required');
  const resolved = path.resolve(String(file));
  let raw;
  try {
    raw = JSON.parse(readFileSync(resolved, 'utf8'));
  } catch (error) {
    throw new Error(`cannot read policy pack ${resolved}: ${error?.message ?? error}`);
  }
  return normalizePolicyPack(raw, { ...context, baseDir: context.baseDir ?? path.dirname(resolved) });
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
  requireExtensionCapability('policy-pack');
  const packs = packsOf();
  const id = String(key ?? '').trim();
  if (!id) throw new Error('policy pack requires an id');
  const normalized = normalizePolicyPack({ ...(isObject(pack) ? pack : {}), id });
  const stack = packs.get(id) ?? [];
  stack.push(normalized);
  packs.set(id, stack);
  let disposed = false;
  return recordExtensionDisposer(() => {
    if (disposed) return;
    disposed = true;
    const current = packs.get(id);
    if (!current) return;
    const index = current.lastIndexOf(normalized);
    if (index >= 0) current.splice(index, 1);
    if (!current.length) packs.delete(id);
  });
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
export function resolvePolicyPack({ pack, id, file, root, baseDir } = {}) {
  if (isObject(pack)) return { pack: normalizePolicyPack(pack, { baseDir: baseDir ?? root }), source: 'config', file: null };
  const wantedId = typeof pack === 'string' ? pack : id;
  if (typeof wantedId === 'string' && wantedId) {
    const registered = getPolicyPack(wantedId);
    if (registered) return { pack: registered, source: `registry:${wantedId}`, file: null };
    const resolveBase = baseDir ?? root ?? null;
    const candidate = path.isAbsolute(wantedId)
      ? wantedId
      : (resolveBase ? path.resolve(resolveBase, wantedId) : path.resolve(wantedId));
    if (existsSync(candidate)) {
      const resolved = candidate;
      return { pack: loadPolicyPackFile(resolved), source: `file:${resolved}`, file: resolved };
    }
    if (root) {
      const found = findPackPolicyPack(root, wantedId);
      if (found) return found;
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

function findPackPolicyPack(root, wantedId) {
  const resolvedRoot = path.resolve(String(root));
  const base = /[\\/]store[\\/]v2[\\/]/.test(resolvedRoot)
    ? path.join(resolvedRoot, 'packs')
    : path.join(storeCurrentDir(resolvedRoot), 'packs');
  let idDirs = [];
  try { idDirs = readdirSync(base, { withFileTypes: true }); } catch { return null; }
  for (const idEntry of idDirs) {
    if (!idEntry.isDirectory() || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(idEntry.name)) continue;
    const idDir = path.join(base, idEntry.name);
    let versionDirs = [];
    try { versionDirs = readdirSync(idDir, { withFileTypes: true }); } catch { continue; }
    for (const versionEntry of versionDirs) {
      if (!versionEntry.isDirectory() || versionEntry.name.startsWith('.')) continue;
      const versionDir = path.join(idDir, versionEntry.name);
      let manifest;
      try { manifest = JSON.parse(readFileSync(path.join(versionDir, 'wings-pack.json'), 'utf8')); } catch { continue; }
      const policyBoundary = {
        boundaryRoot: versionDir,
        allowedFiles: new Set(Object.keys(manifest?.files ?? {})),
      };
      for (const entry of Array.isArray(manifest?.policyPacks) ? manifest.policyPacks : []) {
        const rel = typeof entry === 'string' ? entry : (entry?.path ?? entry?.file ?? entry?.dir ?? entry?.source ?? null);
        const entryId = typeof entry === 'object' && entry ? entry.id : null;
        if (rel) {
          const absolute = path.resolve(versionDir, rel);
          const relative = path.relative(versionDir, absolute);
          if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) continue;
          try {
            const loaded = loadPolicyPackFile(absolute, { baseDir: path.dirname(absolute), ...policyBoundary });
            if (loaded.id === wantedId || (!entryId && loaded.id === wantedId)) {
              return { pack: loaded, source: `pack:${idEntry.name}@${versionEntry.name}`, file: absolute };
            }
          } catch { /* skip invalid pack entries; verify reports them */ }
        } else if (typeof entry === 'object' && entry && (entryId === wantedId || entry.id === wantedId)) {
          try {
            if (isObject(entry.pack)) {
              const loaded = normalizePolicyPack({ ...entry.pack, id: entryId ?? wantedId }, { baseDir: versionDir, ...policyBoundary });
              return { pack: loaded, source: `pack:${idEntry.name}@${versionEntry.name}`, file: null };
            }
            const loaded = normalizePolicyPack({ ...entry, id: entryId ?? wantedId }, { baseDir: versionDir, ...policyBoundary });
            return { pack: loaded, source: `pack:${idEntry.name}@${versionEntry.name}`, file: null };
          } catch { /* skip */ }
        }
      }
    }
  }
  return null;
}
