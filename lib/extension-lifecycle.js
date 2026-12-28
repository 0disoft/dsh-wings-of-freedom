/**
 * Manifest-based extension lifecycle: install, verify, list, remove, and
 * startup sync. Installed state lives per runtime extension host; the persistent
 * form is <root>/extensions/<id>/{manifest,install}.json plus the active
 * id/version/configHash items in wings.config.json `extensions`.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readWingsConfig, updateWingsConfig } from './config-schema.js';
import { transactStore, withStoreRead, storeCurrentDir } from './store-v2.js';
import { readStoreManifest } from './store-v2.js';
import { withExtensionRecording } from './extension-context.js';
import { getProtocolAdapter, protocolAdapterNames, PROTOCOL_ADAPTER_API_VERSION } from './adapters.js';
import { backendNames, createBackend } from './backends.js';
import { checkBackend, checkProtocolAdapter, checkProtocolStream } from './conformance.js';
import {
  ExtensionError,
  EXTENSION_MANIFEST_SCHEMA,
  extensionConfigHash,
  extensionEntryPath,
  extensionSatisfiesRange,
  loadExtensionManifest,
  resolveExtensionConfig,
  validateExtensionConfig,
  validateExtensionManifest,
} from './extension-manifest.js';

export const EXTENSION_INSTALL_SCHEMA = 'wings-extension-install/v3';
export const LEGACY_EXTENSION_INSTALL_SCHEMA = 'wings-extension-install/v1';
export const LEGACY_EXTENSION_INSTALL_V2_SCHEMA = 'wings-extension-install/v2';
const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonDirectoryRootError = (error) => error?.code === 'ENOTDIR' || error?.code === 'ENOENT';
let legacyImportCounter = 0;

function isStoreInternalRoot(root) {
  const parts = path.resolve(root).split(path.sep);
  const index = parts.lastIndexOf('v2');
  if (index < 1 || parts[index - 1] !== 'store') return false;
  const tail = parts.slice(index + 1);
  return tail.length === 0 || (tail.length === 1 && tail[0] === 'current') || (tail.length === 2 && tail[0] === 'generations');
}

function storeExtensionsRootSync(root) {
  if (!root) return null;
  const resolved = path.resolve(root);
  if (isStoreInternalRoot(resolved)) return path.join(resolved, 'extensions');
  return path.join(storeCurrentDir(resolved), 'extensions');
}

function legacyExtensionsRootSync(root) {
  const resolved = path.resolve(root);
  if (isStoreInternalRoot(resolved)) return path.join(resolved, 'extensions');
  if (fs.existsSync(path.join(resolved, 'store', 'v2', 'manifest.json'))) {
    return path.join(storeCurrentDir(resolved), 'extensions');
  }
  return path.join(resolved, 'extensions');
}

async function resolvePublicDir(root, baseRoot, ...segments) {
  const resolved = path.resolve(root);
  if (isStoreInternalRoot(resolved)) return path.join(resolved, ...segments);
  const current = storeCurrentDir(resolved);
  try {
    const link = await fsp.readlink(current);
    if (path.basename(link) === path.basename(baseRoot)) return path.join(current, ...segments);
  } catch { /* fall back to the transaction directory */ }
  return path.join(baseRoot, ...segments);
}

export function extensionsRoot(root) {
  return storeExtensionsRootSync(root);
}

export function extensionInstallDir(root, id) {
  if (!root) throw new ExtensionError('EXTENSION_ROOT_REQUIRED', 'data root is required for installed extensions');
  const key = String(id ?? '');
  if (!ID_PATTERN.test(key)) throw new ExtensionError('EXTENSION_ID_INVALID', `invalid extension id: ${JSON.stringify(id)}`);
  return path.join(storeExtensionsRootSync(root), key);
}

async function disposeAll(disposers) {
  const list = Array.isArray(disposers) ? disposers : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    try { await list[index](); } catch { /* disposal is best effort */ }
  }
}

const deactivateMeta = (record, manifest, meta) => ({
  manifest: manifest ?? record?.manifest ?? null,
  instanceId: meta?.instanceId ?? record?.instanceId ?? null,
  root: meta?.root ?? record?.root ?? null,
});

/** Call an optional module deactivate(context) hook, then run recorded disposers. */
async function releaseExtension(record, { extensions, manifest, config, meta, reason }) {
  if (!record) return;
  const targetManifest = manifest ?? record.manifest ?? null;
  if (typeof record.deactivate === 'function') {
    const context = {
      extensions,
      id: targetManifest?.id ?? record.id ?? null,
      manifest: targetManifest,
      config: config ?? record.resolvedConfig ?? record.config ?? null,
      meta: deactivateMeta(record, targetManifest, meta),
      reason: reason ?? null,
    };
    try { await record.deactivate(context); } catch { /* deactivation is best effort */ }
  }
  await disposeAll(record.disposers ?? []);
  if (typeof record === 'object') {
    record.disposers = [];
    if ('deactivate' in record) record.deactivate = null;
  }
}

async function releaseRecord(record, { extensions, manifest, meta, reason, logger = null }) {
  if (!record) return;
  try {
    await releaseExtension(record, {
      extensions,
      manifest: manifest ?? record.manifest ?? null,
      config: record.resolvedConfig ?? record.config ?? null,
      meta,
      reason,
    });
  } catch (error) {
    try { logger?.warn?.(`[wings] extension ${record.id ?? 'unknown'} deactivation failed: ${error?.message ?? error}`); } catch { /* optional */ }
  }
  if (record.status === 'active') record.status = 'inactive';
}

function collectResultDisposers(result, recording) {
  if (typeof result === 'function') recording.push(result);
  else if (Array.isArray(result)) {
    for (const item of result) {
      if (typeof item === 'function') recording.push(item);
      else if (item && typeof item.dispose === 'function') recording.push(() => item.dispose());
    }
  } else if (result && typeof result.dispose === 'function') {
    recording.push(() => result.dispose());
  }
}

const atomic = async (file, content) => {
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(temp, content, { encoding: 'utf8', mode: 0o600 });
  await fsp.rename(temp, file);
};

const readJson = async (file) => JSON.parse(await fsp.readFile(file, 'utf8'));

function validateItem(item) {
  if (!isObject(item)) return null;
  if (typeof item.id !== 'string' || !ID_PATTERN.test(item.id)) return null;
  if (typeof item.version !== 'string' || !item.version) return null;
  if (typeof item.configHash !== 'string' || !item.configHash) return null;
  return { id: item.id, version: item.version, configHash: item.configHash, enabled: item.enabled !== false };
}

/** Read the active extension items declared in wings.config.json. */
export function readConfiguredExtensions(root) {
  const { config, error } = readWingsConfig(root);
  if (error) return { items: [], error };
  if (!config) return { items: [], error: null, missing: true };
  const rawItems = Array.isArray(config.extensions?.items) ? config.extensions.items : [];
  return { items: rawItems.map(validateItem).filter(Boolean), error: null, missing: false };
}

