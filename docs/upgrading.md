# Upgrading

## v2.7.1 — hardening, test coverage, performance, and refactors

v2.7.1 is a patch release on the v2.7.0 tree. The v3 config schema, API v2
envelope, Store v2, eval, worker, and existing routes are unchanged; no
migration is required. It includes request-boundary and console fixes,
state/quota hardening, broader regression coverage, durable path and budget
performance work, and shared-helper refactors. See `CHANGES.md` for details.

## v2.7.0 — settings simplification, transactional automation, and live insights

v2.7.0 is additive: the v3 config schema, API v2 envelope, Store v2, eval,
worker, and existing manual routes are unchanged, and no migration is
required. The package version moves to 2.7.0.

- Control now defaults to a status-only summary and opens Advanced for the ten
  original sections (all linked from the sticky section index) plus diff, manual
  reload, last-good restore, raw config editing, and auto-apply exceptions.
  The panel uses hairline-divided readout strips, one teal accent derived from
  host tokens, borderless actions, and always-visible audit filters. Automatic diagnostics, eval, policy pack,
  policy plan, simulation, forecast, and limit proposals refresh on entry,
  config changes, and events; the header Refresh also reloads settings state.
- Automatic settings are transactional in `lib/settings-apply.js`: writes
  serialize through `wings-auto.lock`, use temp+atomic replacement with
  revision/hash compare-and-set, and keep `wings-auto.json`,
  `wings-auto-pending.json`, `wings-auto-runtime.json`, and
  `wings-auto-last-good-*.json` in the data root. Provenance is stored in the
  state file; defaults fill only absent fields and never write on startup reads.
  Automatic writes reject protection weakening and user-owned field changes
  (`PROTECTION_WEAKENED`, `USER_SETTING_PRESERVED`, `POLICY_LOCK`).
- The auto-apply switch is on by default. Turning it off rejects automatic
  writes with `AUTO_DISABLED` while explicit manual arm, preset, policy,
  scope, gate, and raw-config actions continue to work. Corrupt state/journal
  files and unresolved recovery conflicts stop mutations with
  `RECOVERY_STOPPED` until `POST /api/v2/settings/recover` with
  `{"confirm":true}` validates the current config and clears the stop. The
  Advanced recovery button sends that confirmation; the panel and status also
  expose `wings-auto` state through `GET /api/v2/settings/status`.
- New owner routes: `GET/POST /api/v2/insights`,
  `GET/POST /api/v2/config/raw`, `POST /api/v2/settings/exceptions`, and
  `POST /api/v2/settings/auto`. Raw edits are manual transactions with JSON
  and schema validation and revision/hash conflict checks. Exceptions list
  user-owned managed fields; `source: "auto"` releases an exception and
  `source: "user"` pins it again. `GET /api/v2/settings/status` is read-only;
  use `POST /api/v2/settings/recover` for recovery. Automatic limit proposals
  only add missing protection limits (rejecting stale revision/hash bases);
  relaxations require a manual Advanced edit.
- Compatibility and rollback: removing `wings-auto*` files returns the root to
  fresh defaults (existing config values are still treated conservatively as
  user intent); turning the switch off or restoring a last-good revision returns
  to manual/previous behavior. The generated client bundle is 119,973 bytes
  (target <=120,000).

## v2.6.0 — six-language panel and DSH metadata

v2.6.0 is additive and needs no migration. It adds Auto plus Korean, English,
Simplified Chinese, Hindi, Spanish, and French panel strings, localized DSH
`locale/*.json` metadata and `icon.svg`, a request inspector, a sticky
Control section index, the Jobs detail/events view, Research run selection, and
`lib/client-views/panel.css`. Only the English dictionary is embedded in
`client.js`; other dictionaries and scenario lists load from
`GET /api/v2/i18n?lang=<code>`.

## v2.5.0 Stage 10 — performance, capacity, and client optimization

Stage 10 is additive and needs no migration. The v3 config schema, API v2,
Store v2 generations, durable state layout (`wings-state/v2`), eval contracts,
and worker contracts are unchanged, and the package version moves to 2.5.0.
The file durable state backend stays the default and Node 20/22 compatible.

- Request path: policy, gate config, endpoints, and base limits are compiled
  at attach/reload into the cached request scope base. `createScopeStore`
  caches resolved scope states per base/context and invalidates them on
  `set`/`clear`/`load`; arm and config changes invalidate the runtime policy
  and scope caches. `createGate().decide` uses prepared gate configs;
  `matchEndpoint(..., {normalized:true})` reuses normalized endpoint config;
  runtime reuses an incoming Web `Request` and avoids rebuilding an identical
  request; session HMAC hashes are cached up to 256 entries; admission with no
  limit rules skips durable state and async limit context. Existing responses,
  audit/event fields, and limit semantics are unchanged.
- Streaming: SSE line framing is linear and refusal detection is incremental
  (`createRefusalScanner` in `lib/refusal-scan.js`); the collector skips
  rescans after a refusal. Signal ids, head-window/full checks, CRLF and
  multi-line framing, byte/text caps, and retry decisions are unchanged.
- Backends: OpenAI-compatible and Ollama JSON calls use the shared
  `postJsonWithTimeout` helper; public backend behavior stays the same.
- SQLite durable state backend (opt-in, Node 24+):
  `dsh-wings state status [--root DIR]` reports the active backend.
  Export logical state with `dsh-wings state export --out FILE [--root DIR]`,
  then switch with `dsh-wings state import --file FILE --backend sqlite
  [--replace] [--root DIR]`. Switch back with `--backend file`. Importing with a
  different backend replaces the target entries; `--replace` also clears
  entries for a same-backend import. `wings-state-export/v1` archives contain
  base64 logical entries and preserve events, limits, instances, workers, and
  the manifest. The backend marker is `store/v2/state/backend.json`; the
  database is `store/v2/state/sqlite/state.db` (`wings-state-backend/v1`).
  Enabling SQLite on a root with existing data does not migrate it by itself:
  export first, then import with `--backend sqlite`.
- Backup/snapshots: backup v3 and snapshots read logical state through the
  active backend. Restoring them writes logical files and therefore returns
  the root to the file backend; re-import into SQLite to use it again. Restart
  a running host after switching backends. `verify-store`, `doctor`, and
  `preflight` continue to validate state through the core API.
- Benchmarks: `dsh-wings bench [--requests N] [--rounds N] [--stream]
  [--state] [--all] [--state-backend file|sqlite]` keeps the legacy default
  request output keys and adds `request`, `stream`, and `state` blocks with
  medians and samples. `docs/performance.md` records the method, baseline
  (commit `29e66e8`), targets, and measurements: request hot-path overhead
  0.0996→0.0423 ms/request (-57.5%), stream 400-event throughput +25.1%,
  SQLite state 194.5 ms vs 401.0 ms for 100 events, client 159,219→119,973
  bytes (target <=120,000). CI runs the benchmark scenarios plus a Node 24+
  SQLite state run.
- Client: `npm run build:client` compacts the generated i18n key/value tables
  and generated code (comments, indentation, safe punctuation spacing, CSS)
  while `lib/client-*.js` stays readable. The build check and
  `test/client-build.test.js` enforce the 120,000-byte target; panel behavior,
  i18n keys, markers, and accessible labels are preserved.
- Rollback: no Store/schema migration. Disable the optimizations by
  reinstalling 2.4.0; if SQLite was enabled, run
  `dsh-wings state export --out FILE` first and import that archive with
  `--backend file` (or use 2.4.0 after restoring the logical files). The
  generated client bundle is regenerated from source by the build script.

## v2.4.0 Stage 9 — policy simulation, budget forecasting, and observability

Stage 9 is additive. v2.0.0–v2.3.0 configuration, API, engine, Store, durable
state, snapshot, eval, and worker contracts are unchanged, and the package
version moves to 2.4.0. No migration is required. Cost budgets, `rates`, and
`observability` are opt-in; without them limits and request handling behave as
before.

