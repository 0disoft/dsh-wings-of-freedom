/**
 * Wings ecosystem packs (wings-pack/v2).
 *
 * A pack is an offline, versioned, content-hashed bundle of extensions,
 * policy packs, corpora, and evaluation fixtures. Files are verified against
 * the manifest hashes, copied to the Store v2 packs/<id>/<version>/ tree, and
 * recorded in wings.config.json packs plus an optional lockfile. Signatures
 * use Node's built-in Ed25519 (detached wings-pack.sig.json or inline
 * manifest.signature). Pre-migration signatures made over v1-schema manifests
 * remain valid after schema upgrade.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { isSafePathSegment } from './paths.js';
import { readWingsConfig, writeWingsConfig, updateWingsConfig, WINGS_CONFIG_VERSION, WINGS_CONFIG_FILE, PACK_CONFIG_SCHEMA } from './config-schema.js';
import { extensionSatisfiesRange, extensionEntryPath, loadExtensionManifest } from './extension-manifest.js';
import { installExtension, removeExtension, readStoredExtension, readConfiguredExtensions } from './extension-lifecycle.js';
import { createExtensionHost } from './extension-host.js';
import { loadPolicyPackFile, normalizePolicyPack } from './policy-pack.js';
import { KERNEL_VERSION } from './kernel.js';
import { readStoreManifest, transactStore, withStoreRead, storeCurrentDir } from './store-v2.js';

export const PACK_SCHEMA = 'wings-pack/v2';
export const PACK_VERSION = 2;
export const PACK_SCHEMA_V1 = 'wings-pack/v1';
export const PACK_MANIFEST_FILE = 'wings-pack.json';
export const PACK_SIGNATURE_FILE = 'wings-pack.sig.json';
export const PACK_SIGNATURE_SCHEMA = 'wings-pack-signature/v1';
export const PACK_LOCK_FILE = 'wings-pack-lock.json';
export const PACK_LOCK_SCHEMA = 'wings-pack-lock/v2';
export { PACK_CONFIG_SCHEMA };
export const PACK_INSTALL_SCHEMA = 'wings-pack-install/v2';
const PACK_LOCK_SCHEMA_V1 = 'wings-pack-lock/v1';
const PACK_INSTALL_SCHEMA_V1 = 'wings-pack-install/v1';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE_META = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'));
export const PLUGIN_VERSION = String(PACKAGE_META.version ?? '0.0.0');
const PACK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PACK_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nowIso = () => new Date().toISOString();

export class PackError extends Error {
  constructor(message, code = 'PACK_ERROR', status = 400, details = null) {
    super(message);
    this.name = 'PackError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (isObject(value)) {
    return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value ?? null);
}

function publicRootPath(root) {
  const resolved = path.resolve(String(root));
  const current = storeCurrentDir(resolved);
  return fs.existsSync(current) ? current : resolved;
}

export function packsRoot(root) {
  return root ? path.join(publicRootPath(root), 'packs') : null;
}

export function packLockPath(root) {
  return root ? path.join(publicRootPath(root), PACK_LOCK_FILE) : null;
}

function packsRootAt(baseRoot) {
  return path.join(baseRoot, 'packs');
}

function packLockPathAt(baseRoot) {
  return path.join(baseRoot, PACK_LOCK_FILE);
}

function packDirAt(baseRoot, id, version) {
  return path.join(packsRootAt(baseRoot), safePackSegment(id, 'pack id'), safePackSegment(version, 'pack version'));
}

function safePackSegment(value, label) {
  if (!isSafePathSegment(value)) throw new PackError(label + ' is not a safe path segment: ' + JSON.stringify(value), 'PACK_PATH_INVALID', 400);
  return String(value).trim();
}

export function packDir(root, id, version) {
  return path.join(packsRoot(root), safePackSegment(id, 'pack id'), safePackSegment(version, 'pack version'));
}

export function normalizeRelativePath(value, label = 'file path', { allowDot = false } = {}) {
  if (typeof value !== 'string') throw new PackError(label + ' must be a string', 'PACK_PATH_INVALID', 400);
  let raw = value.trim();
  while (raw.startsWith('./')) raw = raw.slice(2);
  if (allowDot && (raw === '.' || raw === '')) return '.';
  if (allowDot) raw = raw.replace(/\/+$/, '');
  if (!raw || raw.includes('\\') || raw.includes('\0') || raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
    throw new PackError(label + ' must be a safe relative path: ' + JSON.stringify(value), 'PACK_PATH_INVALID', 400);
  }
  const parts = raw.split('/');
  for (const part of parts) {
    if (!isSafePathSegment(part)) throw new PackError(label + ' must be a safe relative path: ' + JSON.stringify(value), 'PACK_PATH_INVALID', 400);
  }
  return parts.join('/');
}

function safeJoin(base, relative, label = 'file path', { allowDot = false } = {}) {
  const rel = normalizeRelativePath(relative, label, { allowDot });
  const resolvedBase = path.resolve(base);
  if (rel === '.') return resolvedBase;
  const absolute = path.resolve(resolvedBase, ...rel.split('/'));
  const relativeCheck = path.relative(resolvedBase, absolute);
  if (!relativeCheck || relativeCheck.startsWith('..') || path.isAbsolute(relativeCheck)) {
    throw new PackError(label + ' escapes the pack directory: ' + relative, 'PACK_PATH_INVALID', 400);
  }
  return absolute;
}

export function normalizePackEngines(engines, { env = process.env, pluginVersion = PLUGIN_VERSION, dshVersion, hostVersion } = {}) {
  if (engines === undefined || engines === null) return { engines: {}, warnings: [] };
  let source = engines;
  if (typeof source === 'string') source = { wings: source };
  if (!isObject(source)) throw new PackError('pack engines must be an object', 'PACK_MANIFEST_INVALID', 400);
  const normalized = {};
  const warnings = [];
  const currentFor = (key) => {
    if (key === 'node') return process.versions.node;
    if (key === 'wings' || key === 'plugin' || key === 'package') return pluginVersion;
    if (key === 'kernel') return KERNEL_VERSION;
    if (key === 'dsh') return dshVersion ?? hostVersion ?? env?.DSH_VERSION ?? PACKAGE_META.dshTarget ?? null;
    return null;
  };
  for (const key of Object.keys(source).sort()) {
    const range = source[key];
    if (typeof range !== 'string' || !range.trim()) throw new PackError('pack engines.' + key + ' must be a non-empty semver range', 'PACK_ENGINE_INVALID', 400);
    normalized[key] = range.trim();
    try {
      extensionSatisfiesRange('0.0.0', normalized[key]);
    } catch {
      throw new PackError('pack engines.' + key + ' is not a valid semver range: ' + normalized[key], 'PACK_ENGINE_INVALID', 400);
    }
    const current = currentFor(key);
    if (current === null || current === undefined) {
      warnings.push('pack engines.' + key + ' cannot be checked in this environment');
      continue;
    }
    let ok = false;
    try { ok = extensionSatisfiesRange(String(current), normalized[key]); } catch { ok = false; }
    if (!ok) {
      throw new PackError(
        'pack requires ' + key + ' ' + normalized[key] + ' (current ' + current + ')',
        'PACK_ENGINE_MISMATCH',
        409,
        { engine: key, required: normalized[key], current },
      );
    }
  }
  return { engines: normalized, warnings };
}

function normalizeFileMap(files) {
  if (!isObject(files)) throw new PackError('pack files must be an object of path -> sha256', 'PACK_MANIFEST_INVALID', 400);
  const entries = [];
  for (const [rawPath, rawHash] of Object.entries(files)) {
    const rel = normalizeRelativePath(rawPath, 'files path');
    const hash = String(isObject(rawHash) ? (rawHash.sha256 ?? rawHash.hash ?? '') : (rawHash ?? '')).trim().toLowerCase();
    if (!SHA256_PATTERN.test(hash)) throw new PackError('files.' + rel + ' must be a sha256 hex digest', 'PACK_MANIFEST_INVALID', 400);
    entries.push([rel, hash]);
  }
  entries.sort(([a], [b]) => a.localeCompare(b));
  return Object.fromEntries(entries);
}

function normalizeComponentList(value, type) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new PackError('pack ' + type + ' must be an array', 'PACK_MANIFEST_INVALID', 400);
  return value.map((item, index) => {
    const label = type + '[' + index + ']';
    const allowDot = type === 'extensions';
    if (typeof item === 'string') {
      return { path: normalizeRelativePath(item, label, { allowDot }) };
    }
    if (!isObject(item)) throw new PackError(label + ' must be a string or object', 'PACK_MANIFEST_INVALID', 400);
    const out = { ...item };
    const pathValue = item.path ?? item.file ?? (item.dir !== undefined ? item.dir : item.source);
    if (pathValue !== undefined && pathValue !== null) {
      const key = item.path !== undefined ? 'path' : item.file !== undefined ? 'file' : item.dir !== undefined ? 'dir' : 'source';
      out[key] = normalizeRelativePath(pathValue, label + '.' + key, { allowDot });
    }
    if (out.id !== undefined && (typeof out.id !== 'string' || !out.id.trim())) throw new PackError(label + '.id must be a non-empty string', 'PACK_MANIFEST_INVALID', 400);
    if (out.version !== undefined && (typeof out.version !== 'string' && typeof out.version !== 'number')) throw new PackError(label + '.version must be a string or number', 'PACK_MANIFEST_INVALID', 400);
    if (out.enabled !== undefined && typeof out.enabled !== 'boolean') throw new PackError(label + '.enabled must be a boolean', 'PACK_MANIFEST_INVALID', 400);
    return out;
  });
}

export function normalizePackManifest(raw, options = {}) {
  if (!isObject(raw)) throw new PackError('pack manifest must be an object', 'PACK_MANIFEST_INVALID', 400);
  const legacySchema = options.allowLegacySchema === true && raw.schema === PACK_SCHEMA_V1;
  if (raw.schema !== undefined && raw.schema !== PACK_SCHEMA && !legacySchema) {
    throw new PackError('pack manifest schema must be ' + PACK_SCHEMA, 'PACK_MANIFEST_INVALID', 400);
  }
  const id = String(raw.id ?? '').trim();
  if (!PACK_ID_PATTERN.test(id)) throw new PackError('pack id is invalid: ' + JSON.stringify(raw.id), 'PACK_MANIFEST_INVALID', 400);
  const version = String(raw.version ?? '').trim();
  if (!PACK_VERSION_PATTERN.test(version)) throw new PackError('pack version is invalid: ' + JSON.stringify(raw.version), 'PACK_MANIFEST_INVALID', 400);
  let engines;
  if (options.checkEngines === false) {
    const source = typeof raw.engines === 'string' ? { wings: raw.engines } : (isObject(raw.engines) ? raw.engines : {});
    engines = Object.fromEntries(Object.entries(source).map(([key, value]) => [key, String(value)]));
  } else {
    engines = normalizePackEngines(raw.engines, options).engines;
  }
  const files = normalizeFileMap(raw.files ?? {});
  const extensions = normalizeComponentList(raw.extensions, 'extensions');
  const policyPacks = normalizeComponentList(raw.policyPacks, 'policyPacks');
  const corpora = normalizeComponentList(raw.corpora, 'corpora');
  const evalFixtures = normalizeComponentList(raw.evalFixtures, 'evalFixtures');
  const normalized = {
    ...raw,
    schema: legacySchema ? PACK_SCHEMA_V1 : PACK_SCHEMA,
    id,
    version,
    engines,
    extensions,
    policyPacks,
    corpora,
    evalFixtures,
    files,
  };
  if (raw.name !== undefined) normalized.name = String(raw.name);
  if (raw.description !== undefined) normalized.description = String(raw.description);
  return normalized;
}

function unsignedManifest(manifest) {
  if (!isObject(manifest)) return manifest;
  const copy = { ...manifest };
  delete copy.signature;
  return copy;
}

export function packHash(manifest) {
  return sha256(canonicalJson(unsignedManifest(manifest)));
}

export const computePackHash = packHash;

function signingPayloads(manifest) {
  const payloads = [];
  const add = (value) => {
    try { payloads.push(canonicalJson(unsignedManifest(value))); } catch { /* ignore */ }
  };
  add(manifest);
  if (isObject(manifest) && manifest.schema === PACK_SCHEMA) {
    const legacyRaw = { ...unsignedManifest(manifest), schema: PACK_SCHEMA_V1 };
    add(legacyRaw);
    try {
      add(normalizePackManifest(legacyRaw, { checkEngines: false, allowLegacySchema: true }));
    } catch { /* raw manifests with invalid fields are only checked with the raw payload */ }
  }
  try {
    add(normalizePackManifest(manifest, { checkEngines: false }));
  } catch { /* raw manifests with invalid fields are only checked with the raw payload */ }
  return [...new Set(payloads)];
}