/** Replace the active extension items in wings.config.json (revision checked). */
export async function writeConfiguredExtensions(root, items) {
  if (!root) throw new ExtensionError('EXTENSION_ROOT_REQUIRED', 'data root is required');
  const clean = items.map(validateItem).filter(Boolean);
  return transactStore(root, async (baseRoot) => {
    const { config, error } = readWingsConfig(baseRoot);
    if (error) throw new ExtensionError('EXTENSION_CONFIG_INVALID', error);
    if (!config) throw new ExtensionError('EXTENSION_CONFIG_REQUIRED', 'wings.config.json is missing; run `dsh-wings migrate --root <dir>` first');
    const next = updateWingsConfig(baseRoot, (draft) => {
      const existing = isObject(draft.extensions) ? draft.extensions : {};
      draft.extensions = { ...existing, items: clean };
    }, { auditKind: 'extensions' });
    return { file: path.join(root, 'wings.config.json'), revision: next.revision, items: clean };
  }, { reason: 'extension-config-write' });
}

/** Read-modify-write the active extension items inside an open store transaction. */
function updateConfiguredExtensionsInBase(baseRoot, mutate) {
  if (!baseRoot) throw new ExtensionError('EXTENSION_ROOT_REQUIRED', 'data root is required');
  const { config, error } = readWingsConfig(baseRoot);
  if (error) throw new ExtensionError('EXTENSION_CONFIG_INVALID', error);
  if (!config) throw new ExtensionError('EXTENSION_CONFIG_REQUIRED', 'wings.config.json is missing; run `dsh-wings migrate --root <dir>` first');
  let nextItems = null;
  let changed = false;
  const next = updateWingsConfig(baseRoot, (draft) => {
    const existing = isObject(draft.extensions) ? draft.extensions : {};
    const rawItems = Array.isArray(existing.items) ? existing.items : [];
    const items = rawItems.map(validateItem).filter(Boolean);
    const updated = mutate(items);
    if (updated === false) return false;
    nextItems = (Array.isArray(updated) ? updated : items).map(validateItem).filter(Boolean);
    draft.extensions = { ...existing, items: nextItems };
    changed = true;
  }, { auditKind: 'extensions' });
  const finalItems = nextItems ?? (Array.isArray(next.extensions?.items) ? next.extensions.items.map(validateItem).filter(Boolean) : []);
  return { file: path.join(baseRoot, 'wings.config.json'), revision: next.revision, items: finalItems, changed };
}

function assertConfigReady(root) {
  const { config, error } = readWingsConfig(root);
  if (error) throw new ExtensionError('EXTENSION_CONFIG_INVALID', error);
  if (!config) throw new ExtensionError('EXTENSION_CONFIG_REQUIRED', 'wings.config.json is missing; run `dsh-wings migrate --root <dir>` first');
}

const upsertItem = (items, item) => {
  const next = items.filter((existing) => existing.id !== item.id);
  next.push({ id: item.id, version: item.version, configHash: item.configHash, enabled: item.enabled !== false });
  return next;
};

/** Read <root>/extensions/<id>/{manifest,install}.json without activating. */
export async function readStoredExtension(root, id) {
  const dir = extensionInstallDir(root, id);
  try {
    return await withStoreRead(root, (baseRoot) => readStoredExtensionAt(baseRoot, id));
  } catch (error) {
    if (isNonDirectoryRootError(error)) {
      return { dir, manifest: null, install: null, error: { code: 'EXTENSION_STORED_INVALID', message: `${id}: cannot read installed extension files: ${error?.message ?? error}` } };
    }
    throw error;
  }
}

async function readStoredExtensionAt(baseRoot, id) {
  const dir = extensionInstallDir(baseRoot, id);
  try {
    const [manifest, install] = await Promise.all([
      readJson(path.join(dir, 'manifest.json')),
      readJson(path.join(dir, 'install.json')),
    ]);
    if (isObject(install) && install.schema === LEGACY_EXTENSION_INSTALL_SCHEMA) {
      return { dir, manifest: null, install: null, error: { code: 'EXTENSION_MIGRATION_REQUIRED', message: `${id}: stored extension install uses ${LEGACY_EXTENSION_INSTALL_SCHEMA} and cannot be upgraded automatically; reinstall it with a wings-extension/v2 manifest (dsh-wings extensions install <path>)` } };
    }
    if (isObject(manifest) && manifest.schema === 'wings-extension/v1') {
      return { dir, manifest: null, install: null, error: { code: 'EXTENSION_MIGRATION_REQUIRED', message: `${id}: stored extension uses wings-extension/v1; reinstall it with a wings-extension/v2 manifest (dsh-wings extensions install <path>)` } };
    }
    if (isObject(install) && install.schema === LEGACY_EXTENSION_INSTALL_V2_SCHEMA) {
      return { dir, manifest: null, install: null, error: { code: 'EXTENSION_MIGRATION_REQUIRED', message: `${id}: stored extension install uses ${LEGACY_EXTENSION_INSTALL_V2_SCHEMA}; upgrade it to ${EXTENSION_INSTALL_SCHEMA} (dsh-wings migrate --root <dir> --to v3 --store or reinstall with dsh-wings extensions install <path>)` } };
    }
    if (!isObject(install) || install.schema !== EXTENSION_INSTALL_SCHEMA) {
      return { dir, manifest: null, install: null, error: { code: 'EXTENSION_INSTALL_INVALID', message: `${id}: install.json must use ${EXTENSION_INSTALL_SCHEMA}` } };
    }
    return { dir, manifest, install, error: null };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { dir, manifest: null, install: null, error: { code: 'EXTENSION_STORED_MISSING', message: `${id}: installed extension files are missing under ${dir}` } };
    }
    return { dir, manifest: null, install: null, error: { code: 'EXTENSION_STORED_INVALID', message: `${id}: cannot read installed extension files: ${error?.message ?? error}` } };
  }
}

/**
 * Synchronously scan the generation <root>/extensions/<id>/{manifest,install}.json
 * for stored legacy/mismatched records. A store root with no v2 manifest yet
 * falls back to the pre-migration root scan so runtime attach still rejects
 * legacy installs before migration. With configuredOnly, only enabled ids listed
 * in wings.config.json are checked and missing directories are ignored.
 */
export function findLegacyExtensionInstalls(root, { configuredOnly = false } = {}) {
  if (!root) return [];
  const base = legacyExtensionsRootSync(root);
  let entries = [];
  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
    throw error;
  }
  let configured = null;
  if (configuredOnly) {
    const { items } = readConfiguredExtensions(root);
    configured = new Map(items.filter((item) => item.enabled !== false).map((item) => [item.id, item]));
  }
  const found = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !ID_PATTERN.test(entry.name)) continue;
    if (configured && !configured.has(entry.name)) continue;
    const dir = path.join(base, entry.name);
    const stored = {};
    let present = false;
    let unreadable = false;
    for (const name of ['manifest.json', 'install.json']) {
      const file = path.join(dir, name);
      stored[name] = null;
      if (!fs.existsSync(file)) continue;
      present = true;
      try { stored[name] = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { unreadable = true; }
    }
    if (!present) continue;
    const manifest = isObject(stored['manifest.json']) ? stored['manifest.json'] : null;
    const install = isObject(stored['install.json']) ? stored['install.json'] : null;
    const reasons = [];
    if (unreadable) reasons.push('stored files are unreadable');
    if (stored['manifest.json'] !== null && (!manifest || manifest.schema !== EXTENSION_MANIFEST_SCHEMA)) {
      reasons.push(`manifest schema ${manifest?.schema ?? 'missing'} != ${EXTENSION_MANIFEST_SCHEMA}`);
    }
    if (stored['install.json'] !== null && (!install || install.schema !== EXTENSION_INSTALL_SCHEMA)) {
      reasons.push(`install schema ${install?.schema ?? 'missing'} != ${EXTENSION_INSTALL_SCHEMA}`);
    }
    if (!reasons.length) continue;
    found.push({
      id: entry.name,
      dir,
      manifestSchema: manifest?.schema ?? null,
      installSchema: install?.schema ?? null,
      reasons,
    });
  }
  return found;
}