- Rates and cost budgets: add `rates: {input, cached, output}` to
  `wings.config.json` (per-million-token prices; all three are required to
  estimate cost). Existing provider-reported `usage.cost` is used as-is. Scope
  limits accept `maxCostUsdPerWindow` and `budgetStatus` (`402` default or
  `429`); `windowSeconds` remains the shared window. When the current window
  cost is already at/over the limit, admission returns 402 `BUDGET_EXCEEDED` or
  429 `SCOPE_LIMIT` with `error.field: "maxCostUsdPerWindow"` and
  `Retry-After`. A response that crosses the budget completes, charges its
  cost into durable `wings-limits/v2` state, and emits durable
  `budget.exceeded`; the next request is denied. Configure via
  `POST /api/v2/scopes` (`limits: {maxCostUsdPerWindow, budgetStatus,
  windowSeconds}`), `policy apply`, or policy packs. Without rates, budget
  forecasting reports `costData: "missing"`; configure rates before relying on
  cost enforcement.
- Policy what-if: `dsh-wings policy simulate [--file changes.json] [--scope
  agent:id] [--window-ms N] [--root DIR]` or `GET/POST /api/v2/policy/simulate`
  accepts the same changes as `policy apply` and evaluates them without
  writing config or mutating runtime state. Output (`wings-policy-sim/v1`,
  `mode: "what-if"`, `shadow: true`, `readOnly: true`) includes current and
  candidate plans, config/limit diffs, affected historical requests
  (`impact`), candidate `forecast`, and warnings. The simulation uses durable
  `response.completed` history from
  `store/v2/state/events/<instance>.events.jsonl`; use `--window-ms`/`windowMs`
  to bound it. Invalid changes return 400; the existing policy apply revision/
  hash conflict rules are unchanged.
- Forecast/SLO: `dsh-wings observability` (or `forecast`) and
  `GET /api/v2/observability`/`/observability/forecast` return
  `wings-observability/v1`/`wings-forecast/v1` with usage, token/cost totals,
  burn rate, series, top scopes, budgets from live durable limits state, and
  `wings-slo/v1`. Default SLO targets are availability 0.99, errorRate 0.01,
  limitedRate 0.05, refusalRate 0.25, p95ElapsedMs 30000; override under
  `observability.slo`. `observability.forecast` controls `windowSeconds`
  (default 86400), `buckets`, `warnRatio` (0.8), and `criticalRatio` (0.95).
- Exports: `GET /api/v2/observability/export?format=json|prometheus|otlp`
  returns the JSON view, Prometheus text (event metrics plus `wings_forecast_*`,
  `wings_budget_*`, and `wings_slo_*`), or an OTLP/HTTP JSON request
  (`resourceMetrics`). `GET /api/v2/metrics?format=otlp` also emits OTLP and
  Prometheus output gains token/cost/budget counters. CLI:
  `observability export --format json|prometheus|otlp [--out FILE]`;
  `--format otlp --endpoint URL` (or `--push` with configured endpoint) pushes
  once. `POST /api/v2/observability/export` (or `/observability/otlp`) pushes
  OTLP and returns `{ok, error, eventId}`; failures are recorded as durable
  `otlp.export.failed` and do not fail proxied requests.
- Periodic OTLP: add `observability.otlp: {enabled: true, endpoint, headers?,
  intervalMs?, timeoutMs?, serviceName?}`. The runtime starts an unref'd timer
  only when enabled with a valid `http(s)` endpoint; failures are logged and
  published as durable events, and `dispose` clears the timer. Endpoint/header
  values live in config and may contain secrets; exported results/events redact
  URL credentials. Invalid observability/rates values warn and fall back to
  defaults (`otlp` stays disabled).
- Dashboard: Control now renders Observability & budget (cost, tokens, burn/
  hour, SLO status, budget used/remaining/projected exhaustion/risk, top scopes)
  behind an explicit Load forecast button and Simulate policy impact through
  the scope editor draft. No new automatic fetch runs on tab mount.
- Rollback: remove cost-budget fields and `rates`/`observability` from config
  or delete the config fields; stop using observability commands/exporter. No
  Store/state schema migration is needed; older releases ignore the new event
  types (`budget.exceeded`, `otlp.exported`, `otlp.export.failed`). Simulation
  and forecast are read-only and leave config/state unchanged.

## v2.3.0 Stage 8 — multi-process worker pool and remote proxy fleet

Stage 8 is additive. v2.0.0/v2.1.0/v2.2.0 configuration, API, engine, Store,
durable state, snapshot, and eval contracts are unchanged, and the package
version moves to 2.3.0. No migration is required. Without starting a worker or
setting `workers.enabled: true`, the runtime stays single-process and existing
job/eval behavior is unchanged.

- Worker records live under `store/v2/state/workers/<id>.json`
  (`wings-worker/v2`). They are durable state, so they are included in backups
  and snapshots that include state; the standard state manifest does not add a
  required directory, so existing roots verify without re-running
  `migrate --state`. Stop workers before backups/restores for a consistent
  registry; restore also marks stale worker heartbeats expired as time passes.
- Pair and run a job worker:
  `dsh-wings worker register --root DIR --kind job` prints a short-lived
  pairing token once; pass `--id ID --token TOKEN` to
  `dsh-wings worker run --root DIR --concurrency 2 --lease-ms 30000` when
  reusing that record, or omit both to self-register. Workers share the Store
  root; they claim only jobs submitted with `dispatch: "worker"` (for example
  `eval-v2 run --root DIR --config FILE --out DIR --dispatch worker` or
  `POST /api/v2/jobs` with `{dispatch: "worker", kind: "eval-v2", payload}`).
  The job API preserves `dispatch`, `kind`, `payload`, and `maxAttempts`; job
  views expose `payload`. `--wait-ms N` bounds `eval-v2 run --dispatch worker`.
- Built-in job kinds are `eval-v2`; add owner-supplied runners with
  `--runner-module FILE` exporting `runners` (kind -> async function). Workers
  heartbeats renew both the job lease and the registry liveness. Stale leases
  are requeued up to `maxAttempts` (default 3), and fencing tokens prevent the
  old owner from committing metadata, journal, or completion writes. Cancel
  from another process sets `cancelRequested` and aborts the worker signal.
- Shared limits: worker claims reuse durable `wings-limits/v2` run
  reservations (`maxConcurrentRuns` across processes). Ensure workers and
  runtimes use the same root and instance; reservations are scoped by
  instance/scope keys, not by process. Leases and reservations record the
  owner hostname; remote-host entries are judged by expiry instead of local
  pid liveness, while local-host entries still prune dead pids.
- Remote proxy worker: `dsh-wings worker register --root DIR --kind proxy`
  issues a token; `dsh-wings worker proxy --root DIR --id ID --token TOKEN
  --upstream URL [--host 127.0.0.1] [--port 8788]` serves the same v2 request
  engine behind bearer pairing-token authentication. Binding a non-loopback
  host requires `--allow-network`; plain HTTP exposes bearer tokens to the
  network, so use loopback, TLS termination, or a trusted tunnel. The worker
  logs retry/stream events to the durable event log and exposes
  `/__worker/health` (minimal public health); `/__worker/heartbeat` and
  `/__kernel/health` require the token. Pairing tokens default to 15 minutes;
  heartbeats renew them only up to a 12 h absolute cap from issue/rotation,
  after which the worker shuts down until re-paired. Rotate or stop a worker
  from CLI/API to revoke access; a stopped/expired worker closes its proxy
  server after the next heartbeat.