export function normalizePackSignature(signature) {
  if (!isObject(signature)) throw new PackError('pack signature must be an object', 'PACK_SIGNATURE_INVALID', 400);
  if (signature.schema !== undefined && signature.schema !== PACK_SIGNATURE_SCHEMA) {
    throw new PackError('pack signature schema must be ' + PACK_SIGNATURE_SCHEMA, 'PACK_SIGNATURE_INVALID', 400);
  }
  const algorithm = String(signature.algorithm ?? '').toLowerCase();
  if (algorithm !== 'ed25519') throw new PackError('pack signature algorithm must be ed25519', 'PACK_SIGNATURE_INVALID', 400);
  const sig = String(signature.signature ?? '').trim();
  if (!sig || !/^[A-Za-z0-9+/]+={0,2}$/.test(sig)) throw new PackError('pack signature value is invalid', 'PACK_SIGNATURE_INVALID', 400);
  const publicKey = String(signature.publicKey ?? '').trim();
  if (!publicKey) throw new PackError('pack signature publicKey is required', 'PACK_SIGNATURE_INVALID', 400);
  return {
    schema: PACK_SIGNATURE_SCHEMA,
    algorithm: 'ed25519',
    keyId: signature.keyId === undefined || signature.keyId === null || signature.keyId === '' ? 'default' : String(signature.keyId),
    publicKey,
    signature: sig,
    signedAt: typeof signature.signedAt === 'string' ? signature.signedAt : null,
  };
}

function normalizeKeyInput(key, kind, { allowFile = true } = {}) {
  if (key && typeof key === 'object' && key.type) return key;
  let material = key;
  if (typeof material === 'string') {
    const text = material.trim();
    if (allowFile && !text.includes('BEGIN') && fs.existsSync(text)) material = fs.readFileSync(text, 'utf8');
    material = String(material).trim();
    if (text.includes('BEGIN')) {
      return kind === 'private' ? createPrivateKey(material) : createPublicKey(material);
    }
    if (kind === 'public') {
      try { return createPublicKey({ key: Buffer.from(material, 'base64'), format: 'der', type: 'spki' }); } catch { /* fall through */ }
    }
  }
  if (Buffer.isBuffer(material)) material = material.toString('utf8').trim();
  try {
    return kind === 'private' ? createPrivateKey(material) : createPublicKey(material);
  } catch (error) {
    throw new PackError('invalid ' + kind + ' key: ' + (error?.message ?? error), 'PACK_KEY_INVALID', 400);
  }
}

export function generatePackKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

async function readJsonFile(file, label) {
  let rawText;
  try { rawText = await fsp.readFile(file, 'utf8'); } catch (error) {
    throw new PackError('cannot read ' + label + ' ' + file + ': ' + (error?.message ?? error), 'PACK_FILE_MISSING', 400);
  }
  try { return { raw: JSON.parse(rawText), rawText }; } catch (error) {
    throw new PackError(label + ' is not valid JSON: ' + (error?.message ?? error), 'PACK_MANIFEST_INVALID', 400);
  }
}

export async function readPackManifest(input, options = {}) {
  let file = path.resolve(String(input));
  let stat = await fsp.stat(file).catch(() => null);
  if (stat?.isDirectory()) {
    file = path.join(file, PACK_MANIFEST_FILE);
    stat = await fsp.stat(file).catch(() => null);
  }
  if (!stat || !stat.isFile()) throw new PackError('pack manifest not found: ' + file, 'PACK_MANIFEST_MISSING', 404);
  const { raw, rawText } = await readJsonFile(file, 'pack manifest');
  const manifest = normalizePackManifest(raw, { ...options, baseDir: path.dirname(file) });
  return { dir: path.dirname(file), manifestFile: file, raw, rawText, manifest };
}

export async function readPackSignatureFile(dir) {
  for (const name of [PACK_SIGNATURE_FILE, 'wings-pack.sig']) {
    const file = path.join(dir, name);
    try {
      const raw = await fsp.readFile(file, 'utf8');
      return { file, signature: JSON.parse(raw) };
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw new PackError(name + ' is not valid JSON: ' + (error?.message ?? error), 'PACK_SIGNATURE_INVALID', 400);
    }
  }
  return { file: null, signature: null };
}

export async function signPack({ packDir: packPath, manifest: manifestInput = null, privateKey, keyId = 'default', inline = true, out = null } = {}) {
  if (!privateKey) throw new PackError('private key is required to sign a pack', 'PACK_KEY_MISSING', 400);
  let dir = null;
  let raw = manifestInput;
  let manifestFile = null;
  if (packPath) {
    const loaded = await readPackManifest(packPath);
    dir = loaded.dir;
    manifestFile = loaded.manifestFile;
    raw = loaded.raw;
  } else if (isObject(manifestInput)) {
    dir = process.cwd();
  } else {
    throw new PackError('pack path or manifest is required to sign a pack', 'PACK_MANIFEST_MISSING', 400);
  }
  const normalized = normalizePackManifest(raw, { checkEngines: false });
  const payload = canonicalJson(unsignedManifest(raw));
  const privateObj = normalizeKeyInput(privateKey, 'private');
  const signatureBytes = cryptoSign(null, Buffer.from(payload, 'utf8'), privateObj);
  const publicKey = createPublicKey(privateObj).export({ type: 'spki', format: 'pem' }).toString();
  const signature = {
    schema: PACK_SIGNATURE_SCHEMA,
    algorithm: 'ed25519',
    keyId: String(keyId ?? 'default'),
    publicKey,
    signature: signatureBytes.toString('base64'),
    signedAt: nowIso(),
  };
  const signatureFile = out ? path.resolve(String(out)) : path.join(dir, PACK_SIGNATURE_FILE);
  await writePackOutput(signatureFile, JSON.stringify(signature, null, 2) + '\n', { mode: 0o644 });
  let inlineWritten = false;
  if (inline && manifestFile) {
    const manifestRel = path.relative(dir, manifestFile).split(path.sep).join('/');
    const listsManifest = Object.prototype.hasOwnProperty.call(normalized.files ?? {}, manifestRel);
    if (!listsManifest) {
      const next = { ...raw, signature };
      await writePackOutput(manifestFile, JSON.stringify(next, null, 2) + '\n', { mode: 0o644 });
      inlineWritten = true;
    }
  }
  return {
    ok: true,
    signature,
    signatureFile,
    manifestFile,
    inline: inlineWritten,
    payloadSha256: sha256(payload),
  };
}

export const signPackManifest = signPack;

