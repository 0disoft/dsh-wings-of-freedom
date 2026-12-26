#!/usr/bin/env node
/**
 * Export or verify a reproducible evaluation bundle (wings-eval-bundle/v1).
 *
 *   node eval/export-bundle.mjs [--out FILE] [--root DIR] [--config FILE] [--tasks FILE,...]
 *   node eval/export-bundle.mjs --verify FILE [--json]
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collectEvalBundle,
  readEvalBundle,
  verifyEvalBundle,
  writeEvalBundle,
  EVAL_BUNDLE_SCHEMA,
} from '../lib/eval-bundle.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};
const has = (name) => args.includes(name);

export async function exportBundle({ out = 'eval/results/eval-bundle.json', root = null, config = 'eval/matrix.offline.json', tasks = null, cwd = rootDir } = {}) {
  const taskPaths = tasks ? String(tasks).split(',').map((item) => item.trim()).filter(Boolean) : [];
  const bundle = await collectEvalBundle({ root, cwd, configPath: config, taskPaths });
  const target = path.isAbsolute(out) ? out : path.resolve(cwd, out);
  const written = await writeEvalBundle(target, bundle);
  return { ok: bundle.ok, ...written, schema: EVAL_BUNDLE_SCHEMA, tasks: bundle.tasks.length, corpora: bundle.corpora.length, packs: bundle.packs?.count ?? 0, problems: bundle.problems };
}

async function main() {
  if (has('--help') || has('-h')) {
    console.log('Usage: node eval/export-bundle.mjs [--out FILE] [--root DIR] [--config FILE] [--tasks FILE,...] [--verify FILE] [--json]');
    return;
  }
  const verifyFile = opt('--verify', undefined);
  if (verifyFile) {
    const bundle = await readEvalBundle(verifyFile);
    const report = await verifyEvalBundle(bundle);
    if (has('--json')) console.log(JSON.stringify(report, null, 2));
    else console.log(`[eval-bundle] verify ${report.ok ? 'ok' : 'failed'}: ${report.checked.tasks} task(s), ${report.checked.corpora} corpus(es), ${report.checked.packs} pack(s)${report.problems.length ? ' — ' + report.problems.join('; ') : ''}`);
    if (!report.ok) process.exitCode = 1;
    return;
  }
  const result = await exportBundle({
    out: opt('--out', 'eval/results/eval-bundle.json'),
    root: opt('--root', process.env.WINGS_ROOT ?? null),
    config: opt('--config', 'eval/matrix.offline.json'),
    tasks: opt('--tasks', null),
  });
  if (has('--json')) console.log(JSON.stringify(result, null, 2));
  else console.log(`[eval-bundle] ${result.ok ? 'ok' : 'incomplete'} · ${result.tasks} task(s) · ${result.corpora} corpus(es) · ${result.packs} pack(s) · ${path.relative(rootDir, result.file)}`);
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(`[eval-bundle] ${error?.message ?? error}`); process.exit(1); });
}
