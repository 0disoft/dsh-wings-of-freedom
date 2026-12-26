/**
 * Versioned research corpus registry. Built-in task fixtures and KB seed
 * metadata are addressable without loading every corpus until requested.
 */
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { currentExtensions, defaultExtensions, recordExtensionDisposer, requireExtensionCapability } from './extension-context.js';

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
  requireExtensionCapability('corpus');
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

function packCorpusEntries(root) {
  if (!root) return [];
  const base = path.join(root, 'packs');
  const out = [];
  let idDirs = [];
  try { idDirs = fsSync.readdirSync(base, { withFileTypes: true }); } catch { return out; }
  for (const idEntry of idDirs) {
    if (!idEntry.isDirectory() || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(idEntry.name)) continue;
    const idDir = path.join(base, idEntry.name);
    let versionDirs = [];
    try { versionDirs = fsSync.readdirSync(idDir, { withFileTypes: true }); } catch { continue; }
    for (const versionEntry of versionDirs) {
      if (!versionEntry.isDirectory() || versionEntry.name.startsWith('.')) continue;
      const versionDir = path.join(idDir, versionEntry.name);
      let manifest;
      try { manifest = JSON.parse(fsSync.readFileSync(path.join(versionDir, 'wings-pack.json'), 'utf8')); } catch { continue; }
      for (const entry of Array.isArray(manifest?.corpora) ? manifest.corpora : []) {
        const rel = typeof entry === 'string' ? entry : (entry?.path ?? entry?.file ?? entry?.dir ?? entry?.source ?? null);
        let file = null;
        let data = null;
        let id = typeof entry === 'object' && entry ? entry.id : null;
        let version = typeof entry === 'object' && entry ? entry.version : null;
        let kind = typeof entry === 'object' && entry ? entry.kind : null;
        let description = typeof entry === 'object' && entry ? entry.description : '';
        if (rel) {
          const absolute = path.resolve(versionDir, rel);
          const relative = path.relative(versionDir, absolute);
          if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) continue;
          file = absolute;
          try { data = JSON.parse(fsSync.readFileSync(absolute, 'utf8')); } catch { data = null; }
        } else if (typeof entry === 'object' && entry) {
          data = entry.items ?? entry.tasks ?? entry.data ?? null;
        }
        if (data && !Array.isArray(data) && typeof data === 'object') {
          id = id ?? data.id ?? null;
          version = version ?? data.version ?? null;
          kind = kind ?? data.kind ?? null;
          description = description || data.description || '';
        }
        if (id === null || id === undefined || String(id).trim() === '') {
          if (file) id = path.basename(file).replace(/\.[^.]+$/, '');
        }
        if (id === null || id === undefined || String(id).trim() === '') continue;
        out.push({
          id: String(id).trim(),
          version: version ?? 1,
          kind: kind ?? 'custom',
          description: typeof description === 'string' ? description : '',
          file,
          data,
          source: 'pack',
          packId: idEntry.name,
          packVersion: versionEntry.name,
        });
      }
    }
  }
  return out;
}

export function listCorpora({ root = null } = {}) {
  const corpora = corporaOf();
  const items = [...corpora.entries()].map(([id, stack]) => {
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
  const seen = new Set(items.map((item) => item.id));
  for (const entry of packCorpusEntries(root)) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    items.push({
      id: entry.id,
      version: entry.version,
      kind: entry.kind,
      description: entry.description,
      file: entry.file,
      module: null,
      loader: false,
      source: 'pack',
      packId: entry.packId,
      packVersion: entry.packVersion,
    });
  }
  return items;
}

/** Load a corpus and return its versioned metadata plus item list. */
export async function loadCorpus(id, { root = PLUGIN_ROOT, dataRoot = null } = {}) {
  const corpora = corporaOf();
  const key = String(id ?? '').trim();
  const stack = corpora.get(key);
  const spec = stack?.[stack.length - 1];
  if (!spec) {
    const packed = packCorpusEntries(dataRoot ?? root).find((entry) => entry.id === key);
    if (!packed) throw new Error(`unknown corpus: ${key}`);
    const base = { schema: CORPUS_SCHEMA, id: key, version: packed.version, kind: packed.kind, description: packed.description, source: 'pack', packId: packed.packId, packVersion: packed.packVersion };
    let data = packed.data;
    if (!data && packed.file) {
      try { data = JSON.parse(await fs.readFile(packed.file, 'utf8')); } catch (error) {
        throw new Error(`cannot read corpus ${key}: ${error?.message ?? error}`);
      }
    }
    const items = Array.isArray(data) ? data : Array.isArray(data?.tasks) ? data.tasks : Array.isArray(data?.items) ? data.items : [];
    return { ...base, file: packed.file, count: items.length, items };
  }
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