async function writePackOutput(file, content, { mode = 0o644 } = {}) {
  let stat = null;
  try { stat = await fsp.lstat(file); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  if (stat && stat.isSymbolicLink()) {
    throw new PackError('refusing to write pack output through symlink: ' + file, 'PACK_PATH_INVALID', 400);
  }
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await fsp.writeFile(temp, content, { encoding: 'utf8', mode });
    await fsp.rename(temp, file);
  } catch (error) {
    await fsp.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

export function verifyPackSignature({ manifest, packDir: packPath = null, signature = null, publicKey = null, requireSignature = false } = {}) {
  let candidate = signature;
  let source = 'argument';
  if (!candidate && isObject(manifest) && isObject(manifest.signature)) {
    candidate = manifest.signature;
    source = 'manifest';
  }
  if (!candidate && packPath) {
    const file = [PACK_SIGNATURE_FILE, 'wings-pack.sig'].map((name) => path.join(packPath, name)).find((item) => fs.existsSync(item));
    if (file) {
      try { candidate = JSON.parse(fs.readFileSync(file, 'utf8')); source = file; } catch (error) {
        return { present: true, ok: false, status: 'invalid', algorithm: 'ed25519', keyId: null, reason: 'signature file is invalid JSON: ' + (error?.message ?? error) };
      }
    }
  }
  if (!candidate) {
    return {
      present: false,
      ok: !requireSignature,
      status: requireSignature ? 'missing' : 'absent',
      algorithm: 'ed25519',
      keyId: null,
      reason: requireSignature ? 'a signature is required for this pack' : null,
    };
  }
  let normalized;
  try { normalized = normalizePackSignature(candidate); } catch (error) {
    return { present: true, ok: false, status: 'invalid', algorithm: candidate?.algorithm ?? null, keyId: candidate?.keyId ?? null, reason: error?.message ?? String(error) };
  }
  let key;
  try { key = normalizeKeyInput(publicKey ?? normalized.publicKey, 'public', { allowFile: Boolean(publicKey) }); } catch (error) {
    return { present: true, ok: false, status: 'invalid', algorithm: 'ed25519', keyId: normalized.keyId, reason: error?.message ?? String(error), source };
  }
  const sigBytes = Buffer.from(normalized.signature, 'base64');
  const payloads = isObject(manifest) ? signingPayloads(manifest) : [];
  let ok = false;
  let matchedSha = null;
  for (const payload of payloads) {
    try {
      if (cryptoVerify(null, Buffer.from(payload, 'utf8'), key, sigBytes)) {
        ok = true;
        matchedSha = sha256(payload);
        break;
      }
    } catch { /* try next payload form */ }
  }
  return {
    present: true,
    ok,
    status: ok ? 'ok' : 'invalid',
    algorithm: 'ed25519',
    keyId: normalized.keyId,
    publicKey: key.export({ type: 'spki', format: 'pem' }).toString(),
    publicKeySha256: sha256(key.export({ type: 'spki', format: 'der' })),
    embeddedKey: !publicKey,
    payloadSha256: matchedSha,
    source,
    signedAt: normalized.signedAt,
    reason: ok ? null : 'signature does not match the pack manifest',
  };
}

export async function verifyPackFiles(dir, manifest, options = {}) {
  const baseDir = path.resolve(String(dir));
  const files = isObject(manifest?.files) ? manifest.files : {};
  const rows = [];
  const problems = [];
  for (const rel of Object.keys(files).sort()) {
    const expected = files[rel];
    const absolute = safeJoin(baseDir, rel, 'files path');
    let stat = null;
    try { stat = await fsp.stat(absolute); } catch { stat = null; }
    if (!stat || !stat.isFile()) {
      problems.push('missing file: ' + rel);
      rows.push({ path: rel, sha256: null, expected, ok: false, missing: true });
      continue;
    }
    let actual = null;
    try { actual = sha256(await fsp.readFile(absolute)); } catch (error) {
      problems.push('cannot read file ' + rel + ': ' + (error?.message ?? error));
    }
    const ok = actual !== null && actual === expected;
    if (!ok && actual !== null) problems.push('hash mismatch: ' + rel + ' (expected ' + expected + ', got ' + actual + ')');
    rows.push({ path: rel, sha256: actual, expected, size: stat.size, ok });
  }
  return { ok: problems.length === 0, files: rows, problems, checked: rows.length };
}

function componentPath(entry) {
  return entry?.path ?? entry?.file ?? entry?.dir ?? entry?.source ?? null;
}

function componentFilesCheck(manifest, relativePath, label, problems) {
  if (!relativePath) return;
  if (!Object.prototype.hasOwnProperty.call(manifest.files ?? {}, relativePath)) {
    problems.push(label + ' (' + relativePath + ') is not listed in files');
  }
}

export async function inspectPackComponents({ manifest, dir, options = {} } = {}) {
  const baseDir = path.resolve(String(dir));
  const problems = [];
  const used = { extensions: new Set(), policyPacks: new Set(), corpora: new Set(), evalFixtures: new Set() };
  const extensions = [];
  const policyPacks = [];
  const corpora = [];
  const evalFixtures = [];

  for (let index = 0; index < (manifest.extensions ?? []).length; index += 1) {
    const entry = manifest.extensions[index];
    const rel = componentPath(entry);
    if (!rel) { problems.push('extensions[' + index + '] requires a path'); continue; }
    try {
      const absolute = safeJoin(baseDir, rel, 'extensions[' + index + '].path', { allowDot: true });
      const loaded = loadExtensionManifest(absolute, { hostVersion: options.pluginVersion ?? PLUGIN_VERSION, capabilities: options.capabilities });
      const entryAbs = extensionEntryPath(loaded);
      const manifestRel = loaded.manifestFile ? path.relative(baseDir, loaded.manifestFile).split(path.sep).join('/') : null;
      const entryRel = path.relative(baseDir, entryAbs).split(path.sep).join('/');
      if (entry.id && String(entry.id) !== loaded.manifest.id) problems.push('extension ' + entry.id + ' id does not match ' + loaded.manifest.id);
      if (entry.version !== undefined && String(entry.version) !== String(loaded.manifest.version)) problems.push('extension ' + loaded.manifest.id + ' version does not match ' + entry.version);
      if (manifestRel) componentFilesCheck(manifest, manifestRel, 'extension ' + loaded.manifest.id + ' manifest', problems);
      componentFilesCheck(manifest, entryRel, 'extension ' + loaded.manifest.id + ' entry', problems);
      if (used.extensions.has(loaded.manifest.id)) problems.push('duplicate extension id in pack: ' + loaded.manifest.id);
      used.extensions.add(loaded.manifest.id);
      extensions.push({
        id: loaded.manifest.id,
        version: loaded.manifest.version,
        path: rel,
        manifestPath: manifestRel,
        entryPath: entryRel,
        enabled: entry.enabled !== false,
        config: isObject(entry.config) ? entry.config : undefined,
        capabilities: loaded.manifest.capabilities ?? [],
        sha256: manifest.files?.[manifestRel ?? ''] ?? null,
      });
    } catch (error) {
      problems.push('extension ' + (entry.id ?? rel) + ' is invalid: ' + (error?.message ?? error));
    }
  }

  for (let index = 0; index < (manifest.policyPacks ?? []).length; index += 1) {
    const entry = manifest.policyPacks[index];
    const rel = componentPath(entry);
    const policyBoundary = {
      boundaryRoot: baseDir,
      allowedFiles: new Set(Object.keys(manifest.files ?? {})),
    };
    try {
      if (rel) {
        const absolute = safeJoin(baseDir, rel, 'policyPacks[' + index + '].path');
        componentFilesCheck(manifest, rel, 'policy pack', problems);
        const pack = loadPolicyPackFile(absolute, { baseDir: path.dirname(absolute), ...policyBoundary });
        if (entry.id && String(entry.id) !== String(pack.id)) problems.push('policy pack ' + entry.id + ' id does not match ' + pack.id);
        if (entry.version !== undefined && String(entry.version) !== String(pack.version)) problems.push('policy pack ' + pack.id + ' version does not match ' + entry.version);
        if (used.policyPacks.has(pack.id)) problems.push('duplicate policy pack id in pack: ' + pack.id);
        used.policyPacks.add(pack.id);
        policyPacks.push({ id: pack.id, version: pack.version, path: rel, inline: false, sha256: manifest.files?.[rel] ?? null });
      } else if (isObject(entry.pack) || entry.rules || entry.categories || entry.scope || entry.policy) {
        const pack = normalizePolicyPack(isObject(entry.pack) ? { ...entry.pack, id: entry.id ?? entry.pack.id } : entry, { baseDir, ...policyBoundary });
        if (used.policyPacks.has(pack.id)) problems.push('duplicate policy pack id in pack: ' + pack.id);
        used.policyPacks.add(pack.id);
        policyPacks.push({ id: pack.id, version: pack.version, inline: true, sha256: sha256(canonicalJson(pack)) });
      } else {
        problems.push('policyPacks[' + index + '] requires a path or inline pack definition');
      }
    } catch (error) {
      problems.push('policy pack ' + (entry.id ?? rel ?? index) + ' is invalid: ' + (error?.message ?? error));
    }
  }

  for (let index = 0; index < (manifest.corpora ?? []).length; index += 1) {
    const entry = manifest.corpora[index];
    const rel = componentPath(entry);
    try {
      if (rel) {
        const absolute = safeJoin(baseDir, rel, 'corpora[' + index + '].path');
        componentFilesCheck(manifest, rel, 'corpus', problems);
        const { raw } = await readJsonFile(absolute, 'corpus');
        const id = String(entry.id ?? raw?.id ?? path.basename(rel).replace(/\.[^.]+$/, '')).trim();
        if (!id) throw new PackError('corpus id is required', 'PACK_COMPONENT_INVALID', 400);
        const count = Array.isArray(raw) ? raw.length : Array.isArray(raw?.items) ? raw.items.length : Array.isArray(raw?.tasks) ? raw.tasks.length : 0;
        if (used.corpora.has(id)) problems.push('duplicate corpus id in pack: ' + id);
        used.corpora.add(id);
        corpora.push({ id, version: entry.version ?? raw?.version ?? 1, kind: entry.kind ?? raw?.kind ?? 'custom', path: rel, inline: false, items: count, sha256: manifest.files?.[rel] ?? null });
      } else if (Array.isArray(entry.items) || Array.isArray(entry.tasks) || Array.isArray(entry.data)) {
        const items = entry.items ?? entry.tasks ?? entry.data;
        const id = String(entry.id ?? '').trim();
        if (!id) throw new PackError('inline corpus requires an id', 'PACK_COMPONENT_INVALID', 400);
        if (used.corpora.has(id)) problems.push('duplicate corpus id in pack: ' + id);
        used.corpora.add(id);
        corpora.push({ id, version: entry.version ?? 1, kind: entry.kind ?? 'custom', inline: true, items: items.length, sha256: sha256(canonicalJson(items)) });
      } else {
        problems.push('corpora[' + index + '] requires a path or inline items');
      }
    } catch (error) {
      problems.push('corpus ' + (entry.id ?? rel ?? index) + ' is invalid: ' + (error?.message ?? error));
    }
  }

  for (let index = 0; index < (manifest.evalFixtures ?? []).length; index += 1) {
    const entry = manifest.evalFixtures[index];
    const rel = componentPath(entry);
    try {
      if (rel) {
        const absolute = safeJoin(baseDir, rel, 'evalFixtures[' + index + '].path');
        componentFilesCheck(manifest, rel, 'eval fixture', problems);
        const { raw } = await readJsonFile(absolute, 'eval fixture');
        const id = String(entry.id ?? raw?.id ?? path.basename(rel).replace(/\.[^.]+$/, '')).trim();
        if (!id) throw new PackError('eval fixture id is required', 'PACK_COMPONENT_INVALID', 400);
        if (used.evalFixtures.has(id)) problems.push('duplicate eval fixture id in pack: ' + id);
        used.evalFixtures.add(id);
        const count = Array.isArray(raw) ? raw.length : Array.isArray(raw?.tasks) ? raw.tasks.length : Array.isArray(raw?.checks) ? raw.checks.length : 0;
        evalFixtures.push({ id, path: rel, version: entry.version ?? raw?.version ?? null, kind: entry.kind ?? raw?.kind ?? 'fixture', items: count, sha256: manifest.files?.[rel] ?? null });
      } else if (Array.isArray(entry.tasks) || Array.isArray(entry.checks) || Array.isArray(entry.items)) {
        const id = String(entry.id ?? '').trim();
        if (!id) throw new PackError('inline eval fixture requires an id', 'PACK_COMPONENT_INVALID', 400);
        if (used.evalFixtures.has(id)) problems.push('duplicate eval fixture id in pack: ' + id);
        used.evalFixtures.add(id);
        const items = entry.tasks ?? entry.checks ?? entry.items;
        evalFixtures.push({ id, inline: true, version: entry.version ?? null, kind: entry.kind ?? 'fixture', items: items.length, sha256: sha256(canonicalJson(items)) });
      } else {
        problems.push('evalFixtures[' + index + '] requires a path or inline tasks/checks');
      }
    } catch (error) {
      problems.push('eval fixture ' + (entry.id ?? rel ?? index) + ' is invalid: ' + (error?.message ?? error));
    }
  }

  return { ok: problems.length === 0, problems, components: { extensions, policyPacks, corpora, evalFixtures }, lists: { extensions, policyPacks, corpora, evalFixtures } };
}

function gitTimeoutMs() {
  const raw = Number(process.env.DSH_WINGS_GIT_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 60_000;
}

function runGit(args, { timeoutMs = gitTimeoutMs() } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('git', args, { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ error, status: null, signal: null, stdout: '', stderr: '', timedOut: false });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    child.stdout?.on('data', (chunk) => { stdout += chunk; if (stdout.length > 1024 * 1024) stdout = stdout.slice(-1024 * 1024); });
    child.stderr?.on('data', (chunk) => { stderr += chunk; if (stderr.length > 1024 * 1024) stderr = stderr.slice(-1024 * 1024); });
    child.once('error', (error) => finish({ error, status: null, signal: null, stdout, stderr, timedOut: false }));
    child.once('close', (status, signal) => finish({ error: null, status, signal, stdout, stderr, timedOut }));
    timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
    }, Math.max(1, timeoutMs));
  });
}