/**
 * Rewrite wings-extension-install/v2 records in a generation extensions dir to
 * v3. v1 records are not migrated automatically and are reported as
 * unmigratable. Runs synchronously so migration callers can await or not.
 */
export function upgradeLegacyExtensions(baseRoot) {
  const resolvedBase = path.resolve(baseRoot);
  const extensionsDir = path.join(resolvedBase, 'extensions');
  const result = {
    ok: true,
    baseRoot: resolvedBase,
    migrated: [],
    rewritten: [],
    already: [],
    skipped: [],
    unmigratable: [],
    problems: [],
  };
  let entries = [];
  try { entries = fs.readdirSync(extensionsDir, { withFileTypes: true }); } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return result;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !ID_PATTERN.test(entry.name)) continue;
    const id = entry.name;
    const dir = path.join(extensionsDir, id);
    const manifestFile = path.join(dir, 'manifest.json');
    const installFile = path.join(dir, 'install.json');
    if (!fs.existsSync(installFile)) { result.skipped.push(id); continue; }
    let install;
    let manifest = null;
    try {
      install = JSON.parse(fs.readFileSync(installFile, 'utf8'));
    } catch (error) {
      result.problems.push(`${id}: cannot read install.json: ${error?.message ?? error}`);
      continue;
    }
    if (fs.existsSync(manifestFile)) {
      try {
        manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      } catch (error) {
        result.problems.push(`${id}: cannot read manifest.json: ${error?.message ?? error}`);
        continue;
      }
    }
    const installSchema = isObject(install) ? install.schema : null;
    const manifestSchema = isObject(manifest) ? manifest.schema : null;
    if (installSchema === LEGACY_EXTENSION_INSTALL_SCHEMA || manifestSchema === 'wings-extension/v1') {
      result.unmigratable.push({
        id,
        installSchema,
        manifestSchema,
        reason: `${id}: ${installSchema === LEGACY_EXTENSION_INSTALL_SCHEMA ? LEGACY_EXTENSION_INSTALL_SCHEMA : 'wings-extension/v1'} records require a reinstall (dsh-wings extensions install <path>)`,
      });
      continue;
    }
    if (installSchema === LEGACY_EXTENSION_INSTALL_V2_SCHEMA) {
      const next = { ...install, schema: EXTENSION_INSTALL_SCHEMA };
      const temp = `${installFile}.${process.pid}.${Date.now()}.tmp`;
      try {
        fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(temp, installFile);
      } catch (error) {
        try { fs.rmSync(temp, { force: true }); } catch { /* best effort */ }
        result.problems.push(`${id}: cannot rewrite install.json: ${error?.message ?? error}`);
        continue;
      }
      result.migrated.push(id);
      result.rewritten.push(id);
      continue;
    }
    if (installSchema === EXTENSION_INSTALL_SCHEMA) { result.already.push(id); continue; }
    result.problems.push(`${id}: unsupported install schema ${installSchema ?? 'missing'}`);
  }
  result.ok = result.problems.length === 0 && result.unmigratable.length === 0;
  return result;
}

export async function writeStoredExtension(root, record) {
  extensionInstallDir(root, record.id);
  let baseRoot = null;
  await transactStore(root, async (base) => {
    baseRoot = base;
    await writeStoredExtensionAt(base, record);
  }, { reason: 'extension-store-write' });
  return resolvePublicDir(root, baseRoot, 'extensions', String(record.id));
}

async function writeStoredExtensionAt(baseRoot, record) {
  const dir = extensionInstallDir(baseRoot, record.id);
  const install = {
    schema: EXTENSION_INSTALL_SCHEMA,
    id: record.id,
    version: record.version,
    source: record.source ?? null,
    baseDir: record.baseDir ?? null,
    manifestFile: record.manifestFile ?? null,
    entry: record.entry,
    config: record.config ?? {},
    configHash: record.configHash,
    enabled: record.enabled !== false,
    instanceId: record.instanceId ?? 'default',
    installedAt: record.installedAt ?? new Date().toISOString(),
    conformance: record.conformance ?? null,
  };
  await atomic(path.join(dir, 'manifest.json'), `${JSON.stringify(record.manifest, null, 2)}\n`);
  await atomic(path.join(dir, 'install.json'), `${JSON.stringify(install, null, 2)}\n`);
  return dir;
}

export async function deleteStoredExtension(root, id) {
  extensionInstallDir(root, id);
  let baseRoot = null;
  await transactStore(root, async (base) => {
    baseRoot = base;
    await deleteStoredExtensionAt(base, id);
  }, { reason: 'extension-store-delete' });
  return resolvePublicDir(root, baseRoot, 'extensions', String(id));
}

async function deleteStoredExtensionAt(baseRoot, id) {
  const dir = path.resolve(extensionInstallDir(baseRoot, id));
  const base = path.resolve(extensionsRoot(baseRoot));
  if (path.dirname(dir) !== base) throw new ExtensionError('EXTENSION_PATH_INVALID', `refusing to remove unexpected path: ${dir}`);
  await fsp.rm(dir, { recursive: true, force: true });
  return dir;
}

async function loadStoredExtension(root, id, options = {}) {
  try {
    return await withStoreRead(root, (baseRoot) => loadStoredExtensionAt(baseRoot, id, options));
  } catch (error) {
    if (isNonDirectoryRootError(error)) {
      throw new ExtensionError('EXTENSION_STORED_INVALID', `${id}: cannot read installed extension files: ${error?.message ?? error}`);
    }
    throw error;
  }
}

async function loadStoredExtensionAt(baseRoot, id, options = {}) {
  const stored = await readStoredExtensionAt(baseRoot, id);
  if (stored.error) throw new ExtensionError(stored.error.code, stored.error.message);
  const install = stored.install;
  if (typeof install.baseDir !== 'string' || !install.baseDir) {
    throw new ExtensionError('EXTENSION_INSTALL_INVALID', `${id}: install.json has no baseDir`);
  }
  const manifest = validateExtensionManifest(stored.manifest, {
    baseDir: install.baseDir,
    hostVersion: options.hostVersion,
    capabilities: options.capabilities,
    checkEntry: options.checkEntry !== false,
  });
  if (install.id !== manifest.id) throw new ExtensionError('EXTENSION_INSTALL_INVALID', `${id}: install id ${install.id} does not match manifest ${manifest.id}`);
  if (install.version !== manifest.version) throw new ExtensionError('EXTENSION_VERSION_MISMATCH', `${id}: stored version ${install.version} does not match manifest ${manifest.version}`, { stored: install.version, manifest: manifest.version });
  const config = validateExtensionConfig(install.config, manifest.configSchema);
  const configHash = extensionConfigHash(config);
  if (install.configHash !== configHash) throw new ExtensionError('EXTENSION_CONFIG_MISMATCH', `${id}: stored config hash does not match config`);
  const loaded = {
    manifest,
    baseDir: install.baseDir,
    manifestFile: install.manifestFile ?? null,
    source: install.source ?? null,
    sourceType: 'manifest',
  };
  return { stored, manifest, install, config, configHash, loaded };
}

