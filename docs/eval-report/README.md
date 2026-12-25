# Evaluation reports

This directory stores generated, reviewable evaluation reports. The matrix
runner lives in `eval/matrix.mjs`; the report renderer is `eval/report.mjs`.

## Offline report

`0.7.0-offline.md` and `0.7.0-offline.json` were generated from
`eval/matrix.offline.json` and the deterministic offline providers. They verify
the evaluation pipeline (row writing, judging, resume, report generation), not
real-model effectiveness. The report itself states this limitation.

```sh
npm run eval:matrix -- --config eval/matrix.offline.json --out eval/results/matrix-offline
node eval/report.mjs --input eval/results/matrix-offline/summary.json \
  --out docs/eval-report/0.7.0-offline.md --json-out docs/eval-report/0.7.0-offline.json
```

The offline matrix now includes the runtime-native scenario entry
(`eval/scenario.mjs`) and the committed baseline regression gate:

```sh
npm run eval:scenario -- --out eval/results/offline-scenario
npm run eval:regression -- --current eval/results/matrix-offline/summary.json \
  --baseline eval/baseline/offline.json
```

`eval/baseline/offline.json` is a current-schema `wings-eval-matrix/v1`
summary. `eval/report.mjs` validates that its input uses a supported schema;
legacy baselines without `schema` are readable by `compareMatrixBaseline` but
are rejected by the regression gate. Regenerate the baseline with the offline
matrix after intentional metric changes. Matrix and scenario summaries record
`runner`/`fingerprints` (or `configHash`) metadata for reproducibility.

## Real-model matrix

Copy `eval/matrix.real.example.json`, edit providers/models/task sets/variants,
and set a call/time/cost budget. Add `pricing` rates when using
`budget.maxCostUsd`. Run only after explicit approval:

```sh
EVAL_ALLOW_NETWORK=1 EVAL_MAX_CALLS=420 DEEPSEEK_API_KEY=... \
  npm run eval:matrix -- --config eval/matrix.real.json --out eval/results/matrix-real
node eval/report.mjs --input eval/results/matrix-real/summary.json \
  --out docs/eval-report/0.7.0-real.md --json-out docs/eval-report/0.7.0-real.json
```

The runner refuses network entries without `EVAL_ALLOW_NETWORK=1`, sets
`EVAL_MAX_CALLS` per entry from the planned upper bound, blocks plans over
`budget.maxCalls`/`budget.maxCostUsd`, and writes only redacted summaries. Use
`--no-resume` for a fresh run; the default reuses completed entries with the
same task hash and retries failed entries. Real-model reports must keep provider,
model, task hash, seed, budget, error classification, and generation time.