async function resolvePackInput(source, { cwd = process.cwd() } = {}) {
  if (typeof source !== 'string' || !source.trim()) throw new PackError('pack source is required', 'PACK_SOURCE_MISSING', 400);
  const rawSource = source.trim();
  // The research-arm pack ships inside this package; allow installing it by id.
  if (rawSource === 'wings-research-arms' || rawSource === 'builtin:wings-research-arms') {
    const bundled = path.join(PLUGIN_ROOT, 'research-arms');
    if (fs.existsSync(path.join(bundled, PACK_MANIFEST_FILE))) {
      return {
        rootDir: bundled,
        manifestFile: path.join(bundled, PACK_MANIFEST_FILE),
        sourceType: 'builtin',
        source: rawSource,
        cleanup: null,
      };
    }
  }
  if (rawSource.startsWith('git+')) {
    let spec = rawSource.slice(4);
    let ref = null;
    const hash = spec.lastIndexOf('#');
    if (hash >= 0) { ref = spec.slice(hash + 1) || null; spec = spec.slice(0, hash); }
    let localRepo = null;
    if (/^file:\/\//i.test(spec)) {
      try { localRepo = fileURLToPath(new URL(spec)); } catch (error) { throw new PackError('invalid git file URL: ' + (error?.message ?? error), 'PACK_SOURCE_INVALID', 400); }
    } else if (/^(?:https?|ssh|git):\/\//i.test(spec) || /^[^/\\:]+@[^:]+:/.test(spec)) {
      throw new PackError('network git sources are disabled; use a local path or file:// URL', 'PACK_NETWORK_UNSUPPORTED', 400);
    } else {
      localRepo = path.resolve(cwd, spec);
    }
    const stat = await fsp.stat(localRepo).catch(() => null);
    if (!stat) throw new PackError('local git repository not found: ' + localRepo, 'PACK_SOURCE_MISSING', 404);
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wings-pack-git-'));
    const clone = await runGit(['clone', '--quiet', '--no-hardlinks', localRepo, tmpDir]);
    if (clone.error || clone.status !== 0) {
      await fsp.rm(tmpDir, { recursive: true, force: true });
      const reason = clone.timedOut ? `timed out after ${gitTimeoutMs()}ms` : (clone.error?.message ?? clone.stderr ?? clone.stdout ?? 'unknown error');
      throw new PackError('git clone failed: ' + reason, 'PACK_GIT_FAILED', 400);
    }
    if (ref) {
      const checkout = await runGit(['-C', tmpDir, 'checkout', '--quiet', ref]);
      if (checkout.error || checkout.status !== 0) {
        await fsp.rm(tmpDir, { recursive: true, force: true });
        const reason = checkout.timedOut ? `timed out after ${gitTimeoutMs()}ms` : (checkout.error?.message ?? checkout.stderr ?? 'unknown error');
        throw new PackError('git checkout ' + ref + ' failed: ' + reason, 'PACK_GIT_FAILED', 400);
      }
    }
    const manifestFile = path.join(tmpDir, PACK_MANIFEST_FILE);
    return { rootDir: tmpDir, manifestFile, sourceType: 'git', source: rawSource, ref, cleanup: async () => { await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {}); } };
  }
  let filePath;
  if (rawSource.startsWith('file://')) {
    try { filePath = fileURLToPath(new URL(rawSource)); } catch (error) { throw new PackError('invalid file URL: ' + (error?.message ?? error), 'PACK_SOURCE_INVALID', 400); }
  } else {
    filePath = path.resolve(cwd, rawSource);
  }
  const stat = await fsp.stat(filePath).catch(() => null);
  if (!stat) throw new PackError('pack source not found: ' + filePath, 'PACK_SOURCE_MISSING', 404);
  if (stat.isDirectory()) {
    const manifestFile = [PACK_MANIFEST_FILE, 'wings-pack.v1.json', 'pack.json']
      .map((name) => path.join(filePath, name))
      .find((candidate) => fs.existsSync(candidate));
    if (!manifestFile) throw new PackError('pack manifest not found in ' + filePath, 'PACK_MANIFEST_MISSING', 404);
    return { rootDir: filePath, manifestFile, sourceType: 'directory', source: rawSource, cleanup: null };
  }
  if (stat.isFile()) {
    return { rootDir: path.dirname(filePath), manifestFile: filePath, sourceType: 'file', source: rawSource, cleanup: null };
  }
  throw new PackError('pack source must be a directory, manifest file, or local git spec', 'PACK_SOURCE_INVALID', 400);
}

function signatureSummary(signature) {
  return {
    present: Boolean(signature?.present),
    ok: signature?.present ? Boolean(signature.ok) : null,
    status: signature?.status ?? (signature?.present ? (signature.ok ? 'ok' : 'invalid') : 'absent'),
    algorithm: signature?.algorithm ?? null,
    keyId: signature?.keyId ?? null,
    embeddedKey: signature?.embeddedKey ?? null,
    publicKeySha256: signature?.publicKeySha256 ?? null,
    payloadSha256: signature?.payloadSha256 ?? null,
  };
}

function componentSummary(components) {
  const list = components ?? {};
  return {
    extensions: (list.extensions ?? []).map((item) => item.id),
    policyPacks: (list.policyPacks ?? []).map((item) => item.id),
    corpora: (list.corpora ?? []).map((item) => item.id),
    evalFixtures: (list.evalFixtures ?? []).map((item) => item.id),
  };
}

