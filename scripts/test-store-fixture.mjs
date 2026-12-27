/** Test-only helpers for seeding and inspecting Store v2 generation data. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { transactStore, withStoreRead, storeCurrentDir, migrateStoreV2 } from '../lib/store-v2.js';

async function writeEntries(base, files) {
  for (const [rel, data] of Object.entries(files)) {
    const file = path.join(base, ...rel.split('/'));
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, data);
  }
}

export async function seedStore(root, files, options = {}) {
  return transactStore(root, async (base) => writeEntries(base, files), { reason: options.reason ?? 'test-fixture' });
}

export async function seedLegacyAndMigrate(root, files, options = {}) {
  await writeEntries(root, files);
  return migrateStoreV2({ root, ...options });
}

export async function writeStoreFile(root, rel, data = '') {
  return seedStore(root, { [rel]: data });
}

export async function readStoreFile(root, rel, encoding = 'utf8') {
  return withStoreRead(root, (base) => fs.readFile(path.join(base, ...rel.split('/')), encoding));
}

export async function storeFileExists(root, rel) {
  return withStoreRead(root, async (base) => {
    try { await fs.stat(path.join(base, ...rel.split('/'))); return true; } catch { return false; }
  });
}

export async function listStoreDir(root, rel) {
  return withStoreRead(root, async (base) => {
    try { return await fs.readdir(path.join(base, ...rel.split('/'))); } catch (error) { if (error?.code === 'ENOENT') return []; throw error; }
  });
}

export async function storeMtime(root, rel) {
  return withStoreRead(root, async (base) => (await fs.stat(path.join(base, ...rel.split('/')))).mtime);
}

export async function utimesStore(root, rel, atime, mtime) {
  return withStoreRead(root, (base) => fs.utimes(path.join(base, ...rel.split('/')), atime, mtime));
}

export function storeDataPath(root, rel = '') {
  return path.join(storeCurrentDir(root), ...String(rel).split('/').filter(Boolean));
}

export async function removeStorePath(root, rel) {
  return transactStore(root, (base) => fs.rm(path.join(base, ...rel.split('/')), { recursive: true, force: true }), { reason: 'test-remove' });
}

export async function mkdirStorePath(root, rel) {
  return transactStore(root, (base) => fs.mkdir(path.join(base, ...rel.split('/')), { recursive: true, mode: 0o700 }), { reason: 'test-mkdir' });
}
