/**
 * Extension manifests (`wings-extension/v2`) and configuration validation.
 *
 * A manifest lives in `wings-extension.json` inside an extension directory or
 * in a package.json `wingsExtension` field. The host validates the schema,
 * declared host version range, requested capabilities, dependencies, entry
 * path, and optional config schema before activating anything. Manifest-less
 * (1.x single-file) extensions are rejected with EXTENSION_MIGRATION_REQUIRED.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const EXTENSION_MANIFEST_SCHEMA = 'wings-extension/v2';
export const EXTENSION_MANIFEST_VERSION = 2;
export const LEGACY_EXTENSION_MANIFEST_SCHEMA = 'wings-extension/v1';
export const EXTENSION_MANIFEST_FILE = 'wings-extension.json';
export const EXTENSION_CAPABILITIES = Object.freeze([
  'protocol-adapter',
  'protocol-rule',
  'backend',
  'policy-pack',
  'corpus',
  'stream-hook',
]);

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export class ExtensionError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'ExtensionError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

const pluginPackageVersion = () => {
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
};

function parseVersion(value) {
  const raw = String(value ?? '').trim().replace(/^v/i, '');
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(raw);
  if (!match) return null;
  const prerelease = match[4] ? match[4].split('.') : [];
  if (prerelease.some((part) => !part)) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2] ?? 0),
    patch: Number(match[3] ?? 0),
    prerelease,
  };
}

function compareIdentifiers(a, b) {
  const numA = /^\d+$/.test(a);
  const numB = /^\d+$/.test(b);
  if (numA && numB) return Number(a) - Number(b);
  if (numA) return -1;
  if (numB) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareVersions(a, b) {
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] - b[key];
  }
  const preA = a.prerelease ?? [];
  const preB = b.prerelease ?? [];
  if (!preA.length && !preB.length) return 0;
  if (!preA.length) return 1;
  if (!preB.length) return -1;
  const length = Math.max(preA.length, preB.length);
  for (let index = 0; index < length; index += 1) {
    if (index >= preA.length) return -1;
    if (index >= preB.length) return 1;
    const diff = compareIdentifiers(preA[index], preB[index]);
    if (diff !== 0) return diff;
  }
  return 0;
}

function wildcardBounds(token) {
  const parts = String(token).split('.');
  if (parts.length > 3) return null;
  const parsed = parts.map((part) => (/^[xX*]$/.test(part) ? null : /^\d+$/.test(part) ? Number(part) : NaN));
  if (parsed.some((part) => Number.isNaN(part))) return null;
  const [major, minor, patch] = [parsed[0] ?? null, parsed[1] ?? null, parsed[2] ?? null];
  if (major === null && minor !== null) return null;
  if (minor === null && patch !== null) return null;
  const lower = parseVersion([major ?? 0, minor ?? 0, patch ?? 0].join('.'));
  let upper;
  if (major === null) upper = null;
  else if (minor === null || minor === undefined) upper = { major: major + 1, minor: 0, patch: 0, prerelease: [] };
  else if (patch === null || patch === undefined) upper = { major, minor: minor + 1, patch: 0, prerelease: [] };
  else upper = null;
  return { lower, upper, exact: upper === null && major !== null && minor !== null && patch !== null };
}

function comparatorFromToken(token) {
  const text = String(token).trim();
  if (!text || text === '*' || /^[xX]$/.test(text)) return () => true;
  const match = /^(\^|~|>=|<=|>|<|=)?\s*(.+)$/.exec(text);
  if (!match) throw new Error(`invalid version comparator: ${text}`);
  const operator = match[1] ?? '';
  const raw = match[2];
  const version = parseVersion(raw);
  if (operator === '^' || operator === '~') {
    if (!version) throw new Error(`invalid version comparator: ${text}`);
    let upper;
    if (operator === '^') {
      if (version.major > 0) upper = { major: version.major + 1, minor: 0, patch: 0, prerelease: [] };
      else if (version.minor > 0) upper = { major: 0, minor: version.minor + 1, patch: 0, prerelease: [] };
      else upper = { major: 0, minor: 0, patch: version.patch + 1, prerelease: [] };
    } else if (raw.split('.').length <= 1) {
      upper = { major: version.major + 1, minor: 0, patch: 0, prerelease: [] };
    } else {
      upper = { major: version.major, minor: version.minor + 1, patch: 0, prerelease: [] };
    }
    return (candidate) => compareVersions(candidate, version) >= 0 && compareVersions(candidate, upper) < 0;
  }
  if (!version) {
    if (operator) throw new Error(`invalid version comparator: ${text}`);
    const bounds = wildcardBounds(raw);
    if (!bounds) throw new Error(`invalid version comparator: ${text}`);
    return (candidate) => compareVersions(candidate, bounds.lower) >= 0 && (bounds.upper === null || compareVersions(candidate, bounds.upper) < 0);
  }
  if (!operator || operator === '=') return (candidate) => compareVersions(candidate, version) === 0;
  if (operator === '>=') return (candidate) => compareVersions(candidate, version) >= 0;
  if (operator === '<=') return (candidate) => compareVersions(candidate, version) <= 0;
  if (operator === '>') return (candidate) => compareVersions(candidate, version) > 0;
  return (candidate) => compareVersions(candidate, version) < 0;
}

/** Check a semver-ish version against a range (`*`, comparisons, ^, ~, x, ||). */
export function extensionSatisfiesRange(version, range) {
  const candidate = parseVersion(version);
  if (!candidate) throw new Error(`invalid version: ${version}`);
  const raw = range === undefined || range === null ? '*' : String(range).trim();
  if (!raw) throw new Error('version range must not be empty');
  const groups = raw.split('||');
  for (const group of groups) {
    const tokens = group.split(/[\s,]+/).filter(Boolean);
    if (!tokens.length) continue;
    const comparators = tokens.map(comparatorFromToken);
    if (comparators.every((fn) => fn(candidate))) return true;
  }
  return false;
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (isObject(value)) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
  }
  return value;
}

