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

`offline.v2.json` (v2.2.0 Evaluation v2) is the `wings-eval/v2` baseline wrapper
of `offline.json` for Store v2 import. `offline.json` remains the default CI
gate; register either file with:

```sh
dsh-wings eval-v2 baseline register --root <data-root> --file eval/baseline/offline.json --name offline --version 1
# optionally sign with a PEM key from `dsh-wings packs keygen`:
dsh-wings eval-v2 baseline register --root <data-root> --file eval/baseline/offline.json --name offline --version 1 --sign-key key.pem
```
