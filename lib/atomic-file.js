import fs from 'node:fs/promises';
import path from 'node:path';

/** Write text or bytes via a sibling temporary file and atomic rename. */
export async function writeAtomicFile(file, data, { mode = 0o600, dirMode } = {}) {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true, ...(dirMode ? { mode: dirMode } : {}) });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await fs.writeFile(tmp, data, { mode, ...(typeof data === 'string' ? { encoding: 'utf8' } : {}) });
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}
