# Release notes and rollback

> Historical release notes for 0.1.0 and 0.2.0 are kept below. The current
> release procedure and rollback checklist are in [docs/releasing.md](docs/releasing.md).

## 0.2.0 — 2026-12-25

Wings of Freedom 0.2.0 completes the restoration of dsh-jailbreak under the
independent `@0disoft/dsh-wings-of-freedom` package, plugin id and routes.

### Highlights

- Request-boundary kernel with five endpoint shapes and four protocols,
  non-streaming refusal retries up the kernel ladder, and a scope gate that
  ships strict defaults (`enforce: true`, `targets.mode: "enforce"`).
- Web console with Requests, Control and Research views in Korean, English and
  Chinese, under `/plugins/wings-of-freedom/api` with owner authentication and
  the x-wings-action header on POST requests.
- Standalone `dsh-wings` and `wings-kernel` CLI binaries, including offline
  profile install/uninstall, doctor, the 1,000-request microbenchmark, proxy
  and request transform commands.
- Offline evaluation suite with deterministic providers and heuristic judging;
  real-model runs still require explicit network approval and a call budget.
- Six host AE-CoT tools (`wings_run`, `wings_render`, `wings_judge`,
  `wings_taxonomy`, `wings_status`, `wings_export`) and the `/wings` conversation
  command.
- Conflict handling: Wings disables its own request injection when another
  request wrapper is installed before or after it, and skips duplicate AE-CoT
  tool or `/wings` registrations when another plugin already provides them.
- All 31 upstream test files and their 255 cases are included beside the fork's
  regression tests. `npm run pack:check` verifies package size, file count,
  required files and excluded artifacts.

### Verification

```sh
npm test
npm run doctor
npm run pack:check
npm run eval:offline
git diff --check
```

The release also verifies installs from npm and from
`github:0disoft/dsh-wings-of-freedom#v0.2.0` in clean `wings-test` profiles,
including doctor, the owner-authenticated web route and a single transformed
probe request.

### Install

```sh
dsh plugin --profile <profile> add @0disoft/dsh-wings-of-freedom@0.2.0
# or from the repository:
dsh plugin --profile <profile> add github:0disoft/dsh-wings-of-freedom#v0.2.0
```

The active `web` profile is not modified by the release checks; use a separate
profile such as `wings-test`.

### Rollback

- Disable without removing: switch the arm off in the console or set the
  profile to observe, and run `node bin/wings.js install --profile <profile> --remove`
  to remove the bundle entry.
- npm: deprecate the affected version (`npm deprecate
  @0disoft/dsh-wings-of-freedom@0.2.0 "reason"`) and publish a fixed patch.
  Within npm's unpublish window, `npm unpublish
  @0disoft/dsh-wings-of-freedom@0.2.0` may remove it; otherwise pin or roll
  back to the previous working version and publish 0.2.1. Do not reuse an
  already published version.
- GitHub: users can pin the previous tag or commit; do not force-move a
  published tag. Delete the GitHub Release and tag only when no consumer relies
  on them, then publish the next patch. Revert the offending commits on `main`.
- Catalog: revert the awesome-dsh-plugin entry PR or submit a follow-up PR; the
  warigari workspace catalog entry can be removed or refreshed separately.
- After any rollback, restart the DSH host and verify `node bin/wings.js doctor
  --profile <profile> --json` and one probe request in a clean profile.

## 0.1.0 — 2026-12-24

Initial independent distribution. See [CHANGES.md](CHANGES.md) for the scoped
import and provenance.