async function installedVersions({ extensions, root, baseRoot = null, excludeId = null }) {
  const versions = new Map();
  const addConfigured = (baseDir) => {
    const { items } = readConfiguredExtensions(baseDir);
    for (const item of items) {
      if (item.enabled !== false && item.id !== excludeId) versions.set(item.id, item.version);
    }
  };
  if (baseRoot) addConfigured(baseRoot);
  else if (root) {
    try { await withStoreRead(root, (baseDir) => addConfigured(baseDir)); } catch (error) {
      if (!isNonDirectoryRootError(error)) throw error;
    }
  }
  for (const record of extensions?.installed?.values?.() ?? []) {
    if (record.id === excludeId || record.enabled === false || record.status === 'failed') continue;
    if (record.version) versions.set(record.id, record.version);
  }
  return versions;
}

async function assertDependencies(manifest, { extensions, root, baseRoot = null }) {
  const versions = await installedVersions({ extensions, root, baseRoot, excludeId: manifest.id });
  for (const [id, range] of Object.entries(manifest.dependencies ?? {})) {
    const version = versions.get(id);
    if (!version) {
      throw new ExtensionError('EXTENSION_DEPENDENCY_MISSING', `extension ${manifest.id} requires ${id}@${range}`, { dependency: id, range });
    }
    let ok = false;
    try { ok = extensionSatisfiesRange(version, range); } catch { ok = false; }
    if (!ok) {
      throw new ExtensionError('EXTENSION_DEPENDENCY_INCOMPATIBLE', `extension ${manifest.id} requires ${id}@${range}, installed ${version}`, { dependency: id, range, installed: version });
    }
  }
}

function adapterBaseChecks(adapter, protocol) {
  return [
    { name: 'registered', pass: Boolean(adapter), detail: adapter ? `adapter ${protocol} is registered` : `adapter ${protocol} is not registered` },
    { name: 'protocol', pass: adapter?.protocol === protocol, detail: `expected ${protocol}, got ${adapter?.protocol ?? 'none'}` },
    { name: 'apiVersion', pass: adapter?.apiVersion === PROTOCOL_ADAPTER_API_VERSION, detail: `adapter must set apiVersion: ${PROTOCOL_ADAPTER_API_VERSION} (got ${adapter?.apiVersion ?? 'none'})` },
    { name: 'transform', pass: typeof adapter?.transform === 'function', detail: typeof adapter?.transform === 'function' ? 'transform(body, options) is present' : 'transform(body, options) is required' },
    { name: 'extractAnswer', pass: typeof adapter?.extractAnswer === 'function', detail: typeof adapter?.extractAnswer === 'function' ? 'extractAnswer(payload) is present' : 'extractAnswer(payload) is required' },
  ];
}

/** Run manifest conformance fixtures against a live extension host context. */
export async function runConformance(manifest, extensions) {
  const fixtures = manifest?.conformance;
  if (!fixtures) return { ok: true, results: [] };
  const results = [];
  for (const fixture of fixtures.adapters ?? []) {
    const protocol = fixture.protocol;
    if (!protocolAdapterNames().includes(protocol)) {
      results.push({ kind: 'adapter', id: protocol, ok: false, checks: [{ name: 'registered', pass: false, detail: `adapter ${protocol} is not registered` }] });
      continue;
    }
    const adapter = getProtocolAdapter(protocol);
    const checks = adapterBaseChecks(adapter, protocol);
    if (fixture.samples) {
      checks.push(...checkProtocolAdapter(adapter, fixture.samples).checks.map((check) => ({ ...check, name: `samples:${check.name}` })));
    }
    if (fixture.stream) {
      checks.push(...checkProtocolStream(adapter, fixture.stream).checks.map((check) => ({ ...check, name: `stream:${check.name}` })));
    }
    results.push({ kind: 'adapter', id: protocol, ok: checks.every((check) => check.pass), checks });
  }
  for (const fixture of fixtures.backends ?? []) {
    const id = fixture.id;
    if (!backendNames().includes(id)) {
      results.push({ kind: 'backend', id, ok: false, checks: [{ name: 'registered', pass: false, detail: `backend ${id} is not registered` }] });
      continue;
    }
    try {
      const backend = await createBackend({ ctx: fixture.ctx ?? null, cfg: { mode: id, ...(fixture.config ?? {}) } });
      const report = await checkBackend(backend, { runCall: fixture.runCall === true, sample: fixture.sample ?? {} });
      results.push({ kind: 'backend', id, ok: report.ok, checks: report.checks });
    } catch (error) {
      results.push({ kind: 'backend', id, ok: false, checks: [{ name: 'backend', pass: false, detail: String(error?.message ?? error) }] });
    }
  }
  return { ok: results.every((item) => item.ok), results };
}

function validationProblems(verdict) {
  if (verdict === false) return 'validate() returned false';
  if (typeof verdict === 'string') return verdict.trim() ? verdict.trim() : null;
  if (Array.isArray(verdict) && verdict.length) {
    const messages = verdict.map((item) => (typeof item === 'string' ? item.trim() : String(item ?? ''))).filter(Boolean);
    return messages.length ? messages.join('; ') : 'validate() returned an error list';
  }
  return null;
}