const stableText = (value) => JSON.stringify(stableValue(value));

/** Stable SHA-256 hash of an extension config (env references are preserved). */
export function extensionConfigHash(config) {
  return createHash('sha256').update(stableText(config ?? {})).digest('hex');
}

function applyDefaults(value, schema) {
  if (!isObject(schema) || !isObject(value)) return value;
  const out = structuredClone(value);
  if (isObject(schema.properties)) {
    for (const [key, propertySchema] of Object.entries(schema.properties)) {
      if (!Object.hasOwn(out, key) && isObject(propertySchema) && Object.hasOwn(propertySchema, 'default')) {
        out[key] = structuredClone(propertySchema.default);
      }
    }
  }
  if (isObject(schema.properties)) {
    for (const [key, propertySchema] of Object.entries(schema.properties)) {
      if (Object.hasOwn(out, key)) out[key] = applyDefaults(out[key], propertySchema);
    }
  }
  if (Array.isArray(value) && isObject(schema.items)) {
    return value.map((item) => applyDefaults(item, schema.items));
  }
  return out;
}

const isSecretProperty = (schema) => isObject(schema) && (schema['x-secret'] === true || schema.secret === true);
const isEnvRef = (value) => isObject(value) && Object.keys(value).length === 1 && typeof value.$env === 'string' && value.$env.trim();

function typeMatches(value, type) {
  if (type === 'object') return isObject(value);
  if (type === 'array') return Array.isArray(value);
  if (type === 'string') return typeof value === 'string';
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'integer') return Number.isInteger(value);
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'null') return value === null;
  return false;
}

