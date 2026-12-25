/**
 * Shared retention selection for run directories and profile files.
 * Callers provide stamped entries `{ name, mtimeMs, bytes }`; both data roots
 * must expire by the same keep/age/size rules.
 */
export function retentionOptions({ keep = 100, maxAgeDays = 0, maxBytes = 0 } = {}) {
  return {
    keep: Number.isFinite(Number(keep)) ? Math.max(0, Math.trunc(Number(keep))) : 100,
    maxAgeDays: Number.isFinite(Number(maxAgeDays)) ? Math.max(0, Number(maxAgeDays)) : 0,
    maxBytes: Number.isFinite(Number(maxBytes)) ? Math.max(0, Math.trunc(Number(maxBytes))) : 0,
  };
}

export function selectRetention(entries, { keep, maxAgeDays, maxBytes }) {
  const ordered = entries.filter(Boolean).sort((a, b) => a.mtimeMs - b.mtimeMs);
  const cutoff = maxAgeDays > 0 ? Date.now() - maxAgeDays * 24 * 60 * 60 * 1000 : null;
  const drop = new Set();
  let remainingBytes = ordered.reduce((sum, entry) => sum + entry.bytes, 0);
  for (let i = 0; i < ordered.length; i += 1) {
    const entry = ordered[i];
    const beyondKeep = i < ordered.length - keep;
    const tooOld = cutoff !== null && entry.mtimeMs < cutoff;
    if (!beyondKeep && !tooOld) continue;
    drop.add(entry.name);
    remainingBytes -= entry.bytes;
  }
  if (maxBytes > 0 && remainingBytes > maxBytes) {
    for (let i = 0; i < ordered.length - 1 && remainingBytes > maxBytes; i += 1) {
      const entry = ordered[i];
      if (drop.has(entry.name)) continue;
      drop.add(entry.name);
      remainingBytes -= entry.bytes;
    }
  }
  return { ordered, drop };
}