async function activateExtensionModule({ extensions, loaded, manifest, resolvedConfig, env, meta, runConformanceCheck = true, isolated = false }) {
  const recording = [];
  let activated = false;
  let loadedModule = null;
  const moduleMeta = { manifest, instanceId: meta.instanceId ?? null, root: meta.root ?? null };
  try {
    const activation = await withExtensionRecording(extensions, recording, async () => {
      let module;
      const entryPath = extensionEntryPath(loaded);
      try {
        const entryUrl = pathToFileURL(entryPath);
        if (isolated === true) {
          // Preflight/verify activations need a fresh module instance.
          legacyImportCounter += 1;
          entryUrl.searchParams.set('wings-isolated', String(legacyImportCounter));
        }
        module = await import(entryUrl.href);
      } catch (error) {
        throw new ExtensionError('EXTENSION_LOAD_FAILED', `cannot load extension entry ${entryPath}: ${error?.message ?? error}`);
      }
      loadedModule = module;
      if (typeof module?.validate === 'function') {
        let verdict;
        try {
          verdict = await module.validate(manifest, resolvedConfig, moduleMeta);
        } catch (error) {
          throw new ExtensionError('EXTENSION_VALIDATION_FAILED', `extension ${manifest.id} validation failed: ${error?.message ?? error}`, { cause: String(error?.message ?? error) });
        }
        const problems = validationProblems(verdict);
        if (problems) throw new ExtensionError('EXTENSION_VALIDATION_FAILED', `extension ${manifest.id} validation failed: ${problems}`, { problems });
      }
      if (typeof module?.activate !== 'function') {
        throw new ExtensionError('EXTENSION_ACTIVATE_MISSING', `extension ${manifest.id} entry must export activate(extensions, config, meta)`);
      }
      let returned;
      try {
        returned = await module.activate(extensions, resolvedConfig, moduleMeta);
        activated = true;
      } catch (error) {
        if (error instanceof ExtensionError && (error.code === 'EXTENSION_CAPABILITY_UNDECLARED' || error.code === 'EXTENSION_VALIDATION_FAILED')) throw error;
        throw new ExtensionError('EXTENSION_ACTIVATION_FAILED', `extension ${manifest.id} activation failed: ${error?.message ?? error}`);
      }
      collectResultDisposers(returned, recording);
      const conformance = runConformanceCheck ? await runConformance(manifest, extensions) : null;
      if (conformance && !conformance.ok) {
        const problems = [];
        for (const item of conformance.results) {
          for (const check of item.checks) {
            if (!check.pass) problems.push(`${item.kind} ${item.id} ${check.name}: ${check.detail}`);
          }
        }
        throw new ExtensionError(
          'EXTENSION_CONFORMANCE_FAILED',
          `extension ${manifest.id} failed conformance: ${problems.join('; ').slice(0, 1500)}`,
          { conformance },
        );
      }
      return { module, conformance };
    }, { id: manifest.id, capabilities: new Set(manifest.capabilities ?? []) });
    return {
      module: activation.module,
      disposers: recording,
      conformance: activation.conformance,
      deactivate: typeof activation.module?.deactivate === 'function' ? activation.module.deactivate : null,
    };
  } catch (error) {
    if (activated) {
      await releaseExtension(
        { deactivate: typeof loadedModule?.deactivate === 'function' ? loadedModule.deactivate : null, disposers: recording },
        { extensions, manifest, config: resolvedConfig, meta, reason: 'rollback' },
      );
    } else {
      await disposeAll(recording);
    }
    throw error;
  }
}

async function reactivateRecord({ extensions, record, env, meta, logger = null }) {
  if (!record) return;
  if (record.enabled === false || !record.manifest || !record.baseDir) {
    extensions.installed.set(record.id, record);
    return;
  }
  try {
    const loaded = {
      manifest: record.manifest,
      baseDir: record.baseDir,
      manifestFile: record.manifestFile ?? null,
      source: record.source ?? null,
      sourceType: 'manifest',
    };
    const resolvedConfig = record.resolvedConfig ?? resolveExtensionConfig(record.config ?? {}, env);
    const activation = await activateExtensionModule({ extensions, loaded, manifest: record.manifest, resolvedConfig, env, meta, runConformanceCheck: false });
    record.disposers = activation.disposers;
    record.deactivate = activation.deactivate;
    if (meta?.root !== undefined) record.root = meta.root;
    record.status = 'active';
    record.error = null;
    extensions.installed.set(record.id, record);
  } catch (error) {
    record.disposers = [];
    record.deactivate = null;
    record.status = 'failed';
    record.error = { code: error?.code ?? 'EXTENSION_REACTIVATE_FAILED', message: String(error?.message ?? error) };
    extensions.installed.set(record.id, record);
    try { logger?.warn?.(`[wings] extension ${record.id} restore failed: ${error?.message ?? error}`); } catch { /* optional */ }
  }
}

/**
 * Install an extension from a manifest v2 directory/file.
 * Activates into the given runtime extension host; with root it persists the
 * installed copy under <root>/extensions/<id>/ and updates wings.config.json.
 */
export async function installExtension({
  extensions,
  source,
  config,
  env = process.env,
  root = null,
  instanceId = 'default',
  hostVersion,
  capabilities,
  enabled = true,
  dryRun = false,
  persist = Boolean(root),
  createHost = null,
  checkDependencies = true,
  logger = null,
} = {}) {
  if (!extensions || !(extensions.installed instanceof Map)) {
    throw new ExtensionError('EXTENSION_HOST_REQUIRED', 'extension host state is required');
  }
  if (persist && root) await withStoreRead(root, (baseRoot) => { assertConfigReady(baseRoot); });
  const loaded = loadExtensionManifest(source, { hostVersion, capabilities });
  const manifest = loaded.manifest;
  if (checkDependencies) await assertDependencies(manifest, { extensions, root });
  const storedConfig = validateExtensionConfig(config, manifest.configSchema);
  const configHash = extensionConfigHash(storedConfig);
  const resolvedConfig = resolveExtensionConfig(storedConfig, env);
  const meta = { root, instanceId, env };
  const canPreflight = typeof createHost === 'function';
  let preflight = null;
  let preflightHost = null;
  if (canPreflight) {
    preflightHost = createHost();
    try {
      preflight = await activateExtensionModule({
        extensions: preflightHost,
        loaded,
        manifest,
        resolvedConfig,
        env,
        meta,
        runConformanceCheck: true,
        isolated: true,
      });
    } finally {
      if (preflight) {
        await releaseExtension(preflight, { extensions: preflightHost, manifest, config: resolvedConfig, meta, reason: 'rollback' });
      }
    }
  }
  if (dryRun) {
    if (!canPreflight) throw new ExtensionError('EXTENSION_HOST_REQUIRED', 'dry-run verification requires a fresh extension host factory');
    return {
      ok: true,
      dryRun: true,
      id: manifest.id,
      version: manifest.version,
      manifest,
      config: storedConfig,
      configHash,
      enabled,
      conformance: preflight?.conformance ?? null,
      persisted: false,
    };
  }
  const existing = extensions.installed.get(manifest.id) ?? null;
  const installedAt = new Date().toISOString();
  let activation = null;
  let conformance = preflight?.conformance ?? null;
  if (enabled) {
    if (existing) {
      await releaseRecord(existing, { extensions, reason: 'replace', meta, logger });
      extensions.installed.delete(manifest.id);
    }
    try {
      activation = await activateExtensionModule({
        extensions,
        loaded,
        manifest,
        resolvedConfig,
        env,
        meta,
        runConformanceCheck: !canPreflight,
      });
      conformance = activation.conformance ?? conformance;
    } catch (error) {
      if (existing) await reactivateRecord({ extensions, record: existing, env, meta, logger });
      throw error;
    }
  } else if (existing) {
    await releaseRecord(existing, { extensions, reason: 'disable', meta, logger });
    extensions.installed.delete(manifest.id);
  }
  const record = {
    id: manifest.id,
    version: manifest.version,
    manifest,
    baseDir: loaded.baseDir,
    manifestFile: loaded.manifestFile ?? null,
    source: loaded.source ?? null,
    entry: manifest.entry,
    entryPath: extensionEntryPath(loaded),
    config: storedConfig,
    configHash,
    resolvedConfig,
    enabled,
    instanceId,
    root: root ?? null,
    disposers: activation?.disposers ?? [],
    deactivate: activation?.deactivate ?? null,
    conformance,
    installedAt,
    persisted: Boolean(persist && root),
    status: enabled ? 'active' : 'disabled',
    error: null,
  };
  if (persist && root) {
    try {
      let nextConfig = null;
      let committedBaseRoot = null;
      await transactStore(root, async (baseRoot) => {
        committedBaseRoot = baseRoot;
        await writeStoredExtensionAt(baseRoot, record);
        nextConfig = updateConfiguredExtensionsInBase(baseRoot, (items) => upsertItem(items, { id: manifest.id, version: manifest.version, configHash, enabled }));
      }, { reason: 'extension-install' });
      record.configRevision = nextConfig?.revision ?? null;
      record.committedBaseRoot = committedBaseRoot;
    } catch (error) {
      if (activation) await releaseExtension(activation, { extensions, manifest, config: resolvedConfig, meta, reason: 'rollback' });
      if (existing) await reactivateRecord({ extensions, record: existing, env, meta, logger });
      throw error;
    }
  }
  extensions.installed.set(manifest.id, record);
  let installedDir = null;
  if (persist && root) {
    installedDir = await resolvePublicDir(root, record.committedBaseRoot, 'extensions', manifest.id);
  }
  delete record.committedBaseRoot;
  return {
    ok: true,
    dryRun: false,
    id: manifest.id,
    version: manifest.version,
    manifest,
    config: storedConfig,
    configHash,
    enabled,
    conformance,
    persisted: record.persisted,
    installedDir,
    source: loaded.source ?? null,
    configRevision: record.configRevision ?? null,
  };
}