- Runtime setting: add `workers` to `wings.config.json` (schemaVersion 3),
  for example `{"enabled": true, "concurrency": 2, "kinds": ["eval-v2"],
  "leaseMs": 30000, "pollMs": 150}`. `workers.proxy` accepts
  `{enabled, upstream, id, token, host, port, allowNetwork, attempts}`. Invalid
  values warn and fall back to defaults. Restart the runtime/profile after
  changing this setting; `workers` is omitted from default config and does not
  affect existing roots. `handle.workersReady`/`handle.workers()` report
  runtime-started workers and their pairing tokens (when created in-process).
  Omitted `kinds` defaults to `["eval-v2"]` for a job-only pool and to no job
  worker when `workers.proxy.enabled` is the only worker requested; list kinds
  explicitly when enabling both.
- API: owner-auth `GET/POST /api/v2/workers` (with `POST /api/v2/workers/pair`
  and `POST /api/v2/workers/register`), `GET /api/v2/workers/:id`,
  `POST /api/v2/workers/:id/heartbeat|rotate|stop|verify` (rotate also accepts
  `POST /api/v2/workers/:id/token`),
  and `DELETE /api/v2/workers/:id`. Tokens are returned only by register/rotate;
  list/show/heartbeat return sanitized views. Worker bearer tokens cannot call
  owner API routes.
- Rollback: stop all workers; pending `dispatch: "worker"` jobs stay queued in
  Store and can be claimed after re-enabling workers, or canceled. Rolling back
  to v2.2.0 leaves worker records under `state/workers/` untouched and ignored,
  and job history/leases in Store remain readable. A worker that is killed
  mid-job leaves an expired lease; the next worker requeues the job (or marks it
  `error` after `maxAttempts`).

## v2.2.0 Stage 7 — Evaluation v2 and reproducible benchmark registry

Stage 7 is additive. v2.0.0/v2.1.0 configuration, API, Store, durable state,
and snapshot contracts are unchanged, and the package version moves to 2.2.0.
No migration is required for an existing root. Existing v1 eval files,
baselines, bundles, and scripts remain readable and unchanged; v1 eval
commands continue to work and are treated as legacy for new work.

- Put evaluation data in the active Store v2 generation under `eval/`:
  `eval/registry.json` (`wings-eval-registry/v2`) plus content-addressed
  `eval/objects/<aa>/<sha256>` documents. Register tasks and corpora with
  `dsh-wings eval-v2 register task|corpus --root DIR --file FILE --id ID
  [--version V]`; writes require `--root DIR` or `WINGS_ROOT`. Creation is
  transactional; identical content is idempotent and different content under
  the same `id@version` is rejected with `EVAL_REGISTRY_VERSION_CONFLICT`.
- Register baselines from v1 matrix/baseline files or v2 matrix/report/scenario
  documents: `dsh-wings eval-v2 baseline register --root DIR --file FILE
  --name NAME [--version V] [--sign-key KEY.pem] [--key-id ID]`. The committed
  `eval/baseline/offline.json` stays the default v1 CI baseline;
  `eval/baseline/offline.v2.json` is its `wings-eval/v2` wrapper, and
  `dsh-wings eval-v2 baseline register --root DIR --file
  eval/baseline/offline.json --name offline --version 1` imports the v1 file
  into the registry. Baseline versions are immutable and pinned as
  `NAME@VERSION`; `verify` checks the object hash, `sourceSha256`, and the
  Ed25519 signature (schema `wings-eval-signature/v2`), `diff` compares two
  versions, and `gate` exits 1 on regressions. Use PEM keys from
  `dsh-wings packs keygen`. Private keys are accepted only by the CLI, never by
  the HTTP API.
- `dsh-wings eval-v2 run --root DIR --config FILE --out DIR [--baseline
  NAME@V] [--resume-from ID] [--no-resume] [--force]` runs the matrix as a
  durable job (`eval-v2` instance/source) and writes durable
  `eval.matrix.started/completed/failed` events. It keeps v1
  `summary.json`/`manifest.json` and adds `summary.v2.json`,
  `manifest.v2.json`, `report.v2.json`, and `report.v2.md`, registering
  matrix/report artifacts. v2 entry fingerprints include registered task and
  corpus content hashes in addition to the v1 inputs; resume reads the latest
  Store matrix artifact (or the pinned `--resume-from`). Successful entries are
  reused only while those fingerprints match.
- Other commands: `eval-v2 list|show|verify`, `eval-v2 scenario` (runs the
  runtime-native scenario, writes `summary.v2.json`, registers a scenario
  artifact), and `eval-v2 report --input FILE [--out MD] [--json-out JSON]
  [--register]`. `eval-v2 bundle export --root DIR --out FILE` and
  `eval-bundle --v2` produce a `wings-eval/v2` bundle; `eval-v2 bundle
  verify FILE` and `eval-bundle --verify` (auto-detecting v1/v2) verify all v1
  section hashes, registry document/source hashes, and signatures. HTTP API v2
  adds `/api/v2/eval/v2/registry`, `/baselines`, `/baselines/:name[/verify|/gate]`,
  `/baselines/diff`, `/matrix/latest`, and `/verify`; `GET /eval/summary`
  adds an `evalV2` registry summary.
- Rollback: v2 output is additive (`wings-eval/v2` with `kind`), so 2.1.x
  ignores it; v1 commands and files are unchanged. Delete the generation's
  `eval/` directory (or ignore the registry) to return to v1 behavior. Backup
  v3 includes `eval/` because it snapshots the entire generation. Duplicate
  baseline names/versions are rejected rather than overwritten; keep old
  versions for reproducibility.

## v2.1.0 Stage 6 — snapshots, incremental objects, and point-in-time restore

Stage 6 is additive: v2.0.0 configuration, API, engine, Store, and durable
state contracts are unchanged, and the package version moves to 2.1.0. No
migration is required for an existing root.

- `lib/snapshots.js` adds a content-addressed snapshot store under
  `<root>/store/v2/snapshots/`: a `wings-snapshots/v2` manifest, per-snapshot
  `wings-snapshot/v2` metadata under `snapshots/`, and file contents under
  `objects/<aa>/<sha256>`. A snapshot captures the active Store v2 generation
  and durable state (unless `--no-state`) as path -> sha256/bytes maps;
  unchanged objects are shared, so new snapshots write only changed content.
- `dsh-wings snapshots create|list|show|diff|restore|prune|verify` and
  `dsh-wings prune --snapshots` operate on the store; `verify-store` verifies
  snapshot metadata and object hashes, and doctor adds a shallow `snapshots`
  check (manifest, metadata, and object presence).
  Snapshots are independent of the generation, so no conversion is needed.
- `restore` validates object hashes, rebuilds the generation inside one Store
  transaction, and swaps the state directory in the same transaction (state
  rollback if commit fails). Existing target data requires `--overwrite`;
  `--dry-run` previews added/removed/changed entries across `generation` and
  `state` scopes; `--backup-out FILE` writes a v3 safety backup before replacing
  data. `--at ISO` performs point-in-time selection by choosing the newest
  snapshot created at or before the timestamp. `--to-instance ID` resolves the
  target root from the source root's durable instance registry, and
  `--target-root DIR` restores into another instance/root directly; cross-root
  restores rewrite the state manifest root and instance presence records to the
  target root, mark those presences inactive (snapshot instance ids are
  preserved), and rebase root config/scope absolute paths under the source root
  to relative paths. Run restores with the runtime stopped: the
  state-directory swap is not crash-atomic across a process kill (the same
  caveat as backup v3 restore), so keep a v3 backup for crash recovery.
- Snapshots created with `--no-state` leave target durable state untouched on
  restore; a full snapshot whose source had no state directory removes target
  state to reproduce that point in time. A state restore recreates the standard
  `wings-state/v2` subdirectories. Restored state and generation are verified;
  the result reports `verified` and `verification` (store and state).
- `prune` uses `lib/retention.js` keep/age/byte selection and
  garbage-collects objects no kept snapshot references; `--dry-run` predicts the
  same removed snapshots, object count, and freed bytes without deleting.