async function loadSourcePack(source, options = {}) {
  const input = await resolvePackInput(source, { cwd: options.cwd });
  try {
    const { raw, rawText } = await readJsonFile(input.manifestFile, 'pack manifest');
    const manifest = normalizePackManifest(raw, {
      baseDir: input.rootDir,
      env: options.env,
      pluginVersion: options.pluginVersion,
      dshVersion: options.dshVersion,
      hostVersion: options.hostVersion,
    });
    const files = await verifyPackFiles(input.rootDir, manifest);
    const signature = verifyPackSignature({
      manifest: raw,
      packDir: input.rootDir,
      publicKey: options.publicKey,
      requireSignature: options.requireSignature,
    });
    const componentResult = await inspectPackComponents({ manifest, dir: input.rootDir, options });
    const problems = [
      ...files.problems,
      ...(signature.present && !signature.ok ? [signature.reason ?? 'invalid signature'] : []),
      ...(!signature.present && options.requireSignature ? ['a signature is required for this pack'] : []),
      ...componentResult.problems,
    ];
    return {
      ok: problems.length === 0,
      problems,
      input,
      manifest,
      raw,
      rawText,
      files,
      signature,
      components: componentResult.components,
    };
  } catch (error) {
    if (input.cleanup) await input.cleanup();
    throw error;
  }
}

export async function verifyPackSource(source, options = {}) {
  const loaded = await loadSourcePack(source, options);
  try {
    return {
      ok: loaded.ok,
      problems: loaded.problems,
      source: loaded.input.source,
      sourceType: loaded.input.sourceType,
      id: loaded.manifest.id,
      version: loaded.manifest.version,
      dir: loaded.input.rootDir,
      hash: packHash(loaded.manifest),
      manifest: loaded.manifest,
      files: loaded.files,
      signature: loaded.signature,
      components: loaded.components,
    };
  } finally {
    if (loaded.input.cleanup) await loaded.input.cleanup();
  }
}

async function ensurePackConfig(root) {
  const read = readWingsConfig(root);
  if (read.error) throw new PackError(read.error, 'PACK_CONFIG_INVALID', 400);
  if (!read.config) {
    const legacy = ['arm.json', 'gate.json', 'live.json', 'audit.json', 'policy-pack.json']
      .filter((name) => fs.existsSync(path.join(root, name)));
    if (legacy.length) {
      throw new PackError(
        'legacy configuration files exist (' + legacy.join(', ') + '); run `dsh-wings migrate --root ' + root + '` before installing packs',
        'PACK_MIGRATION_REQUIRED',
        409,
      );
    }
    writeWingsConfig(root, {
      schemaVersion: WINGS_CONFIG_VERSION,
      revision: 0,
      updatedAt: nowIso(),
      packs: { schema: PACK_CONFIG_SCHEMA, items: [] },
    });
  }
}

export function normalizePacksSection(raw) {
  if (Array.isArray(raw)) return { schema: PACK_CONFIG_SCHEMA, items: raw.map((item) => (isObject(item) ? { ...item } : item)) };
  if (isObject(raw)) {
    return {
      ...raw,
      schema: PACK_CONFIG_SCHEMA,
      items: Array.isArray(raw.items) ? raw.items.map((item) => (isObject(item) ? { ...item } : item)) : [],
    };
  }
  return { schema: PACK_CONFIG_SCHEMA, items: [] };
}

export function readConfiguredPacks(root) {
  const read = readWingsConfig(root);
  if (!read.config) return { file: read.file, present: false, items: [], error: read.error };
  const section = normalizePacksSection(read.config.packs);
  return { file: read.file, present: true, items: section.items.filter(isObject), section, error: read.error };
}

function upsertConfiguredPack(root, item) {
  return updateWingsConfig(root, (draft) => {
    const section = normalizePacksSection(draft.packs);
    const items = section.items.filter((entry) => !(isObject(entry) && entry.id === item.id));
    items.push(item);
    draft.packs = { ...section, schema: PACK_CONFIG_SCHEMA, items };
  }, { auditKind: 'packs' });
}

function restoreConfiguredExtensionItem(root, id, item) {
  const current = readConfiguredExtensions(root).items.find((entry) => entry.id === id) ?? null;
  if (!current && !item) return false;
  if (current && item
    && current.version === item.version
    && current.configHash === item.configHash
    && current.enabled === item.enabled) return false;
  updateWingsConfig(root, (draft) => {
    const existing = isObject(draft.extensions) ? draft.extensions : {};
    const items = Array.isArray(existing.items) ? existing.items : [];
    const next = items.filter((entry) => !(isObject(entry) && entry.id === id));
    if (item) next.push({ ...item });
    draft.extensions = { ...existing, items: next };
  }, { auditKind: 'extensions' });
  return true;
}

function removeConfiguredPack(root, id, version = null) {
  return updateWingsConfig(root, (draft) => {
    const section = normalizePacksSection(draft.packs);
    const items = section.items.filter((entry) => {
      if (!isObject(entry) || entry.id !== id) return true;
      if (version && entry.version !== version) return true;
      return false;
    });
    draft.packs = { ...section, schema: PACK_CONFIG_SCHEMA, items };
  }, { auditKind: 'packs' });
}

function updatePinnedFlags(root, ids, pinned = true) {
  const read = readWingsConfig(root);
  if (!read.config) return null;
  const wanted = new Set(ids);
  return updateWingsConfig(root, (draft) => {
    const section = normalizePacksSection(draft.packs);
    draft.packs = {
      ...section,
      schema: PACK_CONFIG_SCHEMA,
      items: section.items.map((entry) => (isObject(entry) && wanted.has(entry.id) ? { ...entry, pinned } : entry)),
    };
  }, { auditKind: 'packs' });
}

function readPackLockAt(root) {
  const file = packLockPathAt(root);
  if (!file) return { file: null, present: false, lock: null, error: null };
  try {
    const lock = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isObject(lock)) return { file, present: true, lock: null, error: PACK_LOCK_FILE + ' must be an object' };
    if (lock.schema !== undefined && lock.schema !== PACK_LOCK_SCHEMA) {
      return { file, present: true, lock: null, error: PACK_LOCK_FILE + ' schema must be ' + PACK_LOCK_SCHEMA };
    }
    return { file, present: true, lock, error: null };
  } catch (error) {
    if (error?.code === 'ENOENT') return { file, present: false, lock: null, error: null };
    return { file, present: true, lock: null, error: PACK_LOCK_FILE + ' is not valid JSON: ' + (error?.message ?? error) };
  }
}

export function readPackLock(root) {
  if (!root) return { file: null, present: false, lock: null, error: null };
  return readPackLockAt(publicRootPath(root));
}

export function packLockEntry(lock, id) {
  const packs = lock?.packs;
  if (Array.isArray(packs)) return packs.find((entry) => entry && entry.id === id) ?? null;
  if (isObject(packs)) return isObject(packs[id]) ? { id, ...packs[id] } : null;
  return null;
}

function writePackLockAt(root, lock) {
  if (!root) throw new PackError('data root is required to write a pack lock', 'PACK_CONFIG_INVALID', 400);
  const file = packLockPathAt(root);
  const payload = {
    schema: PACK_LOCK_SCHEMA,
    lockedAt: lock?.lockedAt ?? nowIso(),
    packs: isObject(lock?.packs) ? lock.packs : {},
  };
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const temp = file + '.' + process.pid + '.' + Date.now() + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, file);
  return { file, lock: payload };
}

function toPublicPath(publicDataRoot, baseRoot, target) {
  const resolvedTarget = path.resolve(target);
  const rel = path.relative(path.resolve(baseRoot), resolvedTarget);
  if (rel === '') return storeCurrentDir(publicDataRoot);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return resolvedTarget;
  return path.join(storeCurrentDir(publicDataRoot), rel);
}

export async function writePackLock(root, lock) {
  if (!root) throw new PackError('data root is required to write a pack lock', 'PACK_CONFIG_INVALID', 400);
  const dataRoot = path.resolve(String(root));
  return transactStore(dataRoot, async (baseRoot, tx) => {
    const written = writePackLockAt(baseRoot, lock);
    const publicDataRoot = path.resolve(String(tx?.dataRoot ?? dataRoot));
    return { file: toPublicPath(publicDataRoot, baseRoot, written.file), lock: written.lock };
  }, { reason: 'packs-lock' });
}

function lockEntryFor(id, manifest, item, components, signature) {
  return {
    id,
    version: manifest.version,
    hash: packHash(manifest),
    manifestHash: sha256(canonicalJson(unsignedManifest(manifest))),
    files: { ...manifest.files },
    components: componentSummary(components),
    signature: signatureSummary(signature),
    dir: item?.dir ?? 'packs/' + id + '/' + manifest.version,
    pinnedAt: nowIso(),
  };
}

async function listStoreEntries(root) {
  const base = packsRootAt(root);
  const out = [];
  if (!base) return out;
  let ids = [];
  try { ids = await fsp.readdir(base, { withFileTypes: true }); } catch { return out; }
  for (const idEntry of ids) {
    if (!idEntry.isDirectory() || !PACK_ID_PATTERN.test(idEntry.name)) continue;
    const idDir = path.join(base, idEntry.name);
    let versions = [];
    try { versions = await fsp.readdir(idDir, { withFileTypes: true }); } catch { continue; }
    for (const versionEntry of versions) {
      if (!versionEntry.isDirectory() || versionEntry.name.startsWith('.') || !PACK_VERSION_PATTERN.test(versionEntry.name)) continue;
      out.push({ id: idEntry.name, version: versionEntry.name, dir: path.join(idDir, versionEntry.name) });
    }
  }
  out.sort((a, b) => (a.id + '@' + a.version).localeCompare(b.id + '@' + b.version));
  return out;
}

