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
  collectEvalV2Bundle,
  readEvalBundle,
  verifyEvalBundleAuto,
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

export async function exportBundle({ out = 'eval/results/eval-bundle.json', root = null, config = 'eval/matrix.offline.json', tasks = null, cwd = rootDir, v2 = false } = {}) {
  const taskPaths = tasks ? String(tasks).split(',').map((item) => item.trim()).filter(Boolean) : [];
  const bundle = v2
    ? await collectEvalV2Bundle({ root, cwd, configPath: config, taskPaths })
    : await collectEvalBundle({ root, cwd, configPath: config, taskPaths });
  const target = path.isAbsolute(out) ? out : path.resolve(cwd, out);
  const written = await writeEvalBundle(target, bundle);
  return {
    ok: bundle.ok,
    ...written,
    schema: v2 ? bundle.schema : EVAL_BUNDLE_SCHEMA,
    ...(v2 ? { kind: bundle.kind, bundleVersion: bundle.bundleVersion, baselines: bundle.registry?.baselines?.length ?? 0 } : {}),
    tasks: bundle.tasks.length,
    corpora: bundle.corpora.length,
    packs: bundle.packs?.count ?? 0,
    problems: bundle.problems,
  };
}

async function main() {
  if (has('--help') || has('-h')) {
    console.log('Usage: node eval/export-bundle.mjs [--out FILE] [--root DIR] [--config FILE] [--tasks FILE,...] [--v2] [--verify FILE] [--json]');
    console.log('  v1 export remains the default; --v2 emits wings-eval/v2 with Store registry baselines; --verify auto-detects v1/v2.');
    return;
  }
  const verifyFile = opt('--verify', undefined);
  if (verifyFile) {
    const bundle = await readEvalBundle(verifyFile);
    const report = await verifyEvalBundleAuto(bundle);
    if (has('--json')) console.log(JSON.stringify(report, null, 2));
    else console.log(`[eval-bundle] verify ${report.ok ? 'ok' : 'failed'} (${report.kind ?? report.schema}): ${report.checked.tasks} task(s), ${report.checked.corpora} corpus(es), ${report.checked.packs} pack(s)${report.problems.length ? ' — ' + report.problems.join('; ') : ''}`);
    if (!report.ok) process.exitCode = 1;
    return;
  }
  const v2 = has('--v2') || opt('--schema', null) === 'v2';
  if (!v2) console.error('[eval-bundle] deprecated: v1 export; prefer --v2 (wings-eval/v2)');
  const result = await exportBundle({
    out: opt('--out', v2 ? 'eval/results/eval-bundle.v2.json' : 'eval/results/eval-bundle.json'),
    root: opt('--root', process.env.WINGS_ROOT ?? null),
    config: opt('--config', 'eval/matrix.offline.json'),
    tasks: opt('--tasks', null),
    v2,
  });
  if (has('--json')) console.log(JSON.stringify(result, null, 2));
  else console.log(`[eval-bundle] ${result.ok ? 'ok' : 'incomplete'} (${result.schema}) · ${result.tasks} task(s) · ${result.corpora} corpus(es) · ${result.packs} pack(s)${v2 ? ` · ${result.baselines} baseline(s)` : ''} · ${path.relative(rootDir, result.file)}`);
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(`[eval-bundle] ${error?.message ?? error}`); process.exit(1); });
}