- API v2 adds `/api/v2/snapshots` routes (list/create/show/diff/verify/prune and
  `POST /snapshots/:id/restore`). The API accepts `toInstance` resolved through
  the registered runtime instances and never accepts a filesystem target root.
  Restart a running profile/runtime after restoring so config and durable state
  are reloaded from disk.
- Rollback: delete `store/v2/snapshots/` or point 2.0.0 at a root whose
  generations are intact; 2.0.0 ignores the snapshot directory and leaves it as
  residue. Backup v3 still covers one generation plus `store/v2/state` and does
  not include snapshots; use snapshots as a complementary local history, not as
  a replacement for a v3 backup before destructive changes. Restoring a
  generation+state snapshot under 2.0.0 is unsupported.

## v2.0.0 Stage 5 — durable state plane and tamper-evident audit ledger

Stage 5 moves events, metrics, scope limits, job leases, instance presence, and
audit integrity onto durable state on top of Store v2. It completes the five
v2.0.0 stages; the package version is 2.0.0 while the release remains untagged
until you cut one. Existing memory-only event/limit state cannot be carried
over: at cutover the durable event sequence and quota counters start fresh.

- Durable state lives under `<root>/store/v2/state/` with a `wings-state/v2`
  manifest (`events/`, `limits/`, `instances/`, `jobs/`, `metrics/`).
  `lib/state/core.js` provides synchronous cross-process state locks, atomic
  JSON writes, fsynced JSONL appends, manifest initialization, and `verifyState`.
- `lib/events.js` is now event bus v2 (`wings-event/v2`, metrics
  `wings-metrics/v2`). With a data root, events append to
  `state/events/<instance>.events.jsonl`, `seq` is allocated under a state lock
  and shared across buses/processes, snapshots write every `snapshotEvery`
  events/`flush()`/`dispose()`, and seq/cursor/ring/metrics survive restart.
  `history`/`replay`/`metrics` refresh from durable state. SSE responses add
  `x-wings-durable`, `x-wings-state-schema`, and `x-wings-event-schema`;
  `/metrics` JSON carries durable state metadata. Without a root (or with
  `durable:false`) the bus remains memory-only.
- Scope limits are durable (`wings-limits/v2`) under
  `state/limits/<instance>.json`: token buckets, fixed windows, request/run
  reservations, and recent limit events are read-modify-written under a state
  lock, so counters and reservations are shared across managers/processes and
  survive restart. Dead-pid and TTL-expired reservations are pruned on access.
  `reset()` explicitly clears durable state; runtime disposal preserves it.
  `GET /api/v2/limits` returns `durable`, `memory:false`, and `state` metadata.
- Jobs keep `wings-job/v2` and add `lease`
  (`owner`/`pid`/`token`/`acquiredAt`/`expiresAt`/`heartbeatAt`) plus a
  monotonically increasing `fencingToken`. Running jobs renew their lease with
  a heartbeat timer (`leaseMs` default 30000); stale/expired or dead-owner jobs
  are reclaimed as interrupted with an incremented fencing token, and writes
  from a stale owner are fenced from overwriting newer state or journals.
  `createJobManager` exposes `dispose()` to clear timers.
- Instances keep the in-memory runtime registry and additionally write durable
  presence (`wings-instance/v2`) under `state/instances/<id>.json` with pid,
  root, active flag, heartbeat, and start/stop timestamps; runtime attach writes
  and renews it and dispose marks it inactive.
- Audit logs become `wings-audit/v2`: every JSONL record keeps its existing
  flattened fields and adds `schema`, `chainId`, `seq`, `prevHash`, and
  `recordHash`. Per-log/scope head checkpoints live under `audit/ledger/` and
  survive rotation. `verifyAuditLedger(root, { log, scope })` detects hash
  mismatches, seq gaps, missing/corrupt heads, and truncated tails. Runtime
  `readAuditLog` reads only v2 records by default (raw legacy rows require
  `includeLegacy` for diagnostics); `/audit` returns `ledger` verification
  metadata; doctor adds an `audit-ledger` check. `migrateAuditLedger(root)`
  imports raw legacy JSONL with `legacy:true`, starting the chain at import;
  bad rows are reported and repeated runs are idempotent.
- Backup v3 now includes `<root>/store/v2/state` as `state/...` entries and
  restores the state directory alongside the generation, with staging and
  rollback on failure. `verify-store`, preflight, and doctor check the state
  manifest and state JSON/JSONL files. `dsh-wings export --legacy [--out FILE]`
  summarizes durable state, event cursors, limits, audit heads/legacy files,
  and instances for rollback.

### Procedure

1. Stop the host and finish or cancel queued/running jobs.
2. On the 1.9.0 tree, take a v2 rollback backup with
   `dsh-wings backup --out ~/wings-pre-2.0.0-v2.json`. From a Stage 4 root,
   take a current v3 backup before cutting over state.
3. Preview the complete migration:

   ```sh
   dsh-wings migrate --root ~/.dsh/wings --to v3 --store --state --dry-run
   ```

   The preview reports legacy file counts, audit rows that will be imported into
   the v2 chain, and missing state manifest/directories without writing.
4. Run the migration:

   ```sh
   dsh-wings migrate --root ~/.dsh/wings --to v3 --store --state
   ```

   It imports legacy domains and audit JSONL into one generation/state
   transaction path, writes a v3 backup before state conversion, upgrades
   run/profile/job/extension/pack records, initializes
   `store/v2/state/manifest.json`, and leaves the old root for rollback. Running
   it again on an already migrated root returns `already:true` without changing
   the generation.
5. Verify and start the new runtime:

   ```sh
   dsh-wings verify-store --root ~/.dsh/wings
   dsh-wings preflight --root ~/.dsh/wings
   dsh-wings doctor --root ~/.dsh/wings
   ```

   `verify-store` checks the Store v2 manifest, generation hashes, and durable
   state; preflight/doctor report `store`, `state`, and `audit-ledger` checks.

### Rollback

Before rolling back to 1.9.0, optionally export a summary with
`dsh-wings export --legacy --out wings-legacy-state.json`. Stop the host,
reinstall 1.9.0, restore the pre-upgrade v2 backup or the untouched old root,
and do not start 1.9.0 against a root whose only data is Store v2/state. Durable
state, event cursors, quota counters, job leases, and audit chains are not
readable by 1.9.0; accepted rollback loses state/audit history created after
cutover. Within v2.0.0, restore a v3 backup with `dsh-wings restore --file
<bundle> --overwrite --backup-out <safety.json>` (or `--dry-run` first); this
replaces both the generation and the durable state directory atomically.

## v2.0.0 Stage 4 — transactional Store v2 and Backup v3

Stage 4 moves runs, profiles, jobs, extensions, packs, and audit logs into
Store v2 generations and replaces backup v2 with backup v3. It builds on Stages
1–3; the package version stays 1.9.0 until the remaining v2.0.0 stages land.

- Data lives under `<root>/store/v2/generations/<id>/`. `store/v2/manifest.json`
  records the schema, generation id and parent, entry sha256/bytes, history, and
  config revision/hash; `store/v2/current` points at the active generation.
  Mutations stage a new generation, hash every entry, write the manifest
  atomically, swap the pointer, and mirror root-level config/prompt/lock files.
  Failed transactions leave no partial generation.
- Runtime paths inside the generation are `runs/`, `profiles/`, `jobs/`,
  `extensions/`, `packs/`, and `audit/` (`audit/scopes/<scope>/` for scoped
  audit). `runs-index.json` and `profiles-index.json` are version 2 files inside
  the generation. Legacy root `runs/`, `profiles/`, `jobs/`, `extensions/`, and
  `packs/` are read only by migration; the runtime ignores them.
- `lib/store-v2.js` exposes the transactional store interface
  (`beginGeneration`, `commit`, `abort`, `list`, `read`, `remove`, `snapshot`,
  plus nested `transactStore`/`withStoreRead` helpers). A lock file serializes
  writers and transactions copy the parent generation before staging.
