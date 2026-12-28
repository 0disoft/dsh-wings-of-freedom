# Releasing

This procedure keeps releases reproducible without adding a publishing
dependency to the package.

## Pre-release checklist

1. Confirm the clean tree and current branch; do not publish from a dirty tree.
2. Update `package.json` version, `README.md` install/source links, `CHANGES.md`,
   `NOTICE-WINGS.md` (including the AGPL corresponding-source link), and keep
   version/bundle-size notes in `docs/performance.md`, `docs/support-matrix.md`,
   and `docs/upgrading.md` in sync.
3. Run:

   ```sh
   npm run build:client -- --check
   npm test
   npm run selftest
   npm run doctor
   npm run eval:offline
   npm run eval:stream
   npm run eval:matrix -- --config eval/matrix.offline.json --out eval/results/matrix-offline
   node eval/report.mjs --input eval/results/matrix-offline/summary.json --out eval/results/matrix-offline/report.md
   npm run eval:regression -- --current eval/results/matrix-offline/summary.json --baseline eval/baseline/offline.json
   node bin/wings.js eval-bundle --v2 --out eval/results/eval-bundle.v2.json
   node bin/wings.js eval-bundle --verify eval/results/eval-bundle.v2.json
   node bin/wings.js packs list
   npm run pack:check
   ```

   `npm run selftest` (also `dsh-wings selftest` or `dsh-wings doctor --self-test`)
   runs the single-request local transport self-test; `npm run doctor` runs the
   full plugin/profile diagnostics.

   Real-model matrix runs are manual/nightly only. They require
   `EVAL_ALLOW_NETWORK=1`, `EVAL_MAX_CALLS`, provider credentials, and an
   approved budget. Do not put real-model keys in pull-request CI. Offline
   fixture results are pipeline checks, not effectiveness claims.

   The regression gate is mandatory: `eval/baseline/offline.json` is the
   committed current-schema matrix baseline, and `npm run eval:regression`
   rejects missing/regressed baseline entries and schema mismatches (legacy
   baselines without `schema` are rejected; regenerate the baseline). After an
   intentional metric change, regenerate the baseline with
   `npm run eval:matrix -- --config eval/matrix.offline.json --out eval/results/matrix-offline --no-resume`
   and copy `eval/results/matrix-offline/summary.json` to
   `eval/baseline/offline.json`; commit the baseline together with the change.
   The 1.9 pack gates (manifest hashes, lock pinning, Ed25519 signature
   success/failure, offline local/git install, component compatibility, and
   eval bundle reproduction) are exercised by `test/packs-stage10.test.js` in
   `npm test`; for a root with installed packs also run
   `node bin/wings.js packs verify --root <data-root>`.
   Matrix summaries include `runner` and `fingerprints` metadata; changing the
   kernel/directive, eval scripts, variant/text files, seed, or pricing
   invalidates the resume cache automatically.

4. Commit the release metadata locally. Tagging, pushing, npm publishing, and
   catalog updates are separate steps and require explicit authorization.

## Tag and package

- Tag the release commit with the matching `vX.Y.Z` tag after review.
- Publish with `npm publish` from the clean tagged commit. The package has zero
  runtime dependencies; `scripts/check-pack.mjs` enforces the tarball/file-size
  budget and required files.
- Update the catalog entry and the source link in `NOTICE-WINGS.md` and the
  README to the released tag. AGPL corresponding source must remain available
  for the running version.
- If a release is wrong, prefer a new patch release and a `CHANGES.md` note.
  Do not rewrite published history.

## Post-release verification

Install into a disposable profile with `dsh-wings install --profile <dir>`, run
`dsh-wings selftest`, `dsh-wings upgrade --json` and
`dsh-wings doctor --profile <dir>`, then remove the disposable profile and
package tarball. Record only the checks actually run.
