/**
 * Evaluation v2: content-addressed Store v2 registry, signed/versioned
 * baselines, wings-eval/v2 documents, and Store-backed matrix resume.
 *
 * Layout inside the active Store v2 generation:
 *   eval/registry.json                      wings-eval-registry/v2
 *   eval/objects/<aa>/<sha256>              canonical JSON documents
 * Registry entries (tasks, corpora, baselines, artifacts) reference
 * immutable content hashes. Baseline entries may carry an Ed25519 signature
 * over the canonical baseline document hash; versions are immutable.
 */
import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import {
  transactStore,
  withStoreReadExisting,
} from './store-v2.js';
import {
  MATRIX_SCHEMA,
  REPORT_SCHEMA,
  FINGERPRINT_VERSION,
  compareMatrixBaseline,
  redactSensitive,
  renderMarkdownReport,
  reportTitle,
} from '../eval/matrix-lib.mjs';

export const EVAL_V2_SCHEMA = 'wings-eval/v2';
export const EVAL_V2_VERSION = 2;
export const EVAL_REGISTRY_SCHEMA = 'wings-eval-registry/v2';
export const EVAL_REGISTRY_VERSION = 2;
export const EVAL_SIGNATURE_SCHEMA = 'wings-eval-signature/v2';
export const EVAL_V2_BUNDLE_VERSION = 2;
export const EVAL_REGISTRY_PATH = 'eval/registry.json';
export const EVAL_OBJECTS_DIR = 'eval/objects';
export const EVAL_V2_KINDS = Object.freeze([
  'matrix', 'report', 'scenario', 'bundle', 'baseline', 'manifest', 'regression', 'bundle-verify', 'baseline-verify',
]);
export const EVAL_REGISTRY_KINDS = Object.freeze(['task', 'corpus', 'baseline', 'artifact']);
const V1_SCENARIO_SCHEMA = 'wings-eval-scenario/v1';
const V1_BASELINE_SCHEMA = 'wings-baseline/v1';
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class EvalV2Error extends Error {
  constructor(message, code = 'EVAL_V2_ERROR', status = 400) {
    super(message);
    this.name = 'EvalV2Error';
    this.code = code;
    this.status = status;
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isDocumentData = (value) => isObject(value) || Array.isArray(value);

export function evalSha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** Deterministic canonical JSON (sorted object keys, omitted undefined values). */
export function evalCanonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(evalCanonicalJson).join(',') + ']';
  if (isObject(value)) {
    return '{' + Object.keys(value).filter((key) => value[key] !== undefined).sort()
      .map((key) => JSON.stringify(key) + ':' + evalCanonicalJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value ?? null);
}

function normalizeRegistryKey(value, label, { allowAt = true } = {}) {
  if (typeof value !== 'string') throw new EvalV2Error(`${label} must be a string`, 'EVAL_REGISTRY_KEY_INVALID', 400);
  const text = value.trim();
  if (!text || text.length > 300 || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new EvalV2Error(`${label} is invalid: ${JSON.stringify(value)}`, 'EVAL_REGISTRY_KEY_INVALID', 400);
  }
  if (!allowAt && text.includes('@')) throw new EvalV2Error(`${label} must not contain '@'`, 'EVAL_REGISTRY_KEY_INVALID', 400);
  return text;
}

function documentCount(data) {
  if (Array.isArray(data)) return data.length;
  if (!isObject(data)) return 0;
  for (const key of ['tasks', 'goals', 'items', 'entries']) if (Array.isArray(data[key])) return data[key].length;
  return 0;
}

export function emptyEvalRegistry() {
  return {
    schema: EVAL_REGISTRY_SCHEMA,
    schemaVersion: EVAL_REGISTRY_VERSION,
    updatedAt: null,
    tasks: [],
    corpora: [],
    baselines: [],
    artifacts: [],
  };
}

function normalizeEvalRegistry(raw) {
  if (!isObject(raw) || raw.schema !== EVAL_REGISTRY_SCHEMA || raw.schemaVersion !== EVAL_REGISTRY_VERSION) {
    throw new EvalV2Error(`eval registry schema must be ${EVAL_REGISTRY_SCHEMA} (version ${EVAL_REGISTRY_VERSION})`, 'EVAL_REGISTRY_INVALID', 500);
  }
  const registry = {
    schema: EVAL_REGISTRY_SCHEMA,
    schemaVersion: EVAL_REGISTRY_VERSION,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    tasks: [],
    corpora: [],
    baselines: [],
    artifacts: [],
  };
  for (const key of ['tasks', 'corpora', 'baselines', 'artifacts']) {
    if (raw[key] === undefined) continue;
    if (!Array.isArray(raw[key])) throw new EvalV2Error(`eval registry ${key} must be an array`, 'EVAL_REGISTRY_INVALID', 500);
    registry[key] = raw[key].filter((entry) => isObject(entry));
  }
  return registry;
}

async function loadEvalRegistry(root) {
  const dataRoot = path.resolve(String(root));
  const loaded = await withStoreReadExisting(dataRoot, async (base) => {
    try {
      const text = await fs.readFile(path.join(base, ...EVAL_REGISTRY_PATH.split('/')), 'utf8');
      return { present: true, raw: JSON.parse(text) };
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { present: false, raw: null };
      if (error instanceof SyntaxError) throw new EvalV2Error('eval registry is not valid JSON', 'EVAL_REGISTRY_INVALID', 500);
      throw error;
    }
  });
  if (!loaded) return { root: dataRoot, present: false, registry: emptyEvalRegistry() };
  return { root: dataRoot, present: loaded.present, registry: loaded.present ? normalizeEvalRegistry(loaded.raw) : emptyEvalRegistry() };
}

export async function readEvalRegistry(root) {
  return (await loadEvalRegistry(root)).registry;
}

export async function listEvalRegistry(root) {
  const { root: dataRoot, present, registry } = await loadEvalRegistry(root);
  return {
    root: dataRoot,
    present,
    schema: EVAL_REGISTRY_SCHEMA,
    schemaVersion: EVAL_REGISTRY_VERSION,
    updatedAt: registry.updatedAt,
    counts: {
      tasks: registry.tasks.length,
      corpora: registry.corpora.length,
      baselines: registry.baselines.length,
      artifacts: registry.artifacts.length,
    },
    tasks: registry.tasks,
    corpora: registry.corpora,
    baselines: registry.baselines,
    artifacts: registry.artifacts,
  };
}

export function evalObjectKey(sha) {
  const value = String(sha ?? '');
  if (!SHA256_PATTERN.test(value)) throw new EvalV2Error(`invalid eval object hash: ${sha}`, 'EVAL_OBJECT_INVALID', 400);
  return `${EVAL_OBJECTS_DIR}/${value.slice(0, 2)}/${value.slice(2)}`;
}

/** Read and verify one content-addressed JSON document from the active generation. */
export async function getEvalObject(root, sha) {
  const dataRoot = path.resolve(String(root));
  const key = evalObjectKey(sha);
  const raw = await withStoreReadExisting(dataRoot, async (base) => {
    try { return await fs.readFile(path.join(base, ...key.split('/'))); } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
      throw error;
    }
  });
  if (!raw) throw new EvalV2Error(`eval object not found: ${sha}`, 'EVAL_OBJECT_MISSING', 404);
  if (evalSha256(raw) !== sha) throw new EvalV2Error(`eval object ${sha} failed sha256 verification`, 'EVAL_OBJECT_CORRUPT', 500);
  let data;
  try { data = JSON.parse(raw.toString('utf8')); } catch (error) {
    throw new EvalV2Error(`eval object ${sha} is not valid JSON: ${error?.message ?? error}`, 'EVAL_OBJECT_INVALID', 500);
  }
  return { sha256: sha, bytes: raw.length, data };
}

async function putEvalObjectTx(tx, canonical, sha) {
  const key = evalObjectKey(sha);
  try { await tx.read(key); return false; } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  await tx.put(key, canonical);
  return true;
}

async function mutateEvalRegistry(root, mutator, { reason = 'eval-v2:registry' } = {}) {
  const dataRoot = path.resolve(String(root));
  return transactStore(dataRoot, async (base, tx) => {
    let registry = emptyEvalRegistry();
    let present = false;
    try {
      const text = await tx.read(EVAL_REGISTRY_PATH, { encoding: 'utf8' });
      let raw;
      try { raw = JSON.parse(text); } catch { throw new EvalV2Error('eval registry is not valid JSON', 'EVAL_REGISTRY_INVALID', 500); }
      registry = normalizeEvalRegistry(raw);
      present = true;
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
    }
    const outcome = await mutator({ registry, tx, base, present });
    if (outcome?.changed !== false) {
      registry.updatedAt = new Date().toISOString();
      await tx.put(EVAL_REGISTRY_PATH, `${JSON.stringify(registry, null, 2)}\n`);
    }
    return outcome?.value ?? null;
  }, { reason });
}

function listKeyOf(kind) {
  if (kind === 'task') return 'tasks';
  if (kind === 'corpus') return 'corpora';
  if (kind === 'baseline') return 'baselines';
  if (kind === 'artifact') return 'artifacts';
  throw new EvalV2Error(`unknown eval registry kind: ${kind}`, 'EVAL_REGISTRY_KIND_INVALID', 400);
}

async function registerContentEntry(root, { kind, id, version = '1', data, source = null, name = null, count = null } = {}) {
  if (!root) throw new EvalV2Error('eval registry root is required', 'EVAL_REGISTRY_ROOT_REQUIRED', 400);
  if (!isDocumentData(data)) throw new EvalV2Error(`${kind} data must be an object or array`, 'EVAL_DOCUMENT_INVALID', 400);
  const idText = normalizeRegistryKey(id, `${kind} id`);
  const versionText = normalizeRegistryKey(String(version ?? '1'), `${kind} version`);
  const canonical = evalCanonicalJson(data);
  const bytes = Buffer.byteLength(canonical, 'utf8');
  const sha = evalSha256(canonical);
  const listKey = listKeyOf(kind);
  const registry = await readEvalRegistry(root);
  const existing = registry[listKey].find((entry) => entry.id === idText && entry.version === versionText);
  if (existing) {
    if (existing.sha256 === sha) return { ...existing, created: false };
    throw new EvalV2Error(`eval ${kind} ${idText}@${versionText} already exists with different content`, 'EVAL_REGISTRY_VERSION_CONFLICT', 409);
  }
  const entry = {
    id: idText,
    version: versionText,
    sha256: sha,
    bytes,
    ...(name ? { name: String(name).slice(0, 200) } : {}),
    ...(source ? { source: String(source).slice(0, 500) } : {}),
    ...(Number.isInteger(count) ? { count } : { count: documentCount(data) }),
  };
  return mutateEvalRegistry(root, async ({ registry: current, tx }) => {
    const list = current[listKey];
    const found = list.find((item) => item.id === idText && item.version === versionText);
    if (found) {
      if (found.sha256 === sha) return { changed: false, value: { ...found, created: false } };
      throw new EvalV2Error(`eval ${kind} ${idText}@${versionText} already exists with different content`, 'EVAL_REGISTRY_VERSION_CONFLICT', 409);
    }
    await putEvalObjectTx(tx, canonical, sha);
    const stored = { ...entry, createdAt: new Date().toISOString() };
    list.push(stored);
    return { changed: true, value: { ...stored, created: true } };
  }, { reason: `eval-v2:${kind}:${idText}@${versionText}` });
}

export async function registerEvalTask({ root, id, version = '1', data, source = null, name = null } = {}) {
  return registerContentEntry(root, { kind: 'task', id, version, data, source, name });
}

export async function registerEvalCorpus({ root, id, version = '1', data, source = null, name = null } = {}) {
  return registerContentEntry(root, { kind: 'corpus', id, version, data, source, name });
}

function artifactKindText(kind) {
  const text = normalizeRegistryKey(kind, 'artifact kind');
  if (!/^[A-Za-z0-9._-]{1,60}$/.test(text)) throw new EvalV2Error(`artifact kind is invalid: ${kind}`, 'EVAL_REGISTRY_KEY_INVALID', 400);
  return text;
}

export async function registerEvalArtifact({ root, kind, name = null, id = null, data, metadata = null, version = null } = {}) {
  if (!root) throw new EvalV2Error('eval registry root is required', 'EVAL_REGISTRY_ROOT_REQUIRED', 400);
  if (!isDocumentData(data)) throw new EvalV2Error('artifact data must be an object or array', 'EVAL_DOCUMENT_INVALID', 400);
  const kindText = artifactKindText(kind);
  const idText = id === null || id === undefined || id === ''
    ? `eval-${kindText}-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
    : normalizeRegistryKey(id, 'artifact id');
  const nameText = name === null || name === undefined || name === '' ? null : String(name).slice(0, 200);
  const versionText = version === null || version === undefined || version === '' ? null : normalizeRegistryKey(String(version), 'artifact version');
  const canonical = evalCanonicalJson(data);
  const bytes = Buffer.byteLength(canonical, 'utf8');
  const sha = evalSha256(canonical);
  const registry = await readEvalRegistry(root);
  const existing = registry.artifacts.find((entry) => entry.id === idText);
  if (existing) {
    if (existing.sha256 === sha) return { ...existing, created: false };
    throw new EvalV2Error(`eval artifact ${idText} already exists with different content`, 'EVAL_REGISTRY_VERSION_CONFLICT', 409);
  }
  const meta = isObject(metadata) ? redactSensitive(metadata) : null;
  return mutateEvalRegistry(root, async ({ registry: current, tx }) => {
    const found = current.artifacts.find((entry) => entry.id === idText);
    if (found) {
      if (found.sha256 === sha) return { changed: false, value: { ...found, created: false } };
      throw new EvalV2Error(`eval artifact ${idText} already exists with different content`, 'EVAL_REGISTRY_VERSION_CONFLICT', 409);
    }
    await putEvalObjectTx(tx, canonical, sha);
    const stored = {
      id: idText,
      kind: kindText,
      ...(nameText ? { name: nameText } : {}),
      ...(versionText ? { version: versionText } : {}),
      sha256: sha,
      bytes,
      ...(meta ? { metadata: meta } : {}),
      createdAt: new Date().toISOString(),
    };
    current.artifacts.push(stored);
    return { changed: true, value: { ...stored, created: true } };
  }, { reason: `eval-v2:artifact:${idText}` });
}

function byCreatedDesc(left, right) {
  return String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? '')) || String(right.version ?? right.id ?? '').localeCompare(String(left.version ?? left.id ?? ''));
}

export async function getEvalRegistryEntry(root, { kind, id, version = null } = {}) {
  const listKey = listKeyOf(kind);
  const registry = await readEvalRegistry(root);
  const entries = registry[listKey];
  const idText = normalizeRegistryKey(id, `${kind} id`);
  const versionText = version === null || version === undefined || version === '' ? null : normalizeRegistryKey(String(version), `${kind} version`);
  let candidates;
  if (kind === 'task' || kind === 'corpus') candidates = entries.filter((entry) => entry.id === idText);
  else if (kind === 'baseline') candidates = entries.filter((entry) => entry.name === idText);
  else candidates = entries.filter((entry) => entry.id === idText);
  if (versionText !== null && kind !== 'artifact') candidates = candidates.filter((entry) => entry.version === versionText);
  if (!candidates.length) {
    throw new EvalV2Error(`eval ${kind} not found: ${idText}${versionText ? `@${versionText}` : ''}`, 'EVAL_REGISTRY_NOT_FOUND', 404);
  }
  candidates.sort(byCreatedDesc);
  return candidates[0];
}

export async function getEvalRegistryDocument(root, { kind, id, version = null } = {}) {
  const entry = await getEvalRegistryEntry(root, { kind, id, version });
  const object = await getEvalObject(root, entry.sha256);
  return { entry, document: object.data };
}

/** Verify registry references, object hashes, baseline source hashes, and embedded signatures. */
export async function verifyEvalRegistry(root) {
  const dataRoot = path.resolve(String(root));
  const { present, registry } = await loadEvalRegistry(dataRoot);
  const base = { schema: EVAL_REGISTRY_SCHEMA, schemaVersion: EVAL_REGISTRY_VERSION, root: dataRoot };
  if (!present) return { ...base, ok: true, present: false, entries: 0, objects: 0, bytes: 0, problems: [] };
  const problems = [];
  const seen = { tasks: new Set(), corpora: new Set(), baselines: new Set(), artifacts: new Set() };
  const refs = new Map();
  const checkRef = (entry, label) => {
    if (!isObject(entry)) { problems.push(`${label}: entry is not an object`); return; }
    if (typeof entry.sha256 !== 'string' || !SHA256_PATTERN.test(entry.sha256) || !Number.isInteger(entry.bytes) || entry.bytes < 0) {
      problems.push(`${label}: entry hash/bytes are invalid`);
      return;
    }
    const ids = refs.get(entry.sha256) ?? [];
    ids.push({ label, bytes: entry.bytes });
    refs.set(entry.sha256, ids);
  };
  for (const entry of registry.tasks) {
    const key = `${entry.id}@${entry.version}`;
    if (typeof entry.id !== 'string' || typeof entry.version !== 'string') { problems.push('task entry is missing id/version'); continue; }
    if (seen.tasks.has(key)) problems.push(`duplicate task entry: ${key}`);
    seen.tasks.add(key);
    checkRef(entry, `task ${key}`);
  }
  for (const entry of registry.corpora) {
    const key = `${entry.id}@${entry.version}`;
    if (typeof entry.id !== 'string' || typeof entry.version !== 'string') { problems.push('corpus entry is missing id/version'); continue; }
    if (seen.corpora.has(key)) problems.push(`duplicate corpus entry: ${key}`);
    seen.corpora.add(key);
    checkRef(entry, `corpus ${key}`);
  }
  for (const entry of registry.baselines) {
    const key = `${entry.name}@${entry.version}`;
    if (typeof entry.name !== 'string' || typeof entry.version !== 'string') { problems.push('baseline entry is missing name/version'); continue; }
    if (seen.baselines.has(key)) problems.push(`duplicate baseline entry: ${key}`);
    seen.baselines.add(key);
    checkRef(entry, `baseline ${key}`);
  }
  for (const entry of registry.artifacts) {
    if (typeof entry.id !== 'string' || typeof entry.kind !== 'string') { problems.push('artifact entry is missing id/kind'); continue; }
    if (seen.artifacts.has(entry.id)) problems.push(`duplicate artifact entry: ${entry.id}`);
    seen.artifacts.add(entry.id);
    checkRef(entry, `artifact ${entry.id}`);
  }
  let objectBytes = 0;
  for (const [sha, uses] of refs) {
    try {
      const object = await getEvalObject(dataRoot, sha);
      objectBytes += object.bytes;
      for (const use of uses) if (object.bytes !== use.bytes) problems.push(`${use.label}: byte count mismatch for object ${sha}`);
    } catch (error) {
      problems.push(`${uses[0].label}: ${error?.message ?? error}`);
    }
  }
  for (const entry of registry.baselines) {
    try {
      const object = await getEvalObject(dataRoot, entry.sha256);
      const doc = object.data;
      const docProblems = validateBaselineDocument(doc, entry);
      if (docProblems.length) problems.push(`baseline ${entry.name}@${entry.version}: ${docProblems.join('; ')}`);
      if (entry.signature) {
        const verification = verifyEvalV2Signature(entry.sha256, entry.signature, { requireSignature: false });
        if (!verification.ok) problems.push(`baseline ${entry.name}@${entry.version}: ${verification.reason ?? 'invalid signature'}`);
      }
    } catch (error) {
      problems.push(`baseline ${entry.name}@${entry.version}: ${error?.message ?? error}`);
    }
  }
  return {
    ...base,
    ok: problems.length === 0,
    present: true,
    entries: registry.tasks.length + registry.corpora.length + registry.baselines.length + registry.artifacts.length,
    objects: refs.size,
    bytes: objectBytes,
    problems,
  };
}

/** Generate an Ed25519 key pair in the same PEM shape as pack signing keys. */
export function generateEvalV2KeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

function normalizeKeyInput(key, kind, { allowFile = true } = {}) {
  if (key && typeof key === 'object' && key.type) return key;
  let material = key;
  if (typeof material === 'string') {
    const text = material.trim();
    if (allowFile && !text.includes('BEGIN') && existsSync(text)) material = readFileSync(text, 'utf8');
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
    throw new EvalV2Error(`invalid ${kind} key: ${error?.message ?? error}`, 'EVAL_KEY_INVALID', 400);
  }
}

export function normalizeEvalSignature(signature) {
  if (!isObject(signature)) throw new EvalV2Error('eval signature must be an object', 'EVAL_SIGNATURE_INVALID', 400);
  if (signature.schema !== undefined && signature.schema !== EVAL_SIGNATURE_SCHEMA) {
    throw new EvalV2Error(`eval signature schema must be ${EVAL_SIGNATURE_SCHEMA}`, 'EVAL_SIGNATURE_INVALID', 400);
  }
  const algorithm = String(signature.algorithm ?? '').toLowerCase();
  if (algorithm !== 'ed25519') throw new EvalV2Error('eval signature algorithm must be ed25519', 'EVAL_SIGNATURE_INVALID', 400);
  const sig = String(signature.signature ?? '').trim();
  if (!sig || !/^[A-Za-z0-9+/]+={0,2}$/.test(sig)) throw new EvalV2Error('eval signature value is invalid', 'EVAL_SIGNATURE_INVALID', 400);
  const publicKey = String(signature.publicKey ?? '').trim();
  if (!publicKey) throw new EvalV2Error('eval signature publicKey is required', 'EVAL_SIGNATURE_INVALID', 400);
  const payloadSha256 = signature.payloadSha256 === undefined || signature.payloadSha256 === null ? null : String(signature.payloadSha256);
  if (payloadSha256 !== null && !SHA256_PATTERN.test(payloadSha256)) throw new EvalV2Error('eval signature payloadSha256 is invalid', 'EVAL_SIGNATURE_INVALID', 400);
  return {
    schema: EVAL_SIGNATURE_SCHEMA,
    algorithm: 'ed25519',
    keyId: signature.keyId === undefined || signature.keyId === null || signature.keyId === '' ? 'default' : String(signature.keyId),
    publicKey,
    signature: sig,
    payloadSha256,
    signedAt: typeof signature.signedAt === 'string' ? signature.signedAt : null,
  };
}

/** Sign a canonical eval payload hash with Ed25519. */
export function signEvalV2Payload(payloadSha256, { privateKey, keyId = 'default' } = {}) {
  if (!SHA256_PATTERN.test(String(payloadSha256 ?? ''))) throw new EvalV2Error('eval signature payload hash is invalid', 'EVAL_SIGNATURE_INVALID', 400);
  if (!privateKey) throw new EvalV2Error('a private key is required to sign an eval baseline', 'EVAL_KEY_MISSING', 400);
  const privateObj = normalizeKeyInput(privateKey, 'private');
  const signature = cryptoSign(null, Buffer.from(String(payloadSha256), 'utf8'), privateObj);
  const publicKey = createPublicKey(privateObj).export({ type: 'spki', format: 'pem' }).toString();
  return normalizeEvalSignature({
    schema: EVAL_SIGNATURE_SCHEMA,
    algorithm: 'ed25519',
    keyId: String(keyId ?? 'default'),
    publicKey,
    signature: signature.toString('base64'),
    payloadSha256,
    signedAt: new Date().toISOString(),
  });
}

/** Verify an Ed25519 signature over a canonical eval payload hash. */
export function verifyEvalV2Signature(payloadSha256, signature, { publicKey = null, requireSignature = false, allowPublicKeyFile = true } = {}) {
  const base = { schema: EVAL_SIGNATURE_SCHEMA, algorithm: 'ed25519' };
  if (!signature) {
    return {
      ...base,
      present: false,
      ok: !requireSignature,
      status: requireSignature ? 'missing' : 'absent',
      keyId: null,
      publicKey: null,
      publicKeySha256: null,
      embeddedKey: null,
      payloadSha256: payloadSha256 ?? null,
      signedAt: null,
      reason: requireSignature ? 'a baseline signature is required' : null,
    };
  }
  let normalized;
  try { normalized = normalizeEvalSignature(signature); } catch (error) {
    return { ...base, present: true, ok: false, status: 'invalid', keyId: signature?.keyId ?? null, publicKey: null, publicKeySha256: null, embeddedKey: null, payloadSha256: payloadSha256 ?? null, signedAt: null, reason: error?.message ?? String(error) };
  }
  let key;
  try { key = normalizeKeyInput(publicKey ?? normalized.publicKey, 'public', { allowFile: Boolean(publicKey) && allowPublicKeyFile }); } catch (error) {
    return { ...base, present: true, ok: false, status: 'invalid', keyId: normalized.keyId, publicKey: null, publicKeySha256: null, embeddedKey: !publicKey, payloadSha256: payloadSha256 ?? null, signedAt: normalized.signedAt, reason: error?.message ?? String(error) };
  }
  let ok = false;
  let reason = null;
  if (normalized.payloadSha256 && normalized.payloadSha256 !== payloadSha256) {
    reason = 'signature payload hash does not match the baseline';
  } else {
    try { ok = cryptoVerify(null, Buffer.from(String(payloadSha256 ?? ''), 'utf8'), key, Buffer.from(normalized.signature, 'base64')); } catch { ok = false; }
    if (!ok) reason = 'signature does not match the baseline';
  }
  return {
    ...base,
    present: true,
    ok,
    status: ok ? 'ok' : 'invalid',
    keyId: normalized.keyId,
    publicKey: key.export({ type: 'spki', format: 'pem' }).toString(),
    publicKeySha256: evalSha256(key.export({ type: 'spki', format: 'der' })),
    embeddedKey: !publicKey,
    payloadSha256: payloadSha256 ?? null,
    signedAt: normalized.signedAt,
    reason,
  };
}

function stripSignature(value) {
  if (!isObject(value)) return value;
  const { signature, ...rest } = value;
  return rest;
}

function baselineSourceOf(source) {
  if (!isObject(source)) throw new EvalV2Error('baseline source must be an object', 'EVAL_BASELINE_SOURCE_UNSUPPORTED', 400);
  if (source.schema === EVAL_V2_SCHEMA) {
    if (source.kind === 'baseline') {
      if (!isDocumentData(source.source)) throw new EvalV2Error('v2 baseline source is missing its source document', 'EVAL_BASELINE_SOURCE_UNSUPPORTED', 400);
      return {
        source: stripSignature(redactSensitive(source.source)),
        sourceSchema: source.sourceSchema ?? source.source?.schema ?? null,
        embeddedSignature: isObject(source.signature) ? source.signature : null,
        suggestedName: typeof source.name === 'string' ? source.name : null,
        suggestedVersion: typeof source.version === 'string' ? source.version : null,
      };
    }
    if (!['matrix', 'report', 'scenario'].includes(source.kind)) {
      throw new EvalV2Error(`unsupported v2 baseline source kind: ${JSON.stringify(source.kind ?? null)}`, 'EVAL_BASELINE_SOURCE_UNSUPPORTED', 400);
    }
    return {
      source: stripSignature(redactSensitive(source)),
      sourceSchema: source.kind,
      embeddedSignature: isObject(source.signature) ? source.signature : null,
      suggestedName: typeof source.name === 'string' ? source.name : null,
      suggestedVersion: null,
    };
  }
  if ([MATRIX_SCHEMA, REPORT_SCHEMA, V1_BASELINE_SCHEMA, V1_SCENARIO_SCHEMA].includes(source.schema)) {
    return {
      source: stripSignature(redactSensitive(source)),
      sourceSchema: source.schema,
      embeddedSignature: isObject(source.signature) ? source.signature : null,
      suggestedName: typeof source.name === 'string' ? source.name : null,
      suggestedVersion: null,
    };
  }
  throw new EvalV2Error(`unsupported baseline source schema: ${JSON.stringify(source.schema ?? null)}`, 'EVAL_BASELINE_SOURCE_UNSUPPORTED', 400);
}

function sourceKernelVersion(source) {
  return source?.kernelVersion ?? source?.matrix?.kernelVersion ?? source?.provenance?.kernelVersion ?? source?.provenance?.package?.kernelVersion ?? null;
}

function summarizeSourceProvenance(source) {
  const provenance = source?.provenance ?? source?.matrix?.provenance;
  if (!isObject(provenance)) return null;
  return {
    schema: provenance.schema ?? null,
    ok: provenance.ok ?? null,
    packageVersion: provenance.package?.version ?? null,
    kernelVersion: provenance.kernelVersion ?? null,
  };
}

function buildBaselineDocument({ name, version, source, sourceSchema }) {
  return {
    schema: EVAL_V2_SCHEMA,
    schemaVersion: EVAL_V2_VERSION,
    kind: 'baseline',
    name,
    version,
    sourceSchema: sourceSchema ?? source?.schema ?? null,
    sourceSha256: evalSha256(evalCanonicalJson(source)),
    source,
  };
}

function validateBaselineDocument(doc, entry) {
  const problems = [];
  if (!isObject(doc)) return ['baseline document is not an object'];
  if (doc.schema !== EVAL_V2_SCHEMA) problems.push(`schema must be ${EVAL_V2_SCHEMA}`);
  if (doc.schemaVersion !== EVAL_V2_VERSION) problems.push(`schemaVersion must be ${EVAL_V2_VERSION}`);
  if (doc.kind !== 'baseline') problems.push('kind must be baseline');
  if (entry && doc.name !== entry.name) problems.push('name does not match the registry entry');
  if (entry && doc.version !== entry.version) problems.push('version does not match the registry entry');
  if (!isDocumentData(doc.source)) problems.push('source is missing');
  else if (doc.sourceSha256 !== evalSha256(evalCanonicalJson(doc.source))) problems.push('sourceSha256 mismatch');
  if (entry?.sourceSha256 && doc.sourceSha256 !== entry.sourceSha256) problems.push('registry sourceSha256 mismatch');
  return problems;
}

function parseBaselineRef(ref, version = null) {
  let name = null;
  let resolvedVersion = version;
  if (isObject(ref)) {
    name = ref.name;
    resolvedVersion = ref.version ?? version;
  } else {
    let text = String(ref ?? '').trim();
    const at = text.lastIndexOf('@');
    if (at > 0) {
      resolvedVersion = text.slice(at + 1);
      text = text.slice(0, at);
    }
    name = text;
  }
  if (!name) throw new EvalV2Error('baseline name is required', 'EVAL_BASELINE_REF_INVALID', 400);
  return {
    name: normalizeRegistryKey(name, 'baseline name', { allowAt: false }),
    version: resolvedVersion === null || resolvedVersion === undefined || resolvedVersion === ''
      ? null
      : normalizeRegistryKey(String(resolvedVersion), 'baseline version', { allowAt: false }),
  };
}

/** Build an unsigned wings-eval/v2 baseline document from a v1/v2 source. */
export function toEvalV2Baseline(source, { name = null, version = '1' } = {}) {
  const parsed = baselineSourceOf(source);
  const nameText = normalizeRegistryKey(name ?? parsed.suggestedName ?? '', 'baseline name', { allowAt: false });
  const versionText = normalizeRegistryKey(String(version ?? parsed.suggestedVersion ?? '1'), 'baseline version', { allowAt: false });
  return buildBaselineDocument({ name: nameText, version: versionText, source: parsed.source, sourceSchema: parsed.sourceSchema });
}

/** Register a v1/v2 baseline or matrix summary under an immutable name@version. */
export async function registerEvalBaseline({ root, name = null, version = null, source, signature = null, signKey = null, keyId = 'default', publicKey = null, requireSignature = false, allowPublicKeyFile = true } = {}) {
  if (!root) throw new EvalV2Error('eval registry root is required', 'EVAL_REGISTRY_ROOT_REQUIRED', 400);
  const parsed = baselineSourceOf(source);
  const nameText = normalizeRegistryKey(name ?? parsed.suggestedName ?? '', 'baseline name', { allowAt: false });
  let versionText = version ?? parsed.suggestedVersion ?? null;
  if (versionText !== null) versionText = normalizeRegistryKey(String(versionText), 'baseline version', { allowAt: false });
  const registry = await readEvalRegistry(root);
  const candidates = registry.baselines.filter((entry) => entry.name === nameText);
  if (versionText === null) {
    const parsedSourceSha256 = evalSha256(evalCanonicalJson(parsed.source));
    const same = candidates.find((entry) => entry.sourceSha256 === parsedSourceSha256 && entry.sourceSchema === parsed.sourceSchema);
    const wantsSignature = Boolean(signKey || signature || parsed.embeddedSignature || requireSignature);
    if (same && !wantsSignature) {
      const verification = verifyEvalV2Signature(same.sha256, same.signature ?? null, { publicKey, requireSignature: false, allowPublicKeyFile });
      return { reference: same, document: null, signature: same.signature ?? null, created: false, verification, sourceSha256: same.sourceSha256 };
    }
    if (same) {
      versionText = same.version;
    } else {
      let max = 0;
      for (const entry of candidates) {
        const numeric = Number(entry.version);
        if (Number.isInteger(numeric) && numeric > max) max = numeric;
      }
      versionText = String(max > 0 ? max + 1 : candidates.length + 1);
      while (candidates.some((entry) => entry.version === versionText)) versionText = String(Number(versionText) + 1);
    }
  }
  const document = buildBaselineDocument({ name: nameText, version: versionText, source: parsed.source, sourceSchema: parsed.sourceSchema });
  const canonical = evalCanonicalJson(document);
  const bytes = Buffer.byteLength(canonical, 'utf8');
  const sha = evalSha256(canonical);
  const existing = candidates.find((entry) => entry.version === versionText);
  if (existing && existing.sha256 !== sha) {
    throw new EvalV2Error(`eval baseline ${nameText}@${versionText} already exists with different content`, 'EVAL_BASELINE_VERSION_CONFLICT', 409);
  }
  let sig = null;
  let verification = null;
  if (signKey) {
    sig = signEvalV2Payload(sha, { privateKey: signKey, keyId });
    verification = verifyEvalV2Signature(sha, sig, { publicKey, requireSignature: true, allowPublicKeyFile });
    if (!verification.ok) throw new EvalV2Error(`baseline signature is invalid: ${verification.reason ?? 'verification failed'}`, 'EVAL_SIGNATURE_INVALID', 400);
  } else {
    const candidateSignature = signature ?? parsed.embeddedSignature;
    if (candidateSignature) {
      sig = normalizeEvalSignature(candidateSignature);
      verification = verifyEvalV2Signature(sha, sig, { publicKey, requireSignature: true, allowPublicKeyFile });
      if (!verification.ok) throw new EvalV2Error(`baseline signature is invalid: ${verification.reason ?? 'verification failed'}`, 'EVAL_SIGNATURE_INVALID', 400);
    } else if (requireSignature) {
      throw new EvalV2Error('a baseline signature is required; pass --sign-key or a signed baseline', 'EVAL_SIGNATURE_REQUIRED', 400);
    } else {
      verification = verifyEvalV2Signature(sha, null, { requireSignature: false, allowPublicKeyFile });
    }
  }
  if (existing) {
    if (!existing.signature && sig) {
      const updated = await mutateEvalRegistry(root, async ({ registry: current }) => {
        const found = current.baselines.find((entry) => entry.name === nameText && entry.version === versionText);
        if (found && !found.signature) { found.signature = sig; found.signed = true; return { changed: true, value: found }; }
        return { changed: false, value: found ?? existing };
      }, { reason: `eval-v2:baseline:${nameText}@${versionText}:signature` });
      return { reference: updated, document, signature: updated.signature ?? null, created: false, verification: verifyEvalV2Signature(sha, updated.signature ?? null, { requireSignature: false, allowPublicKeyFile }), sourceSha256: document.sourceSha256 };
    }
    return { reference: existing, document, signature: existing.signature ?? null, created: false, verification: existing.signature ? verifyEvalV2Signature(sha, existing.signature, { requireSignature: false, allowPublicKeyFile }) : verification, sourceSha256: document.sourceSha256 };
  }
  const entryBase = {
    name: nameText,
    version: versionText,
    sha256: sha,
    bytes,
    sourceSchema: document.sourceSchema,
    sourceSha256: document.sourceSha256,
    signed: Boolean(sig),
    signature: sig ?? null,
    kernelVersion: sourceKernelVersion(parsed.source),
    at: typeof parsed.source?.at === 'string' ? parsed.source.at : null,
    network: typeof parsed.source?.network === 'boolean' ? parsed.source.network : null,
    provenance: summarizeSourceProvenance(parsed.source),
  };
  const stored = await mutateEvalRegistry(root, async ({ registry: current, tx }) => {
    const list = current.baselines;
    const found = list.find((entry) => entry.name === nameText && entry.version === versionText);
    if (found) {
      if (found.sha256 !== sha) throw new EvalV2Error(`eval baseline ${nameText}@${versionText} already exists with different content`, 'EVAL_BASELINE_VERSION_CONFLICT', 409);
      return { changed: false, value: found };
    }
    await putEvalObjectTx(tx, canonical, sha);
    const entry = { ...entryBase, createdAt: new Date().toISOString() };
    list.push(entry);
    return { changed: true, value: entry };
  }, { reason: `eval-v2:baseline:${nameText}@${versionText}` });
  return { reference: stored, document, signature: stored.signature ?? null, created: true, verification: verifyEvalV2Signature(sha, stored.signature ?? null, { requireSignature: false, allowPublicKeyFile }), sourceSha256: document.sourceSha256 };
}

export async function listEvalBaselines(root) {
  const registry = await readEvalRegistry(root);
  return [...registry.baselines].sort((left, right) => left.name.localeCompare(right.name) || left.version.localeCompare(right.version));
}

export async function getRegisteredBaseline(root, ref, { version = null } = {}) {
  const parsed = parseBaselineRef(ref, version);
  const entry = await getEvalRegistryEntry(root, { kind: 'baseline', id: parsed.name, version: parsed.version });
  const object = await getEvalObject(root, entry.sha256);
  const problems = validateBaselineDocument(object.data, entry);
  if (problems.length) throw new EvalV2Error(`baseline ${entry.name}@${entry.version} is invalid: ${problems.join('; ')}`, 'EVAL_BASELINE_INVALID', 500);
  return { entry, document: object.data, signature: entry.signature ?? null };
}

export async function verifyRegisteredBaseline(root, ref, { version = null, publicKey = null, requireSignature = false, allowPublicKeyFile = true } = {}) {
  const parsed = parseBaselineRef(ref, version);
  const entry = await getEvalRegistryEntry(root, { kind: 'baseline', id: parsed.name, version: parsed.version });
  const problems = [];
  try {
    const object = await getEvalObject(root, entry.sha256);
    problems.push(...validateBaselineDocument(object.data, entry));
  } catch (error) {
    problems.push(error?.message ?? String(error));
  }
  const signature = verifyEvalV2Signature(entry.sha256, entry.signature ?? null, { publicKey, requireSignature, allowPublicKeyFile });
  if (!signature.ok) problems.push(signature.reason ?? (signature.status === 'missing' ? 'baseline signature is required' : 'baseline signature is invalid'));
  return {
    schema: EVAL_V2_SCHEMA,
    schemaVersion: EVAL_V2_VERSION,
    kind: 'baseline-verify',
    ok: problems.length === 0,
    name: entry.name,
    version: entry.version,
    sha256: entry.sha256,
    sourceSchema: entry.sourceSchema ?? null,
    signed: Boolean(entry.signature),
    signature,
    problems,
  };
}

export function toEvalV2Matrix(summary, { taskRefs = null, corpora = null, configSha256 = null } = {}) {
  if (!isObject(summary)) throw new EvalV2Error('matrix summary must be an object', 'EVAL_MATRIX_INVALID', 400);
  const clean = redactSensitive(summary);
  const sourceSchema = clean.schema === EVAL_V2_SCHEMA ? (clean.sourceSchema ?? null) : (clean.schema ?? null);
  return {
    ...clean,
    schema: EVAL_V2_SCHEMA,
    schemaVersion: EVAL_V2_VERSION,
    kind: 'matrix',
    sourceSchema,
    ...(configSha256 ? { configSha256 } : {}),
    ...(taskRefs ? { taskRefs } : {}),
    ...(Array.isArray(corpora) ? { corpora } : {}),
  };
}

export function toEvalV2Scenario(summary) {
  if (!isObject(summary)) throw new EvalV2Error('scenario summary must be an object', 'EVAL_SCENARIO_INVALID', 400);
  const clean = redactSensitive(summary);
  return {
    ...clean,
    schema: EVAL_V2_SCHEMA,
    schemaVersion: EVAL_V2_VERSION,
    kind: 'scenario',
    sourceSchema: clean.schema === EVAL_V2_SCHEMA ? (clean.sourceSchema ?? null) : (clean.schema ?? null),
  };
}

export function toEvalV2Manifest(manifest, { taskRefs = null, corpora = null, configSha256 = null } = {}) {
  if (!isObject(manifest)) throw new EvalV2Error('matrix manifest must be an object', 'EVAL_MATRIX_INVALID', 400);
  const clean = redactSensitive(manifest);
  return {
    ...clean,
    schema: EVAL_V2_SCHEMA,
    schemaVersion: EVAL_V2_VERSION,
    kind: 'manifest',
    sourceSchema: clean.schema === EVAL_V2_SCHEMA ? (clean.sourceSchema ?? null) : (clean.schema ?? null),
    ...(configSha256 ? { configSha256 } : {}),
    ...(taskRefs ? { taskRefs } : {}),
    ...(Array.isArray(corpora) ? { corpora } : {}),
  };
}

/** Normalize a v1/v2 matrix or report document to the wings-eval/v2 matrix shape. */
export function normalizeMatrixDocument(doc) {
  if (!isObject(doc)) throw new EvalV2Error('matrix document must be an object', 'EVAL_MATRIX_INVALID', 400);
  if (doc.schema === EVAL_V2_SCHEMA) {
    if (doc.kind === 'matrix') return doc;
    if (doc.kind === 'report' && isObject(doc.matrix)) return normalizeMatrixDocument(doc.matrix);
    throw new EvalV2Error(`unsupported v2 eval document kind for a matrix: ${JSON.stringify(doc.kind ?? null)}`, 'EVAL_MATRIX_INVALID', 400);
  }
  if (doc.schema === MATRIX_SCHEMA) return toEvalV2Matrix(doc);
  if (doc.schema === REPORT_SCHEMA && doc.matrixSchema === MATRIX_SCHEMA) return toEvalV2Matrix({ ...doc, schema: MATRIX_SCHEMA });
  throw new EvalV2Error(`unsupported matrix document schema: ${JSON.stringify(doc.schema ?? null)}`, 'EVAL_MATRIX_INVALID', 400);
}

function matrixV1View(value) {
  if (!isObject(value)) return null;
  if (value.schema === MATRIX_SCHEMA) return value;
  if (value.schema === REPORT_SCHEMA && value.matrixSchema === MATRIX_SCHEMA) return { ...value, schema: MATRIX_SCHEMA };
  if (value.schema === EVAL_V2_SCHEMA) {
    if (value.kind === 'matrix') return { ...value, schema: MATRIX_SCHEMA };
    if (value.kind === 'report' && isObject(value.matrix)) return matrixV1View(value.matrix);
    if (value.kind === 'baseline' && isObject(value.source)) return matrixV1View(value.source);
  }
  return null;
}

/** Build a wings-eval/v2 report document and Markdown rendering from a matrix. */
export function toEvalV2Report(matrixDoc, { title = null } = {}) {
  const matrix = normalizeMatrixDocument(matrixDoc);
  const resolvedTitle = title || reportTitle(matrix);
  const markdown = renderMarkdownReport(matrix, { title: resolvedTitle });
  const document = {
    schema: EVAL_V2_SCHEMA,
    schemaVersion: EVAL_V2_VERSION,
    kind: 'report',
    at: matrix.at ?? null,
    name: matrix.name ?? null,
    title: resolvedTitle,
    network: matrix.network ?? null,
    matrixSha256: evalSha256(evalCanonicalJson(matrix)),
    matrix,
    markdown,
  };
  return { markdown, document };
}

/** Compare a current matrix v1/v2 document against a v1/v2 baseline source. */
export function compareEvalMatrixToBaseline(currentDoc, baselineSource, { tolerance = 0 } = {}) {
  const currentView = matrixV1View(currentDoc);
  const baselineView = matrixV1View(baselineSource);
  if (!currentView) throw new EvalV2Error('current eval document is not a matrix summary', 'EVAL_MATRIX_INVALID', 400);
  if (!baselineView) throw new EvalV2Error('baseline source is not a matrix summary', 'EVAL_BASELINE_NOT_MATRIX', 400);
  const result = compareMatrixBaseline(currentView, baselineView, { tolerance });
  const gateOk = result.ok && !result.legacy && (result.errors?.length ?? 0) === 0;
  return {
    ...result,
    schema: EVAL_V2_SCHEMA,
    schemaVersion: EVAL_V2_VERSION,
    kind: 'regression',
    at: new Date().toISOString(),
    ok: gateOk,
    gateOk,
    currentSha256: evalSha256(evalCanonicalJson(currentDoc)),
    baselineSourceSha256: evalSha256(evalCanonicalJson(baselineSource)),
  };
}

/** Compare two registered baselines (from -> to); regressions are relative to from. */
export async function diffRegisteredBaselines(root, fromRef, toRef, { tolerance = 0 } = {}) {
  const from = await getRegisteredBaseline(root, fromRef);
  const to = await getRegisteredBaseline(root, toRef);
  const result = compareEvalMatrixToBaseline(to.document.source, from.document.source, { tolerance });
  return {
    ...result,
    from: { name: from.entry.name, version: from.entry.version, sha256: from.entry.sha256 },
    to: { name: to.entry.name, version: to.entry.version, sha256: to.entry.sha256 },
    baseline: { name: from.entry.name, version: from.entry.version, sha256: from.entry.sha256 },
    current: { name: to.entry.name, version: to.entry.version, sha256: to.entry.sha256 },
  };
}

/** Extend a v1-compatible entry fingerprint with Store-registered task/corpus content. */
export function evalV2EntryFingerprint(baseFingerprint, { taskRef = null, corpora = [] } = {}) {
  const refs = (Array.isArray(corpora) ? corpora : [])
    .filter((entry) => isObject(entry) && typeof entry.id === 'string' && typeof entry.version === 'string' && typeof entry.sha256 === 'string')
    .map((entry) => ({ id: entry.id, version: entry.version, sha256: entry.sha256 }))
    .sort((left, right) => `${left.id}@${left.version}`.localeCompare(`${right.id}@${right.version}`));
  return evalSha256(evalCanonicalJson({
    schema: EVAL_V2_SCHEMA,
    schemaVersion: EVAL_V2_VERSION,
    kind: 'fingerprint',
    fingerprintVersion: FINGERPRINT_VERSION + 1,
    baseFingerprint,
    taskRef: taskRef ? { id: taskRef.id, version: taskRef.version, sha256: taskRef.sha256 } : null,
    corpora: refs,
  }));
}

/** Register (idempotently) a task file as content-addressed Store data. */
export async function ensureEvalV2Task(root, { spec, data, source = null } = {}) {
  const canonical = evalCanonicalJson(data);
  const sha = evalSha256(canonical);
  return registerEvalTask({ root, id: spec, version: sha, data, source, count: documentCount(data) });
}

export async function listEvalCorporaRefs(root) {
  const registry = await readEvalRegistry(root);
  return registry.corpora.map((entry) => ({ id: entry.id, version: entry.version, sha256: entry.sha256 }));
}

/** Read the latest registered matrix artifact for a name (or one explicit artifact id). */
export async function loadLatestEvalMatrix(root, { name = null, artifactId = null } = {}) {
  const registry = await readEvalRegistry(root);
  let entries = registry.artifacts.filter((entry) => entry.kind === 'matrix');
  if (artifactId !== null && artifactId !== undefined && artifactId !== '') entries = entries.filter((entry) => entry.id === artifactId);
  else if (name !== null && name !== undefined) entries = entries.filter((entry) => entry.name === name);
  entries.sort((left, right) => String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? '')) || String(right.id ?? '').localeCompare(String(left.id ?? '')));
  for (const entry of entries) {
    try {
      const object = await getEvalObject(root, entry.sha256);
      const data = object.data;
      if (isObject(data) && data.schema === EVAL_V2_SCHEMA && data.kind === 'matrix') return { entry, document: data };
    } catch (error) {
      if (artifactId) throw error;
    }
  }
  if (artifactId) throw new EvalV2Error(`eval matrix artifact not found: ${artifactId}`, 'EVAL_ARTIFACT_NOT_FOUND', 404);
  return null;
}

/** Run matrix + baseline regression with caller-provided event sink (local jobs and workers). */
export async function runEvalV2MatrixExecution({
  root,
  payload = {},
  baselineRecord = null,
  runner = undefined,
  env = process.env,
  signal = null,
  jobId = null,
  emit = () => {},
} = {}) {
  if (!root) throw new EvalV2Error('eval-v2 run requires --root DIR or WINGS_ROOT', 'EVAL_REGISTRY_ROOT_REQUIRED', 400);
  const dataRoot = path.resolve(String(root));
  const input = isObject(payload) ? payload : {};
  const configPath = input.configPath;
  const outDir = input.outDir;
  if (!configPath) throw new EvalV2Error('matrix config path is required', 'EVAL_INPUT_INVALID', 400);
  if (!outDir) throw new EvalV2Error('matrix output directory is required', 'EVAL_INPUT_INVALID', 400);
  const { runMatrix } = await import('../eval/matrix.mjs');
  const effectiveRunner = runner !== undefined && runner !== null
    ? runner
    : (typeof input.runner === 'string' && input.runner ? input.runner : undefined);
  emit('eval.matrix.started', { configPath, outDir: String(outDir), ...(jobId ? { jobId } : {}), ...(input.resumeArtifactId ? { resumeArtifactId: input.resumeArtifactId } : {}) });
  try {
    const result = await runMatrix({
      configPath,
      outDir,
      cwd: input.cwd,
      env,
      ...(effectiveRunner ? { runner: effectiveRunner } : {}),
      resume: input.resume ?? true,
      force: input.force ?? false,
      concurrency: input.concurrency ?? null,
      inProcess: input.inProcess ?? null,
      dataRoot,
      registryRoot: dataRoot,
      evalV2: true,
      resumeArtifactId: input.resumeArtifactId ?? null,
      signal,
    });
    const record = baselineRecord ?? (input.baseline ? await getRegisteredBaseline(dataRoot, input.baseline) : null);
    if (record) {
      const regression = {
        ...compareEvalMatrixToBaseline(result.summaryV2, record.document.source, { tolerance: input.tolerance ?? 0 }),
        baseline: { name: record.entry.name, version: record.entry.version, sha256: record.entry.sha256 },
        current: { artifact: result.artifact?.id ?? null, kind: result.artifact?.kind ?? null, sha256: evalSha256(evalCanonicalJson(result.summaryV2)) },
      };
      const regressionPath = path.join(path.dirname(result.summaryPath), 'regression.v2.json');
      await fs.writeFile(regressionPath, `${JSON.stringify(regression, null, 2)}\n`, 'utf8');
      const regressionArtifact = await registerEvalArtifact({
        root: dataRoot,
        kind: 'regression',
        name: result.summaryV2?.name ?? null,
        data: regression,
        metadata: {
          baseline: `${record.entry.name}@${record.entry.version}`,
          matrixArtifact: result.artifact?.id ?? null,
          gateOk: regression.ok,
        },
      });
      result.regression = regression;
      result.regressionPath = regressionPath;
      result.regressionArtifact = regressionArtifact;
      result.gateOk = regression.ok;
    }
    emit('eval.matrix.completed', {
      ok: result.ok,
      gateOk: result.gateOk ?? null,
      artifactId: result.artifact?.id ?? null,
      reportArtifactId: result.reportArtifact?.id ?? null,
      ...(jobId ? { jobId } : {}),
    });
    return result;
  } catch (error) {
    emit('eval.matrix.failed', { error: String(error?.message ?? error), ...(jobId ? { jobId } : {}) });
    throw error;
  }
}

/** Compact durable result reference for worker-dispatched eval jobs. */
export function evalV2MatrixOutput(result = {}) {
  const artifactRef = (entry) => (entry ? { id: entry.id ?? null, kind: entry.kind ?? null, name: entry.name ?? null, version: entry.version ?? null, sha256: entry.sha256 ?? null } : null);
  return {
    ok: result.ok ?? null,
    gateOk: result.gateOk ?? null,
    summaryPath: result.summaryPath ?? null,
    summaryV2Path: result.summaryV2Path ?? null,
    reportV2Path: result.reportV2Path ?? null,
    artifact: artifactRef(result.artifact),
    reportArtifact: artifactRef(result.reportArtifact),
    regressionPath: result.regressionPath ?? null,
    regressionArtifact: artifactRef(result.regressionArtifact),
  };
}

/** Run a v2 matrix as a durable job with durable eval events and Store artifacts. */
export async function runEvalV2Matrix({
  root,
  configPath,
  outDir,
  cwd = undefined,
  env = process.env,
  runner = undefined,
  resume = true,
  force = false,
  concurrency = null,
  inProcess = null,
  baseline = null,
  tolerance = 0,
  resumeArtifactId = null,
  dispatch = 'local',
  waitMs = null,
} = {}) {
  if (!root) throw new EvalV2Error('eval-v2 run requires --root DIR or WINGS_ROOT', 'EVAL_REGISTRY_ROOT_REQUIRED', 400);
  if (!configPath) throw new EvalV2Error('matrix config path is required', 'EVAL_INPUT_INVALID', 400);
  if (!outDir) throw new EvalV2Error('matrix output directory is required', 'EVAL_INPUT_INVALID', 400);
  const dataRoot = path.resolve(String(root));
  const baselineRecord = baseline ? await getRegisteredBaseline(dataRoot, baseline) : null;
  const [{ createJobManager }, { createEventBus, publishEvent }] = await Promise.all([
    import('./jobs.js'),
    import('./events.js'),
  ]);
  const bus = createEventBus({ root: dataRoot, instance: 'eval-v2' });
  const manager = createJobManager({ root: dataRoot, instance: 'eval-v2', concurrency: 1 });
  const emit = (type, data) => { try { publishEvent(bus, type, data); } catch { /* eval events are best effort */ } };
  const payload = {
    configPath,
    outDir: String(outDir),
    cwd,
    ...(typeof runner === 'string' ? { runner } : {}),
    resume,
    force,
    concurrency,
    inProcess,
    baseline,
    tolerance,
    resumeArtifactId,
  };
  try {
    if (dispatch === 'worker') {
      const job = await manager.submitJob({
        goal: `eval-v2 matrix ${configPath}`,
        source: 'eval-v2',
        scope: { instance: 'eval-v2' },
        dispatch: 'worker',
        kind: 'eval-v2',
        payload,
      });
      const deadline = Number.isFinite(Number(waitMs)) && Number(waitMs) > 0 ? Date.now() + Number(waitMs) : null;
      for (;;) {
        const current = await manager.getJob(job.id);
        if (current.status === 'done') return { jobId: job.id, dispatched: true, ...(current.output ?? {}) };
        if (current.status === 'error' || current.status === 'stopped') {
          throw new EvalV2Error(`eval-v2 matrix job ${job.id} ${current.status}: ${current.error ?? 'no result'}`, 'EVAL_JOB_FAILED', 500);
        }
        if (deadline && Date.now() > deadline) {
          throw new EvalV2Error(`eval-v2 matrix job ${job.id} timed out waiting for a worker`, 'EVAL_JOB_TIMEOUT', 504);
        }
        await sleep(20);
      }
    }
    let result = null;
    const job = await manager.submitJob({
      goal: `eval-v2 matrix ${configPath}`,
      source: 'eval-v2',
      scope: { instance: 'eval-v2' },
      runner: async ({ job: currentJob, signal }) => {
        result = await runEvalV2MatrixExecution({ root: dataRoot, payload, baselineRecord, runner, env, signal, jobId: currentJob.id, emit });
        return { result: { stopped: null, calls: { target: 0 } }, output: evalV2MatrixOutput(result) };
      },
    });
    const jobId = job.id;
    for (;;) {
      const current = await manager.getJob(jobId);
      if (current.status === 'done') break;
      if (current.status === 'error' || current.status === 'stopped') {
        throw new EvalV2Error(`eval-v2 matrix job ${jobId} ${current.status}: ${current.error ?? 'no result'}`, 'EVAL_JOB_FAILED', 500);
      }
      await sleep(20);
    }
    if (!result) throw new EvalV2Error(`eval-v2 matrix job ${jobId} finished without a result`, 'EVAL_JOB_FAILED', 500);
    return { ...result, jobId };
  } finally {
    try { manager.dispose(); } catch { /* best effort */ }
    try { bus.dispose(); } catch { /* best effort */ }
  }
}