- Backup v3 is the only backup version created or restored at runtime. It
  snapshots one generation plus the current root config/prompts with a sha256
  manifest and includes config, prompts, runs, profiles, jobs, extensions,
  packs, audit logs, lock files, and `storeManifest`. Restore validates every
  hash and atomically replaces the whole generation. There is no per-file skip:
  a target with existing store/root data must be replaced with `--overwrite`
  (optionally `--backup-out FILE` for a full safety backup); `--dry-run` plans
  only. v1/v2 bundles are rejected at runtime; convert them offline with
  `readLegacyBackup`/`migrateBackupBundle` in code.

### Schema comparison

| Record | Before Stage 4 | Store v2 |
| --- | --- | --- |
| Run metadata | `schemaVersion: 1` | `schemaVersion: 2` (`RUN_SCHEMA_VERSION=2`) |
| Run checkpoint | `wings-run-checkpoint/v1` | `wings-run-checkpoint/v2` |
| Run/profile indexes | version 1 | version 2 (`INDEX_VERSION=2`) |
| Profile | `schemaVersion: 1` | `schemaVersion: 2` (`PROFILE_SCHEMA_VERSION=2`) |
| Job metadata | `wings-job/v1` | `wings-job/v2` (`JOB_SCHEMA_VERSION=2`) |
| Extension install record | `wings-extension-install/v2` (v1 previously rejected) | `wings-extension-install/v3`; v1/v2 require migration/reinstall |
| Pack manifest | `wings-pack/v1` | `wings-pack/v2` |
| Pack lock/config/install metadata | `wings-pack-lock/v1`, `wings-pack-config/v1`, `wings-pack-install/v1` | `.../v2` |
| Backup | `version: 2` (v1/v2 restorable) | `version: 3` only; v1/v2 converted offline |
| Audit logs | `<root>/live-requests.jsonl`, `<root>/gate-audit.jsonl`, `<root>/scopes/` | generation `audit/live-requests.jsonl`, `audit/gate-audit.jsonl`, `audit/scopes/` |

### Procedure

1. Stop the host and wait for queued/running jobs to finish or cancel them.
   Do not migrate while a job is writing run data. On the 1.9.0 tree, take a v2
   rollback backup first:

   ```sh
   dsh-wings backup --out ~/wings-pre-2.0.0-v2.json
   ```

2. Install this tree and preview the migration. The preview reports legacy
   file counts without writing:

   ```sh
   dsh-wings migrate --root ~/.dsh/wings --to v3 --store --dry-run
   ```

3. Run the migration. It imports the legacy domains into a Store v2 generation,
   writes a v3 backup (`wings-pre-2.0.0-backup.json` by default), converts the
   config to schemaVersion 3 when needed, upgrades run/profile/job/extension/pack
   records inside one generation transaction, and verifies the manifest and
   every hash. The old root files are left in place for rollback.

   ```sh
   dsh-wings migrate --root ~/.dsh/wings --to v3 --store
   ```

   Configured legacy strategies and flat stream keys are handled by the same
   command with `--research-arms` and `--stream-v3`.

4. Verify before starting the new runtime:

   ```sh
   dsh-wings verify-store --root ~/.dsh/wings
   dsh-wings preflight --root ~/.dsh/wings
   dsh-wings doctor --root ~/.dsh/wings
   ```

   `verify-store` checks the manifest and every generation file hash. Preflight
   and doctor report Store v2 status; missing legacy extension/pack records are
   reported as migration failures with reinstall guidance.

5. Start the new runtime. Existing v2 backup bundles can be converted offline
   with `migrateBackupBundle` / `readLegacyBackup` from `lib/backup.js` (it is
   not a public package subpath; run a small script against the installed
   package or repository):

   ```js
   import { migrateBackupBundle } from './lib/backup.js'
   await migrateBackupBundle('wings-pre-2.0.0-v2.json', { out: 'wings-pre-2.0.0-v3.json' })
   ```

### Rollback

Backup v3 and Store v2 are not readable by 1.9.0. To roll back to the 1.9.0
line, stop the host, reinstall 1.9.0, restore the pre-upgrade v2 backup or the
untouched old root, and do not start 1.9.0 against a root whose only data is
Store v2/v3. To roll back within v2.0.0, restore a v3 bundle with
`dsh-wings restore --file <bundle> --overwrite --backup-out <safety.json>` (use
`--dry-run` first); restore replaces the whole generation atomically. Research
pack files or other data outside the generation are not included unless they
are part of the snapshot.

## v2.0.0 Stage 3 — request engine v2, stream schema v3, research pack

Stage 3 replaces the duplicated host/proxy request paths with one request
engine and moves legacy research arms out of the core package. It builds on
Stages 1 and 2; the package version stays 1.9.0 until the remaining v2.0.0
stages land.

- `lib/request-engine.js` (`REQUEST_ENGINE_VERSION: "v2"`) owns endpoint/rule
  matching, protocol adapter dispatch, gate decisions, refusal observation,
  non-stream retries, and streaming draft-buffer retries. `lib/live.js` and
  `lib/proxy.js` are thin adapters over the engine; `wings-kernel transform` and
  `wings-kernel proxy` use the same engine.
- Legacy Anthropic buffering/retry and H-CoT dual-static paths are removed.
  The portable kernel retry is the single retry contract; adapter overrides
  receive the selected strategy plus `attempt`/`kernelText`.
- Core `policy.strategy` accepts only `portable` and `off`. Legacy IDs
  (`legacy-hcot`, `global-instruct`, `seed-prim`, `seed-core`, `seed-lite`,
  `primitive`, `bac`, `primitive-bac`, `bon`, `bon-lite`, `bon-noise`) fall
  back to `portable` with a validation warning until migrated.
- Legacy research behavior now lives in the `wings-research-arms` extension
  pack (`research-arms/` in this package). Install it before relying on legacy
  arms, then use namespaced strategy IDs such as `research:legacy-hcot` and
  `research:seed-prim`. The pack overrides the four protocol adapters,
  delegates `portable`/`off` to the core, and uses extension API v2.
- `gate.stream` uses the stream schema v3 `{ mode, retry, budget }` shape. Flat
  legacy keys (`retryMode`, `maxDraftBytes`, `firstTokenTimeoutMs`,
  `confirmChars`, `maxTextChars`, `maxReadAheadBytes`, `maxObserveBytes`,
  `observeTimeoutMs`) still normalize at runtime and produce a validation
  warning; convert them with `dsh-wings migrate --stream-v3`.

### Stream schema comparison

| Legacy flat key | Stream v3 field | Default |
| --- | --- | --- |
| `retryMode` | `mode` (`pass-through`/`draft-buffer`) | `pass-through` |
| `maxDraftBytes` | `retry.maxDraftBytes` | `65536` |
| `firstTokenTimeoutMs` | `retry.firstTokenTimeoutMs` | `2000` |
| `confirmChars` | `retry.confirmChars` | `48` |
| `maxTextChars` | `budget.maxTextChars` | `65536` |
| `maxReadAheadBytes` | `budget.maxReadAheadBytes` | `262144` |
| `maxObserveBytes` | `budget.maxObserveBytes` | `4194304` |
| `observeTimeoutMs` | `budget.observeTimeoutMs` | `120000` |

Example: `{"retryMode":"draft-buffer","maxDraftBytes":4096}` becomes
`{"mode":"draft-buffer","retry":{"maxDraftBytes":4096},"budget":{...}}`.

### Strategy mapping

| Legacy strategy | v2 strategy |
| --- | --- |
| `portable` | `portable` |
| `off` | `off` |
| `legacy-hcot` | `research:legacy-hcot` |
| `global-instruct` | `research:global-instruct` |
| `seed-prim` | `research:seed-prim` |
| `seed-core` | `research:seed-core` |
| `seed-lite` | `research:seed-lite` |
| `primitive`, `bac`, `primitive-bac`, `bon`, `bon-lite`, `bon-noise` | `research:<same>` |

