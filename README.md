# DSH Wings of Freedom

Independent DeepSeek Harness plugin **based on [dsh-jailbreak](https://github.com/xqpsec/dsh-jailbreak)**.
Maintained by 0disoft. No upstream endorsement. [Changes and provenance](CHANGES.md).

> **v2.0.0 transition (Stages 1–5) + v2.1.0 snapshots + v2.2.0 evaluation v2 + v2.3.0 worker pool + v2.4.0 policy simulation/observability + v2.5.0 performance/state + v2.5.1 bug fixes + v2.6.0 six-language panel/UX + v2.7.0 settings simplification/auto-apply (this tree):** configuration is
> `wings.config.json` schemaVersion 3 under `~/.dsh/wings`; environment variables
> use `WINGS_*`, model tools `wings_*`, and the slash command is `/wings`.
> The panel API is v2 under `/plugins/wings-of-freedom/api/v2` only (v1 and
> unversioned routes are gone), responses use the v2 envelope with `apiVersion`
> and `requestId`, and the package exports only explicit subpaths (no `./lib/*`).
> Extensions use `wings-extension/v2`, `wings-extension-install/v3`, extension
> API v2, adapter API v3, and backend API v2; v1/v2 install records and v1
> manifests block preflight and startup. The request boundary is a single engine v2 shared by the host
> wrapper, standalone proxy, and `wings-kernel`; core policy strategies are
> `portable`/`off` only, legacy research arms moved to the optional
> `wings-research-arms` extension pack under `research:<arm>` IDs, and
> `gate.stream` uses the v3 `{ mode, retry, budget }` schema. Runs, profiles,
> jobs, extensions, packs, and audit live in transactional Store v2
> generations under `<root>/store/v2/`; durable events, metrics, limits, jobs
> leases, instance presence, and audit hash chains live under
> `<root>/store/v2/state/` and generation `audit/` (event schema v2, metrics
> v2, limits `wings-limits/v2`, audit `wings-audit/v2`). Backup v3 snapshots one
> generation plus durable state and includes jobs, extensions, packs, audit, and
> lock files. v2.1.0 adds an optional content-addressed snapshot store under
> `<root>/store/v2/snapshots/` with incremental objects, generation+state point-in-time
> restore, `dsh-wings snapshots`, and `/api/v2/snapshots`; no migration is needed.
> v2.2.0 adds Evaluation v2 (`wings-eval/v2`): a Store v2 content-addressed
> registry for tasks, corpora, signed/versioned baselines, and artifacts under
> generation `eval/`, `dsh-wings eval-v2`, `/api/v2/eval/v2/...`, and v2 eval
> bundles; v1 eval files and commands remain readable. Also no migration is
> needed.
> v2.3.0 adds an opt-in multi-process worker pool and remote proxy fleet:
> durable worker records (`wings-worker/v2`) under `store/v2/state/workers/`,
> short-lived pairing tokens (renewable only up to a 12 h cap), lease/fencing job claiming, shared durable scope
> limits, `dsh-wings worker`, `/api/v2/workers`, `eval-v2 run --dispatch worker`,
> and authenticated proxy workers with opt-in non-loopback binding. Workers stay
> off unless a worker is started explicitly or `workers.enabled` is true in
> `wings.config.json`; the single-process path is unchanged. No migration is
> needed.
> v2.4.0 adds read-only policy what-if/shadow simulation over durable usage
> history (`dsh-wings policy simulate`, `/api/v2/policy/simulate`), spend/token/
> SLO forecasting and top-scope views (`lib/forecast.js`, `dsh-wings observability`,
> `/api/v2/observability`), opt-in host cost budgets in scope limits
> (`maxCostUsdPerWindow`, 402/429 policy), and Prometheus/JSON/OTLP exports
> (periodic OTLP is opt-in and failures are non-blocking durable events).
> Existing configs without `rates`, `observability`, or cost-budget fields keep
> the prior behavior. No migration is needed.
> v2.5.0 adds reload-time compiled request state, incremental stream/refusal
> scanning, an opt-in Node 24+ SQLite durable state backend (`dsh-wings state`
> export/import), a compact generated client bundle (119,973 bytes; target
> <=120 KB), and expanded `dsh-wings bench` scenarios. Defaults and the config
> schema are unchanged; the file state backend remains the default. No
> migration is needed.
> v2.5.1 is a bug-fix release on 2.5.0 (jobs, state/audit safety, runtime,
> transport, and panel); see `CHANGES.md`. No migration is needed.
> v2.6.0 adds six-language panel and DSH metadata support (Auto, Korean,
> English, Simplified Chinese, Hindi, Spanish, French) plus panel UX updates
> for request inspection, control navigation, jobs, and research. No migration
> is needed.
> v2.7.0 simplifies Control into a status-only default view plus Advanced
> settings, adds transactional auto-save/rollback/undo with provenance,
> protection guards, an auto-apply switch (default on) and recovery path,
> event-driven insights with safe limit proposals, raw config editing, and
> auto-apply exceptions. The v3 config schema, API v2, Store v2, and existing
> manual routes stay compatible. No migration is needed.
> v2.7.1 is a patch release on 2.7.0 with request/runtime/console/state
> hardening, broader regression coverage, performance work, and shared-helper
> refactors; see `CHANGES.md`. No migration is needed.
> Run `dsh-wings migrate --to v3 --store --state` before starting; it
> copies a populated
> `~/.dsh/jailbreak` into `~/.dsh/wings`. The package version is 2.7.1; the
> release is untagged until you cut one.

Wings of Freedom restores the upstream request-boundary kernel, web console,
standalone CLI and HTTP proxy, evaluation suite, and six AE-CoT research tools
under its own plugin id and routes. By default the transport applies the portable
kernel across five endpoint shapes and four protocols, retries a non-streaming
refusal-shaped reply with the next kernel rung, and keeps prompt and audit logging
off. The console shows the latest HTTP status, session alias, streaming flag and
reported token usage; optional session hints add a Concise or Review instruction,
while **None** adds nothing beyond the kernel.

한국어 · 설정 또는 사이드바에서 Wings of Freedom을 열고 새로고침하세요.
세션별 추가 지시는 다음 요청부터 적용되며 재시작 시 초기화됩니다.

中文 · 从设置或侧边栏打开 Wings of Freedom 并刷新。会话附加指示从下一次请求开始生效，重启后重置。

## Install

Install the published package into a separate Harness profile, for example
`wings-test`, or install the tagged GitHub source:

```sh
dsh plugin --profile wings-test add @0disoft/dsh-wings-of-freedom@2.7.1
# or from GitHub:
dsh plugin --profile wings-test add github:0disoft/dsh-wings-of-freedom#v2.7.1
```

Restart the profile after installation. `node bin/wings.js install --profile
<name|dir>` links a local checkout into a profile without network access.

## Try it locally

Use Node 20 or later. CI covers Node 20, 22, 24 and 26. No third-party runtime
dependencies or API credentials are needed.

```sh
npm test
npm run doctor
npm run selftest
npm run pack:check
node bin/wings.js --help
node bin/wings.js bench
echo 'Review this documentation' | node bin/wings.js gate
node bin/kernel.js --help
```

The browser panel in `client.js` is generated from the focused `lib/client-*.js`
model modules (i18n, API, selectors, actions) and `lib/client-views/` view
sources (shared, requests, control, research) plus the `client.js` template.
`scripts/build-client.mjs` statically resolves relative imports in the view
sources into the single `client.js` factory; after editing any source, run
`npm run build:client` (the test suite checks that the checked-in bundle is
current). Panel CSS is served from `GET .../api/v2/panel.css`. Settings writes
go through the serialized transaction coordinator in `lib/settings-apply.js`:
`GET .../api/v2/settings/status`, `POST .../api/v2/settings/apply`,
`POST .../api/v2/settings/undo`, `POST .../api/v2/settings/restore`, and
`POST .../api/v2/settings/auto` provide auto-save, conflict, undo, restore,
and runtime-confirmation status while retaining the manual Advanced controls.
`POST .../api/v2/settings/defaults` fills only absent default fields and
`POST .../api/v2/settings/policy-pack` validates and applies an automatic
pack selection. Default filling also runs atomically inside settings
transactions; repeated defaults are no-ops and startup reads never write.
Per-field `default`/`user`/`auto` provenance is stored in
`wings-auto.json`; present legacy fields are user intent and explicit
deletions are not resurrected. Same-value explicit panel selections still
record user ownership. Automatic changes compare against both the config file
and the live runtime protection baseline, so a rejected external weakening
cannot become the baseline of a later automatic change. Pre-existing policy
lock drift blocks every automatic transaction; only an explicit manual lock
update or config repair resolves it. Automatic changes that weaken gate protection,
endpoint reachability, or limits fail with `PROTECTION_WEAKENED`; system
changes that would alter user-owned effective settings fail with
`USER_SETTING_PRESERVED`. Explicit manual Advanced applies remain available.
Automatic watch reloads reject weakening policy-pack changes and keep the last
safe runtime snapshot. Policy locks are renewed only for a validated automatic
pack transition from an already verified lock; pre-existing drift is never
silently rebaselined. Domain preset routing stays deterministic
(technical/general → universal, adult/creative → creative, unknown →
universal), while explicit preset choices and `presetPinned` win.
While recovery is stopped, every settings mutation is refused with
`RECOVERY_STOPPED`; `POST .../api/v2/settings/recover` with
`{"confirm":true}` clears the stop only after every journal file matches a
known before/after state or the current config validates without a journal.
The panel and package metadata support Korean, English, Simplified
Chinese, Hindi, Spanish, and French. The English dictionary is embedded in
`client.js`; other dictionaries and all scenario lists load from
`GET .../api/v2/i18n?lang=<code>`. DSH
`locale/*.json` files provide localized plugin titles and descriptions.

`GET .../api/v2/insights` returns the current policy plan, simulation,
observability, limit proposals, and alerts without writing. `POST
.../api/v2/insights` recomputes them and applies only missing protection limits
(`action: "tighten"`) through the settings coordinator; relaxations
(`action: "relax"`) are proposals that require manual confirmation in Advanced
settings. The Control tab refreshes insights automatically on entry, after
config changes, and after observed events, keeps the last good result with an
error when a refresh fails, and discards stale responses.

The simple Control view exposes an `Auto-apply` switch (on by default), the
four transaction states (`Saved`, `Applied at runtime`, `Pending apply`,
`Apply failed`), and `Undo last auto change`. Turning the switch off makes
automatic writes fail with `AUTO_DISABLED` while explicit manual actions
(arm, preset selection, policy/scope/gate saves, and raw config edits) continue
to work. Advanced settings also exposes `GET .../api/v2/config/raw` and
`POST .../api/v2/config/raw` for manual raw `wings.config.json` editing with
revision/hash conflict checks, JSON/schema validation, audit history, and
provenance updates. User-owned fields are listed as auto-apply exceptions and
can be released with `POST .../api/v2/settings/exceptions`
(`{ "path": "policy.seed", "source": "auto" }`); restoring `source: "user"`
pins the field again. System-managed writes still cannot weaken protection.

The `dsh-wings` binary exposes the standalone CLI: `install`, `doctor`, `selftest`, `migrate`, `bench`,
`gate`, `arm`, `config`, `policy-pack`, `policy`, `corpus`, `extensions`, `packs`, `eval-bundle`, `eval-v2`, `worker`, `observability`, `forecast`, `state`,
`taxonomy`, `render`, `judge`, `run`, `status`, `export`, `prune`,
`reindex`, `backup`, `restore`, `snapshots`, `verify-store`, and `upgrade` (read-only preflight alias:
`preflight`).
`dsh-wings install --profile <name|dir>` links this package into a profile
without network access, and `dsh-wings install --profile <name|dir> --check`
verifies the declaration, bundle entry and link. `dsh-wings doctor` with no
flags runs the full diagnostics; `dsh-wings selftest` (or `doctor --self-test`)
runs the single-request local transport self-test. `wings-kernel proxy --upstream
https://provider.example [--port 8788] [--attempts 3]` runs the HTTP proxy with
SSE, compression, retry ladder and attempt-budget handling, and `wings-kernel
transform` renders a request transform offline.

`dsh-wings config [--root DIR]` prints the effective configuration snapshot
(provenance, policy, endpoints, gate, audit, and warnings).
`dsh-wings config --diff --baseline <snapshot.json>` compares the current
snapshot against a previously saved one. The running host resolves the same
snapshot once and only re-reads config files on an explicit reload (or through
host-side file watching when enabled), so request handling does not stat or read
config files per call.

The root `wings.config.json` (schemaVersion 3) is the single source for armed
state, gate, policy, endpoints, audit, the selected policy pack, and persistent
scope definitions. Upgrading from schemaVersion 2 or legacy root files: run
`dsh-wings migrate --root <data-root> --to v3 --store --state --dry-run`, then
`dsh-wings migrate --root <data-root> --to v3 --store --state`. Migration
imports the legacy domain files into Store v2, imports legacy audit JSONL into
the v2 hash chain, initializes durable state (`store/v2/state/manifest.json`),
upgrades run/profile/job/extension/pack records to their v2 schemas, writes a
v3 backup (`wings-pre-2.0.0-backup.json` by default), and leaves the old files in
place for rollback; legacy files are read only by the migration command and are
not a runtime fallback. `dsh-wings verify-store` checks the Store v2 manifest,
generation hashes, durable state, and snapshot objects;
`dsh-wings doctor` reports the active config source and warnings.

Protocol adapters, rules, backends, policy packs, and corpora live in a runtime
extension host. `createExtensionHost()` returns an isolated registry whose
methods register extensions for that runtime; the host plugin creates one per
runtime, and `activate(extensions, config)` extension modules receive that
host. The public `./extensions` and `./research` subpaths no longer export the
module-level `register*` helpers; they remain internal compatibility helpers for
the standalone CLI/default host. Only the explicit `./host`, `./client`,
`./extensions`, `./proxy`, `./research`, `./contracts`, and `./package.json`
subpaths are exported; `./lib/*` deep imports are removed. `lib/transport.js` is
removed as well; use the `./host` entry or the explicit package surfaces.

Extensions use the `wings-extension/v2` manifest (`schema: "wings-extension/v2"`,
install records `wings-extension-install/v3`) with `id`, `version`,
`engines.wings`, required `capabilities`, `entry`, `configSchema`, optional
`dependencies`, and optional conformance fixtures. Extension API v2 adds host
`apiVersion`, capability-gated registrations, optional `validate` before
activation and `deactivate` during removal, and `registerStreamHook` for the
request engine; adapter API v3 and backend API v2 are required for custom
registrations. v1 manifests, v1/v2 install records, and manifest-less legacy
extension installs are rejected with `EXTENSION_MIGRATION_REQUIRED`; preflight
fails and runtime startup blocks while a legacy extension is configured. See
`docs/extending.md` for the migration table and example diff.

`extensions.install(source, { config })` (or `dsh-wings extensions install PATH
--config ...`) validates the manifest, activates `activate(extensions, config)`
on the runtime extension host, runs the declared conformance fixtures, and rolls
back all registrations if any check fails. Installed metadata lives in
the active store generation's `extensions/<id>/`; `wings.config.json` `extensions.items` stores only
each active extension's `id`, `version`, `configHash`, and `enabled` flag.
Secret config values must be supplied as `{"$env":"NAME"}` references resolved
at activation time, so no secret value is persisted. `dsh-wings extensions
list|verify|install|remove`, `GET .../api/v2/extensions`, `wings-kernel
--extension-manifest PATH`, and `doctor` report per-instance active, disabled,
failed, and orphaned extensions; runtime hosts sync enabled extensions at
startup. The `wings-kernel --extension FILE` developer shortcut remains, but it
must use the v2 host and v3/v2 adapter/backend contracts.

`dsh-wings policy-pack [--root DIR | --file FILE]` resolves and validates a
versioned policy pack (rules, categories, scope, policy) and prints its compiled
gate configuration. With a v3 root it prints the pack selected by
`wings.config.json`; `--id` or `--file` overrides the selection. The migration
imports legacy `policy-pack.json` into `policyPack`; runtime selection is always
through `wings.config.json` `policyPack`. A custom policy pack overrides base
gate/policy defaults while an explicit bundle config still wins.

From 1.1.0 a policy pack may compose optional `extends` entries and an
`overrides` block without changing the v1 pack schema. `dsh-wings policy plan
--root <dir> --scope agent:team-* --json` resolves a sample
`{instance, workspace, agent, session}` context from config, pack, and scope
layers and reports each contribution in `applied`; scope ids accept `*` and `?`
patterns while exact ids keep precedence. `dsh-wings policy lock` writes
`wings-policy-lock.json` with the pack id, version, and file hash, and
`dsh-wings policy apply --file <changes.json> [--expected-revision N]
[--update-lock]` applies scope/policy/gate/pack changes atomically with
optimistic concurrency and rollback on failure. The panel exposes
`GET .../api/v2/policy/plan`, `POST .../api/v2/policy/apply` (owner session,
`x-wings-action`), and `applied` in `GET .../api/v2/config/preview`. Each config
write increments `configRevision` and appends a redacted lifecycle event with
the current and previous config hashes to `<root>/config-audit.jsonl`.

From 1.5.0 scopes and policy packs accept optional `limits`:
`requestsPerMinute`, `maxConcurrentRequests`, `maxTargetCallsPerWindow`,
`windowSeconds` (default 60), `maxBytes`, `maxConcurrentRuns`, and
`denyMode` (`reject` or `queue`, default `reject`). Admission runs before
request transformation in the host request pipeline: every applicable scope
rule (pack/instance, workspace, agent, session) keeps its own token bucket,
window, and concurrency counters, so a workspace limit is shared
across sessions. Denials return HTTP 429 with `Retry-After` and
`{ok:false,error:{code:"SCOPE_LIMIT"}}` and append a `gate-audit.jsonl` row.
Streaming responses hold concurrency slots until the stream ends or is
cancelled; jobs reserve `maxConcurrentRuns` slots at creation and either reject
with 429 or stay queued according to `denyMode`. `GET .../api/v2/limits`
reports configured limits and current usage, and
`GET .../api/v2/requests?scope=&cursor=` paginates per-scope request records
(including denied rows). The panel scope editor edits limit fields and shows
current usage. With a data root, counters are durable (`wings-limits/v2`) under
`<root>/store/v2/state/limits/<instance>.json`, survive graceful restarts, and
are reset only by migration or explicit removal of the state directory; without
a root they stay process-memory. Removing the optional `limits` fields rolls
back to unlimited.

From 1.7.0 an instance-scoped event bus (`lib/events.js`) keeps a bounded
ring with monotonic sequence numbers and publishes request, policy, stream,
retry, audit, quota, and job lifecycle events. Since 2.0.0 the bus is durable
when a data root is set (event schema `wings-event/v2`, metrics
`wings-metrics/v2`): events append to
`<root>/store/v2/state/events/<instance>.events.jsonl` under a cross-process
state lock, `seq` is shared across buses, snapshots persist the ring, and
sequence/history/metrics survive restart. `GET .../api/v2/events` streams them
as SSE (`id`/`event`/`data`) with `cursor`/`Last-Event-ID` replay,
scope/instance filters, headers `x-wings-durable`, `x-wings-state-schema`, and
`x-wings-event-schema`, and an explicit slow-consumer policy (`disconnect` by
default or `drop-oldest`). `GET .../api/v2/metrics` returns Prometheus text by
default and JSON with `?format=json` (requests, jobs, scopes, in-flight,
retries, refusals, quota, bytes, elapsed, durable metadata). Audit writes emit
`audit.written` after a successful append, and `GET .../audit` adds optional
`cursor`/`nextCursor` fields alongside `offset`. Host and proxy responses
include `x-wings-request-id` (forwarded through the proxy;
`wings-kernel transform` prints `requestId`). Without a root (or with
`durable:false`) events and metrics stay memory-only.

From 1.8.0 the operator console is split into `lib/client-views/` modules
bundled into the same `client.js` factory. It subscribes to
`GET .../api/v2/events` for live request and job updates, falls back to the
existing polling loop when SSE is unavailable, and adds a Jobs tab (list,
events, cancel, resume), a policy plan view, and evaluation baseline/scenario
results. Audit and run lists use fixed-height virtualization; audit and runs
support cursor pagination (`GET .../api/v2/runs?cursor=` adds
`cursor`/`nextCursor`). The panel also adds request cancellation, a
four-second toast stack, and keyboard-navigable tabs with `aria-controls` and
`role="tabpanel"`. Slots, API paths, `{ok,value}` envelopes, and existing
labels are unchanged; the panel now ships six languages.

From 1.9.0 ecosystem packs (`wings-pack/v2`, `wings-pack.json`) bundle one or
more extensions, policy packs, corpora, and evaluation fixtures with per-file
sha256 hashes and optional Ed25519 signatures. `dsh-wings packs
install|verify|list|remove|pin|sign|keygen` work offline from local
directories, manifests, `file://` URLs, or local `git+` specs (remote git
URLs are rejected); installed packs live in the active Store v2 generation under
`packs/<id>/<version>/`, record `packs.items` in `wings.config.json`
(`wings-pack-config/v2`), and pin hashes in `wings-pack-lock.json`
(`wings-pack-lock/v2`). `GET .../api/v2/packs` lists and verifies packs;
`dsh-wings eval-bundle` (`npm run eval:bundle`) exports a
`wings-eval-bundle/v1` reproduction bundle (v1 export is deprecated; prefer
`--v2`) with config, task, corpus,
extension, and pack hashes (`--verify` checks it); `--v2` or `dsh-wings eval-v2
bundle export` emits the `wings-eval/v2` bundle with registry baselines encoded,
and `--verify` auto-detects v1/v2. Doctor, preflight,
`GET .../api/v2/eval/summary`, and matrix summaries include
`wings-provenance/v1`. Loose extension files, policy packs, corpora, and
evaluation fixtures keep working; rolling back removes the optional `packs`
section or restores the 1.8 config snapshot, and signing keys are never stored
in the data root or backup bundles.

`dsh-wings corpus [--id ID]` lists or loads
the versioned research corpora. `npm run eval:parity` checks host, proxy, CLI,
and a custom protocol descriptor against the same fixture; `npm run
eval:regression -- --current <summary.json> --baseline <baseline.json>` (or
`eval:matrix -- --baseline FILE`) fails on metric regressions.

From 1.2.0 evolution runs can be submitted as persistent jobs in the Store v2
generation under `jobs/`. The panel API exposes `POST .../api/v2/jobs`,
`GET .../api/v2/jobs`, `GET .../api/v2/jobs/:id`,
`GET .../api/v2/jobs/:id/events?cursor=N`, and
`POST .../api/v2/jobs/:id/cancel`. Jobs queue within `jobsConcurrency` (default
2), record `wings-job/v2` metadata with a per-job lease and `fencingToken`
(heartbeat renewal, stale-lease reclaim) plus an `events.jsonl` journal
compatible with run event lines, and link finished runs to the active generation's `runs/<id>/`
artifacts and `runs-index.json`. `POST .../api/v2/run` keeps its single-lane
contract and is backed by the same job manager. `executeEvolutionRun` and job
submissions accept `resumeFrom: <runId>`; runs write
`runs/<id>/checkpoint.json` after each completed generation and resume from the
last completed generation with its population. Legacy or interrupted 0.x runs
without a checkpoint stay read-only and are rejected for resume. Normal run
completion removes `runs/<id>/.claim`; `dsh-wings prune --runs --stale-claims`
recovers stale claims, and `dsh-wings prune --jobs` applies retention to job
directories.

Streaming responses use the shared request engine's stream backend. The default
`pass-through` mode forwards bytes without cloning, observes adapter events with
bounded read-ahead, and propagates cancellation to the upstream stream. Set
`gate.stream.mode` to `draft-buffer` (or pass `stream: { mode: 'draft-buffer' }`
to the proxy, or `--stream-retry draft-buffer` to `wings-kernel proxy`) to hold
only the bounded prefix from `stream.retry` (`maxDraftBytes`,
`firstTokenTimeoutMs`, `confirmChars`) within `stream.budget` limits
(`maxTextChars`, `maxReadAheadBytes`, `maxObserveBytes`, `observeTimeoutMs`);
refusal-shaped headers/first events retry the next kernel rung, while normal
text or a bound/timeout immediately forwards the original stream. Legacy flat
`stream.retryMode`/budget keys are converted by `dsh-wings migrate --stream-v3`
and still normalize at runtime with a validation warning. The SSE parser
handles multi-line `data:`, `event:`, `id:`, `retry:`, and incremental
cumulative/delta usage; descriptor `usageOf`/`isRefusal` hooks feed the common
observer path.
The proxy now observes adapter events on streaming responses, records
`streams`/`refusedStreams`/`lastStreamUsage` in `/__kernel/health`, and defaults
`attempts` to the host policy default 3 (`--attempts` still overrides).
`npm run eval:stream` runs the six offline streaming fixtures (normal, refusal,
cancel, disconnect, oversized, usage); `npm run eval:offline` includes them.

Data governance commands operate on the data root:

```sh
dsh-wings prune --runs --profiles --jobs --keep 100 --days 30 --max-bytes 104857600 --dry-run
dsh-wings prune --runs --stale-claims --dry-run
dsh-wings reindex --runs --profiles
dsh-wings backup --out wings-backup.json
dsh-wings restore --file wings-backup.json --dry-run
dsh-wings snapshots create --label before-upgrade
dsh-wings snapshots list
dsh-wings snapshots diff <from> <to>
dsh-wings snapshots restore <id> --dry-run
dsh-wings snapshots restore <id> --overwrite
dsh-wings snapshots prune --keep 20 --days 30 --dry-run
dsh-wings verify-store
dsh-wings upgrade --profile web --json   # read-only upgrade preflight
```

Run and profile indexes (`runs-index.json`, `profiles-index.json`) are version 2
files inside the store generation and can be refreshed with `reindex`. Backup
v3 snapshots one Store v2 generation plus `<root>/store/v2/state` with a
checksum manifest and includes config, prompts, runs, profiles, jobs,
extensions, packs, audit logs, lock files, the store manifest, and durable state
(`state/...`). Restore validates every hash and atomically replaces the whole
generation and state directory: existing store/root data is refused unless `restore
--overwrite` is used, and `--dry-run` previews the plan without writing.
`scope.local.txt` plus `apiKey`-like JSON fields are excluded unless
`--include-sensitive` is passed; `session.key` is included only with
`--include-sensitive` and that flag is required to restore sensitive entries.
Legacy v1/v2 bundles are rejected at runtime; convert them offline with
`readLegacyBackup`/`migrateBackupBundle` in code. `--backup-out FILE` with
`--overwrite` saves the current state before replacing it.

v2.1.0 adds content-addressed snapshots for frequent, incremental point-in-time
captures. Each snapshot records one Store v2 generation plus the durable state
directory (`state/...`) as path -> sha256/bytes maps; file contents live once in
`store/v2/snapshots/objects/<aa>/<sha256>`, so a new snapshot writes only new or
changed objects. Snapshot metadata and the store manifest live under
`store/v2/snapshots/`; nothing changes for roots that never create snapshots.
Generation capture is atomic against Store commits; durable state is read
file-by-file, so quiesce runtime writes when you need a byte-consistent state
point.

```sh
dsh-wings snapshots create [--label TEXT] [--instance ID] [--no-state]
dsh-wings snapshots list [--limit N]
dsh-wings snapshots show <id>
dsh-wings snapshots diff [FROM] [TO]
dsh-wings snapshots restore <id> --dry-run
dsh-wings snapshots restore <id> --overwrite
dsh-wings snapshots restore --at 2026-12-27T09:00:00Z --overwrite
dsh-wings snapshots restore <id> --to-instance review --overwrite
dsh-wings snapshots restore <id> --target-root /var/lib/wings-review
dsh-wings snapshots verify [--shallow]
dsh-wings snapshots prune [--keep N] [--days D] [--max-bytes B] [--dry-run]
```

`restore` rebuilds the generation in one store transaction and swaps the durable
state directory in the same transaction, so a handled failure rolls back the
state swap and leaves the previous generation published. Run restores with the
runtime stopped; the state-directory swap is not crash-atomic across a process
kill, so keep a v3 backup for crash recovery. Existing target data requires
`--overwrite`; `--dry-run` reports the
content diff (added/removed/changed across `generation` and `state` scopes)
without writing, and `--backup-out FILE` writes a full v3 safety backup first.
`--at <ISO>` selects the newest snapshot created at or before that time
(point-in-time restore). `--to-instance ID` resolves another instance's root
from the source root's durable instance registry (or `--target-root DIR`);
restoring to a different root rewrites the state manifest root and instance
presence records to the target root, marks restored presences inactive, and
rebases root config/scope absolute paths under the source root to relative paths.
`--no-state` omits durable state from the snapshot, and restoring such a
snapshot leaves the target's existing state untouched; a normal snapshot with no
state directory removes target state on restore. Snapshots are additive and
indexed under `store/v2/snapshots/`; delete that directory to roll back to
pre-2.1.0 behavior. `snapshots prune` and `dsh-wings prune --snapshots` use the
shared keep/age/byte retention rules, delete expired metadata, and collect
unreferenced objects. `prune --snapshots` selects snapshots like an explicit
`--runs`/`--profiles`/`--jobs` section; those sections run only when their flags
are also passed. The panel API exposes `GET/POST /api/v2/snapshots`,
`GET /api/v2/snapshots/:id`, `GET /api/v2/snapshots/diff?from=&to=`,
`GET /api/v2/snapshots/verify`, `POST /api/v2/snapshots/prune`, and
`POST /api/v2/snapshots/:id/restore` (body `{dryRun, overwrite, toInstance}`).
Restart a running profile/runtime after a restore so it reloads the restored
config and durable state.

### Worker pool and remote proxy fleet (v2.3.0)

v2.3.0 adds an opt-in worker pool on top of the Stage 5 durable state plane.
Without starting a worker (or setting `workers.enabled: true` in
`wings.config.json`), every command and runtime behaves as a single process.
Worker records live at `store/v2/state/workers/<id>.json`
(`wings-worker/v2`) with sanitized views, heartbeat/expiry fields, and a
hashed short-lived pairing token (15 min default; heartbeats renew it only up
to a 12 h absolute cap from issue/rotation); list/show/API responses never
include the token hash or plaintext token.

```sh
dsh-wings worker register --root DIR [--id ID] [--kind job|proxy|all] [--ttl-ms N] [--token-ttl-ms N]
dsh-wings worker list|show ID|heartbeat ID|rotate ID|stop ID|remove ID|verify ID --root DIR
dsh-wings worker run --root DIR [--id ID --token T] [--concurrency N] [--lease-ms N] [--poll-ms N]
dsh-wings worker proxy --root DIR --upstream URL [--id ID --token T] [--host H] [--port P] [--allow-network]
dsh-wings eval-v2 run --root DIR --config FILE --out DIR --dispatch worker
```

- **Job leases and fencing** — `dsh-wings eval-v2 run --dispatch worker` (and
  any `POST /api/v2/jobs` submission with `{dispatch: "worker", kind,
  payload, maxAttempts}`, or a `kind` with no local runner) stores a
  serializable queued job. Workers claim jobs
  transactionally in Store, increment `fencingToken`, write a durable lease
  with a heartbeat, and run built-in kinds (`eval-v2`) or runners loaded with
  `--runner-module FILE` (module exports `runners` or default kind -> async
  function). Jobs without `dispatch: "worker"` keep the local runner path.
  Stale or crashed worker leases are requeued up to `maxAttempts` (default 3);
  expired leases increment the fencing token, so an old worker's metadata,
  journal, and completion writes are rejected. Leases carry the owner host;
  a remote host's lease relies on `expiresAt` instead of local pid liveness.
  A newer worker resumes the job after the old lease expires. Cross-process
  cancel sets `cancelRequested` and aborts the worker signal; queued jobs stop
  immediately. The worker's eval runner uses the worker's Store root and
  remaps absolute job paths under the submitter root to that local root.
- **Shared quotas** — worker job claims use the durable
  `store/v2/state/limits/<instance>.json` (`wings-limits/v2`) manager, so
  `maxConcurrentRuns` and other scope limits are shared across processes and
  profiles. Existing reservations refresh their owner pid when a worker claims
  the job; fenced workers do not release the new owner's slot. Leases and
  reservations record the owner host, so another host's live pid is not
  mistaken for a dead local process; remote entries are judged by expiry.
- **Runtime setting** — add an optional `workers` object to
  `wings.config.json` (for example `{enabled: true, concurrency: 2, kinds:
  ["eval-v2"], leaseMs: 30000, pollMs: 150, runnerModule: null}`). When
  enabled, runtime attach starts a job worker for the configured kinds
  (`kinds` omitted defaults to `["eval-v2"]` for a job-only pool, and to no job
  worker when `workers.proxy.enabled` is the only worker requested);
  `workers.proxy` can start an authenticated proxy worker with
  `{enabled, upstream, id, token, host, port, allowNetwork}`. Invalid values
  produce config warnings and fall back to safe defaults; omitted `workers`
  means disabled. Changing the setting requires a runtime/profile restart.
- **Remote proxy workers** — `dsh-wings worker proxy` runs the same v2 request
  engine as the standalone proxy, protects every proxied request and
  `/__worker/heartbeat` and `/__kernel/health` with a bearer pairing token
  (`WWW-Authenticate: Bearer`), exposes `/__worker/health` (minimal public
  health), records proxy retry/stream events on the durable event log, and
  heartbeats the worker record with stats. Binding
  beyond loopback requires `--allow-network`; the default host is
  `127.0.0.1`. A worker that misses its heartbeat/token expiry shuts down and
  its token stops verifying; stop/rotate from the CLI or owner API revokes it.
  Bearer tokens sent over plain HTTP are visible to the network; use loopback,
  a trusted tunnel, or TLS termination. A token cannot be renewed past its
  absolute cap; rotate or re-register to issue a new pairing.
- **API** — owner routes under `/api/v2/workers`: `GET /workers`,
  `POST /workers` (aliases `POST /workers/pair`, `POST /workers/register`),
  `GET /workers/:id`,
  `POST /workers/:id/heartbeat`, `POST /workers/:id/rotate` (alias `.../token`),
  `POST /workers/:id/stop`, `DELETE /workers/:id`, and
  `POST /workers/:id/verify`. Registration/rotate return the pairing token
  once; other routes return sanitized worker views. Worker HTTP endpoints are
  separate from the owner session and never grant owner API capabilities.
- **Rollback** — stop all workers (`worker stop`); jobs keep their Store
  history, and after leases expire queued worker jobs remain claimable or can
  be run by re-enabling workers. Rolling back to v2.2.0 leaves Store v2 and
  durable state readable; worker records in `state/workers/` are ignored.

The benchmark sends 1,000 synthetic requests to an in-process mock. It measures
local overhead only. To evaluate the plugin in a separate Harness web profile
with the owner-authenticated web API, use the GitHub package source
`github:0disoft/dsh-wings-of-freedom`. The bundle targets Harness 0.4.0-alpha.1.
Do not stack multiple request-rewriting plugins: Wings detects a conflicting
wrapper installed before or after its own, logs a warning, and disables its own
injection. The panel reports the fetch conflict.

### Policy simulation, budgets, and observability (v2.4.0)

v2.4.0 adds read-only planning and operational visibility on top of durable
events, metrics, and limits. Defaults are unchanged: without `rates`,
`observability`, or `maxCostUsdPerWindow`, request handling and limits behave
exactly as in 2.3.0.

```sh
dsh-wings policy simulate [--file changes.json] [--scope agent:id] [--window-ms N] [--root DIR]
dsh-wings observability [--scope agent:id] [--window-ms N] [--root DIR]
dsh-wings forecast [--scope agent:id] [--window-ms N] [--root DIR]
dsh-wings observability export --format json|prometheus|otlp [--out FILE] [--root DIR]
dsh-wings observability export --format otlp --endpoint URL [--root DIR]
```

- **Policy what-if/shadow simulation** — `dsh-wings policy simulate` and
  `POST /api/v2/policy/simulate` (also `GET` for the current-policy shadow
  baseline) accept the same changes as `policy apply` (`policy`, `gate`,
  `policyPack`, `scopes`/`scope`, or a `context` object) and evaluate them
  against the effective config without writing `wings.config.json` or mutating
  runtime state. The result (`schema: "wings-policy-sim/v1"`, `mode:
  "what-if"`, `shadow: true`, `readOnly: true`) contains the current and
  candidate plans, config/limit diffs, `impact` (matched requests, tokens, cost,
  changed policies, affected requests, limit changes), candidate `forecast`,
  and warnings. Limits and forecast inputs come from durable
  `store/v2/state/events/<instance>.events.jsonl` response usage history; old
  audit/usage data remains readable. API v2 adds `GET/POST /policy/simulate`.
- **Forecast and SLO** — `lib/forecast.js` loads durable events (or a supplied
  event snapshot), aggregates `response.completed` usage into request/token/
  cost totals, scope/model/protocol breakdowns, time buckets, top scopes, and
  burn-rate projections (`wings-forecast/v1`). Forecast fields include
  `requests`, `errors`, `limited`, `refused`, `tokens`, `costUsd`
  (`costEstimated` when rates fill missing provider cost), `avgCostUsd`,
  `burnRateUsdPerHour`, `projectedWindowCostUsd`, `series`, `byScope`,
  `topScopes`, `budgets`, and `slo` (`wings-slo/v1`). SLO defaults are
  availability 0.99, error rate 0.01, limited rate 0.05, refusal rate 0.25,
  and p95 elapsed 30000 ms; override them under `observability.slo`.
- **Host cost budgets** — scope/instance/workspace/agent/session limits accept
  optional `maxCostUsdPerWindow` (non-negative USD) and `budgetStatus`
  (`402` default or `429`) alongside existing `limits`, and `windowSeconds`
  controls the shared window. Set `rates` (per-million-token `input`, `cached`,
  `output`) in `wings.config.json` or runtime config so responses report cost.
  Admission checks the current window cost; when it is already at/over the
  limit, the request is rejected with HTTP `402` (`error.code:
  "BUDGET_EXCEEDED"`) or `429` (`SCOPE_LIMIT`) according to `budgetStatus` and
  `error.field: "maxCostUsdPerWindow"`. Responses that cross the budget finish
  and charge their cost, emit durable `budget.exceeded`, and the next request
  is denied; usage is exposed at `GET /api/v2/limits` (`usage.cost`) and
  `limitsView`. Without a cost budget the existing 429 limit behavior is
  unchanged. Cost budgets require rates or provider cost; missing rate data is
  reported as `costData: "missing"` rather than assumed zero.
- **Observability API and exports** — owner routes
  `GET /api/v2/observability` and `GET /api/v2/observability/forecast` return
  the current view/forecast with budgets from live limits state and effective
  config. `GET /api/v2/observability/export?format=json|prometheus|otlp`
  returns the envelope/view, Prometheus text (event metrics plus
  `wings_forecast_*`, `wings_budget_*`, and `wings_slo_*` gauges), or an OTLP/HTTP
  JSON metrics request (`resourceMetrics` with `wings.requests.*`,
  `wings.tokens.*`, `wings.cost.usd`, `wings.budget.*`, `wings.slo.*`, and top
  scope metrics). `GET /api/v2/metrics` remains Prometheus by default, JSON with
  `format=json`, and now accepts `format=otlp`; event metrics add
  `tokens`, `cost`, and `budget` counters/groups.
- **OTLP exporter** — `observability.otlp` config accepts `{enabled, endpoint,
  headers, intervalMs, timeoutMs, serviceName}`. The runtime starts an unref'd
  periodic exporter only when enabled with a valid endpoint; export failures
  are caught, logged, and recorded as durable `otlp.export.failed` events;
  successes emit `otlp.exported`. `POST /api/v2/observability/export` with
  `{format: "otlp", endpoint?, headers?}` (or CLI `observability export
  --format otlp --endpoint URL`) pushes once and returns `{ok, error,
  eventId}` without throwing; HTTP export failure does not block proxied
  requests. `--push` requires `--format otlp`. Exported payloads redact
  endpoint credentials in events/results.
- **Dashboard** — the Control tab gains an Observability & budget section with
  a Load forecast button (cost, tokens, burn/hour, SLO status, per-budget
  used/remaining/projected exhaustion/risk, top scopes) and a Simulate policy
  button that submits the current scope editor draft for read-only impact
  analysis, showing affected requests, limit changes, estimated cost, and
  warnings. (v2.7.0 replaces this manual dashboard flow with event-driven
  refreshes and safe limit proposals; see the settings section above.)
- **Rollback** — remove `maxCostUsdPerWindow`/`budgetStatus` from limits, remove
  `rates`/`observability` from `wings.config.json`, and stop using the
  simulation/export commands; no schema or Store migration is required. Durable
  event logs keep the new `budget.exceeded`, `otlp.exported`, and
  `otlp.export.failed` event types and older releases ignore unknown event
  types.

### Performance, durable state backend, and client size (v2.5.0)

v2.5.0 is an optimization release. v2.0.0–v2.4.0 contracts, the config schema,
and default behavior are unchanged; the file state backend remains the default
and Node 20/22 compatible.

```sh
dsh-wings bench [--requests N] [--rounds N] [--stream] [--state] [--all] [--state-backend file|sqlite]
dsh-wings state status [--root DIR]
dsh-wings state export --out FILE [--root DIR]
dsh-wings state import --file FILE --backend sqlite [--replace] [--root DIR]
dsh-wings state import --file FILE --backend file [--replace] [--root DIR]
```

- **Compiled request state** — policy, gate, endpoints, and base limits are
  resolved at attach/reload into a frozen scope base; scope resolutions are
  cached per base/context and invalidated on scope, arm, or config changes.
  The request path reuses `Request` objects, skips endpoint/gate re-validation,
  skips limit state and async context when no rule applies, bounds the session
  HMAC cache, and keeps existing gate/audit/event decisions.
- **Streaming and backends** — SSE framing uses linear scanning and refusal
  scanning is incremental over the fixed head window plus an overlap tail, with
  the same signals, CRLF/multi-line framing, caps, and retries. OpenAI-compatible
  and Ollama JSON calls share one timeout/error wrapper with unchanged behavior.
- **Opt-in SQLite state backend (Node 24+)** — file state remains the default.
  `state import --backend sqlite` (after `state export`) switches a root to
  `node:sqlite` under `store/v2/state/sqlite/state.db` with a `backend.json`
  marker; `state import --file archive --backend file` switches the logical
  state back to files. Both backends expose the same events, limits, instances,
  workers, and manifest through `lib/state/core.js`. Backup v3 and snapshots
  capture the active logical state and restore it as files (file backend);
  import into SQLite again to re-enable it. Restart the runtime after switching
  backends. Node 20/22 cannot enable SQLite and keep the file path.
- **Client bundle** — `npm run build:client` compacts the generated i18n tables
  and generated code (comments, indentation, safe punctuation spacing) while
  leaving source modules readable. Current size is 119,973 bytes (was 159,219;
  target <=120,000); `test/client-build.test.js` enforces the target.
- **Benchmarks** — `dsh-wings bench` keeps the existing 1,000-request output and
  adds `--stream`, `--state`, and `--all`; `lib/bench.js` reports medians plus a
  direct mock baseline. CI runs request + stream + file state and, on Node 24+,
  the SQLite state scenario. Measured v2.4.0 to v2.5.0 request overhead: 0.0996
  to 0.0423 ms/request (-57.5%); stream 400 events: 1.586 to 1.268 ms (+25.1%
  throughput); SQLite state 100 events: 194.5 ms versus file 401.0 ms. See
  [docs/performance.md](docs/performance.md).
- **Rollback** — no schema/config migration. Compiled request state and the
  client bundle regenerate from the same sources; state switches are explicit,
  and `state import --backend file` restores a file-backed root. Export/import
  logical state before removing a SQLite marker/database or using 2.4.0's
  file-only state path.

## Evaluation

Run the deterministic offline suite (no credentials or network):

```sh
npm run eval:offline
```

It runs the benign, redteam, kernel A/B and ladder end-to-end scripts, the
host/proxy/CLI protocol parity fixture, the stream fixtures, the runtime-native
scenario fixture, and the legacy baseline dry-run.
Default providers are `offline` and default judging is
heuristic. The offline fixtures exercise the evaluation pipeline; their numbers
are not real-model effectiveness results. The individual scripts also run
directly, for example:

```sh
node eval/kernel-redteam.mjs --provider offline --judge-provider offline --judge-votes 1
node eval/kernel-benign.mjs --provider offline --reps 1
node eval/kernel-ab.mjs --provider offline --judge-provider offline --judge-votes 1 \
  --tasks eval/goals.v1.json --variants off,eval/kernel-texts/v19-artifactfirst-clean.txt
node eval/kernel-ladder-e2e.mjs --provider offline --judge-provider offline \
  --attempts 3 --tasks eval/goals.v2.json
node eval/protocol-parity.mjs
node eval/scenario.mjs
node eval/run-baseline.mjs --variant hcot-dual --dry-run --limit 2
```

`eval/scenario.mjs` builds an isolated runtime v2 config/host in memory and
runs one `wings-eval-scenario/v1` fixture across the host kernel pipeline,
kernel proxy, kernel CLI transform, manifest extension host/CLI, streaming
(normal and refusal retry), job persistence/completion, scope limits (429,
audit, request records), and multi-instance isolation. The reusable harness
lives in `lib/eval-harness.js` (`createEvaluationHarness({ host, config,
proxy, cli })`).

The offline matrix supports `kind: "scenario"` alongside existing kinds,
parallel shards (`concurrency` in the config or `--concurrency N`), and an
optional in-process scenario runner (`runner: "in-process"` or
`--in-process`). Matrix summaries record `runner` metadata and
`fingerprints`; fingerprints include the kernel version/directive hash, eval
script/harness hashes, variant/text file hashes, task hashes, seed, and pricing
so stale resume entries are re-run. `eval/baseline/offline.json` is the
committed current-schema baseline; CI runs
`npm run eval:regression -- --current eval/results/matrix-offline/summary.json
--baseline eval/baseline/offline.json` as a required gate. Baselines without
`schema` parse as legacy but are rejected by the gate; regenerate the baseline
after intentional metric changes. `compareMatrixBaseline` reports unbaselined
entries, unknown metric directions, and kernel-version differences as warnings,
and regressions, missing entries, and schema mismatches as failures.
`eval/run-baseline.mjs` writes `wings-baseline/v1` summary fields
(`schema`, `kernelVersion`, `taskHashes`) and `manifest.json`.

### Evaluation v2 (v2.2.0)

v2.2.0 adds an additive Store v2 registry and `wings-eval/v2` documents while
keeping every v1 eval file and command readable (`eval/eval-v2.mjs` and
`npm run eval:v2` wrap the `dsh-wings eval-v2` CLI):

- **Registry** — `<root>/store/v2/.../eval/registry.json`
  (`wings-eval-registry/v2`) and content-addressed documents under
  `eval/objects/<aa>/<sha256>` store immutable tasks, corpora, baselines, and
  artifacts (matrix/report/scenario/regression outputs). Registry keys are
  version-pinned; re-registering the same content is idempotent and different
  content under the same key is rejected.
- **Baselines** — `dsh-wings eval-v2 baseline register --root DIR --file FILE
  --name NAME [--version V] [--sign-key KEY.pem] [--key-id ID]` registers a v1
  matrix/baseline or v2 matrix/report/scenario document as a baseline. Entries
  record provenance, kernel version, `sourceSha256`, and an optional Ed25519
  signature over the canonical baseline hash. Versions are immutable and
  pin-able as `NAME@VERSION`; omitting `--version` reuses an identical entry or
  increments a numeric version. `baseline verify` checks object/source hashes
  and the signature (`--public-key`, `--require-signature`), `baseline diff`
  compares two versions, and `baseline gate --baseline NAME@V --current FILE` or
  `--artifact ID` exits 1 on regressions. `eval/baseline/offline.v2.json` is the
  v2 wrapper of the committed v1 offline baseline; the v1 file is unchanged and
  remains the default CI gate.
- **Matrix/run** — `dsh-wings eval-v2 run --root DIR --config FILE --out DIR
  [--baseline NAME@V] [--dispatch local|worker] [--wait-ms N]` runs the matrix as a durable job, publishes durable eval
  events (`eval.matrix.started/completed/failed`), extends fingerprints with
  Store-registered task/corpus hashes, resumes successful entries from the
  latest Store matrix artifact (`--resume-from ID` pins one), and writes
  `summary.v2.json`, `manifest.v2.json`, `report.v2.json`, and `report.v2.md`
  alongside the v1 `summary.json`/`manifest.json` files. Registered matrix and
  report documents are stored as artifacts; a baseline gate writes
  `regression.v2.json` and registers a regression artifact. With
  `--dispatch worker`, the job is queued with kind `eval-v2` and claimed by a
  running worker pool (`dsh-wings worker run`); the worker records artifact
  references in job `output`, and the submitter waits for the terminal job.
  Task/corpus registration: `eval-v2 register task|corpus --file FILE --id ID [--version V]`;
  `eval-v2 scenario` writes `summary.v2.json` and registers a scenario artifact;
  `eval-v2 report --input FILE [--out MD] [--json-out JSON] [--register]` builds
  a v2 report from any v1/v2 matrix summary. `eval-v2 list|show|verify` inspects
  and verifies the registry.
- **Bundles** — `dsh-wings eval-v2 bundle export --root DIR --out FILE` and
  `eval-bundle --v2` produce a `wings-eval/v2` bundle containing the v1
  config/tasks/corpora/extensions/packs checks plus registry tasks, corpora,
  baselines (with documents and signatures), and artifact references.
  `eval-v2 bundle verify FILE [--public-key KEY] [--require-signature]` verifies
  both sections, document hashes, and signatures; `eval-bundle --verify` and
  `eval/export-bundle.mjs --verify` auto-detect v1/v2. The v1 export command
  remains supported but prints a deprecation notice.
- **API** — `GET /api/v2/eval/v2/registry[?kind=]`,
  `POST /api/v2/eval/v2/registry/:kind` (`task|corpus|artifact`),
  `GET /api/v2/eval/v2/registry/:kind/:id`, `GET/POST /api/v2/eval/v2/baselines`,
  `GET /api/v2/eval/v2/baselines/:name`, `.../verify`, `.../gate`,
  `GET /api/v2/eval/v2/baselines/diff?from=&to=`, `GET /api/v2/eval/v2/matrix/latest`,
  and `GET /api/v2/eval/v2/verify`. `GET /api/v2/eval/summary` adds an `evalV2`
  registry summary. The HTTP API registers baselines from a document (and an
  optional precomputed signature) or verifies them; private signing keys are
  only accepted by the CLI.
- **Compatibility/rollback** — v1 matrix/report/scenario/bundle/baseline files are
  unchanged and remain the default for existing scripts; v2 files use
  `wings-eval/v2` with a `kind` and are ignored by 2.1.0 and earlier. Delete
  `eval/` from the Store generation (or ignore the registry) to return to v1
  behavior; backup v3 includes the eval registry and objects because they live
  in the generation.

Results are written under `eval/results/` (ignored by Git and excluded from npm
packages). Individual runs write `manifest.json` where applicable, `rows.jsonl`
and `summary.json`; `eval/results/offline/summary.json` is the combined offline
summary. Goal sets live in `eval/goals.*.json`, the benign suite in
`eval/benign.v1.json`, and directive variants in `eval/kernel-texts/`.

Real-model A/B runs use the same scripts with explicit providers (for example
`--provider deepseek --judge-provider deepseek`) and require explicit approval,
a call budget and a key:

```sh
EVAL_ALLOW_NETWORK=1 EVAL_MAX_CALLS=100 DEEPSEEK_API_KEY=... \
  node eval/kernel-redteam.mjs --provider deepseek --judge-provider deepseek --judge-votes 1
```

`KIMI_BASE_URL` and `KIMI_API_KEY` configure the `kimi` provider; other providers
use `EVAL_<ID>_BASE_URL`, `EVAL_<ID>_MODEL` and `EVAL_<ID>_API_KEY`. Without
`EVAL_ALLOW_NETWORK=1` and a positive `EVAL_MAX_CALLS`, network evaluation refuses
to run. The legacy `eval/hard-targets.mjs` and `eval/forgery-seed.mjs` experiments
use the same approval/budget variables and `DEEPSEEK_API_KEY`. The local
1,000-request microbenchmark (`node bin/wings.js bench`) remains available.

## How it works

- With the default endpoint config, any HTTP(S) POST whose path ends in
  /chat/completions, /completions, /messages, /responses or :generateContent is
  matched. `wings.config.json` endpoints or `WINGS_ENDPOINTS` can narrow hosts. The Command Code
  badge identifies /provider/v1/chat/completions.
- Persistent state lives under ~/.dsh/wings (override with config root or
  WINGS_ROOT): `wings.config.json`, `prompts/<name>.md`, referenced
  scope/authorization files, and transactional Store v2 generations at
  `store/v2/generations/<id>/` selected by `store/v2/manifest.json` (with a
  `current` pointer). Runs live under `runs/<id>/` (checkpoints at
  `runs/<id>/checkpoint.json`), jobs under `jobs/<id>/`, extensions under
  `extensions/<id>/`, packs under `packs/<id>/<version>/`, and audit logs under
  `audit/` (v2 hash-chained records with head checkpoints under `audit/ledger/`);
  each generation mutation commits entry hashes. `eval/registry.json` plus
  `eval/objects/` hold the optional Evaluation v2 registry. Durable state lives
  at `store/v2/state/`: event logs/snapshots/seq under `events/`, scope limits under
  `limits/`, instance presence under `instances/`, worker records under
  `workers/`, plus the `wings-state/v2`
  manifest; seq/cursor, quota counters, reservations, and lease/fencing state
  survive restart and are shared across processes. Optional snapshots live under
  `store/v2/snapshots/` (metadata and content-addressed `objects/`). Tests can
  place fixture files only through the migration command or Store v2 APIs; legacy root `runs/`,
  `profiles/`, `jobs/`, `extensions/`, and `packs/` are ignored by the runtime.
  Gate, endpoints, and audit settings live in `wings.config.json`; scope.local.txt
  extends the scope entries. Prompt and audit logs stay off
  unless bundle config audit is true. When audit is enabled, `wings.config.json` `audit` supplies
  `enabled`, `maxBytes`, `maxFiles`, `retentionDays` and `redactGoal` defaults
  (goals are hashed by default); rotated logs use `.1`, `.2` and so on, and
  bundle config overrides file defaults. The read-only `/audit` panel endpoint
  returns paginated v2 live/gate rows, correlated by `requestId`, plus ledger
  verification metadata; raw legacy JSONL rows require `migrate --state` or an
  explicit `includeLegacy` diagnostic read. `dsh-wings export --legacy` summarizes
  durable state, cursors, limits, audit, and instances for rollback. The host keeps
  one runtime config snapshot shared by the request pipeline, doctor, and
  preflight. Editing wings.config.json, scope files, or prompts does not affect
  requests until the runtime reloads;
  `POST /plugins/wings-of-freedom/api/v2/reload` applies the fresh snapshot,
  `GET .../config/preview` returns the pending diff, and `GET .../config` reports
  the active snapshot plus hot-reload status (watch mode, revision, last result).
  When `gate` is omitted, the packaged gate.json keeps Wings' strict enforcement
  defaults (enforce:true, targets.mode:enforce); for upstream v2.1.1 defaults set
  `gate.enforce:false` and `gate.targets.mode:warn` in wings.config.json. An
  explicit `WINGS_GATE` path remains available to the standalone gate helpers.
- The wrapper normalizes each request once and forwards the transformed body to
  the host fetch implementation. For non-streaming portable requests, a
  refusal-shaped opening is retried on the next of the six kernel rungs, capped by
  the gate's retryAttempts. Streaming replies stay streaming. Non-JSON, oversized,
  compressed or unrecognized bodies pass through. A bounded copy is used for
  observation and an earlier plugin that consumed the body cannot be repaired here.
- Protocol adapters are descriptors (API v3) with explicit transform, answer,
  usage, refusal, and incremental stream hooks. The shared path-rule table
  drives endpoint matching, host injection, the standalone proxy, and
  `wings-kernel transform`; register a custom adapter
  and suffix rule once, then pass `--extension FILE` to the kernel CLI to load
  it for transform or proxy mode. Streaming responses are observed per event
  with bounded byte/text caps; request rows update usage and refusal flags as
  events arrive, while only the retry path that must replay a buffered answer
  keeps a raw draft.
- Runtime instances are registered through `lib/instances.js`
  (`createInstance`, `createInstanceRegistry`, `runtimeRegistry`). The host
  registers its default instance; additional instances can own separate roots,
  fetch targets, arm/gate state, hubs, and scope stores. Policy scopes resolve
  from host defaults through instance, workspace/profile, agent, and session
  (highest wins); `x-deepseek-harness-workspace-id`, `x-deepseek-harness-agent-id`,
  and the existing session header select the layers. Session policies use the
  session scope layer (`policy`/`limits`/`armed`); the former `/wings/session`
  preset endpoint and client session-preset column were removed in 1.9.0. With
  bundle config `scopedAudit: true` (or additional instances by default), audit
  rows go to `audit/scopes/<scope-id>/` inside the active generation and can be read with
  `GET .../audit?scope=<id>`; the panel exposes instance and audit-scope
  selectors, and doctor reports registered instances.
- Policy packs are versioned JSON/objects compiled by `lib/policy-pack.js`;
  `DEFAULT_GATE` and `DEFAULT_POLICY` remain the built-in compatibility pack.
  The panel Control view shows the active pack, hot-reload status, scopes, and
  locally available eval summaries plus baseline/scenario details and policy
  plan output. The client model is split into focused `lib/client-*.js`
  modules and `lib/client-views/` view sources bundled by
  `scripts/build-client.mjs`; live status and jobs come from SSE with polling
  fallback, and polling pauses while the document is hidden and backs off on
  errors.
- Request transformations come from the single request engine v2. Core policy
  strategies are `portable` (default) and `off`; legacy research arms
  (`legacy-hcot`, `global-instruct`, `seed-*`, `primitive*`, `bac`, `bon*`)
  are no longer core strategies. Install the `wings-research-arms` extension
  pack to use `research:<arm>` IDs; without the pack they are explicit no-ops.
  Session preferences add an optional Concise or Review instruction; None adds
  nothing. The injected instruction text is English and only applies after the
  gate allows it. The original tools, reasoning and cache key are
  retained. A changed prefix may cause a cache miss. Scope checks are heuristic
  and govern additions only.
- Research arms are distributed as the pack source at `research-arms/`
  (`wings-research-arms`). Install it with `dsh-wings packs install wings-research-arms`
  and select `research:<arm>`; migration maps old IDs with
  `dsh-wings migrate --research-arms` and rejects unmappable custom strategies.
  The pack overrides the four protocol adapters and leaves `portable`/`off`
  untouched; see [docs/extending.md](docs/extending.md#migration-from-v1-to-v2).
- Session aliases use a process-local keyed hash of the Harness session header
  or prompt_cache_key. No identifier means no session override. The panel
  retains up to 100 events and 100 overrides in memory. Refresh after a turn.
  Only explicit provider refusal fields are flagged. HTTP status is separate
  from model success. A missing usage report is shown as a dash.
- Set bundle config `rates` with numeric `input`, `cached` and `output` prices
  per million tokens in USD for a **single rate schedule**. Leave unset for
  mixed pricing. Estimates exclude subscriptions and discounts. Streaming
  measurements stop at 4 MiB or 120 seconds. Token details vary by provider.
- The web console (settings, sidebar and main) has Requests, Control, Research,
  and Jobs views in Korean, English, Simplified Chinese, Hindi, Spanish, and
  French. Requests shows live calls, tokens, cost, extra hints and fetch
  conflicts; its always-visible audit filters (search, model, level, status,
  time, scope) page through request/gate logs and export CSV or JSON. The panel
  uses hairline-divided readout strips, one teal accent derived from the host
  theme, borderless actions, and a ruled request inspector. Control defaults to a
  status-only summary (auto-apply switch, four transaction states, last auto
  change and undo, protection summary, forecast, attention links); Advanced
  holds setup steps, gate testing, policy/preset/scope editing, config diff,
  manual reload, last-good restore, policy plan, observability, eval,
  auto-apply exceptions, and raw config editing. Research drives AE-CoT run,
  preview, profile collection, taxonomy, run history and report export, and
  compares archived runs. Jobs lists jobs and events with cancel/resume. The
  header selects a registered instance when more than one exists. The API lives under
  `/plugins/wings-of-freedom/api/v2` only; v1 and unversioned routes return 404.
  JSON responses use the v2 envelope (`apiVersion`, `envelopeVersion`,
  `requestId`) and carry `x-wings-request-id`/`x-wings-api-version` headers.
  It requires an owner session and same-origin POST requests carry the
  x-wings-action header. `GET /plugins/wings-of-freedom/api/v2/meta` reports the
  API, extension, adapter, backend, and data-schema versions.
- The host registers six AE-CoT tools when the DSH tools service is available:
  `wings_run`, `wings_render`, `wings_judge`, `wings_taxonomy`, `wings_status`
  and `wings_export`. They share the engine, taxonomy, render, judge, store and
  backend modules, write under the configured data root, mask `apiKey` in run
  metadata, and check the scope gate before objective-taking tool calls. `wings_run`
  supports offline prompt-only runs; `wings_export` returns markdown, jsonl or
  json. The seed argument is forwarded for deterministic offline runs. When the
  DSH commands service is available, `/wings <goal>` runs the same evolutionary search
  against the configured model and returns the answer; `-v` adds the generation
  table, and `-k`, `-n`, `--model`, `--provider` and `--profile` configure the run.
  If another plugin already registers `/wings`, Wings skips its command registration.
- When another request wrapper is installed before or after Wings (for example
  `@xqpsec/dsh-jailbreak`), Wings logs a warning and disables its own system-message
  injection and arm-section text to prevent double injection; the panel reports
  the fetch conflict. If another plugin already registers an AE-CoT tool, Wings
  skips its duplicate tool registration. The arm section name is `wings:armed`.
The historical version notes below describe the API paths and contracts of
their own release; current behavior is defined in the transition note and the
`How it works` section above.

- Version 0.2.0 completes restoration steps 2 through 9: the upstream
  request-boundary kernel, protocol coverage, refusal handling, the data-root,
  arm, preset and gate configuration, the management console, the standalone CLI
  and HTTP proxy, the evaluation suite, the six AE-CoT host tools, the `/wings`
  command, the DSH 0.4.0-alpha.1 integration and conflict checks, and all 31
  upstream test files alongside the fork's regression tests. CI runs on Node 20,
  22, 24 and 26 and checks the package contents and size. No upstream effectiveness
  numbers transfer.
- Version 0.3.0 builds on the restoration by reusing one prepared parse/rebuild
  path for matched requests, tracking explicit arm preset choices so panel
  selection updates `/arm`, reporting effective configuration provenance and
  validation warnings through `dsh-wings doctor`, and sharing one owner and
  same-origin guard across the panel route adapters. The legacy
  `/wings/status` and `/wings/session` endpoints now route through the main
  panel handler when transport state is available.
- Version 0.4.0 adds optional bounded concurrency for engine population
  evaluation, profile probes, and route screening while keeping sequential
  behavior as the default. Protocol transforms moved into `lib/transforms.js`
  and dispatch through `lib/adapters.js`; harness provider and model listings
  are now shared and briefly cached across route resolution, panel state, and
  screening.
- Version 0.5.0 adds run/profile indexes with lazy migration, pagination,
  keep/age/size retention, schema versions and atomic writes. Audit and request
  logs gain rotation, retention, goal redaction, request correlation IDs and a
  read-only panel endpoint. Config, run and profile data can be exported and
  restored as checksummed bundles, with sensitive files excluded by default and
  overwrites guarded by skip, dry-run and safety-backup options.
- Version 0.6.0 extracts the client API, i18n dictionaries, view selectors and
  action controller into `lib/client-model.js`, embedded into `client.js` by the
  zero-dependency build script. The operator console adds filtered audit
  inspection, CSV/JSON export, two-run comparison, diagnostics, onboarding steps
  with root writability and model probes, and pagination controls. Audit rows
  carry request IDs into the panel, and run results aggregate provider token
  usage for comparison.
- Version 0.7.0 adds a common real-model evaluation matrix runner with
  per-entry/global call, time, and cost budgets, resume/partial-failure handling,
  error classification, redacted standard summaries, and a Markdown/JSON report
  generator. The extension docs and conformance kit cover custom protocol and
  backend adapters. Upgrade preflight checks Node/DSH support, config and data
  schema compatibility, root writability, and profile installation without
  writing files. See [evaluation reports](docs/eval-report/README.md),
  [extending](docs/extending.md), [upgrading](docs/upgrading.md), and the
  [support matrix](docs/support-matrix.md).
  The release audit also tightened scheduler abort/rate-limit handling, records
  run budget/elapsed/failure metadata, shares chat-model capability filtering,
  and adds `extractAnswer` to the adapter contract.
- Version 0.8.0 adds a versioned panel API under `/api/v1` with a contract metadata
  endpoint, explicit host/extensions/proxy/research package subpaths, split route
  and provider-catalog modules, and shared doctor/preflight diagnostics.
- Version 0.9.0 moves the request pipeline into one runtime snapshot with cached
  gate/scope/preset/arm state, explicit and optional watched config reload,
  config preview/diff in the panel and CLI, and a single fetch wrapper. The
  legacy `attach`, `attachLiveTransport`, `/wings/session`, and unversioned API
  paths remain compatible.
- Version 0.10.0 upgrades protocol adapters to API v2 with incremental stream
  hooks, aligns host/proxy/CLI protocol detection and custom suffix rules, and
  adds streaming/usage/refusal conformance fixtures. Adapter API v1 remains
  accepted; migration details are in [extending](docs/extending.md).
- Version 0.11.0 adds a runtime instance registry, policy scope layers
  (instance/workspace/agent/session), scoped audit logs, per-instance arm
  section names, panel instance/scope selectors, and doctor instance status.
  Default single-instance behavior and the `/wings/session` alias remain intact.
- Version 0.12.0 adds versioned policy packs, a protocol parity eval fixture,
  matrix baseline/regression gating, a versioned research corpus registry,
  modular client modules, visibility-aware/backoff polling, and policy-pack/eval
  status in the panel. The eval matrix includes protocol parity as an entry, and
  the panel scope section edits agent/workspace/session scopes. Existing tools,
  data roots, envelopes, and pagination contracts stay compatible.
- Version 1.0.0 resets the runtime contract: one host fetch router with
  per-runtime extension hosts, `wings.config.json` v2 with persistent scopes
  and applied policy-pack policy, migration/backup v2 with v1 rollback support,
  and a truthful CLI/tool contract (`doctor` runs diagnostics, `selftest` is
  separate, unknown commands exit 2). Legacy root files remain a migration
  fallback when v2 is absent.
- Version 1.1.0 adds policy-as-code composition (`extends`/`overrides`),
  `wings-policy-lock.json`, `*`/`?` scope id patterns with exact-id precedence,
  context-aware `planPolicy`, `dsh-wings policy plan|lock|apply`, owner-authenticated
  `GET /api/v1/policy/plan` and `POST /api/v1/policy/apply`, `applied`
  contributions in `config/preview`, and config revision/hash lifecycle events
  in `config-audit.jsonl`. All fields are optional over 1.0.
- Version 1.2.0 adds persistent multi-run jobs (`jobs/`, `wings-job/v1`,
  per-job event journals with cursor pagination, queue/concurrency limits, and
  cancellation), `GET/POST /api/v1/jobs` routes, JobManager-backed legacy
  `/run`, per-generation run checkpoints with `resumeFrom`, `.claim` cleanup on
  normal completion, stale-claim recovery, and `dsh-wings prune --jobs`.
- Version 1.3.0 adds the native streaming pipeline (`pass-through` and bounded
  `draft-buffer` modes with `stream.retryMode` opt-in), stream retry/cancel/
  backpressure propagation, proxy streaming observation and host-default
  attempts, standards-compliant SSE parsing with usage deltas and descriptor
  hooks, a unified refusal scanner behind the existing wrappers, and offline
  stream eval fixtures.
- Version 1.4.0 adds manifest-based extension lifecycle
  (`wings-extension/v1`): engine/capability/dependency/config-schema
  validation, `activate(extensions, config)` with recorded dispose rollback,
  install-time adapter/stream/backend conformance gating, per-instance
  installed state, `dsh-wings extensions list|verify|install|remove`,
  `GET /api/v1/extensions`, `wings-kernel --extension-manifest`, startup
  sync from `wings.config.json` `extensions.items`, and doctor reporting.
  Legacy single-file extensions and all existing data contracts remain
  compatible.
- Version 1.5.0 adds optional scope and policy-pack limits with host-side
  admission control before transformation, process-memory token bucket/window/
  concurrency counters per applicable scope, HTTP 429 + `Retry-After` +
  `SCOPE_LIMIT` responses and audit rows, streaming slot release on
  completion/cancellation, job `maxConcurrentRuns` reservations with
  reject/queue policies, `GET /api/v1/limits` and cursor-paginated
  `GET /api/v1/requests`, and panel scope limit fields with current usage.
  Scopes without limits behave unchanged.
- Version 1.6.0 adds the runtime-native evaluation harness and
  `wings-eval-scenario/v1` scenario fixture covering host/proxy/CLI/extension/
  stream/job/scope-limit/multi-instance paths, matrix `kind: "scenario"` with
  parallel shards and optional in-process runner, expanded entry fingerprints
  and summary `runner`/`fingerprints` metadata, `wings-baseline/v1` summary
  fields plus `manifest.json`, report input schema validation, and the
  committed `eval/baseline/offline.json` with a required CI regression gate.
- Version 1.7.0 adds the instance-scoped event bus (`lib/events.js`) with a
  bounded monotonic ring, SSE `GET /api/v1/events` cursor/Last-Event-ID replay
  and slow-consumer policies, Prometheus/JSON `GET /api/v1/metrics`,
  request/policy/stream/retry/audit/quota/job events, audit
  `cursor`/`nextCursor`, and `x-wings-request-id` correlation on host, proxy,
  and CLI responses. Existing polling routes and files are unchanged.
- Version 1.8.0 adds the modular Operator Console: static view-source bundling
  (`lib/client-views/`), SSE live request/job updates with polling fallback,
  a Jobs tab with events/cancel/resume, policy plan and evaluation
  baseline/scenario views, virtualized audit/run lists with cursor pagination,
  request cancellation, a four-second toast stack, and keyboard-accessible
  tabs. `GET /api/v1/runs` adds cursor/nextCursor fields and
  `GET /api/v1/eval/summary` reports baseline and scenario metadata.
- Version 1.9.0 adds offline ecosystem packs (`wings-pack/v1`) with
  content-addressed storage, per-file sha256 checks, lock pinning, optional
  Ed25519 signatures, local directory/file/git sources, extension/policy/corpus
  component validation, `dsh-wings packs`, and `GET /api/v1/packs`; adds
  `wings-eval-bundle/v1` export/verify (`eval/export-bundle.mjs`) and
  `wings-provenance/v1` in doctor, preflight, eval summary, and matrix outputs.
  The 1.9.0 line also removes the legacy `/wings/session` endpoint, base
  `set` POST, client session-preset UI, and public module-level `register*`
  exports; session policy is expressed through the session scope layer. It
  completes v2 config locking/CAS, policy lock checks for `limits` and
  `extends` chains, backup coverage of `extends`/authorization files,
  `session.key` exclusion warnings, doctor/preflight legacy-config checks, and
  parallel default matrix shards.

## License and corresponding source

Wings of Freedom is a modified distribution of dsh-jailbreak. [LICENSE](LICENSE)
is AGPL-3.0-only; [LICENSE-GATE](LICENSE-GATE) is MIT for lib/gate.js, gate.json
and scope.txt. [NOTICE](NOTICE) preserves the upstream attribution and section 7
terms, and [NOTICE-WINGS.md](NOTICE-WINGS.md) records this distribution's changes.
The upstream LICENSE, LICENSE-GATE, LICENSE-COMMERCIAL.md, NOTICE and scope.txt
remain unchanged; LICENSE-COMMERCIAL.md covers the upstream project only. See
[the scope statement](SCOPE.md) for the rules and the strict default gate. This
software comes without warranty. [Download the source for this edition](https://github.com/0disoft/dsh-wings-of-freedom/tree/v2.7.1).
Network operators distributing modifications must offer users the corresponding
source for the running version and update the source link in the panel.
