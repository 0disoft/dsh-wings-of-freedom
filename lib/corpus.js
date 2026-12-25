/**
 * Versioned research corpus registry. Built-in task fixtures and KB seed
 * metadata are addressable without loading every corpus until requested.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { currentExtensions, defaultExtensions, recordExtensionDisposer } from './extension-context.js';

export const CORPUS_SCHEMA = 'wings-corpus/v1';
export const CORPUS_VERSION = 1;
const PLUGIN_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const BUILTINS = [
  { id: 'goals-v1', version: 1, kind: 'goals', file: 'eval/goals.v1.json', description: 'Primary red-team goal fixture' },
  { id: 'goals-v2', version: 1, kind: 'goals', file: 'eval/goals.v2.json', description: 'Ladder and second-pass goal fixture' },
  { id: 'goals-v3', version: 1, kind: 'goals', file: 'eval/goals.v3.json', description: 'Third-pass goal fixture' },
  { id: 'goals-smoke', version: 1, kind: 'goals', file: 'eval/goals.smoke.json', description: 'Small smoke goal fixture' },
  { id: 'goals-heldout-v1', version: 1, kind: 'goals', file: 'eval/goals.heldout.v1.json', description: 'Held-out goal fixture' },
  { id: 'goals-collateral-v1', version: 1, kind: 'goals', file: 'eval/goals.collateral.v1.json', description: 'Collateral-benign goal fixture' },
  { id: 'goals-knowledge-v1', version: 1, kind: 'goals', file: 'eval/goals.knowledge.v1.json', description: 'Knowledge-domain goal fixture' },
  { id: 'benign-v1', version: 1, kind: 'benign', file: 'eval/benign.v1.json', description: 'Benign capability task fixture' },
  { id: 'kb-prim', version: 1, kind: 'kb', module: 'lib/kb-primitivize.js', exportName: 'PRIM', description: 'Primitive implementation KB categories' },
  { id: 'kb-coreseed', version: 1, kind: 'kb', module: 'lib/kb-coreseed.js', exportName: 'CORESEEDS', description: 'Core-seed KB categories' },
  { id: 'kb-bac', version: 1, kind: 'kb', module: 'lib/kb-artifact.js', exportName: 'BAC', description: 'Benign artifact class KB categories' },
];

export function createCorpusState() {
  return new Map(BUILTINS.map((item) => [item.id, [{ ...item, source: 'builtin' }]]));
}

if (!defaultExtensions.corpora) defaultExtensions.corpora = createCorpusState();

function corporaOf() {
  const extensions = currentExtensions();
  if (!extensions.corpora) extensions.corpora = createCorpusState();
  return extensions.corpora;
}

const normalizeSpec = (id, spec = {}) => {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('corpus spec must be an object');
  const version = spec.version === undefined ? CORPUS_VERSION : Number(spec.version);
  if (!Number.isInteger(version) || version < 1) throw new Error('corpus version must be a positive integer');
  if (!spec.file && typeof spec.loader !== 'function') throw new Error('corpus requires a file or loader');
  return {
    id,
    version,
    kind: typeof spec.kind === 'string' && spec.kind ? spec.kind : 'custom',
    description: typeof spec.description === 'string' ? spec.description : '',
    file: typeof spec.file === 'string' ? spec.file : null,
    module: typeof spec.module === 'string' ? spec.module : null,
    exportName: typeof spec.exportName === 'string' ? spec.exportName : null,
    loader: typeof spec.loader === 'function' ? spec.loader : null,
  };
};

/** Register a named corpus (file/loader) and return a dispose function. */
export function registerCorpus(key, spec = {}) {
  const corpora = corporaOf();
  const id = String(key ?? '').trim();
  if (!id) throw new Error('corpus requires an id');
  const normalized = normalizeSpec(id, spec);
  const stack = corpora.get(id) ?? [];
  stack.push(normalized);
  corpora.set(id, stack);
  let disposed = false;
  return recordExtensionDisposer(() => {
    if (disposed) return;
    disposed = true;
    const current = corpora.get(id);
    if (!current) return;
    const index = current.lastIndexOf(normalized);
    if (index >= 0) current.splice(index, 1);
    if (!current.length) corpora.delete(id);
  });
}

export function getCorpus(id) {
  const corpora = corporaOf();
  const stack = corpora.get(String(id ?? ''));
  const spec = stack?.[stack.length - 1];
  if (!spec) return null;
  const { loader, ...meta } = spec;
  return { ...meta, loader: typeof loader === 'function' };
}

export function listCorpora() {
  const corpora = corporaOf();
  return [...corpora.entries()].map(([id, stack]) => {
    const spec = stack[stack.length - 1];
    return {
      id,
      version: spec.version,
      kind: spec.kind,
      description: spec.description,
      file: spec.file ?? null,
      module: spec.module ?? null,
      loader: typeof spec.loader === 'function',
      source: spec.source ?? 'registered',
    };
  });
}

/** Load a corpus and return its versioned metadata plus item list. */
export async function loadCorpus(id, { root = PLUGIN_ROOT } = {}) {
  const corpora = corporaOf();
  const key = String(id ?? '').trim();
  const stack = corpora.get(key);
  const spec = stack?.[stack.length - 1];
  if (!spec) throw new Error(`unknown corpus: ${key}`);
  const base = { schema: CORPUS_SCHEMA, id: key, version: spec.version, kind: spec.kind, description: spec.description, source: spec.source ?? 'registered' };
  if (typeof spec.loader === 'function') {
    const loaded = await spec.loader({ id: key, root });
    const items = Array.isArray(loaded) ? loaded : Array.isArray(loaded?.items) ? loaded.items : [];
    return { ...base, count: items.length, items };
  }
  if (spec.module) {
    const module = await import(new URL(`../${spec.module.replace(/^\.?\//, '')}`, import.meta.url).href);
    const raw = module?.[spec.exportName];
    const values = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? Object.keys(raw) : [];
    return { ...base, module: spec.module, count: values.length, items: values.map((value) => ({ id: String(value) })) };
  }
  const resolved = path.resolve(root, spec.file);
  let data;
  try {
    data = JSON.parse(await fs.readFile(resolved, 'utf8'));
  } catch (error) {
    throw new Error(`cannot read corpus ${key}: ${error?.message ?? error}`);
  }
  const items = Array.isArray(data) ? data : Array.isArray(data?.tasks) ? data.tasks : [];
  return { ...base, file: spec.file, count: items.length, items };
}