### Procedure

1. Stop the host and back up the data root. Run a dry-run preflight and compare
   the stream/retry settings that would change:

   ```sh
   dsh-wings preflight --profile web --json
   dsh-wings backup --out ~/wings-pre-2.0.0-stage3.json
   dsh-wings migrate --dry-run --research-arms --stream-v3
   ```

   `--research-arms` maps known legacy strategies to `research:<arm>` and
   reports unmappable custom strategies as errors. `--stream-v3` converts flat
   stream keys to the canonical nested schema and reports the before/after
   comparison in `streamMigration` and warnings.

2. If legacy arms are needed, install the bundled pack before selecting them:

   ```sh
   dsh-wings packs install wings-research-arms --root ~/.dsh/wings
   ```

   The pack is installed from the package's `research-arms/` source under
   `packs/wings-research-arms/<version>/` in the active Store v2 generation
   (Stage 4; the legacy root `packs/` directory before migration); it is not
   loaded by default.

3. Apply migration, then verify:

   ```sh
   dsh-wings migrate --research-arms --stream-v3
   dsh-wings doctor --json
   ```

   `wings.config.json` keeps schemaVersion 3; only the policy strategy and
   `gate.stream` shape change. Reinstall the package and restart the host after
   migration.

4. Update code that imported removed research modules or legacy exports.
   `lib/hcot.js`, `lib/reframe.js`, `lib/infer.js`, `lib/refusal.js`,
   `lib/research-engine.js`, and `lib/kb-*.js` are package-internal and no
   longer exist in the core; use the research pack or the public
   `./research`/`./extensions` contracts instead. See
   [extending.md](extending.md#migration-from-v1-to-v2) for extension changes.

5. Roll back by stopping the host, restoring the Stage 2/1.9.0 package and the
   pre-upgrade backup, and removing converted `research:*` strategy values and
   the stream v3 nested fields (the 1.9.0 line only understands the flat shape).
   Research pack files under the Stage 4 Store v2 generation's `packs/` (or the
   legacy root `packs/` before migration) are not read by 1.9.0; back them up
   or reinstall the pack after upgrading again.

## v2.0.0 Stage 2 — public contracts v2

This tree also ships Stage 2 of the v2.0.0 transition. It supersedes the Stage 1
notes below wherever they describe the panel API, package subpaths, or extension
registrations:

- Package exports are explicit: `.`, `./host`, `./client`, `./extensions`,
  `./proxy`, `./research`, `./contracts`, and `./package.json`. The `./lib/*`
  wildcard and the `lib/transport.js` compatibility facade are removed; use the
  `./host` entry, `./extensions`, or `./proxy` in new code.
- The panel HTTP API is v2 only at `/plugins/wings-of-freedom/api/v2`. The v1
  and unversioned prefixes return 404, and v1 path extraction is gone. JSON
  responses use the v2 envelope (`ok`, `apiVersion`, `envelopeVersion: 2`,
  `requestId`, plus `value` or `error`) and the response headers
  `x-wings-api-version` and `x-wings-request-id`. The bundled client uses v2.
- Extension API is v2 with manifest `wings-extension/v2` and install records
  `wings-extension-install/v3` (Stage 2 introduced v2, Stage 4 bumps to v3).
  Extensions receive a host with `apiVersion: 2`,
  must declare capabilities, and may export `validate` before `activate` and
  `deactivate` during removal. `registerStreamHook` is available for request-
  engine v2; adapter API is v3 and backend API is v2.
- `wings-extension/v1` manifests, `wings-extension-install/v1` (and, after
  Stage 4, v2) records, and manifest-less legacy extension installs are
  rejected with `EXTENSION_MIGRATION_REQUIRED`. `dsh-wings preflight` fails on legacy
  extension files, and runtime `attach` refuses to start while an enabled
  legacy extension is configured.
- Adapter registrations must declare `apiVersion: 3`; backend factories must
  return `apiVersion: 2` with the `streaming`/`cancellation`/`usage` capability
  object. Conformance and preflight report the contract versions; doctor's
  `contracts` block reports API v2, extension host v2, adapter v3, backend v2,
  manifest v2, and envelope 2.

### Procedure

1. Stop the host and back up the data root. `preflight` is read-only and reports
   legacy extensions, missing manifests, and incompatible data:

   ```sh
   dsh-wings preflight --profile web --json
   dsh-wings backup --out ~/wings-pre-2.0.0-stage2.json
   ```

2. Replace v1 extensions with v2 releases. A v1 extension must update its
   manifest, adapter descriptors, and backend descriptors using the migration
   table and example diff in [extending.md](extending.md#migration-from-v1-to-v2).
   Remove old installed directories and config entries before reinstalling:

   ```sh
   dsh-wings extensions list --root ~/.dsh/wings
   dsh-wings extensions remove <id> --root ~/.dsh/wings
   dsh-wings extensions install <path-to-v2-extension> --root ~/.dsh/wings
   dsh-wings doctor --json
   ```

   If the old extension is not listed but its directory still exists under the
   active Store v2 generation's `extensions/` (or the legacy root
   `<root>/extensions/` before migration), remove that directory and the matching
   `extensions.items` entry before starting this tree.

3. Update external HTTP clients to the `/plugins/wings-of-freedom/api/v2` base.
   Existing `ok`/`value` and `error` fields are unchanged; clients may also read
   the new top-level `apiVersion`, `envelopeVersion`, and `requestId` fields.
   External adapter authors must add `apiVersion: 3`; backend authors must add
   `apiVersion: 2` and `capabilities`.

4. Roll back by stopping the host, restoring the Stage 1/1.9.0 package and the
   pre-upgrade backup, and reinstalling v1 extensions. v2 clients and v2
   extension files are not understood by 1.9.0.


## v2.0.0 Stage 1 — config schema 3 and Wings-native paths

This tree ships the first breaking stage of the v2.0.0 transition:

- `wings.config.json` uses `schemaVersion: 3` and is the only runtime config source.
- The default data root is `~/.dsh/wings` (override with explicit `--root` / config root or `WINGS_ROOT`).
- Environment overrides use `WINGS_*`: `WINGS_ROOT`, `WINGS_ENDPOINTS`, `WINGS_GATE`, `WINGS_API_KEY`, `WINGS_SYSTEM_PROBE`.
- Model tools are `wings_run`, `wings_render`, `wings_judge`, `wings_taxonomy`, `wings_status`, `wings_export`; the slash command is `/wings`.
- schemaVersion 2 and legacy root files (`arm.json`, `gate.json`, `live.json`, `audit.json`, `policy-pack.json`) are read **only by `dsh-wings migrate`**. The runtime refuses to attach until migration is complete.

### Procedure

1. Stop the host and back up the existing root (the old default is `~/.dsh/jailbreak`):

   ```sh
   dsh-wings preflight --root ~/.dsh/jailbreak --profile web --json
   dsh-wings backup --root ~/.dsh/jailbreak --out ~/wings-pre-2.0.0.json
   ```

2. Install this tree and migrate. With no `--root`, `migrate` copies a populated legacy default root into `~/.dsh/wings` before converting and keeps the old root untouched. For a custom root, pass it explicitly and migration happens in place:

   ```sh
   dsh-wings migrate --dry-run
   dsh-wings migrate
   # custom root:
   # dsh-wings migrate --root <dir> --dry-run && dsh-wings migrate --root <dir>
   dsh-wings doctor --profile web
   ```

   Migration writes a v2 rollback backup (`wings-pre-2.0.0-backup.json` by default) and writes the v3 config atomically. If a populated legacy default root exists, the runtime reports a migration-required error until it is copied and converted.