export async function removeExtension({
  extensions,
  id,
  root = null,
  env = process.env,
  persist = Boolean(root),
  deleteFiles = true,
  force = false,
  instanceId = 'default',
  logger = null,
} = {}) {
  const key = String(id ?? '').trim();
  if (!key) throw new ExtensionError('EXTENSION_ID_REQUIRED', 'extension id is required');
  if (!extensions || !(extensions.installed instanceof Map)) {
    throw new ExtensionError('EXTENSION_HOST_REQUIRED', 'extension host state is required');
  }
  const existing = extensions.installed.get(key) ?? null;
  let inConfig = false;
  if (root) {
    const read = await withStoreRead(root, (baseRoot) => readConfiguredExtensions(baseRoot));
    if (read.error) throw new ExtensionError('EXTENSION_CONFIG_INVALID', read.error);
    inConfig = read.items.some((item) => item.id === key);
  }
  if (!existing && !inConfig) throw new ExtensionError('EXTENSION_NOT_FOUND', `extension is not installed: ${key}`);
  if (!force) {
    const dependents = await dependentExtensions({ extensions, root, id: key });
    if (dependents.length) {
      throw new ExtensionError(
        'EXTENSION_DEPENDENCY_REQUIRED',
        `extension ${key} is required by: ${dependents.join(', ')} (use --force to remove anyway)`,
        { dependents },
      );
    }
  }
  if (existing) {
    await releaseRecord(existing, { extensions, reason: 'remove', meta: { root, instanceId, env }, logger });
    extensions.installed.delete(key);
  }
  let configUpdated = false;
  let filesRemoved = false;
  try {
    if (persist && root) {
      await transactStore(root, async (baseRoot) => {
        const nextConfig = updateConfiguredExtensionsInBase(baseRoot, (current) => {
          if (!current.some((item) => item.id === key)) return false;
          return current.filter((item) => item.id !== key);
        });
        configUpdated = nextConfig.changed;
        if (deleteFiles) {
          try {
            await deleteStoredExtensionAt(baseRoot, key);
            filesRemoved = true;
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
          }
        }
      }, { reason: 'extension-remove' });
    }
  } catch (error) {
    if (existing) await reactivateRecord({ extensions, record: existing, env, meta: { root, instanceId, env }, logger });
    throw error;
  }
  return { ok: true, id: key, deactivated: Boolean(existing), configUpdated, filesRemoved, removed: Boolean(existing || inConfig) };
}

/**
 * Validate a source manifest or an installed extension without persisting.
 * Returns a structured report instead of throwing.
 */
export async function verifyExtension({
  source = null,
  id = null,
  root = null,
  extensions = null,
  config,
  env = process.env,
  hostVersion,
  capabilities,
  createHost = null,
  instanceId = 'default',
  checkDependencies = true,
} = {}) {
  const checks = [];
  try {
    let loaded;
    let configInput = config;
    if (source) {
      loaded = loadExtensionManifest(source, { hostVersion, capabilities });
    } else if (id && root) {
      const stored = await loadStoredExtension(root, id, { hostVersion, capabilities });
      loaded = stored.loaded;
      if (configInput === undefined) configInput = stored.config;
    } else {
      throw new ExtensionError('EXTENSION_SOURCE_REQUIRED', 'verify requires a source path or an installed id with root');
    }
    const manifest = loaded.manifest;
    if (checkDependencies) await assertDependencies(manifest, { extensions, root });
    const storedConfig = validateExtensionConfig(configInput, manifest.configSchema);
    const configHash = extensionConfigHash(storedConfig);
    const resolvedConfig = resolveExtensionConfig(storedConfig, env);
    const host = extensions ?? (typeof createHost === 'function' ? createHost() : null);
    if (!host) throw new ExtensionError('EXTENSION_HOST_REQUIRED', 'verify requires an extension host');
    let activation = null;
    try {
      activation = await activateExtensionModule({
        extensions: host,
        loaded,
        manifest,
        resolvedConfig,
        env,
        meta: { root, instanceId, env },
        runConformanceCheck: true,
        isolated: true,
      });
    } finally {
      if (activation) {
        await releaseExtension(activation, {
          extensions: host,
          manifest,
          config: resolvedConfig,
          meta: { root, instanceId, env },
          reason: 'rollback',
        });
      }
    }
    checks.push({ kind: 'manifest', ok: true, detail: `${manifest.id}@${manifest.version}` });
    return {
      ok: true,
      id: manifest.id,
      version: manifest.version,
      manifest,
      config: storedConfig,
      configHash,
      conformance: activation?.conformance ?? null,
      checks,
    };
  } catch (error) {
    const code = error?.code ?? 'EXTENSION_VERIFY_FAILED';
    checks.push({ kind: 'error', ok: false, code, detail: String(error?.message ?? error) });
    return {
      ok: false,
      id: id ?? null,
      error: { code, message: String(error?.message ?? error) },
      ...(error?.details?.conformance ? { conformance: error.details.conformance } : {}),
      checks,
    };
  }
}

/** Inspect persisted extensions in the current generation without activating modules. */
export async function inspectExtensionStore({ root, env = process.env, hostVersion, capabilities } = {}) {
  if (!root) return { items: [], configured: 0, orphans: 0 };
  try {
    // Diagnostics must not initialize a store generation on an untouched root.
    const manifest = await readStoreManifest(root).catch(() => null);
    if (!manifest) {
      const { items: configured, error } = readConfiguredExtensions(root);
      const items = configured.map((item) => {
        const missing = item.enabled !== false;
        const message = `${item.id}: installed extension files are missing under ${storeCurrentDir(root)}/extensions/${item.id}`;
        return {
          id: item.id, version: item.version, configHash: item.configHash, enabled: item.enabled !== false,
          persisted: true, active: false, status: item.enabled === false ? 'disabled' : 'failed',
          source: null, installedAt: null, manifestSchema: null, capabilities: [], problems: missing ? [message] : [],
          ...(missing ? { error: { code: 'EXTENSION_STORED_MISSING', message } } : {}),
        };
      });
      return { items, configured: configured.length, orphans: 0, error: error ?? null };
    }
    return await withStoreRead(root, (baseRoot) => inspectExtensionStoreAt(baseRoot, { env, hostVersion, capabilities }));
  } catch (error) {
    if (error?.code === 'ENOTDIR' || error?.code === 'ENOENT') {
      return { items: [], configured: 0, orphans: 0, error: String(error?.message ?? error) };
    }
    throw error;
  }
}

