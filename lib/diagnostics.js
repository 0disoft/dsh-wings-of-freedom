import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';

/** Read and parse JSON, returning null when the file is missing or malformed. */
export async function readJsonFile(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Read up to the last maxBytes of a file as UTF-8 text. */
export async function readTailText(file, maxBytes = 96 * 1024) {
  let handle;
  try {
    handle = await fs.open(file, 'r');
    const stat = await handle.stat();
    const start = Math.max(0, stat.size - maxBytes);
    const length = stat.size - start;
    const buffer = Buffer.alloc(Number(length));
    await handle.read(buffer, 0, length, start);
    return buffer.toString('utf8');
  } catch {
    return '';
  } finally {
    try { await handle?.close(); } catch { /* noop */ }
  }
}

/** Parse non-empty JSONL lines, skipping malformed rows. */
export function parseJsonLines(text) {
  return text.split('\n').filter((line) => line.trim()).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
}

/** Inspect a data root without creating or modifying it. */
export async function inspectRoot(root) {
  let stat = null;
  try {
    stat = await fs.stat(root);
  } catch (error) {
    if (error?.code !== 'ENOENT') return { status: 'stat-error', error };
  }
  if (stat && !stat.isDirectory()) return { status: 'not-directory' };
  if (!stat) {
    let dir = path.dirname(root);
    for (;;) {
      try {
        const parent = await fs.stat(dir);
        if (!parent.isDirectory()) return { status: 'ancestor-not-directory', dir };
        await fs.access(dir, fsConstants.W_OK);
        return { status: 'missing-parent-writable', dir };
      } catch (error) {
        if (error?.code === 'ENOENT') {
          const next = path.dirname(dir);
          if (next === dir) break;
          dir = next;
          continue;
        }
        return { status: 'missing-parent-unwritable', dir, error };
      }
    }
    return { status: 'missing-no-writable-ancestor' };
  }
  try {
    await fs.access(root, fsConstants.W_OK);
    return { status: 'writable' };
  } catch (error) {
    return { status: 'unwritable', error };
  }
}