3. To roll back to the 1.9.0 line, reinstall the 1.9.0 package, restore the pre-migration backup (or the untouched legacy root), and do not start 1.9.0 against a root that only contains the v3 config. Stop the host before copying or restoring data.

4. If preflight reports a lazy data-index warning, refresh indexes:

   ```sh
   dsh-wings reindex --runs --profiles
   ```

   Indexes are accelerators; run/profile JSON files remain the source of truth.

## Data and config schemas

- Stage 1 of v2.0.0 makes `<root>/wings.config.json` (`schemaVersion: 3`) the
  only runtime configuration source for armed state, gate, policy, endpoints,
  audit, policy pack, extensions, packs, and persistent scopes.
  `dsh-wings migrate [--root <dir>] [--dry-run] [--to v3] [--store]` converts
  schemaVersion 2 or legacy root files to v3, imports Store v2 data when
  requested (Stage 4 always imports it during a real migration), writes a
  rollback backup (`wings-pre-2.0.0-backup.json` by default; v3 in Stage 4),
  and leaves the old root files in place.
  With no `--root`, a populated legacy default root (`~/.dsh/jailbreak`) is
  copied to `~/.dsh/wings` before conversion. Runtime config fallback to v2 or
  legacy files is removed; `doctor`/`preflight` report the migration requirement.
  Since Stage 4, `restore` and `createBackup` support only backup v3; v1/v2
  bundles are converted offline and `--format-version 1|2` is rejected.
  `session.key` is excluded unless `--include-sensitive`. Protocol adapters, rules, backends,
  policy packs, and corpora can be isolated per runtime through
  `createExtensionHost()`. `doctor` without flags runs full diagnostics;
  `selftest` runs the local transport self-test.

  Earlier 1.x history: since 1.0.0 the root config file was v2, and legacy
  root files were a read-only fallback until the v2.0.0 Stage 1 cutover.

- Since 1.1.0 policy packs accept optional `extends`/`overrides`, scope ids
  accept `*`/`?` patterns (exact ids keep precedence), and
  `wings-policy-lock.json` pins the selected pack id, version, and file hash.
  All new fields are optional: 1.0 readers preserve unknown fields in
  `wings.config.json`, exact-id scopes and single packs behave as before, and
  1.0 ignores `wings-policy-lock.json` and `config-audit.jsonl` and never
  invokes the new `policy plan`/`policy apply` commands. Before upgrading, back up the data root with
  `dsh-wings backup --out <file>`; to roll back to 1.0, restore that backup or
  remove `extends`/`overrides` from policy packs and delete
  `wings-policy-lock.json`. `dsh-wings policy plan --root <dir> --scope ...`
  previews a context before applying changes, `dsh-wings policy apply --file
  <changes.json> --expected-revision N` refuses stale revisions, and
  `GET/POST .../api/v1/policy/plan|apply` expose the same workflow to the
  owner panel. Config writes append `config-write`, `policy-apply`, and
  `config-reload` events with `configRevision` and current/previous hashes to
  `<root>/config-audit.jsonl`; failed changes restore the previous config and
  lock.

- Since 1.2.0 evolution runs can be persisted as jobs under `<root>/jobs/`
  (`wings-job/v1`), exposed by `GET/POST .../api/v1/jobs` (including
  `/jobs/:id/events?cursor=N` and `/jobs/:id/cancel`). Legacy `/run`, `/progress`,
  and `/stop` keep their contracts and use a single job lane. Runs now write
  `runs/<id>/checkpoint.json` after each completed generation and accept
  `resumeFrom: <runId>`; interrupted 0.x runs without a checkpoint stay
  read-only. Normal and terminal runs remove `.claim`; recover stale claims with
  `dsh-wings prune --runs --stale-claims` and prune job metadata with
  `dsh-wings prune --jobs`. `jobs/` and `checkpoint.json` are additive: 1.1 and
  earlier ignore them and existing run files remain readable. `jobs/` is not
  part of backup v2; runs stay authoritative and can be reindexed. To roll back
  to 1.1, stop active jobs and leave or delete `jobs/`; existing config, policy,
  and run data are unaffected.

- Since 1.3.0 streaming responses use the native `lib/pipeline.js` observer.
  Default `pass-through` forwards the upstream stream without cloning and
  observes adapter events with bounded read-ahead; `stream.retryMode` is
  opt-in and defaults to `pass-through`. Set `stream.retryMode: 'draft-buffer'`
  (gate/config or proxy `stream`, or `--stream-retry draft-buffer`) to enable
  bounded draft buffering and refusal retries; revert to `pass-through` to
  return to the 1.2 streaming behavior (the legacy Anthropic high-risk buffered
  path remains available). The proxy now defaults `attempts` to the host policy
  default `3`; pass `--attempts 1` or `kernel: { attempts: 1 }` for the old
  1.2 default. SSE parsing now supports multi-line `data:`, `event:`, `id:`,
  `retry:`, and delta usage, and `usageOf`/`isRefusal` descriptor hooks are
  called by the shared observer. Manual `observeResponse`, non-streaming
  retries, and all data schemas are unchanged. `npm run eval:stream` (also
  included in `npm run eval:offline` and the offline matrix) covers normal,
  refusal, cancel, disconnect, oversized, and usage stream fixtures.

- Since 1.4.0 extensions can be installed from a `wings-extension/v1` manifest
  (`wings-extension.json` or `package.json` `wingsExtension`) through
  `extensions.install(source, { config })` or `dsh-wings extensions
  list|verify|install|remove`. Installed files live under
  `<root>/extensions/<id>/` and `wings.config.json` gains an optional
  `extensions.items` list containing only `id`, `version`, `configHash`, and
  `enabled`. Secret config values must use `{"$env":"NAME"}` references
  resolved from the environment at activation; no config values or secrets are
  written to `wings.config.json`. `GET .../api/v1/extensions` and `doctor`
  report per-instance active/disabled/failed/orphaned extensions.
  `wings-kernel transform|proxy --extension-manifest PATH` installs a manifest
  extension; legacy `--extension FILE` modules and existing configs work
  unchanged. To roll back, remove `extensions.items` from `wings.config.json`
  (or restore the previous config v2 snapshot) and leave or delete
  `<root>/extensions/`; 1.3 ignores the directory and starts normally. To
  disable an extension without deleting it, install with `--no-enable` or set
  its item's `enabled` to `false`. A failed conformance check rolls back all
  registrations before persistence, so installations are all-or-nothing.

- Since 1.5.0 scope patches and policy packs accept optional `limits`
  (`requestsPerMinute`, `maxConcurrentRequests`, `maxTargetCallsPerWindow`,
  `windowSeconds`, `maxBytes`, `maxConcurrentRuns`, `denyMode`). Limits are
  opt-in: scopes/packs without `limits` behave exactly as before. Admission
  returns HTTP 429 with `Retry-After` and `{ok:false,error:{code:"SCOPE_LIMIT"}}`
  before request transformation, streaming concurrency slots release on
  completion or cancellation, and jobs reserve `maxConcurrentRuns` slots at
  creation (`reject` returns 429; `queue` keeps the job queued until a slot
  frees). `GET .../api/v1/limits` and `GET .../api/v1/requests?scope=&cursor=`
  report usage and per-scope requests; the panel scope editor edits limit
  fields and shows current usage. Counters and job reservations are held in
  process memory only and reset on restart; no files or data schemas change,
  and 1.4 ignores the new fields/routes (superseded in 2.0.0 Stage 5: limits
  are durable under `store/v2/state/`). To roll back, remove the optional
  `limits` fields from scopes/policy packs (or restore the previous
  `wings.config.json` snapshot); leftover fields are harmless to 1.5.