async function inspectExtensionStoreAt(baseRoot, { env = process.env, hostVersion, capabilities } = {}) {
  const { items: configured, error } = readConfiguredExtensions(baseRoot);
  const items = [];
  const byId = new Map();
  for (const item of configured) {
    const row = {
      id: item.id,
      version: item.version,
      configHash: item.configHash,
      enabled: item.enabled !== false,
      persisted: true,
      active: false,
      status: item.enabled === false ? 'disabled' : 'installed',
      source: null,
      installedAt: null,
      manifestSchema: null,
      capabilities: [],
      problems: [],
    };
    try {
      const stored = await loadStoredExtensionAt(baseRoot, item.id, { hostVersion, capabilities });
      const { manifest, install, configHash } = stored;
      row.version = manifest.version;
      row.source = install.source ?? null;
      row.installedAt = install.installedAt ?? null;
      row.manifestSchema = manifest.schema;
      row.capabilities = [...manifest.capabilities];
      row.conformance = install.conformance ?? null;
      row.enabled = item.enabled !== false && install.enabled !== false;
      if (item.version !== manifest.version) row.problems.push(`config version ${item.version} != manifest ${manifest.version}`);
      if (item.configHash !== configHash) row.problems.push('config hash does not match wings.config.json');
      if (item.enabled !== false && install.enabled === false) row.problems.push('config enables extension but installed record is disabled');
      if (item.enabled === false) row.status = 'disabled';
      const dependencyProblems = extraProblems(manifest, configured, item);
      if (dependencyProblems.length) row.problems.push(...dependencyProblems);
      if (row.problems.length) row.status = 'failed';
    } catch (caught) {
      row.status = 'failed';
      row.error = { code: caught?.code ?? 'EXTENSION_INVALID', message: String(caught?.message ?? caught) };
      row.problems.push(row.error.message);
    }
    items.push(row);
    byId.set(row.id, row);
  }
  let orphans = 0;
  const base = extensionsRoot(baseRoot);
  let entries = [];
  try { entries = await fsp.readdir(base, { withFileTypes: true }); } catch { entries = []; }
  for (const entry of entries) {
    if (!entry.isDirectory() || byId.has(entry.name) || !ID_PATTERN.test(entry.name)) continue;
    orphans += 1;
    const row = {
      id: entry.name,
      version: null,
      configHash: null,
      enabled: false,
      persisted: false,
      active: false,
      status: 'orphan',
      source: null,
      installedAt: null,
      manifestSchema: null,
      capabilities: [],
      problems: ['installed directory is not listed in wings.config.json extensions'],
    };
    try {
      const stored = await readStoredExtensionAt(baseRoot, entry.name);
      if (stored.error) throw new ExtensionError(stored.error.code, stored.error.message);
      row.version = stored.manifest?.version ?? stored.install?.version ?? null;
      row.source = stored.install?.source ?? null;
      row.installedAt = stored.install?.installedAt ?? null;
      row.manifestSchema = stored.manifest?.schema ?? null;
    } catch (caught) {
      row.error = { code: caught?.code ?? 'EXTENSION_ORPHAN_INVALID', message: String(caught?.message ?? caught) };
      row.problems.push(row.error.message);
    }
    items.push(row);
    byId.set(row.id, row);
  }
  return { items, configured: configured.length, orphans, error: error ?? null };
}

function extraProblems(manifest, configured, self) {
  const problems = [];
  const versions = new Map();
  for (const item of configured) {
    if (item.enabled !== false && item.id !== self.id) versions.set(item.id, item.version);
  }
  for (const [id, range] of Object.entries(manifest.dependencies ?? {})) {
    const version = versions.get(id);
    if (!version) problems.push(`missing dependency ${id}@${range}`);
    else {
      let ok = false;
      try { ok = extensionSatisfiesRange(version, range); } catch { ok = false; }
      if (!ok) problems.push(`dependency ${id}@${range} does not match installed ${version}`);
    }
  }
  return problems;
}

async function dependentExtensions({ extensions, root, id }) {
  const dependents = [];
  for (const record of extensions?.installed?.values?.() ?? []) {
    if (record.id === id || record.enabled === false || record.status === 'failed' || !record.manifest) continue;
    if (record.manifest.dependencies?.[id]) dependents.push(record.id);
  }
  if (root) {
    try {
      await withStoreRead(root, async (baseRoot) => {
        const { items } = readConfiguredExtensions(baseRoot);
        for (const item of items) {
          if (item.id === id || item.enabled === false || dependents.includes(item.id)) continue;
          const active = extensions?.installed?.get?.(item.id);
          if (active?.status === 'active') continue;
          try {
            const stored = await loadStoredExtensionAt(baseRoot, item.id, { checkEntry: false });
            if (stored.manifest.dependencies?.[id]) dependents.push(item.id);
          } catch { /* a broken dependent does not block removal */ }
        }
      });
    } catch (error) {
      if (!isNonDirectoryRootError(error)) throw error;
    }
  }
  return dependents;
}

/** Startup/route view: persisted store merged with the runtime host's active records. */
export async function listExtensions({ extensions = null, root = null, env = process.env, hostVersion, capabilities, instanceId = 'default' } = {}) {
  const store = await inspectExtensionStore({ root, env, hostVersion, capabilities });
  const byId = new Map(store.items.map((item) => [item.id, { ...item, problems: [...(item.problems ?? [])] }]));
  for (const record of extensions?.installed?.values?.() ?? []) {
    const existing = byId.get(record.id) ?? {
      id: record.id,
      version: record.version ?? null,
      configHash: record.configHash ?? null,
      enabled: record.enabled !== false,
      persisted: record.persisted === true,
      active: false,
      status: 'active',
      source: record.source ?? null,
      installedAt: record.installedAt ?? null,
      manifestSchema: record.manifest?.schema ?? null,
      capabilities: [...(record.manifest?.capabilities ?? [])],
      problems: [],
    };
    existing.enabled = record.enabled !== false;
    existing.inProcess = true;
    existing.active = record.status !== 'failed' && record.enabled !== false;
    existing.status = record.status === 'failed' || record.error ? 'failed' : record.enabled === false ? 'disabled' : 'active';
    existing.version = record.version ?? existing.version;
    existing.configHash = record.configHash ?? existing.configHash;
    existing.source = record.source ?? existing.source;
    existing.conformance = record.conformance ?? existing.conformance ?? null;
    if (record.error) {
      existing.error = record.error;
      existing.problems = [...new Set([...(existing.problems ?? []), record.error.message])];
    }
    if (record.status === 'disabled' && existing.status === 'active') existing.status = 'disabled';
    byId.set(record.id, existing);
  }
  const items = [...byId.values()];
  return {
    instance: instanceId ?? 'default',
    root: root ?? null,
    count: items.length,
    active: items.filter((item) => item.status === 'active').length,
    failed: items.filter((item) => item.status === 'failed').length,
    items,
  };
}

