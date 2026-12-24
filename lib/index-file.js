import fs from 'node:fs/promises';
import path from 'node:path';

export const INDEX_VERSION = 1;

const EMPTY = () => ({ version: INDEX_VERSION, entries: {} });
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const locks = new Map();

/** Write text via a sibling temporary file and atomic rename. */
export async function writeTextAtomic(file, text, { mode = 0o600 } = {}) {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await fs.writeFile(tmp, text, { encoding: 'utf8', mode });
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/** Serialize read-modify-write cycles per index file within this process. */
async function serialize(file, task) {
  const previous = locks.get(file) ?? Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  const tail = previous.catch(() => {}).then(() => current);
  locks.set(file, tail);
  await previous.catch(() => {});
  try {
    return await task();
  } finally {
    release();
    if (locks.get(file) === tail) locks.delete(file);
  }
}

export async function readIndex(file) {
  try {
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!isObject(raw)) return EMPTY();
    return {
      version: Number(raw.version) || INDEX_VERSION,
      entries: isObject(raw.entries) ? { ...raw.entries } : {},
    };
  } catch {
    return EMPTY();
  }
}

export async function writeIndex(file, entries) {
  const payload = { version: INDEX_VERSION, updatedAt: new Date().toISOString(), entries };
  await writeTextAtomic(file, `${JSON.stringify(payload, null, 2)}\n`);
}

export async function updateIndex(file, id, entry) {
  return serialize(file, async () => {
    const index = await readIndex(file);
    if (entry === null || entry === undefined) delete index.entries[id];
    else index.entries[id] = entry;
    await writeIndex(file, index.entries);
  });
}

export async function mergeIndex(file, patch) {
  if (!patch || !Object.keys(patch).length) return;
  return serialize(file, async () => {
    const index = await readIndex(file);
    let changed = false;
    for (const [id, entry] of Object.entries(patch)) {
      if (entry === null || entry === undefined) {
        if (Object.hasOwn(index.entries, id)) {
          delete index.entries[id];
          changed = true;
        }
      } else {
        index.entries[id] = entry;
        changed = true;
      }
    }
    if (changed) await writeIndex(file, index.entries);
  });
}
