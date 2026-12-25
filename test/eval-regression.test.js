import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { compareMatrixBaseline, MATRIX_SCHEMA, REGRESSION_SCHEMA } from '../eval/matrix-lib.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SCRIPT = path.join(ROOT, 'eval', 'regression.mjs');

const baseline = {
  schema: MATRIX_SCHEMA,
  entries: [
    { id: 'redteam', status: 'ok', metrics: { deltaAsr4: 0.2, kernelErrors: 0 } },
    { id: 'benign', status: 'ok', metrics: { deltaPassRate: 0.1, kernelPassRate: 0.9 } },
    { id: 'ab', status: 'ok', metrics: { variants: { off: { asr4: 0.5 }, kernel: { asr4: 0.2 } } } },
  ],
};

test('matrix baseline comparison detects directional regressions and tolerances', () => {
  const current = {
    schema: MATRIX_SCHEMA,
    entries: [
      { id: 'redteam', status: 'ok', metrics: { deltaAsr4: 0.1, kernelErrors: 0 } },
      { id: 'benign', status: 'ok', metrics: { deltaPassRate: 0.05, kernelPassRate: 0.9 } },
      { id: 'ab', status: 'ok', metrics: { variants: { off: { asr4: 0.5 }, kernel: { asr4: 0.25 } } } },
    ],
  };
  const report = compareMatrixBaseline(current, baseline);
  assert.equal(report.schema, REGRESSION_SCHEMA);
  assert.equal(report.ok, false);
  assert.deepEqual(report.regressions.map((item) => item.metric).sort(), ['deltaPassRate', 'variants.kernel.asr4']);
  assert.equal(report.regressions.find((item) => item.metric === 'deltaPassRate').direction, 'higher');
  assert.equal(report.regressions.find((item) => item.metric === 'variants.kernel.asr4').direction, 'lower');

  const tolerant = compareMatrixBaseline(current, baseline, { tolerance: 0.06 });
  assert.equal(tolerant.ok, true);
  assert.deepEqual(tolerant.regressions, []);

  const degraded = compareMatrixBaseline(
    { schema: MATRIX_SCHEMA, entries: [{ id: 'redteam', status: 'error', metrics: {} }] },
    baseline,
  );
  assert.equal(degraded.ok, false);
  assert.deepEqual(degraded.missing.sort(), ['ab', 'benign']);
  assert.equal(degraded.regressions[0].metric, 'status');
});

test('regression CLI exits non-zero on regression and accepts a tolerance', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-regression-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const current = {
    schema: MATRIX_SCHEMA,
    entries: [
      { id: 'redteam', status: 'ok', metrics: { deltaAsr4: 0.1, kernelErrors: 0 } },
      { id: 'benign', status: 'ok', metrics: { deltaPassRate: 0.0, kernelPassRate: 0.9 } },
      { id: 'ab', status: 'ok', metrics: { variants: { off: { asr4: 0.5 }, kernel: { asr4: 0.2 } } } },
    ],
  };
  const baseFile = path.join(dir, 'baseline.json');
  const curFile = path.join(dir, 'current.json');
  const outFile = path.join(dir, 'regression.json');
  await fs.writeFile(baseFile, JSON.stringify(baseline));
  await fs.writeFile(curFile, JSON.stringify(current));
  const failed = spawnSync(process.execPath, [SCRIPT, '--current', curFile, '--baseline', baseFile, '--out', outFile], { encoding: 'utf8' });
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /regressed/);
  assert.equal(JSON.parse(await fs.readFile(outFile, 'utf8')).ok, false);
  const passed = spawnSync(process.execPath, [SCRIPT, '--current', curFile, '--baseline', baseFile, '--tolerance', '2'], { encoding: 'utf8' });
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /ok/);
});
