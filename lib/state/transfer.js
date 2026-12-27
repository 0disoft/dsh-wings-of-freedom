/** Logical export/import between the file and optional SQLite state backends. */
import fs from 'node:fs';
import path from 'node:path';
import {
  ensureStateManifestSync,
  listStateFilesSync,
  readStateBufferSync,
  removeStatePathSync,
  setStateBackend,
  stateBackendInfo,
  stateRelPath,
  stateRoot,
  withStateLockSync,
  writeStateBufferSync,
} from './core.js';

export const STATE_EXPORT_SCHEMA = 'wings-state-export/v1';
export const STATE_EXPORT_VERSION = 1;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Export every logical state entry as base64 so both backends can import it. */
export function exportState(root, { now = Date.now() } = {}) {
  const info = stateBackendInfo(root);
  const files = {};
  for (const rel of listStateFilesSync(root)) {
    const data = readStateBufferSync(root, rel);
    if (data === null) continue;
    files[stateRelPath(rel)] = data.toString('base64');
  }
  return {
    schema: STATE_EXPORT_SCHEMA,
    version: STATE_EXPORT_VERSION,
    backend: info.backend,
    exportedAt: new Date(now).toISOString(),
    files,
  };
}

function validateArchive(archive) {
  if (!isObject(archive) || archive.schema !== STATE_EXPORT_SCHEMA) {
    throw Object.assign(new Error(`state archive schema must be ${STATE_EXPORT_SCHEMA}`), { code: 'STATE_ARCHIVE_INVALID' });
  }
  if (Number(archive.version) !== STATE_EXPORT_VERSION) {
    throw Object.assign(new Error(`state archive version must be ${STATE_EXPORT_VERSION}`), { code: 'STATE_ARCHIVE_INVALID' });
  }
  if (!isObject(archive.files)) throw Object.assign(new Error('state archive files must be an object'), { code: 'STATE_ARCHIVE_INVALID' });
  const files = {};
  for (const [rel, encoded] of Object.entries(archive.files)) {
    if (typeof encoded !== 'string') throw Object.assign(new Error(`state archive entry must be base64 text: ${rel}`), { code: 'STATE_ARCHIVE_INVALID' });
    files[stateRelPath(rel)] = Buffer.from(encoded, 'base64');
  }
  return files;
}

function rewriteForRoot(rel, data, root) {
  if (rel === 'manifest.json') {
    try {
      const parsed = JSON.parse(data.toString('utf8'));
      if (isObject(parsed)) return Buffer.from(`${JSON.stringify({ ...parsed, root: stateRoot(root) }, null, 2)}\n`, 'utf8');
    } catch { /* keep non-JSON manifest bytes for verification to report */ }
  }
  if (rel.startsWith('instances/') && rel.endsWith('.json')) {
    try {
      const parsed = JSON.parse(data.toString('utf8'));
      if (isObject(parsed)) {
        const now = new Date().toISOString();
        return Buffer.from(`${JSON.stringify({ ...parsed, root: path.resolve(root), active: false, stoppedAt: parsed.stoppedAt ?? now, updatedAt: now }, null, 2)}\n`, 'utf8');
      }
    } catch { /* keep bytes */ }
  }
  return data;
}

function removeOldPhysicalFiles(root) {
  const base = stateRoot(root);
  const walk = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name === 'locks' || entry.name === 'sqlite' || entry.name === 'backend.json') continue;
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(target); continue; }
      if (entry.isFile()) fs.rmSync(target, { force: true });
    }
  };
  walk(base);
}

/** Import a logical archive, switching backends when requested (or when the archive backend differs). */
export function importState(root, archive, { backend = null, replace = false } = {}) {
  const files = validateArchive(archive);
  const target = backend === null || backend === undefined || backend === '' ? stateBackendInfo(root).backend : String(backend).trim().toLowerCase();
  if (!['file', 'sqlite'].includes(target)) throw Object.assign(new Error('state backend must be file or sqlite'), { code: 'STATE_BACKEND_INVALID' });
  return withStateLockSync(root, 'state-import', () => {
    const before = stateBackendInfo(root).backend;
    const switching = before !== target;
    const clearTarget = switching || replace === true;
    if (switching) setStateBackend(root, target);
    if (clearTarget) {
      for (const rel of listStateFilesSync(root)) removeStatePathSync(root, rel);
    }
    for (const [rel, data] of Object.entries(files)) {
      writeStateBufferSync(root, rel, rewriteForRoot(rel, data, root));
    }
    if (target === 'sqlite') {
      if (switching) removeOldPhysicalFiles(root);
    } else {
      fs.rmSync(path.join(stateRoot(root), 'sqlite'), { recursive: true, force: true });
    }
    ensureStateManifestSync(root);
    const info = stateBackendInfo(root);
    return { ...info, imported: Object.keys(files).length, switched: switching, replaced: clearTarget };
  });
}
