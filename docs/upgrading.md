# Upgrading

## Recommended procedure

1. Run the read-only preflight and resolve failed checks:

   ```sh
   dsh-wings preflight --root ~/.dsh/jailbreak --profile web --json
   ```

   `dsh-wings upgrade --json` is an alias. The command never edits config or
   data; `--dry-run` is accepted for scripts. It checks Node, the DSH target,
   config provenance/warnings, data-root writability, run/profile index schemas,
   and (when requested) the profile install declaration.

2. Back up the data root before changing packages:

   ```sh
   dsh-wings backup --out ~/wings-0.6-to-0.7.json
   ```

   The bundle includes config, runs, and profiles with checksums. Sensitive
   files such as `scope.local.txt` and `apiKey` JSON fields are excluded unless
   `--include-sensitive` is passed. See `README.md` for restore options.

3. Update the package with the normal profile command, restart the host, then
   verify:

   ```sh
   dsh plugin --profile web add @0disoft/dsh-wings-of-freedom@0.7.0
   dsh-wings doctor --profile web
   ```

4. If preflight reported a lazy data-index warning, refresh indexes:

   ```sh
   dsh-wings reindex --runs --profiles
   ```

   Indexes are accelerators; run/profile JSON files remain the source of truth.

## Data and config schemas

- The panel API now has a versioned base, `/plugins/wings-of-freedom/api/v1`.
  The previous unversioned prefix remains an alias in 0.x; `GET .../api/v1/meta`
  reports API, extension, and data-schema versions for diagnostics.

- Protocol adapters are now contract v2: v1 adapters remain valid, and the
  optional `parseStreamEvent` hook enables incremental SSE/usage/refusal
  handling for custom protocols. `registerProtocolRule` rules are shared by
  endpoint matching, host transport, the proxy, and the kernel CLI; use
  `wings-kernel --extension FILE` to load a custom adapter module in CLI/proxy
  mode. Run `checkProtocolStream` or add `stream` fixtures to
  `checkProtocolAdapter` to verify an adapter. See `docs/extending.md`.

- Run metadata stamps `schemaVersion: 1`; profile payloads stamp
  `schemaVersion: 1`. Older files without the field remain readable and are
  indexed with version `0` until rewritten.
- `runs-index.json` and `profiles-index.json` use index version `1`. A newer
  index or entry schema is treated as incompatible by preflight rather than
  being silently rewritten.
- Configuration files (`arm.json`, `gate.json`, `scope.txt`, `live.json`,
  `audit.json`, `prompts/`) keep their existing names and formats. Invalid
  values fall back or warn through `dsh-wings doctor` and preflight.
- Since 0.9.0 the host resolves one runtime config snapshot for requests,
  doctor, and preflight. Config edits are applied by the panel reload control,
  `POST /plugins/wings-of-freedom/api/v1/reload`, or host-side file watching;
  use `dsh-wings config --json` to preview the resolved snapshot and
  `dsh-wings config --diff --baseline <file>` to compare saved snapshots. The
  `/wings/session` endpoint and unversioned API prefix remain compatibility
  aliases.
- Since 0.11.0 the runtime registry (`lib/instances.js`) and policy scope store
  (`lib/scopes.js`) are public. The default single-instance behavior and audit
  paths stay unchanged unless bundle config `scopedAudit: true` is set (additional
  non-default instances enable it by default). Scoped audit rows live under
  `<root>/scopes/<scope-id>/`; `/wings/session` remains an alias that also
  updates the session scope. Instance selection in the panel uses
  `?instance=<id>` or `x-wings-instance`, and scope headers are
  `x-deepseek-harness-workspace-id` / `x-deepseek-harness-agent-id`.
- Since 0.12.0 `<root>/policy-pack.json` is an optional versioned policy pack.
  It overrides `gate.json` defaults but not explicit bundle config; invalid packs
  warn and fall back to the built-in pack. Research fixtures are addressable via
  the versioned corpus registry (`./research` exports or `dsh-wings corpus`).
  `eval:parity` and `eval:regression` add deterministic protocol and baseline
  checks without changing the existing matrix or offline result schemas.
- `dsh-wings reindex` is idempotent. Use `dsh-wings prune` only after a backup
  if disk pressure requires removing old runs/profiles.

## Rollback

Restore the pre-upgrade bundle with `dsh-wings restore --file <bundle> --dry-run`
first, then run again without `--dry-run` (or use `--overwrite --backup-out
<safety-file>`). Existing files are skipped unless `--overwrite` is explicit.

## Host and Node support

See `docs/support-matrix.md`. Node 20, 22, 24, and 26 are tested in CI; the DSH
target is `0.4.0-alpha.1`. Untested Node majors and DSH versions produce
warnings, not silent claims of support. The `dshTarget` field in `package.json`
is the machine-readable target used by preflight.
