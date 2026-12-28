/** Filesystem helpers shared by retention pruning and legacy data upgrades. */
import { promises as fs } from 'node:fs';
import path from 'node:path';

export async function directoryBytes(target) {
  let stat;
  try { stat = await fs.stat(target); } catch { return 0; }
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  let entries = [];
  try { entries = await fs.readdir(target, { withFileTypes: true }); } catch { return total; }
  for (const entry of entries) total += await directoryBytes(path.join(target, entry.name));
  return total;
}

export async function readJsonForUpgrade(file, problems, label) {
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    problems.push(`${label}: ${error?.message ?? error}`);
    return null;
  }
}
