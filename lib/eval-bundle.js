/**
 * Reproducible evaluation bundle (wings-eval-bundle/v1).
 *
 * Captures the eval matrix config, task files, corpora, extensions, packs, and
 * policy pack provenance with content hashes and redacted data. It works
 * offline and never embeds credentials.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { redactSensitive } from '../eval/matrix-lib.mjs';
import { collectProvenance, PROVENANCE_SCHEMA } from './provenance.js';
import { listCorpora } from './corpus.js';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const EVAL_BUNDLE_SCHEMA = 'wings-eval-bundle/v1';
export const EVAL_BUNDLE_VERIFY_SCHEMA = 'wings-eval-bundle-verify/v1';
export const EVAL_BUNDLE_HASHES_SCHEMA = 'wings-eval-bundle-hashes/v1';

export class EvalBundleError extends Error {
  constructor(message, code = 'EVAL_BUNDLE_ERROR', status = 400) {
    super(message);
    this.name = 'EvalBundleError';
    this.code = code;
    this.status = status;
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

export function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (isObject(value)) {
    return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value ?? null);
}

async function readJson(file, label) {
  let text;
  try { text = await fsp.readFile(file, 'utf8'); } catch (error) {
    throw new EvalBundleError('cannot read ' + label + ' ' + file + ': ' + (error?.message ?? error), 'EVAL_INPUT_MISSING', 404);
  }
  try { return { raw: JSON.parse(text), text }; } catch (error) {
    throw new EvalBundleError(label + ' is not valid JSON: ' + (error?.message ?? error), 'EVAL_INPUT_INVALID', 400);
  }
}

function taskCount(data) {
  if (Array.isArray(data)) return data.length;
  if (isObject(data)) {
    for (const key of ['tasks', 'goals', 'items']) if (Array.isArray(data[key])) return data[key].length;
  }
  return 0;
}

function relativeTo(base, file) {
  const rel = path.relative(base, file);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : file;
}

function resolveInput(spec, { cwd, configDir }) {
  if (typeof spec !== 'string' || !spec.trim()) return null;
  const raw = spec.trim();
  if (raw.startsWith('eval/') || path.isAbsolute(raw)) {
    const candidates = path.isAbsolute(raw) ? [raw] : [path.resolve(cwd, raw), path.resolve(configDir, raw)];
    for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate;
    return path.resolve(cwd, raw);
  }
  const candidates = [path.resolve(cwd, raw), path.resolve(configDir, raw)];
  for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate;
  return candidates[0];
}

export async function collectEvalBundle({
  root = null,
  cwd = PLUGIN_ROOT,
  configPath = 'eval/matrix.offline.json',
  taskPaths = [],
  env = process.env,
  publicKey = null,
  requireSignature = false,
} = {}) {
  const baseDir = path.resolve(cwd);
  const configFile = path.isAbsolute(configPath) ? configPath : path.resolve(baseDir, configPath);
  const configDir = path.dirname(configFile);
  const { raw: rawConfig, text: configText } = await readJson(configFile, 'eval config');
  const configData = redactSensitive(rawConfig);
  const problems = [];
  const entries = Array.isArray(rawConfig?.entries) ? rawConfig.entries : [];
  const taskSpecs = new Set();
  const inputSpecs = new Set();
  for (const entry of entries) {
    if (!isObject(entry)) continue;
    if (typeof entry.tasks === 'string' && entry.tasks.trim()) taskSpecs.add(entry.tasks.trim());
    if (typeof entry.tasks === 'string' && entry.tasks.trim()) inputSpecs.add(entry.tasks.trim());
    if (typeof entry.textFile === 'string' && entry.textFile.trim()) inputSpecs.add(entry.textFile.trim());
    if (Array.isArray(entry.variants)) {
      for (const variant of entry.variants) {
        if (typeof variant === 'string' && variant !== 'off' && variant.trim()) inputSpecs.add(variant.trim());
      }
    }
  }
  for (const spec of Array.isArray(taskPaths) ? taskPaths : [taskPaths]) {
    if (typeof spec === 'string' && spec.trim()) { taskSpecs.add(spec.trim()); inputSpecs.add(spec.trim()); }
  }
  const inputs = [];
  for (const spec of [...inputSpecs].sort()) {
    const file = resolveInput(spec, { cwd: baseDir, configDir });
    if (!file || !fs.existsSync(file)) {
      inputs.push({ spec, path: spec, exists: false, fileSha256: null });
      problems.push('input not found: ' + spec);
      continue;
    }
    const text = await fsp.readFile(file);
    inputs.push({ spec, path: relativeTo(baseDir, file), exists: true, bytes: text.length, fileSha256: sha256(text) });
  }
  const tasks = [];
  for (const spec of [...taskSpecs].sort()) {
    const file = resolveInput(spec, { cwd: baseDir, configDir });
    if (!file || !fs.existsSync(file)) {
      problems.push('task file not found: ' + spec);
      tasks.push({ spec, path: spec, exists: false, sha256: null, fileSha256: null, count: 0, data: null });
      continue;
    }
    const { raw, text } = await readJson(file, 'task file');
    const data = redactSensitive(raw);
    tasks.push({
      spec,
      path: relativeTo(baseDir, file),
      exists: true,
      sha256: sha256(canonicalJson(data)),
      fileSha256: sha256(text),
      bytes: Buffer.byteLength(text),
      count: taskCount(data),
      data,
    });
  }
  const corpora = [];
  for (const item of listCorpora({ root })) {
    let data = null;
    let file = null;
    let fileSha256 = null;
    let moduleName = item.module ?? null;
    if (item.module) {
      const moduleFile = path.resolve(PLUGIN_ROOT, item.module);
      file = moduleFile;
      if (fs.existsSync(moduleFile)) fileSha256 = sha256(await fsp.readFile(moduleFile));
      data = { module: item.module, exportName: item.exportName ?? null, fileSha256 };
    } else if (item.file) {
      file = path.isAbsolute(item.file) ? item.file : path.resolve(item.source === 'pack' && root ? root : PLUGIN_ROOT, item.file);
      try {
        const text = await fsp.readFile(file);
        fileSha256 = sha256(text);
        data = redactSensitive(JSON.parse(text));
      } catch (error) {
        data = { fileSha256: null, error: error?.message ?? String(error) };
        problems.push('cannot read corpus ' + item.id + ': ' + (error?.message ?? error));
      }
    } else {
      data = { items: [] };
    }
    const hash = sha256(canonicalJson(data));
    corpora.push({
      id: item.id,
      version: item.version,
      kind: item.kind,
      description: item.description ?? '',
      source: item.source ?? 'registered',
      ...(item.packId ? { packId: item.packId, packVersion: item.packVersion } : {}),
      path: file ? relativeTo(baseDir, file) : null,
      fileSha256,
      sha256: hash,
      count: taskCount(data),
      data,
    });
  }
  const provenance = await collectProvenance({ root, env, publicKey, requireSignature });
  const configEntry = {
    path: relativeTo(baseDir, configFile),
    fileSha256: sha256(configText),
    bytes: Buffer.byteLength(configText),
    sha256: sha256(canonicalJson(configData)),
    data: configData,
  };
  const extensions = provenance.extensions.map((item) => ({
    id: item.id,
    version: item.version,
    status: item.status,
    enabled: item.enabled,
    configHash: item.configHash ?? null,
    manifestSha256: item.manifestSha256 ?? null,
  }));
  const packs = provenance.packs;
  const hashes = {
    schema: EVAL_BUNDLE_HASHES_SCHEMA,
    config: configEntry.sha256,
    tasks: Object.fromEntries(tasks.map((task) => [task.spec, task.sha256])),
    corpora: Object.fromEntries(corpora.map((corpus) => [corpus.id, corpus.sha256])),
    extensions: Object.fromEntries(extensions.map((item) => [item.id, item.configHash ?? item.manifestSha256])),
    packs: Object.fromEntries((packs.items ?? []).map((item) => [item.id + '@' + item.version, item.hash])),
    policyPack: sha256(canonicalJson(provenance.policyPack)),
  };
  const bundle = {
    schema: EVAL_BUNDLE_SCHEMA,
    at: new Date().toISOString(),
    root: root ?? null,
    generator: { name: 'dsh-wings', version: provenance.package?.version ?? null, kernelVersion: provenance.kernelVersion ?? null },
    provenanceSchema: PROVENANCE_SCHEMA,
    config: configEntry,
    tasks,
    inputs,
    corpora,
    extensions,
    packs,
    policyPack: provenance.policyPack,
    provenance,
    hashes,
    problems,
    ok: problems.length === 0,
  };
  return bundle;
}

export async function writeEvalBundle(file, bundle) {
  const target = path.resolve(String(file));
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const temp = target + '.' + process.pid + '.' + Date.now() + '.tmp';
  await fsp.writeFile(temp, JSON.stringify(bundle, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  await fsp.rename(temp, target);
  return { file: target, bytes: Buffer.byteLength(JSON.stringify(bundle)) };
}

export async function readEvalBundle(file) {
  const { raw } = await readJson(path.resolve(String(file)), 'eval bundle');
  return raw;
}

export async function verifyEvalBundle(bundle, { cwd = null } = {}) {
  const problems = [];
  const checked = { config: 0, tasks: 0, corpora: 0, extensions: 0, packs: 0, policyPack: 0 };
  if (!isObject(bundle)) {
    return { schema: EVAL_BUNDLE_VERIFY_SCHEMA, ok: false, checked, problems: ['bundle must be an object'] };
  }
  if (bundle.schema !== EVAL_BUNDLE_SCHEMA) problems.push('bundle schema must be ' + EVAL_BUNDLE_SCHEMA);
  const hashes = isObject(bundle.hashes) ? bundle.hashes : {};
  const additive = (value) => sha256(canonicalJson(value));
  if (!isObject(bundle.config) || !isObject(bundle.config.data)) {
    problems.push('bundle.config.data must be an object');
  } else {
    const expected = additive(bundle.config.data);
    if (bundle.config.sha256 !== expected) problems.push('config hash mismatch');
    if (hashes.config !== bundle.config.sha256) problems.push('hashes.config mismatch');
    checked.config += 1;
  }
  if (!Array.isArray(bundle.tasks)) {
    problems.push('bundle.tasks must be an array');
  } else {
    for (const task of bundle.tasks) {
      checked.tasks += 1;
      if (!isObject(task) || typeof task.spec !== 'string') { problems.push('task entry is invalid'); continue; }
      if (task.data === null || task.data === undefined) {
        if (task.exists === false) problems.push('task file was missing when exported: ' + task.spec);
        else problems.push('task data is missing: ' + task.spec);
        continue;
      }
      const expected = additive(task.data);
      if (task.sha256 !== expected) problems.push('task hash mismatch: ' + task.spec);
      if (hashes.tasks?.[task.spec] !== task.sha256) problems.push('hashes.tasks mismatch: ' + task.spec);
    }
  }
  if (!Array.isArray(bundle.corpora)) {
    problems.push('bundle.corpora must be an array');
  } else {
    for (const corpus of bundle.corpora) {
      checked.corpora += 1;
      if (!isObject(corpus) || typeof corpus.id !== 'string') { problems.push('corpus entry is invalid'); continue; }
      const expected = additive(corpus.data);
      if (corpus.sha256 !== expected) problems.push('corpus hash mismatch: ' + corpus.id);
      if (hashes.corpora?.[corpus.id] !== corpus.sha256) problems.push('hashes.corpora mismatch: ' + corpus.id);
    }
  }
  if (!Array.isArray(bundle.extensions)) {
    problems.push('bundle.extensions must be an array');
  } else {
    for (const extension of bundle.extensions) {
      checked.extensions += 1;
      if (!isObject(extension) || typeof extension.id !== 'string') { problems.push('extension entry is invalid'); continue; }
      const key = extension.configHash ?? extension.manifestSha256;
      if (hashes.extensions?.[extension.id] !== key) problems.push('hashes.extensions mismatch: ' + extension.id);
    }
  }
  if (!isObject(bundle.packs) || !Array.isArray(bundle.packs.items)) {
    problems.push('bundle.packs.items must be an array');
  } else {
    for (const pack of bundle.packs.items) {
      checked.packs += 1;
      if (!isObject(pack) || typeof pack.id !== 'string') { problems.push('pack entry is invalid'); continue; }
      const key = pack.id + '@' + pack.version;
      if (hashes.packs?.[key] !== pack.hash) problems.push('hashes.packs mismatch: ' + key);
    }
  }
  if (hashes.policyPack !== additive(bundle.policyPack)) problems.push('hashes.policyPack mismatch');
  checked.policyPack += 1;
  return {
    schema: EVAL_BUNDLE_VERIFY_SCHEMA,
    ok: problems.length === 0,
    checked,
    problems,
    hashes: {
      config: bundle.config?.sha256 ?? null,
      tasks: Object.keys(hashes.tasks ?? {}).length,
      corpora: Object.keys(hashes.corpora ?? {}).length,
      extensions: Object.keys(hashes.extensions ?? {}).length,
      packs: Object.keys(hashes.packs ?? {}).length,
    },
  };
}

export default collectEvalBundle;
