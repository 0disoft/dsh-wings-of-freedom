# Evaluation baselines

`offline.json` is the committed `wings-eval-matrix/v1` baseline produced by:

```sh
npm run eval:matrix -- --config eval/matrix.offline.json --out eval/results/matrix-offline --no-resume
cp eval/results/matrix-offline/summary.json eval/baseline/offline.json
```

CI and the release checklist run:

```sh
npm run eval:regression -- --current eval/results/matrix-offline/summary.json --baseline eval/baseline/offline.json
```

The gate fails on metric regressions, entries missing from the current summary,
and schema mismatches. Legacy baselines without `schema` are readable by
`compareMatrixBaseline` but rejected by the gate. Unbaselined current entries,
metrics without a defined direction, and kernel-version differences are
reported as warnings. Regenerate and commit this file after intentional metric
changes; fingerprints in the summary cover the kernel/directive, eval
scripts/harness, variant/text files, tasks, seed, and pricing.