async function loadStoredPack(dir, options = {}) {
  const manifestFile = path.join(dir, PACK_MANIFEST_FILE);
  const { raw, rawText } = await readJsonFile(manifestFile, 'pack manifest');
  const manifest = normalizePackManifest(raw, {
    baseDir: dir,
    env: options.env,
    pluginVersion: options.pluginVersion,
    dshVersion: options.dshVersion,
    checkEngines: options.checkEngines,
  });
  const files = await verifyPackFiles(dir, manifest);
  const signature = verifyPackSignature({
    manifest: raw,
    packDir: dir,
    publicKey: options.publicKey,
    requireSignature: options.requireSignature,
  });
  const componentResult = await inspectPackComponents({ manifest, dir, options });
  const problems = [
    ...files.problems,
    ...(signature.present && !signature.ok ? [signature.reason ?? 'invalid signature'] : []),
    ...(!signature.present && options.requireSignature ? ['a signature is required for this pack'] : []),
    ...componentResult.problems,
  ];
  return { raw, rawText, manifest, manifestFile, files, signature, components: componentResult.components, problems };
}

async function listPacksAt({ baseRoot, publicDataRoot, env = process.env, publicKey = null, requireSignature = false } = {}) {
  const config = readConfiguredPacks(baseRoot);
  const lockInfo = readPackLockAt(baseRoot);
  const configured = new Map();
  for (const item of config.items) {
    if (item && item.id && !configured.has(item.id)) configured.set(item.id, item);
  }
  const storeEntries = await listStoreEntries(baseRoot);
  const rows = [];
  const seen = new Set();
  for (const entry of storeEntries) {
    const cfg = configured.get(entry.id);
    const configItem = cfg && String(cfg.version ?? '') === entry.version ? cfg : null;
    rows.push({ id: entry.id, version: entry.version, dir: entry.dir, configItem });
    seen.add(entry.id + '@' + entry.version);
  }
  for (const cfg of configured.values()) {
    const version = String(cfg.version ?? '');
    if (seen.has(cfg.id + '@' + version)) continue;
    rows.push({ id: cfg.id, version, dir: packDirAt(baseRoot, cfg.id, version), configItem: cfg });
  }
  rows.sort((a, b) => (a.id + '@' + a.version).localeCompare(b.id + '@' + b.version));
  const items = [];
  for (const entry of rows) {
    const item = {
      schema: PACK_SCHEMA,
      id: entry.id,
      version: entry.version,
      dir: toPublicPath(publicDataRoot, baseRoot, entry.dir),
      relativeDir: path.relative(baseRoot, entry.dir).split(path.sep).join('/'),
      configured: Boolean(entry.configItem),
      installed: Boolean(entry.configItem),
      enabled: entry.configItem ? entry.configItem.enabled !== false : true,
      pinned: false,
      present: false,
      ok: false,
      status: 'missing',
      problems: [],
      hash: null,
      manifestHash: null,
      manifest: null,
      files: [],
      components: null,
      signature: null,
      source: entry.configItem?.source ?? null,
      installedAt: entry.configItem?.installedAt ?? null,
    };
    const metaFile = path.join(entry.dir, 'pack-install.json');
    try {
      const meta = JSON.parse(await fsp.readFile(metaFile, 'utf8'));
      item.source = meta.source ?? item.source;
      item.installedAt = meta.installedAt ?? item.installedAt;
      item.meta = meta;
    } catch { /* metadata is optional */ }
    try {
      const stat = await fsp.stat(entry.dir).catch(() => null);
      if (!stat || !stat.isDirectory()) {
        item.problems.push('pack directory is missing');
      } else {
        item.present = true;
        const loaded = await loadStoredPack(entry.dir, { env, publicKey, requireSignature, checkEngines: false });
        item.manifest = loaded.manifest;
        item.files = loaded.files.files;
        item.signature = loaded.signature;
        item.components = loaded.components;
        item.hash = packHash(loaded.manifest);
        item.manifestHash = sha256(canonicalJson(unsignedManifest(loaded.manifest)));
        item.problems.push(...loaded.problems);
        if (loaded.manifest.id !== entry.id) item.problems.push('manifest id ' + loaded.manifest.id + ' does not match pack directory ' + entry.id);
        if (loaded.manifest.version !== entry.version) item.problems.push('manifest version ' + loaded.manifest.version + ' does not match pack directory ' + entry.version);
        if (entry.configItem) {
          if (entry.configItem.version !== loaded.manifest.version) item.problems.push('configured version ' + entry.configItem.version + ' does not match manifest version ' + loaded.manifest.version);
          if (entry.configItem.hash && entry.configItem.hash !== item.hash) item.problems.push('configured hash does not match installed manifest');
          const lockEntry = packLockEntry(lockInfo.lock, entry.id);
          if (lockEntry) {
            if (lockEntry.version !== item.version) item.problems.push('lock version ' + lockEntry.version + ' does not match installed version ' + item.version);
            if (lockEntry.hash && lockEntry.hash !== item.hash) item.problems.push('lock hash does not match installed manifest');
            if (lockEntry.version === item.version && lockEntry.hash === item.hash) item.pinned = true;
          }
        }
        item.ok = item.problems.length === 0;
        item.status = item.ok ? (entry.configItem ? 'installed' : 'store-only') : 'failed';
      }
    } catch (error) {
      item.problems.push(error?.message ?? String(error));
      item.status = 'failed';
      item.ok = false;
    }
    if (entry.configItem?.pinned === true && item.ok) item.pinned = true;
    items.push(item);
  }
  const failed = items.filter((item) => !item.ok).length;
  const lockError = lockInfo.error;
  return {
    schema: 'wings-packs/v1',
    root: publicDataRoot,
    storeRoot: toPublicPath(publicDataRoot, baseRoot, packsRootAt(baseRoot)),
    items,
    count: items.length,
    failed,
    ok: failed === 0 && !lockError,
    config: { file: config.file ? toPublicPath(publicDataRoot, baseRoot, config.file) : null, present: config.present, error: config.error, items: config.items },
    lock: {
      file: toPublicPath(publicDataRoot, baseRoot, lockInfo.file ?? packLockPathAt(baseRoot)),
      present: lockInfo.present,
      schema: lockInfo.lock?.schema ?? null,
      error: lockError,
      packs: lockInfo.lock?.packs ?? null,
      lockedAt: lockInfo.lock?.lockedAt ?? null,
    },
  };
}

export async function listPacks({ root, ...options } = {}) {
  if (!root) throw new PackError('data root is required to list packs', 'PACK_CONFIG_INVALID', 400);
  const dataRoot = path.resolve(String(root));
  return withStoreRead(dataRoot, async (baseRoot, context) => listPacksAt({
    ...options,
    baseRoot,
    publicDataRoot: path.resolve(String(context?.dataRoot ?? dataRoot)),
  }));
}

export async function verifyPack({ root, id = null, version = null, source = null, env = process.env, publicKey = null, requireSignature = false, cwd = process.cwd(), pluginVersion, dshVersion, hostVersion, capabilities } = {}) {
  if (source) {
    const report = await verifyPackSource(source, { cwd, env, publicKey, requireSignature, pluginVersion, dshVersion, hostVersion, capabilities });
    return { ok: report.ok, checked: 1, items: [report], lock: null, problems: report.problems };
  }
  const report = await listPacks({ root, env, publicKey, requireSignature });
  const items = report.items.filter((item) => (id ? item.id === id : true) && (version ? item.version === version : true));
  const lockProblem = report.lock?.error ?? null;
  const ok = (items.length > 0 ? items.every((item) => item.ok) : !id) && !lockProblem;
  return {
    ok,
    checked: items.length,
    items,
    lock: report.lock,
    problems: [
      ...(lockProblem ? [lockProblem] : []),
      ...items.flatMap((item) => item.problems.map((problem) => item.id + ': ' + problem)),
    ],
    ...(id && !items.length ? { reason: 'pack not found: ' + id } : {}),
  };
}

function uniqueSuffix() {
  return process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8);
}

async function disposeHostRecords(host) {
  for (const record of [...(host?.installed?.values?.() ?? [])]) {
    if (typeof record.deactivate === 'function') {
      try {
        await record.deactivate({
          extensions: host,
          id: record.id,
          manifest: record.manifest ?? null,
          config: record.resolvedConfig ?? record.config ?? null,
          meta: { root: record.root ?? null, instanceId: record.instanceId ?? null },
          reason: 'pack-cleanup',
        });
      } catch { /* cleanup */ }
    }
    for (const dispose of [...(record.disposers ?? [])].reverse()) {
      try { await dispose(); } catch { /* cleanup */ }
    }
    record.disposers = [];
    record.deactivate = null;
  }
}

class PackAbortError extends Error {
  constructor(report) {
    super('pack transaction aborted');
    this.name = 'PackAbortError';
    this.report = report;
  }
}

function extensionBaseInsidePack(baseDir, packId, dataRoot) {
  if (!baseDir) return false;
  const resolvedRoot = path.resolve(String(dataRoot));
  const resolved = path.resolve(String(baseDir));
  if (resolved !== resolvedRoot && !resolved.startsWith(resolvedRoot + path.sep)) return false;
  const parts = path.relative(resolvedRoot, resolved).split(path.sep);
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    if (parts[index] === 'packs' && parts[index + 1] === packId && index + 2 < parts.length) return true;
  }
  return false;
}