function validateSchemaValue(value, schema, label, errors) {
  if (schema === true || schema === null || schema === undefined) return;
  if (!isObject(schema)) {
    errors.push(`${label}: schema must be an object`);
    return;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.every((type) => ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'].includes(type))) {
      errors.push(`${label}: schema type is invalid`);
      return;
    }
    if (!types.some((type) => typeMatches(value, type))) {
      errors.push(`${label}: expected ${types.join('|')}`);
      return;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => stableText(item) === stableText(value))) {
    errors.push(`${label}: must be one of ${JSON.stringify(schema.enum)}`);
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) errors.push(`${label}: shorter than ${schema.minLength}`);
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) errors.push(`${label}: longer than ${schema.maxLength}`);
    if (typeof schema.pattern === 'string') {
      let pattern = null;
      try { pattern = new RegExp(schema.pattern); } catch { errors.push(`${label}: schema pattern is invalid`); }
      if (pattern && !pattern.test(value)) errors.push(`${label}: does not match ${schema.pattern}`);
    }
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) errors.push(`${label}: below minimum ${schema.minimum}`);
    if (typeof schema.maximum === 'number' && value > schema.maximum) errors.push(`${label}: above maximum ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) errors.push(`${label}: fewer than ${schema.minItems} items`);
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) errors.push(`${label}: more than ${schema.maxItems} items`);
    if (isObject(schema.items)) value.forEach((item, index) => validateSchemaValue(item, schema.items, `${label}[${index}]`, errors));
  }
  if (isObject(value)) {
    const properties = isObject(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === 'string' && !Object.hasOwn(value, key)) errors.push(`${label}.${key}: is required`);
      }
    }
    for (const [key, item] of Object.entries(value)) {
      const propertySchema = properties[key];
      if (!Object.hasOwn(properties, key)) {
        if (schema.additionalProperties === false) errors.push(`${label}.${key}: is not allowed`);
        else if (isObject(schema.additionalProperties)) validateSchemaValue(item, schema.additionalProperties, `${label}.${key}`, errors);
        continue;
      }
      if (isSecretProperty(propertySchema)) {
        if (!isEnvRef(item)) errors.push(`${label}.${key}: secret values must use {"$env":"NAME"} (env/host injection)`);
        continue;
      }
      validateSchemaValue(item, propertySchema, `${label}.${key}`, errors);
    }
  }
}

/** Validate and normalize a config object against a manifest configSchema subset. */
export function validateExtensionConfig(config, schema, { label = 'config' } = {}) {
  const rootSchema = schema === undefined || schema === null ? { type: 'object' } : schema;
  if (!isObject(rootSchema)) throw new ExtensionError('EXTENSION_MANIFEST_INVALID', 'configSchema must be an object');
  const supplied = config === undefined || config === null ? {} : config;
  if (!isObject(supplied)) throw new ExtensionError('EXTENSION_CONFIG_INVALID', `${label} must be an object`, { problems: [`${label}: must be an object`] });
  const value = applyDefaults(supplied, rootSchema);
  const errors = [];
  validateSchemaValue(value, rootSchema, label, errors);
  if (errors.length) throw new ExtensionError('EXTENSION_CONFIG_INVALID', errors.join('; '), { problems: errors });
  return value;
}

/** Resolve env references at activation time without persisting secret values. */
export function resolveExtensionConfig(config, env = process.env) {
  const walk = (value, label) => {
    if (Array.isArray(value)) return value.map((item, index) => walk(item, `${label}[${index}]`));
    if (isEnvRef(value)) {
      const name = value.$env;
      if (!Object.hasOwn(env ?? {}, name)) {
        throw new ExtensionError('EXTENSION_CONFIG_ENV_MISSING', `extension config environment variable is missing: ${name}`, { variable: name, path: label });
      }
      return env[name];
    }
    if (isObject(value)) {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item, `${label}.${key}`)]));
    }
    return value;
  };
  return walk(config ?? {}, 'config');
}

function fail(errors) {
  throw new ExtensionError('EXTENSION_MANIFEST_INVALID', errors.join('; '), { problems: errors });
}

/** Validate a raw manifest object, returning the normalized manifest. */
export function validateExtensionManifest(raw, { baseDir = null, hostVersion = pluginPackageVersion(), capabilities = EXTENSION_CAPABILITIES, checkEntry = Boolean(baseDir) } = {}) {
  if (!isObject(raw)) fail(['manifest must be an object']);
  if (raw.schema === LEGACY_EXTENSION_MANIFEST_SCHEMA) {
    throw new ExtensionError(
      'EXTENSION_MIGRATION_REQUIRED',
      `extension manifest schema ${LEGACY_EXTENSION_MANIFEST_SCHEMA} is no longer supported; upgrade to ${EXTENSION_MANIFEST_SCHEMA} (capabilities is required and activate(extensions, config, meta) is required; see docs/extending.md)`,
      { schema: raw.schema, expected: EXTENSION_MANIFEST_SCHEMA },
    );
  }
  const errors = [];
  if (raw.schema !== EXTENSION_MANIFEST_SCHEMA) errors.push(`manifest schema must be ${EXTENSION_MANIFEST_SCHEMA}`);
  if (typeof raw.id !== 'string' || !ID_PATTERN.test(raw.id)) errors.push('manifest id must match [a-z0-9][a-z0-9._-]{0,63}');
  const version = typeof raw.version === 'string' ? raw.version.trim() : '';
  if (!parseVersion(version)) errors.push('manifest version must be semver-like (for example 1.0.0)');
  if (raw.name !== undefined && typeof raw.name !== 'string') errors.push('manifest name must be a string');
  if (raw.description !== undefined && typeof raw.description !== 'string') errors.push('manifest description must be a string');
  if (!isObject(raw.engines) || typeof raw.engines.wings !== 'string' || !raw.engines.wings.trim()) {
    errors.push('manifest engines.wings must be a version range string');
  }
  let compatible = true;
  if (isObject(raw.engines) && typeof raw.engines.wings === 'string' && raw.engines.wings.trim()) {
    try {
      extensionSatisfiesRange(version || '0.0.0', raw.engines.wings);
    } catch (error) {
      errors.push(`manifest engines.wings is invalid: ${error?.message ?? error}`);
    }
    try {
      compatible = extensionSatisfiesRange(hostVersion, raw.engines.wings);
    } catch {
      compatible = false;
    }
  }
  const supported = new Set(capabilities ?? EXTENSION_CAPABILITIES);
  const capabilitiesOut = [];
  if (raw.capabilities === undefined) {
    errors.push('manifest capabilities is required (use [] when the extension registers nothing)');
  } else if (!Array.isArray(raw.capabilities) || raw.capabilities.some((item) => typeof item !== 'string' || !item.trim())) {
    errors.push('manifest capabilities must be an array of strings');
  } else {
    for (const capability of raw.capabilities) {
      if (!supported.has(capability)) errors.push(`unsupported capability: ${capability}`);
      else if (!capabilitiesOut.includes(capability)) capabilitiesOut.push(capability);
    }
  }
  const dependencies = {};
  if (raw.dependencies !== undefined) {
    if (!isObject(raw.dependencies)) {
      errors.push('manifest dependencies must be an object');
    } else {
      for (const [id, range] of Object.entries(raw.dependencies)) {
        if (!ID_PATTERN.test(id)) errors.push(`invalid dependency id: ${id}`);
        if (typeof range !== 'string' || !range.trim()) {
          errors.push(`dependency ${id} range must be a string`);
          continue;
        }
        try {
          extensionSatisfiesRange('1.0.0', range);
        } catch (error) {
          errors.push(`dependency ${id} range is invalid: ${error?.message ?? error}`);
        }
        if (id === raw.id) errors.push('manifest must not depend on itself');
        dependencies[id] = range.trim();
      }
    }
  }
  const entry = typeof raw.entry === 'string' ? raw.entry.trim() : '';
  if (!entry) errors.push('manifest entry must be a non-empty relative path');
  else if (path.isAbsolute(entry)) errors.push('manifest entry must be relative');
  else if (baseDir) {
    const resolvedBase = path.resolve(baseDir);
    const resolvedEntry = path.resolve(resolvedBase, entry);
    if (resolvedEntry !== resolvedBase && !resolvedEntry.startsWith(`${resolvedBase}${path.sep}`)) {
      errors.push('manifest entry must stay inside the extension directory');
    } else if (checkEntry) {
      let stat = null;
      try { stat = fs.statSync(resolvedEntry); } catch { stat = null; }
      if (!stat || !stat.isFile()) errors.push(`manifest entry not found: ${entry}`);
    }
  }
  if (raw.configSchema !== undefined && !isObject(raw.configSchema)) errors.push('manifest configSchema must be an object');
  if (isObject(raw.configSchema) && raw.configSchema.type !== undefined) {
    const types = Array.isArray(raw.configSchema.type) ? raw.configSchema.type : [raw.configSchema.type];
    if (!types.includes('object')) errors.push('manifest configSchema root type must allow object');
  }
  let conformance = null;
  if (raw.conformance !== undefined && raw.conformance !== null) {
    if (!isObject(raw.conformance)) {
      errors.push('manifest conformance must be an object');
    } else {
      conformance = { adapters: [], backends: [] };
      if (raw.conformance.adapters !== undefined) {
        if (!Array.isArray(raw.conformance.adapters)) errors.push('manifest conformance.adapters must be an array');
        else for (const [index, item] of raw.conformance.adapters.entries()) {
          if (!isObject(item) || typeof item.protocol !== 'string' || !item.protocol.trim()) {
            errors.push(`conformance.adapters[${index}] requires a protocol string`);
            continue;
          }
          if (item.samples !== undefined && !Array.isArray(item.samples)) errors.push(`conformance.adapters[${index}].samples must be an array`);
          if (item.stream !== undefined && !Array.isArray(item.stream)) errors.push(`conformance.adapters[${index}].stream must be an array`);
          conformance.adapters.push({ protocol: item.protocol, samples: Array.isArray(item.samples) ? structuredClone(item.samples) : null, stream: Array.isArray(item.stream) ? structuredClone(item.stream) : null });
        }
      }
      if (raw.conformance.backends !== undefined) {
        if (!Array.isArray(raw.conformance.backends)) errors.push('manifest conformance.backends must be an array');
        else for (const [index, item] of raw.conformance.backends.entries()) {
          if (!isObject(item) || typeof item.id !== 'string' || !item.id.trim()) {
            errors.push(`conformance.backends[${index}] requires an id string`);
            continue;
          }
          if (item.runCall !== undefined && typeof item.runCall !== 'boolean') errors.push(`conformance.backends[${index}].runCall must be a boolean`);
          if (item.sample !== undefined && !isObject(item.sample)) errors.push(`conformance.backends[${index}].sample must be an object`);
          conformance.backends.push({
            id: item.id,
            runCall: item.runCall === true,
            sample: isObject(item.sample) ? structuredClone(item.sample) : {},
            ...(isObject(item.config) ? { config: structuredClone(item.config) } : {}),
          });
        }
      }
    }
  }
  if (errors.length) fail(errors);
  if (!compatible) {
    throw new ExtensionError(
      'EXTENSION_INCOMPATIBLE',
      `extension requires Wings ${raw.engines.wings}, host is ${hostVersion}`,
      { required: raw.engines.wings, host: hostVersion },
    );
  }
  return {
    schema: EXTENSION_MANIFEST_SCHEMA,
    id: raw.id,
    name: typeof raw.name === 'string' ? raw.name : raw.id,
    description: typeof raw.description === 'string' ? raw.description : '',
    version,
    engines: { wings: raw.engines.wings.trim() },
    capabilities: capabilitiesOut,
    dependencies,
    entry: entry.replace(/^\.\//, ''),
    configSchema: isObject(raw.configSchema) ? structuredClone(raw.configSchema) : { type: 'object', additionalProperties: true },
    conformance,
  };
}

const readJsonFile = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new ExtensionError('EXTENSION_MANIFEST_INVALID', `cannot read ${file}: ${error?.message ?? error}`);
  }
};

function readManifestFromPackage(dir, packageFile) {
  const pkg = readJsonFile(packageFile);
  const spec = pkg?.wingsExtension;
  if (spec === undefined) return null;
  if (typeof spec === 'string') {
    const root = path.resolve(dir);
    const file = path.resolve(root, spec);
    const relative = path.relative(root, file);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new ExtensionError('EXTENSION_MANIFEST_INVALID', `wingsExtension must stay inside the package directory: ${spec}`);
    }
    let target = file;
    try {
      target = fs.realpathSync(file);
      const realRoot = fs.realpathSync(root);
      const realRelative = path.relative(realRoot, target);
      if (!realRelative || realRelative.startsWith('..') || path.isAbsolute(realRelative)) {
        throw new ExtensionError('EXTENSION_MANIFEST_INVALID', `wingsExtension must stay inside the package directory: ${spec}`);
      }
    } catch (error) {
      if (error instanceof ExtensionError) throw error;
      target = file;
    }
    return { raw: readJsonFile(target), baseDir: path.dirname(target), manifestFile: target, packageVersion: pkg.version };
  }
  if (isObject(spec)) {
    return { raw: { ...spec, ...(spec.version === undefined && typeof pkg.version === 'string' ? { version: pkg.version } : {}) }, baseDir: dir, manifestFile: packageFile, packageVersion: pkg.version };
  }
  throw new ExtensionError('EXTENSION_MANIFEST_INVALID', `${packageFile} wingsExtension must be an object or a manifest path`);
}

/** Locate and validate a manifest from a directory, manifest file, package.json, or module path. */
export function loadExtensionManifest(source, options = {}) {
  if (typeof source !== 'string' || !source.trim()) throw new ExtensionError('EXTENSION_SOURCE_REQUIRED', 'extension source path is required');
  const absolute = path.resolve(source);
  let stat = null;
  try { stat = fs.statSync(absolute); } catch { stat = null; }
  if (!stat) throw new ExtensionError('EXTENSION_SOURCE_NOT_FOUND', `extension source not found: ${absolute}`, { source: absolute });
  let raw = null;
  let baseDir = null;
  let manifestFile = null;
  let moduleEntry = null;
  let sourceType = 'manifest';
  if (stat.isDirectory()) {
    const manifestPath = path.join(absolute, EXTENSION_MANIFEST_FILE);
    if (fs.existsSync(manifestPath)) {
      raw = readJsonFile(manifestPath);
      baseDir = absolute;
      manifestFile = manifestPath;
    } else {
      const packageFile = path.join(absolute, 'package.json');
      const fromPackage = fs.existsSync(packageFile) ? readManifestFromPackage(absolute, packageFile) : null;
      if (!fromPackage) {
        throw new ExtensionError(
          'EXTENSION_MANIFEST_NOT_FOUND',
          `no ${EXTENSION_MANIFEST_FILE} (${EXTENSION_MANIFEST_SCHEMA}) or package.json wingsExtension in ${absolute}; manifest-less extensions are no longer supported — add a ${EXTENSION_MANIFEST_SCHEMA} manifest`,
          { source: absolute },
        );
      }
      raw = fromPackage.raw;
      baseDir = fromPackage.baseDir;
      manifestFile = fromPackage.manifestFile;
      sourceType = 'package';
    }
  } else if (path.basename(absolute) === EXTENSION_MANIFEST_FILE) {
    raw = readJsonFile(absolute);
    baseDir = path.dirname(absolute);
    manifestFile = absolute;
  } else if (path.basename(absolute) === 'package.json') {
    const fromPackage = readManifestFromPackage(path.dirname(absolute), absolute);
    if (!fromPackage) throw new ExtensionError('EXTENSION_MANIFEST_NOT_FOUND', `${absolute} has no wingsExtension field`, { source: absolute });
    raw = fromPackage.raw;
    baseDir = fromPackage.baseDir;
    manifestFile = fromPackage.manifestFile;
    sourceType = 'package';
  } else if (/\.json$/i.test(absolute)) {
    const parsed = readJsonFile(absolute);
    if (isObject(parsed) && parsed.schema === EXTENSION_MANIFEST_SCHEMA) {
      raw = parsed;
      baseDir = path.dirname(absolute);
      manifestFile = absolute;
    } else if (isObject(parsed) && parsed.schema === LEGACY_EXTENSION_MANIFEST_SCHEMA) {
      throw new ExtensionError(
        'EXTENSION_MIGRATION_REQUIRED',
        `extension manifest schema ${LEGACY_EXTENSION_MANIFEST_SCHEMA} is no longer supported; upgrade ${absolute} to ${EXTENSION_MANIFEST_SCHEMA} (see docs/extending.md)`,
        { schema: parsed.schema, expected: EXTENSION_MANIFEST_SCHEMA },
      );
    } else if (isObject(parsed) && parsed.wingsExtension !== undefined) {
      const fromPackage = readManifestFromPackage(path.dirname(absolute), absolute);
      raw = fromPackage.raw;
      baseDir = fromPackage.baseDir;
      manifestFile = fromPackage.manifestFile;
      sourceType = 'package';
    } else {
      throw new ExtensionError('EXTENSION_MANIFEST_INVALID', `${absolute} is not a ${EXTENSION_MANIFEST_SCHEMA} manifest`);
    }
  } else {
    // Module file: only a sibling manifest (or package.json wingsExtension) is accepted.
    const dir = path.dirname(absolute);
    const siblingManifest = path.join(dir, EXTENSION_MANIFEST_FILE);
    const packageFile = path.join(dir, 'package.json');
    const fromPackage = !fs.existsSync(siblingManifest) && fs.existsSync(packageFile) ? readManifestFromPackage(dir, packageFile) : null;
    if (fs.existsSync(siblingManifest)) {
      raw = readJsonFile(siblingManifest);
      baseDir = dir;
      manifestFile = siblingManifest;
      moduleEntry = path.basename(absolute);
    } else if (fromPackage) {
      raw = fromPackage.raw;
      baseDir = fromPackage.baseDir;
      manifestFile = fromPackage.manifestFile;
      moduleEntry = path.basename(absolute);
      sourceType = 'package';
    } else {
      throw new ExtensionError(
        'EXTENSION_MIGRATION_REQUIRED',
        `manifest-less single-file extensions are no longer supported: ${absolute}; add a sibling ${EXTENSION_MANIFEST_FILE} using ${EXTENSION_MANIFEST_SCHEMA} with an activate(extensions, config, meta) export (see docs/extending.md)`,
        { source: absolute },
      );
    }
  }
  if (moduleEntry) raw = { ...raw, entry: moduleEntry };
  const manifest = validateExtensionManifest(raw, {
    baseDir,
    hostVersion: options.hostVersion ?? pluginPackageVersion(),
    capabilities: options.capabilities ?? EXTENSION_CAPABILITIES,
    checkEntry: options.checkEntry !== false,
  });
  return { manifest, baseDir, manifestFile, source: absolute, sourceType };
}

/** Absolute entry module path for a loaded manifest. */
export function extensionEntryPath(loaded) {
  return path.resolve(loaded.baseDir, loaded.manifest.entry);
}