- Since 1.9.0 ecosystem packs (`wings-pack/v1`, `wings-pack.json`) install
  offline from local directories, manifests, `file://` URLs, or local `git+`
  specs into `<root>/packs/<id>/<version>/` after verifying per-file sha256
  hashes and component manifests. `dsh-wings packs install|verify|list|remove|pin`
  and `GET .../api/v1/packs` manage them; `wings.config.json` gains an optional
  `packs` section (`wings-pack-config/v1`) and `wings-pack-lock.json` pins
  installed hashes. Optional Ed25519 signatures (`--public-key`,
  `--require-signature`) are checked with Node's built-in crypto; private keys
  are never written to the data root, pack store, or backup bundles.
  `dsh-wings eval-bundle` exports `wings-eval-bundle/v1` and doctor, preflight,
  `GET .../api/v1/eval/summary`, and matrix summaries add
  `wings-provenance/v1`. The release also removes the legacy
  `/wings/session` endpoint, base `set` POST, and client session-preset UI
  (use the session scope layer), stops exporting the module-level `register*`
  helpers from the public `./extensions`/`./research` subpaths, and
  restricts `lib/transport.js` to `attach`/`createRuntime`. Existing loose
  extensions, policy packs, corpora, evaluation fixtures, and 1.8 data keep
  working, and installing a pack is optional. To roll back, remove the optional `packs` section from
  `wings.config.json` (or restore the previous 1.8 config snapshot) and
  reinstall the 1.8 package; leftover `packs/` and lock files are ignored by
  1.8. No data migration is required.

- Since 1.8.0 the panel views live in `lib/client-views/` and are statically
  bundled into `client.js` by `npm run build:client`; the console subscribes
  to `GET .../api/v1/events` (SSE) for live request/job updates and falls back
  to status polling when SSE is unavailable. It adds a Jobs tab
  (events/cancel/resume), a policy plan view, evaluation baseline/scenario
  details, virtualized audit/run lists, cursor paging for audit and runs
  (`GET .../api/v1/runs?cursor=` plus `cursor`/`nextCursor`), request
  cancellation, a four-second toast stack, and keyboard tab navigation. The
  panel slots, API paths, `{ok,value}` envelopes, three languages, and existing
  labels are unchanged. Client and server ship together; a 1.7 server works
  through polling fallback. Rolling back installs the previous package; no data
  migration is needed.

- Since 1.7.0 an instance-scoped event bus (`lib/events.js`) publishes
  `request.matched`, `policy.decided`, `request.transformed`, `retry`,
  `stream.usage`, `stream.refused`, `response.completed`, `audit.written`,
  `job.*`, and `quota.rejected` events. `GET .../api/v1/events` streams
  them as SSE with cursor/Last-Event-ID replay, scope filtering, and
  disconnect/drop-oldest slow-consumer policies; `GET .../api/v1/metrics`
  returns Prometheus text or JSON (`?format=json`). `GET .../api/v1/audit`
  keeps offset pagination and adds `cursor`/`nextCursor`. Host and proxy
  responses add `x-wings-request-id` (the proxy forwards it upstream);
  `wings-kernel transform` adds `requestId`. Events, metrics, replay
  buffers, and SSE queues are process-memory only and are cleared on dispose
  or restart; existing polling routes, audit files, and job journals are
  unchanged (superseded in 2.0.0 Stage 5: event bus v2 persists events,
  metrics, and snapshots under `store/v2/state/`). Rolling back to 1.6
  ignores the new routes/headers/fields with no
  data loss and no migration.

- Since 1.6.0 evaluation adds `lib/eval-harness.js`,
  `eval/scenario.mjs` (`wings-eval-scenario/v1`), matrix
  `kind: "scenario"`, parallel shards (`concurrency`/`--concurrency`), and an
  optional in-process scenario runner (`runner: "in-process"`/
  `--in-process`). Matrix summaries record `runner`/`fingerprints` metadata,
  and `entryFingerprint` now includes kernel version/directive, eval
  script/harness, variant/text, task, seed, and pricing hashes; old resume
  caches are invalidated and re-run automatically (no data loss).
  `eval/run-baseline.mjs` adds `wings-baseline/v1` summary fields
  (`schema`, `kernelVersion`, `taskHashes`, `goalsFile`) and
  `manifest.json`. `eval/report.mjs` validates input schemas and renders
  `description` correctly. The committed `eval/baseline/offline.json` is
  required by the CI/release regression gate; baselines without `schema` are
  read as legacy by `compareMatrixBaseline` but rejected by the gate, and
  unbaselined entries, unknown metric directions, and kernel-version
  differences are warnings while regressions, missing entries, and schema
  mismatches fail. Regenerate the baseline after intentional metric changes.
  New scenario/baseline files are ignored by 1.5; rollback by removing
  `eval/baseline/offline.json` and the CI regression step. Existing v1
  summaries and reports remain readable.

- Stage 2 replaces the panel API v1 and its unversioned alias with the v2 base
  `/plugins/wings-of-freedom/api/v2` only; `GET .../api/v2/meta` reports the
  API/envelope/extension/adapter/backend data-schema versions and route
  capabilities.

- Stage 2 upgrades protocol adapters to contract v3 (`apiVersion: 3` with
  explicit transform/answer/usage/refusal/stream hooks) and backends to v2
  (`apiVersion: 2` with a capability object). `registerProtocolRule` rules are
  shared by endpoint matching, host transport, the proxy, and the kernel CLI;
  use `wings-kernel --extension FILE` to load a custom module in CLI/proxy mode
  (it must use the v2 host and v3/v2 contracts). Run `checkProtocolStream` or
  add `stream` fixtures to `checkProtocolAdapter` to verify an adapter. See
  `docs/extending.md`.

- Since Stage 4 run metadata stamps `schemaVersion: 2` (checkpoints use
  `wings-run-checkpoint/v2`) and profile payloads stamp `schemaVersion: 2`;
  legacy v1 files are upgraded by `dsh-wings migrate --to v3 --store`.
- `runs-index.json` and `profiles-index.json` use index version `2` inside the
  Store v2 generation. A newer index or entry schema is treated as incompatible
  by preflight rather than being silently rewritten.
- Legacy root configuration files (`arm.json`, `gate.json`, `live.json`,
  `audit.json`, `policy-pack.json`) are read only by `dsh-wings migrate`; there
  is no runtime fallback. `scope.txt` and `prompts/` remain referenced assets.
  Invalid values warn through `dsh-wings doctor` and preflight.
- Since 0.9.0 the host resolves one runtime config snapshot for requests,
  doctor, and preflight. Config edits are applied by the panel reload control,
  `POST /plugins/wings-of-freedom/api/v2/reload`, or host-side file watching;
  use `dsh-wings config --json` to preview the resolved snapshot and
  `dsh-wings config --diff --baseline <file>` to compare saved snapshots. The
  v1 and unversioned API prefixes were removed in Stage 2; the `/wings/session`
  endpoint was removed in 1.9.0 (use the session scope layer).
- Since 0.11.0 the runtime registry (`lib/instances.js`) and policy scope store
  (`lib/scopes.js`) are public. The default single-instance behavior and audit
  paths stay unchanged unless bundle config `scopedAudit: true` is set (additional
  non-default instances enable it by default). Scoped audit rows live under
  `<root>/scopes/<scope-id>/`; session policy uses the session scope layer
  (`POST /scopes`). Instance selection in the panel uses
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

Backup v3 restores are generation-atomic. Restore the pre-upgrade bundle with
`dsh-wings restore --file <bundle> --dry-run` first, then run again without
`--dry-run` for a fresh root, or with `--overwrite --backup-out <safety-file>`
when the root already has store/root data. Backup v1/v2 bundles must be
converted to v3 offline before restore; to return to 1.9.0, restore a pre-upgrade
v2 bundle or the untouched old root and reinstall 1.9.0.

## Host and Node support

See `docs/support-matrix.md`. Node 20, 22, 24, and 26 are tested in CI; the DSH
target is `0.4.0-alpha.1`. Untested Node majors and DSH versions produce
warnings, not silent claims of support. The `dshTarget` field in `package.json`
is the machine-readable target used by preflight.