export async function installPack({
  root,
  source,
  cwd = process.cwd(),
  env = process.env,
  pin = true,
  activate = true,
  dryRun = false,
  publicKey = null,
  requireSignature = false,
  pluginVersion,
  dshVersion,
  hostVersion,
  capabilities,
  instanceId = 'default',
  config = {},
  logger = null,
} = {}) {
  if (!root) throw new PackError('data root is required to install a pack', 'PACK_CONFIG_INVALID', 400);
  const dataRoot = path.resolve(String(root));
  const loaded = await loadSourcePack(source, {
    cwd, env, publicKey, requireSignature, pluginVersion, dshVersion, hostVersion, capabilities,
  });
  try {
    if (!loaded.ok) {
      throw new PackError('pack verification failed: ' + loaded.problems.join('; '), 'PACK_VERIFY_FAILED', 400, { problems: loaded.problems });
    }
    const { manifest, rawText, files, signature, components, input } = loaded;
    const id = manifest.id;
    const version = manifest.version;
    const hash = packHash(manifest);
    const manifestHash = sha256(canonicalJson(unsignedManifest(manifest)));
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        id,
        version,
        dir: packDir(dataRoot, id, version),
        hash,
        manifestHash,
        source: input.source,
        sourceType: input.sourceType,
        manifest,
        files: files.files,
        signature,
        components,
        problems: [],
      };
    }
    return await transactStore(dataRoot, async (baseRoot, tx) => {
      const publicDataRoot = path.resolve(String(tx?.dataRoot ?? dataRoot));
      const target = packDirAt(baseRoot, id, version);
      const targetParent = path.dirname(target);
      await ensurePackConfig(baseRoot);
      await fsp.mkdir(targetParent, { recursive: true, mode: 0o700 });
      const tempDir = path.join(targetParent, '.' + version + '.tmp-' + uniqueSuffix());
      await fsp.mkdir(tempDir, { recursive: true, mode: 0o700 });
      try {
        await fsp.writeFile(path.join(tempDir, PACK_MANIFEST_FILE), rawText, 'utf8');
        for (const rel of Object.keys(manifest.files).sort()) {
          const from = safeJoin(input.rootDir, rel, 'pack file');
          const to = safeJoin(tempDir, rel, 'pack file');
          await fsp.mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
          await fsp.copyFile(from, to);
        }
        const sourceSigFile = [path.join(input.rootDir, PACK_SIGNATURE_FILE), path.join(input.rootDir, 'wings-pack.sig')].find((item) => fs.existsSync(item));
        if (sourceSigFile) await fsp.copyFile(sourceSigFile, path.join(tempDir, PACK_SIGNATURE_FILE));
        const copiedCheck = await verifyPackFiles(tempDir, manifest);
        if (!copiedCheck.ok) throw new PackError('copied pack verification failed: ' + copiedCheck.problems.join('; '), 'PACK_VERIFY_FAILED', 400);
        await fsp.rm(target, { recursive: true, force: true });
        await fsp.rename(tempDir, target);
        const installedIds = [];
        if (activate && components.extensions.length) {
          for (const component of components.extensions) {
            if (component.enabled === false) continue;
            const extSource = safeJoin(target, component.path, 'extension path', { allowDot: true });
            const host = createExtensionHost();
            try {
              const result = await installExtension({
                extensions: host,
                source: extSource,
                config: component.config ?? config[component.id],
                env,
                root: baseRoot,
                instanceId,
                hostVersion,
                capabilities,
                enabled: true,
                persist: true,
                createHost: createExtensionHost,
                logger,
              });
              installedIds.push(result.id);
            } finally {
              await disposeHostRecords(host);
            }
          }
        }
        const now = nowIso();
        const summary = componentSummary(components);
        const meta = {
          schema: PACK_INSTALL_SCHEMA,
          id,
          version,
          hash,
          manifestHash,
          source: input.source,
          sourceType: input.sourceType,
          sourceRef: input.ref ?? null,
          installedAt: now,
          files: files.files,
          signature: signatureSummary(signature),
          components,
          extensions: installedIds,
        };
        await fsp.writeFile(path.join(target, 'pack-install.json'), JSON.stringify(meta, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
        const configItem = {
          id,
          version,
          hash,
          manifestHash,
          dir: path.relative(baseRoot, target).split(path.sep).join('/'),
          enabled: true,
          pinned: false,
          installedAt: now,
          source: input.source,
          signature: signatureSummary(signature),
          components: summary,
          extensions: installedIds,
        };
        upsertConfiguredPack(baseRoot, configItem);
        let lockResult = null;
        if (pin) lockResult = await pinPacks({ root: publicDataRoot, id, env, publicKey, requireSignature });
        const configured = readConfiguredPacks(baseRoot).items.find((item) => item.id === id) ?? configItem;
        return {
          ok: true,
          dryRun: false,
          id,
          version,
          dir: toPublicPath(publicDataRoot, baseRoot, target),
          relativeDir: configItem.dir,
          hash,
          manifestHash,
          source: input.source,
          sourceType: input.sourceType,
          manifest,
          files: files.files,
          signature,
          components,
          extensions: installedIds.map((extensionId) => ({ id: extensionId, installed: true })),
          config: { item: configured, revision: readWingsConfig(baseRoot).config?.revision ?? null },
          lock: lockResult ? { file: lockResult.file, schema: lockResult.lock.schema, pinned: Boolean(lockResult.lock.packs?.[id]) } : null,
          meta,
        };
      } finally {
        await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    }, { reason: 'packs-install' });
  } finally {
    if (loaded.input.cleanup) await loaded.input.cleanup();
  }
}

export async function pinPacks({ root, id = null, env = process.env, publicKey = null, requireSignature = false } = {}) {
  if (!root) throw new PackError('data root is required to pin packs', 'PACK_CONFIG_INVALID', 400);
  const dataRoot = path.resolve(String(root));
  return transactStore(dataRoot, async (baseRoot, tx) => {
    const publicDataRoot = path.resolve(String(tx?.dataRoot ?? dataRoot));
    const report = await listPacks({ root: publicDataRoot, env, publicKey, requireSignature });
    const configured = new Map(report.config.items.filter(isObject).map((item) => [item.id, item]));
    let targets = report.items.filter((item) => item.configured);
    if (id) {
      const item = report.items.find((entry) => entry.id === id && entry.configured) ?? report.items.find((entry) => entry.id === id);
      if (!item) throw new PackError('pack not found: ' + id, 'PACK_NOT_FOUND', 404);
      if (!item.configured) throw new PackError('pack is not installed in wings.config.json: ' + id, 'PACK_NOT_INSTALLED', 400);
      targets = [item];
    }
    const locked = {};
    for (const item of targets) {
      if (!item.ok) throw new PackError('cannot pin an invalid pack ' + item.id + ': ' + item.problems.join('; '), 'PACK_VERIFY_FAILED', 400, { problems: item.problems });
      const cfg = configured.get(item.id) ?? {};
      locked[item.id] = lockEntryFor(item.id, item.manifest, cfg, item.components, item.signature);
    }
    const existing = readPackLockAt(baseRoot);
    const existingPacks = isObject(existing.lock?.packs) ? { ...existing.lock.packs } : {};
    if (!id) {
      for (const key of Object.keys(existingPacks)) if (!locked[key]) delete existingPacks[key];
    }
    const nextPacks = { ...existingPacks, ...locked };
    const written = writePackLockAt(baseRoot, { schema: PACK_LOCK_SCHEMA, lockedAt: nowIso(), packs: nextPacks });
    if (Object.keys(locked).length) updatePinnedFlags(baseRoot, Object.keys(locked), true);
    return { ok: true, file: toPublicPath(publicDataRoot, baseRoot, written.file), lock: written.lock, pinned: Object.keys(locked) };
  }, { reason: 'packs-pin' });
}

export async function removePack({ root, id, version = null, keepFiles = false, removeExtensions: removeExt = true, env = process.env, instanceId = 'default' } = {}) {
  if (!root) throw new PackError('data root is required to remove a pack', 'PACK_CONFIG_INVALID', 400);
  if (!id) throw new PackError('pack id is required', 'PACK_INVALID', 400);
  const safeId = safePackSegment(id, 'pack id');
  const dataRoot = path.resolve(String(root));
  try {
    return await transactStore(dataRoot, async (baseRoot, tx) => {
      const publicDataRoot = path.resolve(String(tx?.dataRoot ?? dataRoot));
      const report = await listPacks({ root: publicDataRoot, env });
      const configured = report.config.items.find((item) => item && item.id === safeId);
      const storeEntries = await listStoreEntries(baseRoot);
      const storeVersions = storeEntries.filter((entry) => entry.id === safeId && (!version || entry.version === version)).map((entry) => entry.version);
      if (!configured && !storeVersions.length) throw new PackError('pack not found: ' + safeId, 'PACK_NOT_FOUND', 404);
      const ids = new Set();
      for (const item of report.items) {
        if (item.id !== safeId) continue;
        if (version && item.version !== version) continue;
        for (const extensionId of item.components?.extensions ?? []) ids.add(extensionId);
        if (item.meta && Array.isArray(item.meta.extensions)) for (const extensionId of item.meta.extensions) ids.add(extensionId);
      }
      if (configured && (!version || configured.version === version) && Array.isArray(configured.extensions)) {
        for (const extensionId of configured.extensions) ids.add(extensionId);
      }
      const removedExtensions = [];
      const extensionProblems = [];
      if (removeExt) {
        const configuredIds = new Set(readConfiguredExtensions(baseRoot).items.map((item) => item.id));
        for (const extensionId of ids) {
          const stored = await readStoredExtension(baseRoot, extensionId).catch(() => null);
          if (!stored || stored.error) {
            if (configuredIds.has(extensionId)) {
              extensionProblems.push(extensionId + ': ' + (stored?.error?.message ?? 'stored extension files are missing'));
            }
            continue;
          }
          const baseDir = stored.install?.baseDir ?? '';
          if (!extensionBaseInsidePack(baseDir, safeId, publicDataRoot)) continue;
          const host = createExtensionHost();
          try {
            await removeExtension({ extensions: host, id: extensionId, root: baseRoot, env, instanceId, persist: true, deleteFiles: true });
            removedExtensions.push(extensionId);
          } catch (error) {
            extensionProblems.push(extensionId + ': ' + (error?.message ?? error));
          } finally {
            await disposeHostRecords(host);
          }
        }
      }
      if (extensionProblems.length) {
        throw new PackAbortError({
          ok: false,
          id: safeId,
          version: version ?? null,
          removedVersions: [],
          removedFiles: [],
          removedExtensions: [],
          extensionProblems,
          configUpdated: false,
          lockUpdated: false,
          filesRemoved: 0,
        });
      }
      const filesRemoved = [];
      if (!keepFiles) {
        for (const v of storeVersions) {
          const dir = packDirAt(baseRoot, safeId, v);
          await fsp.rm(dir, { recursive: true, force: true });
          filesRemoved.push(path.relative(baseRoot, dir).split(path.sep).join('/'));
        }
        const idDir = path.join(packsRootAt(baseRoot), safeId);
        try {
          const left = await fsp.readdir(idDir);
          if (!left.length) await fsp.rmdir(idDir);
        } catch { /* ignore */ }
      }
      const configRead = readWingsConfig(baseRoot);
      let configUpdated = false;
      if (configRead.config) {
        if (!version || configured?.version === version) {
          removeConfiguredPack(baseRoot, safeId, version);
          configUpdated = true;
        }
      }
      let lockUpdated = false;
      const lockInfo = readPackLockAt(baseRoot);
      if (lockInfo.lock && isObject(lockInfo.lock.packs) && isObject(lockInfo.lock.packs[safeId])) {
        if (!version || lockInfo.lock.packs[safeId].version === version) {
          const next = { ...lockInfo.lock.packs };
          delete next[safeId];
          writePackLockAt(baseRoot, { schema: PACK_LOCK_SCHEMA, lockedAt: nowIso(), packs: next });
          lockUpdated = true;
        }
      }
      return {
        ok: true,
        id: safeId,
        version: version ?? null,
        removedVersions: storeVersions,
        removedFiles: filesRemoved,
        removedExtensions,
        extensionProblems,
        configUpdated,
        lockUpdated,
        filesRemoved: filesRemoved.length,
      };
    }, { reason: 'packs-remove' });
  } catch (error) {
    if (error instanceof PackAbortError) return error.report;
    throw error;
  }
}
/** Summary helper used by provenance and doctor/API surfaces. */
/**
 * Rewrite pre-migration pack state inside a generation directory: stored v1
 * pack manifests become v2 (files and signatures are preserved; signatures
 * made over v1 manifests still verify), pack-install records and the pack lock
 * move to v2, and wings.config.json packs schema/hashes move to v2.
 */
export async function upgradeLegacyPacks(baseRoot) {
  if (!baseRoot) throw new PackError('data root is required to upgrade packs', 'PACK_CONFIG_INVALID', 400);
  const root = path.resolve(String(baseRoot));
  const problems = [];
  const upgraded = [];
  const findUpgraded = (id, version) => {
    if (!id) return null;
    const matches = upgraded.filter((entry) => entry.id === String(id));
    if (!matches.length) return null;
    if (version === undefined || version === null) return matches.length === 1 ? matches[0] : null;
    return matches.find((entry) => entry.version === String(version)) ?? null;
  };
  let idEntries = [];
  try { idEntries = await fsp.readdir(packsRootAt(root), { withFileTypes: true }); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  for (const idEntry of idEntries) {
    if (!idEntry.isDirectory() || !PACK_ID_PATTERN.test(idEntry.name)) continue;
    const idDir = path.join(packsRootAt(root), idEntry.name);
    let versionEntries = [];
    try { versionEntries = await fsp.readdir(idDir, { withFileTypes: true }); } catch { continue; }
    for (const versionEntry of versionEntries) {
      if (!versionEntry.isDirectory() || versionEntry.name.startsWith('.') || !PACK_VERSION_PATTERN.test(versionEntry.name)) continue;
      const dir = packDirAt(root, idEntry.name, versionEntry.name);
      const manifestFile = path.join(dir, PACK_MANIFEST_FILE);
      let raw;
      try { raw = JSON.parse(await fsp.readFile(manifestFile, 'utf8')); } catch (error) {
        if (error?.code === 'ENOENT') continue;
        problems.push(idEntry.name + '@' + versionEntry.name + ': manifest is not valid JSON: ' + (error?.message ?? error));
        continue;
      }
      if (!isObject(raw) || raw.schema !== PACK_SCHEMA_V1) continue;
      const upgradedRaw = { ...raw, schema: PACK_SCHEMA };
      let manifest;
      try { manifest = normalizePackManifest(upgradedRaw, { checkEngines: false }); } catch (error) {
        problems.push(idEntry.name + '@' + versionEntry.name + ': cannot upgrade manifest: ' + (error?.message ?? error));
        continue;
      }
      const hash = packHash(manifest);
      const manifestHash = sha256(canonicalJson(unsignedManifest(manifest)));
      await fsp.writeFile(manifestFile, JSON.stringify(upgradedRaw, null, 2) + '\n', { encoding: 'utf8', mode: 0o644 });
      const metaFile = path.join(dir, 'pack-install.json');
      try {
        const metaRaw = JSON.parse(await fsp.readFile(metaFile, 'utf8'));
        if (isObject(metaRaw)) {
          const nextMeta = { ...metaRaw, schema: PACK_INSTALL_SCHEMA, hash, manifestHash };
          if (JSON.stringify(nextMeta) !== JSON.stringify(metaRaw)) {
            await fsp.writeFile(metaFile, JSON.stringify(nextMeta, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
          }
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') problems.push(idEntry.name + '@' + versionEntry.name + ': pack-install.json is not valid JSON: ' + (error?.message ?? error));
      }
      upgraded.push({ id: idEntry.name, version: versionEntry.name, hash, manifestHash });
    }
  }
  const lockFile = packLockPathAt(root);
  let lockUpgraded = false;
  let lockRaw = null;
  try { lockRaw = JSON.parse(await fsp.readFile(lockFile, 'utf8')); } catch (error) {
    if (error?.code !== 'ENOENT') problems.push(PACK_LOCK_FILE + ' is not valid JSON: ' + (error?.message ?? error));
  }
  if (isObject(lockRaw)) {
    const before = JSON.stringify(lockRaw);
    const next = { ...lockRaw };
    if (next.schema === PACK_LOCK_SCHEMA_V1) next.schema = PACK_LOCK_SCHEMA;
    const updateEntry = (entry, key) => {
      if (!isObject(entry)) return entry;
      const rec = findUpgraded(entry.id ?? key, entry.version);
      if (!rec) return entry;
      return { ...entry, hash: rec.hash, manifestHash: rec.manifestHash };
    };
    if (Array.isArray(next.packs)) {
      next.packs = next.packs.map((entry, index) => updateEntry(entry, entry?.id ?? index));
    } else if (isObject(next.packs)) {
      next.packs = Object.fromEntries(Object.entries(next.packs).map(([key, entry]) => [key, updateEntry(entry, key)]));
    }
    if (JSON.stringify(next) !== before) {
      await fsp.writeFile(lockFile, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
      lockUpgraded = true;
    }
  }
  const configFile = path.join(root, WINGS_CONFIG_FILE);
  let configUpgraded = false;
  let configRaw = null;
  try { configRaw = JSON.parse(await fsp.readFile(configFile, 'utf8')); } catch (error) {
    if (error?.code !== 'ENOENT') problems.push(WINGS_CONFIG_FILE + ' is not valid JSON: ' + (error?.message ?? error));
  }
  if (isObject(configRaw) && configRaw.packs !== undefined) {
    const before = JSON.stringify(configRaw.packs);
    let nextPacks = configRaw.packs;
    if (Array.isArray(configRaw.packs)) {
      nextPacks = { schema: PACK_CONFIG_SCHEMA, items: configRaw.packs.map((item) => item) };
    } else if (isObject(configRaw.packs)) {
      const items = Array.isArray(configRaw.packs.items)
        ? configRaw.packs.items.map((item) => {
          if (!isObject(item)) return item;
          const rec = findUpgraded(item.id, item.version);
          return rec ? { ...item, hash: rec.hash, manifestHash: rec.manifestHash } : item;
        })
        : [];
      nextPacks = { ...configRaw.packs, schema: PACK_CONFIG_SCHEMA, items };
    }
    if (JSON.stringify(nextPacks) !== before) {
      const nextConfig = { ...configRaw, packs: nextPacks };
      await fsp.writeFile(configFile, JSON.stringify(nextConfig, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
      configUpgraded = true;
    }
  }
  return {
    ok: problems.length === 0,
    root,
    upgraded: upgraded.length,
    packs: upgraded,
    config: { upgraded: configUpgraded, file: configFile },
    lock: { upgraded: lockUpgraded, file: lockFile },
    problems,
  };
}
export async function collectPackProvenance({ root, env = process.env, publicKey = null, requireSignature = false } = {}) {
  if (!root) return { schema: 'wings-pack-provenance/v1', root: null, items: [], count: 0, failed: 0, ok: true, lock: { present: false } };
  // Read-only diagnostics: do not create a Store v2 generation just to list packs.
  const manifest = await readStoreManifest(root).catch(() => null);
  if (!manifest) return { schema: 'wings-pack-provenance/v1', root, items: [], count: 0, failed: 0, ok: true, lock: { present: false } };
  const report = await listPacks({ root, env, publicKey, requireSignature });
  return {
    schema: 'wings-pack-provenance/v1',
    root: report.root,
    count: report.count,
    failed: report.failed,
    ok: report.ok,
    items: report.items.map((item) => ({
      id: item.id,
      version: item.version,
      dir: item.relativeDir,
      configured: item.configured,
      enabled: item.enabled,
      pinned: item.pinned,
      present: item.present,
      ok: item.ok,
      status: item.status,
      problems: item.problems,
      hash: item.hash,
      manifestHash: item.manifestHash,
      files: item.files.map((file) => ({ path: file.path, sha256: file.sha256, ok: file.ok })),
      components: componentSummary(item.components),
      signature: signatureSummary(item.signature),
    })),
    lock: { file: report.lock.file, present: report.lock.present, schema: report.lock.schema, error: report.lock.error },
  };
}

export default installPack;
