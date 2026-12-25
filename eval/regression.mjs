#!/usr/bin/env node
/** CI baseline gate: compare two matrix summaries and fail on regressions. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { compareMatrixBaseline } from './matrix-lib.mjs';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};

async function main() {
  const currentFile = opt('--current');
  const baselineFile = opt('--baseline');
  if (!currentFile || !baselineFile) throw new Error('usage: eval/regression.mjs --current summary.json --baseline baseline.json [--tolerance N] [--out FILE]');
  const [current, baseline] = await Promise.all([
    fs.readFile(currentFile, 'utf8').then(JSON.parse),
    fs.readFile(baselineFile, 'utf8').then(JSON.parse),
  ]);
  const tolerance = Number(opt('--tolerance', '0'));
  const result = compareMatrixBaseline(current, baseline, { tolerance: Number.isFinite(tolerance) ? tolerance : 0 });
  const outFile = opt('--out');
  if (outFile) await fs.writeFile(path.resolve(outFile), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  const gateOk = result.ok && !result.legacy && (result.errors?.length ?? 0) === 0;
  console.log(`[regression] ${gateOk ? 'ok' : 'regressed'}: ${result.regressions.length} regression(s), ${result.missing.length} missing, ${result.warnings?.length ?? 0} warning(s), checked ${result.checkedEntries}`);
  for (const item of result.regressions) console.log(`[regression] ${item.entry} ${item.metric}: ${item.baseline} -> ${item.current} (tolerance ${item.tolerance})`);
  if (result.missing.length) console.log(`[regression] missing entries: ${result.missing.join(', ')}`);
  for (const item of result.errors ?? []) console.log(`[regression] error ${item.type}: ${item.message}`);
  for (const item of result.warnings ?? []) console.log(`[regression] warning ${item.type}: ${item.message}`);
  if (result.legacy) console.log('[regression] baseline is legacy (missing schema); regenerate the baseline for the regression gate');
  if (!gateOk) process.exitCode = 1;
}

main().catch((error) => { console.error(`[regression] ${error?.message ?? error}`); process.exit(1); });