/**
 * Activate enabled extensions from wings.config.json for a runtime host.
 * Failures are recorded per id and never abort the host startup.
 */
export async function syncInstalledExtensions({
  extensions,
  root = null,
  instanceId = 'default',
  env = process.env,
  hostVersion,
  capabilities,
  createHost = null,
  logger = null,
} = {}) {
  const summary = { configured: 0, loaded: [], failed: [], skipped: [] };
  if (!extensions || !(extensions.installed instanceof Map) || !root) return summary;
  // Read-only startup sync must not create a store generation as a side effect
  // (a background attach must not race a caller removing the data root).
  const manifest = await readStoreManifest(root).catch(() => null);
  if (!manifest) {
    const { items } = readConfiguredExtensions(root);
    summary.configured = items.length;
    for (const item of items) {
      if (item.enabled === false) { summary.skipped.push(item.id); continue; }
      const message = `${item.id}: installed extension files are missing under ${storeCurrentDir(root)}/extensions/${item.id}`;
      extensions.installed.set(item.id, {
        id: item.id, version: item.version ?? null, manifest: null, baseDir: null, manifestFile: null, source: null,
        entry: null, entryPath: null, config: null, configHash: item.configHash ?? null, resolvedConfig: null,
        enabled: true, instanceId, root: root ?? null, disposers: [], deactivate: null, conformance: null,
        installedAt: null, persisted: true, status: 'failed', error: { code: 'EXTENSION_STORED_MISSING', message },
      });
      summary.failed.push({ id: item.id, code: 'EXTENSION_STORED_MISSING', message });
      try { logger?.warn?.(`[wings] extension ${item.id} failed: ${message}`); } catch { /* optional */ }
    }
    return summary;
  }
  try {
    return await withStoreRead(root, (baseRoot) => syncInstalledExtensionsAt(baseRoot, {
      extensions,
      root,
      instanceId,
      env,
      hostVersion,
      capabilities,
      logger,
      summary,
    }));
  } catch (error) {
    if (isNonDirectoryRootError(error)) {
      summary.error = String(error?.message ?? error);
      return summary;
    }
    throw error;
  }
}

async function syncInstalledExtensionsAt(baseRoot, {
  extensions,
  root,
  instanceId = 'default',
  env = process.env,
  hostVersion,
  capabilities,
  logger = null,
  summary,
}) {
  const { items, error } = readConfiguredExtensions(baseRoot);
  if (error) {
    summary.error = error;
    return summary;
  }
  summary.configured = items.length;
  const pending = [];
  for (const item of items) {
    if (item.enabled === false) { summary.skipped.push(item.id); continue; }
    if (extensions.installed.get(item.id)?.status === 'active') { summary.skipped.push(item.id); continue; }
    pending.push(item);
  }
  const failedIds = new Set();
  const recordFailure = (item, caught) => {
    const code = caught?.code ?? 'EXTENSION_SYNC_FAILED';
    const message = String(caught?.message ?? caught);
    extensions.installed.set(item.id, {
      id: item.id,
      version: item.version ?? null,
      manifest: caught?.details?.manifest ?? null,
      baseDir: null,
      manifestFile: null,
      source: null,
      entry: null,
      entryPath: null,
      config: null,
      configHash: item.configHash ?? null,
      resolvedConfig: null,
      enabled: true,
      instanceId,
      root: root ?? null,
      disposers: [],
      deactivate: null,
      conformance: caught?.details?.conformance ?? null,
      installedAt: null,
      persisted: true,
      status: 'failed',
      error: { code, message },
    });
    failedIds.add(item.id);
    summary.failed.push({ id: item.id, code, message });
    try { logger?.warn?.(`[wings] extension ${item.id} failed: ${message}`); } catch { /* optional */ }
  };
  let work = pending;
  for (let pass = 0; pass < Math.max(1, pending.length); pass += 1) {
    if (!work.length) break;
    const retry = [];
    for (const item of work) {
      try {
        await assertDependencies(
          (await loadStoredExtensionAt(baseRoot, item.id, { hostVersion, capabilities })).manifest,
          { extensions, root, baseRoot },
        );
      } catch (caught) {
        if (caught instanceof ExtensionError && caught.code.startsWith('EXTENSION_DEPENDENCY')) {
          retry.push(item);
          continue;
        }
        recordFailure(item, caught);
        continue;
      }
      let loaded;
      try {
        const stored = await loadStoredExtensionAt(baseRoot, item.id, { hostVersion, capabilities });
        loaded = stored.loaded;
        if (item.version !== loaded.manifest.version) {
          throw new ExtensionError('EXTENSION_VERSION_MISMATCH', `${item.id}: config version ${item.version} does not match manifest ${loaded.manifest.version}`);
        }
        const itemConfigHash = extensionConfigHash(stored.config);
        if (item.configHash !== itemConfigHash || stored.install.configHash !== itemConfigHash) {
          throw new ExtensionError('EXTENSION_CONFIG_MISMATCH', `${item.id}: config hash in wings.config.json or install.json does not match stored config`);
        }
        const resolvedConfig = resolveExtensionConfig(stored.config, env);
        const activation = await activateExtensionModule({
          extensions,
          loaded,
          manifest: loaded.manifest,
          resolvedConfig,
          env,
          meta: { root, instanceId, env },
          runConformanceCheck: true,
        });
        const manifest = loaded.manifest;
        extensions.installed.set(item.id, {
          id: manifest.id,
          version: manifest.version,
          manifest,
          baseDir: loaded.baseDir,
          manifestFile: loaded.manifestFile ?? null,
          source: loaded.source ?? null,
          entry: manifest.entry,
          entryPath: extensionEntryPath(loaded),
          config: stored.config,
          configHash: itemConfigHash,
          resolvedConfig,
          enabled: true,
          instanceId,
          root: root ?? null,
          disposers: activation.disposers,
          deactivate: activation.deactivate,
          conformance: activation.conformance,
          installedAt: stored.install.installedAt ?? null,
          persisted: true,
          status: 'active',
          error: null,
        });
        summary.loaded.push(item.id);
      } catch (caught) {
        if (caught instanceof ExtensionError && caught.code.startsWith('EXTENSION_DEPENDENCY')) {
          retry.push(item);
          continue;
        }
        if (caught?.details && !caught.details.manifest && loaded) caught.details.manifest = loaded.manifest;
        recordFailure(item, caught);
      }
    }
    if (retry.length === work.length && pass > 0) {
      for (const item of retry) {
        recordFailure(item, new ExtensionError('EXTENSION_DEPENDENCY_MISSING', `${item.id}: dependencies could not be satisfied`));
      }
      break;
    }
    work = retry;
  }
  // Remaining pending items that failed dependency resolution in the final pass.
  for (const item of work) {
    if (extensions.installed.get(item.id)?.status === 'active') continue;
    if (failedIds.has(item.id)) continue;
    try {
      const stored = await loadStoredExtensionAt(baseRoot, item.id, { hostVersion, capabilities });
      await assertDependencies(stored.manifest, { extensions, root, baseRoot });
    } catch (caught) {
      recordFailure(item, caught);
    }
  }
  return summary;
}
