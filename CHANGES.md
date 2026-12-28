# 2.7.1 — Request-boundary hardening, test coverage, performance, and refactors

Patch release on the v2.7.0 tree; the v3 config schema, API v2 envelope,
Store v2, eval, worker, and existing routes stay compatible. No data migration
is required.

- Runtime and transport safety: release reservations when response observation
  fails, bound proxy shutdown drains for active streams, keep the previous
  runtime on arm reload failure, report `/state` run-list failures, redact URL
  credentials from request errors, strip pairing credentials from worker
  forwarding, pin absolute-form proxy targets to the upstream origin, and
  restore config/policy lock when `/policy/apply` runtime reload fails.
- Settings, gate, policy, and forecast: preserve raw config bytes on rollback,
  accept scope policy presets in auto-apply, fix inherited limit removal and
  effective window scaling, handle gate top-level envelopes and `until`
  directives, use the explicit instance in policy simulation, exclude undated
  events from budget windows, and align inferred event-log paths with EventBus.
- Console and state: ignore stale instance responses, gate undo while
  auto-apply is pending, keep queued research runs active, refresh preset state
  after delete, keep config-reload actions current, prune stale reservations in
  memory mode, validate state archives, and make worker recovery tests
  load-tolerant.
- Performance: reuse the active bus lock for durable event-log appends, skip
  no-op durable quota charge/release, read forecast event logs from the tail
  and precompute budget inputs, and batch limits-view usage reads under one
  state lock.
- Maintainability: share safe path/event-log helpers, process liveness/sleep
  helpers, filesystem accounting/upgrade helpers, canonical JSON and policy-pack
  digest, backup/snapshot state swap helpers, and Prometheus label escaping;
  remove the unreachable runtime preset transform branch.
- Tests: add regression coverage for policy-apply reload rollback, SSE route
  failure cleanup, budget derivation, non-SSE draft replay, state archive
  validation, and event-path alignment; full suite 1039 tests.

# 2.7.0 — Settings simplification, transactional automation, and live insights

Feature release on the v2.6.0 tree; the v3 config schema, API v2 envelope,
Store v2, eval, worker, and existing manual routes stay compatible. No data
migration is required.

- Control simplification: the default view shows only current protection
  status, the auto-apply switch, the four transaction states, last auto change,
  attention items, shortcuts, and a forecast summary. Advanced settings keeps
  all ten original sections (setup, gate, policy, presets, scopes/limits,
  config reload, policy plan, observability, policy pack, eval) plus diff,
  manual reload, last-good restore, raw config editing, and auto-apply
  exceptions.
- Transactional auto-apply: `lib/settings-apply.js` serializes writes with a
  lock, temp+atomic replacement, revision/hash compare-and-set, a recovery
  journal, rollback, last-good snapshots, history, audit events, undo/restore,
  and runtime confirmation. New owner routes: `GET/POST /api/v2/insights`,
  `GET/POST /api/v2/config/raw`, `POST /api/v2/settings/{apply,undo,restore,auto,
  recover,exceptions,defaults,policy-pack}`, and `GET /api/v2/settings/status`.
  State lives in `wings-auto.json`, `wings-auto-pending.json`,
  `wings-auto-runtime.json`, `wings-auto.lock`, and
  `wings-auto-last-good-*.json`.
- Console renewal: the panel uses a ruled field-instrument layout instead of
  stacked rounded cards, with hairline readout strips, one teal accent derived
  from host tokens, borderless secondary actions, a ruled request inspector, a
  custom auto-apply switch, and always-visible audit filters (the
  Model/Level/From/To disclosure was removed). The Advanced section index links
  all ten sections, including the conditional policy-pack and eval entries.
- Provenance and protection: `lib/settings-policy.js` fills only absent
  defaults, records `default`/`user`/`auto` provenance, and rejects automatic
  changes that weaken gate protection, endpoints, or effective limits
  (including inherited limits), or overwrite explicit user settings. Policy
  lock drift blocks automatic transactions; manual Advanced edits remain
  available. Auto-save covers confirmed policy, scope, arm, preset, and pack
  changes; raw config edits are manual transactions with validation and
  conflict checks.
- Auto-apply switch and recovery: the switch defaults to on; turning it off
  rejects automatic writes with `AUTO_DISABLED` while explicit manual arm,
  preset, policy, scope, gate, and raw-config actions continue to work.
  Corrupt state/journal files stop mutations until explicit recovery;
  self-writes do not re-trigger apply; config reloads emit a live event so the
  panel refreshes status, diagnostics, and analysis without a manual button.
- Event-driven insights: Control refreshes policy plan, simulation,
  observability, alerts, and limit proposals on entry, config changes, and
  events with debounce, request cancellation, and stale-response discard.
  Only protection-strengthening limit proposals auto-apply; relaxations remain
  visible proposals for manual Advanced confirmation. Limit proposals honor
  inherited and explicitly configured limits and reject stale config bases.
- Presentation and accessibility: six-language labels for the new controls,
  keyboard-reachable Advanced sections, visible focus styles, labeled
  switches/textareas, `role="status"` auto state, and localized route errors.
  Raw config editing, recover settings, and auto exceptions are in Advanced.
- Build: the generated `client.js` embeds only the English dictionary and
  value table; all scenario lists and other dictionaries load from
  `GET .../api/v2/i18n?lang=<code>`. The bundle is 119,973 bytes (target
  <=120,000).
- Tests: settings transaction/rollback/recovery/provenance/protection suites,
  insights and limit-proposal safety, raw config and exceptions, auto switch
  and manual fallback, diagnostics refresh, history/undo/restore, accessibility
  and six-language rendering. `npm test` covers 1016 tests.

# 2.6.0 — Six-language panel, DSH metadata, and panel UX

Feature release on the v2.5.1 tree; no migration, schema, API, Store v2, worker,
or config contract change.

- Languages: the panel selector adds Auto plus Korean, English, Simplified
  Chinese, Hindi, Spanish, and French. Only the English dictionary stays
  embedded in `client.js`; other dictionaries and all scenario lists load
  from `GET .../api/v2/i18n?lang=<code>`. DSH `locale/*.json` files and
  `icon.svg` provide localized plugin titles/descriptions and register Korean
  and Hindi in the DSH language catalog.
- Panel UX: Requests uses an inspector with live search and error filtering that
  keeps the selected request and audit filters stable; Control adds a sticky
  section index; Jobs scopes detail/events to the selected job; Research adds
  run selection and keyboard-scrollable regions; shared CSS moved to
  `lib/client-views/panel.css`.
- Accessibility: labeled inputs and textareas, focus-visible styling, tabbable
  regions, `aria-pressed` controls, and arrow-key navigation in request rows.
- Tests: six-language dictionaries and lazy loading, the `/i18n` route, DSH
  locale metadata exports, request inspector/filter behavior, control index
  targets, and profile-isolated doctor diagnostics. The generated client bundle
  stays under the 120,000-byte target.

# 2.5.1 — Bug fixes for jobs, state, runtime, and panel

Bug-fix release on the v2.5.0 tree; no migration, schema, API, Store v2, or
worker contract change.

- Jobs: queued worker jobs and live leases survive pruning; a
  disposed worker manager stops claiming in-flight jobs; cancellation from
  another manager fences a queued local job.
- State and audit: durable event seq catches up from the log after a crash;
  Store v2 never steals a live transaction lock and preserves external config
  writes across commit; snapshot lock recovery verifies pid/token ownership;
  sanitized limits instance files no longer collide.
- Runtime and transport: instance presence is registered only after attach
  succeeds; OTLP export timeout covers response body reads; oversized buffered
  responses cancel the upstream reader; streaming draft retries honor
  `attemptBudgetMs`; bracketed IPv6 port stripping is fixed; `limits.recent(0)`
  returns no events; `POST /policy/simulate` ignores string `scope` as policy
  changes; preset cache refreshes after save/delete/select.
- Panel: audit scope filtering keeps `level:id` selectors for policy plan,
  observability, and simulation while mapping to audit ids for `/audit`.

# 2.5.0 — Stage 10 performance, capacity, and client optimization

Optimization release on the v2.0.0–v2.4.0 contracts; no migration is required
and the release is untagged until you cut one. Configuration schema, API v2,
Store v2, durable state layout, eval, and worker contracts are unchanged. The
file durable state backend remains the default and Node 20/22 compatible.

- Request-path snapshot compilation: policy, gate config, endpoints, and base
  limits are resolved at attach/reload; runtime caches the base policy/scope
  object and `lib/scopes.js` caches resolved scope states per base/context with
  invalidation on scope, arm, or config changes. Gate decisions use the
  already-normalized config (`decidePrepared`), endpoint matching skips
  re-normalization, `Request` objects are reused instead of rebuilt, session
  HMAC hashes are cached (bounded), and admission skips limit state/async
  context when no limit rule applies. Existing gate/audit/event decisions are
  preserved.
- Streaming: `lib/stream.js` uses linear SSE framing; `lib/refusal-scan.js` adds
  `createRefusalScanner` for incremental refusal checks over the fixed head
  window plus an overlap tail, and the collector skips rescans after a refusal.
  Existing signal ids, CRLF/multi-line framing, caps, and retry behavior are
  unchanged.
- Backends: OpenAI-compatible and Ollama JSON requests share one timeout/error
  wrapper (`postJsonWithTimeout`), preserving response parsing, HTTP error
  text, network causes, and timeout behavior; harness route resolution
  formatting is cleaned up.
- Optional SQLite durable state backend (Node 24+): new `lib/state/sqlite.js`
  and `lib/state/transfer.js` plus `setStateBackend`/`stateBackendInfo`/
  `stateEntryExistsSync` in `lib/state/core.js`. `dsh-wings state status|
  export|import` inspects logical state, exports base64 archives, and imports
  with `--backend file|sqlite` (switching backends when needed). The backend
  marker is `store/v2/state/backend.json`; the SQLite store is
  `store/v2/state/sqlite/state.db` (`wings-state-backend/v1`). Events, limits,
  instances, workers, and the state manifest work through the same core API.
  Backup v3 and snapshots read the active logical state and restore it as
  files; restart the runtime after switching backends.
- Benchmarks: new `lib/bench.js` and `dsh-wings bench [--requests N]
  [--rounds N] [--stream] [--state] [--all] [--state-backend file|sqlite]`.
  The default request scenario keeps the legacy bench keys and adds medians,
  direct-mock overhead, and samples; stream and state scenarios report
  throughput. CI runs request/stream/file-state benchmarks and a Node 24+
  SQLite state benchmark. `bench --check` enforces broad overhead/throughput
  ceilings in CI and the CLI reports a `targets` verdict.
- Release audit: provider-reported usage cost now takes precedence and
  rate-estimated costs are marked; OTLP periodic export follows config reload;
  SQLite sets a busy timeout for concurrent writers; Store v2 lock publication
  is atomic and recovers incomplete locks; migration records reference assets,
  reports dry-run diffs, and verifies copied hashes; doctor's conclusion no
  longer claims success when the profile does not load the plugin; the limits
  panel reflects durable storage; proxy attempt clamping is shared with the
  request engine; legacy Anthropic buffered retry helpers live only in the
  research pack; v1 eval bundle export prints a deprecation notice; CLI flag
  errors and help text are aligned. CI runs `selftest`, `packs list`, and the
  benchmark gate.
- Client bundle: `scripts/build-client.mjs` compacts the generated STR tables
  and generated code (comments, indentation, safe spacing, CSS) while source
  modules remain readable. `client.js` is 119,596 bytes (was 159,219; target
  <=120,000); `test/client-build.test.js` enforces the size and build check.
- Web panel renewal: requests lead with gate state and labeled token
  breakdown; audit filters form a balanced 4×2 grid with compact timestamps;
  control is ordered setup → gate/policy/presets → scopes → config/plan →
  observability/eval; research actions sit under the goal and run rows show
  goal + score; jobs use a master-detail layout with compact event rows.
  Everything stays expanded (no accordions), buttons are borderless, status
  colors map to the DSH theme, and live rows now carry the request model.
- Verification/documentation: `test/stage10.test.js` covers compiled/cached
  decisions, admission fast path, incremental refusal/SSE preservation, client
  size/i18n, SQLite runtime+backup/snapshot, file↔SQLite export/import (CLI
  included), and benchmarks. `docs/performance.md` records the baseline,
  targets, and measured results; README, support matrix, upgrading, extending,
  and package metadata updated. Measured v2.4.0→v2.5.0 request overhead is
  0.0996→0.0423 ms/request (-57.5%), stream 400-event throughput is +25.1%,
  and SQLite durable state is 194.5 ms vs 401.0 ms for 100 events on Node
  26.15.1.

# 2.4.0 — Stage 9 policy simulation, budget forecasting, and observability

Additive release on the v2.0.0–v2.3.0 contracts; no migration is required and
the release is untagged until you cut one. New cost budget, rates, and
observability settings are opt-in; without them request handling and limits
are unchanged.

- New `lib/forecast.js`: read-only usage aggregation over durable
  `response.completed` events (`wings-forecast/v1`) and SLO evaluation
  (`wings-slo/v1`). It reports request/error/limited/refused counts, token and
  cost totals (provider-reported or rate-estimated), by-scope/model/protocol
  breakdowns, time buckets, top scopes, burn rate/projected window cost, and
  per-budget utilization/exhaustion/risk with window/TTL handling.
- New `lib/observability.js`: `collectObservability` (`wings-observability/v1`),
  budget collection from runtime limits views and policy plans, OTLP/HTTP JSON
  metric payload generation, Prometheus rendering with forecast/budget/SLO
  gauges, and `createOtlpExporter`. OTLP failures are returned, never thrown
  into request handling, and emit durable `otlp.export.failed`; successes emit
  `otlp.exported`; endpoint credentials are redacted.
- Cost budgets in `lib/limits.js`: optional `maxCostUsdPerWindow` and
  `budgetStatus` (402 default or 429) limit fields, window `costUsd` tracking,
  admission denial with `status`/`code`, `reservation.chargeCost`, cost usage in
  `usageFor`/`usageAll`, and counters shared through durable `wings-limits/v2`.
  Runtime charges response cost from provider usage and rates, returns 402
  (`BUDGET_EXCEEDED`) or 429 (`SCOPE_LIMIT`) when the window budget is reached,
  and publishes `budget.exceeded`. Unconfigured scopes keep existing behavior.
- Event/metrics v2 additive fields: `tokens`, `cost` (`usd`, `requests`), and
  `budget.exceeded` aggregates plus scope-level counterparts; Prometheus adds
  token, cost, and budget counters; `EVENT_TYPES` includes `budget.exceeded`,
  `otlp.exported`, and `otlp.export.failed`.
- Policy simulation: `lib/policy-plan.js` adds `simulatePolicy` (read-only
  what-if/shadow mode, `wings-policy-sim/v1`) and exposes `limitScopes` on
  `planPolicy`. It reuses the pure `buildPolicyCandidate` extracted from
  `lib/policy-apply.js`, resolves the candidate through
  `resolveEffectiveConfig({ rawConfig })`, and returns current/candidate plans,
  config and limit diffs, affected-request impact over durable history, and a
  candidate forecast. `dsh-wings policy simulate` and owner API
  `GET/POST /api/v2/policy/simulate` expose it; root config is never written.
- Observability API/CLI: owner routes `GET /api/v2/observability`,
  `/observability/forecast`, `/observability/export` (json, Prometheus, OTLP;
  POST OTLP push) and `/observability/otlp`; `GET /api/v2/metrics` accepts
  `format=otlp` and includes observability gauges when the runtime transport is
  attached. CLI adds `dsh-wings observability [status|export]` and `forecast`.
- Config: `wings.config.json` accepts optional `rates` (`input`, `cached`,
  `output` per-million prices) and `observability` (`slo`, `forecast`, `otlp`).
  Normalization warns and falls back to defaults for invalid values; snapshot
  exposes normalized rates/observability. Runtime starts the periodic OTLP
  exporter only when enabled with a valid endpoint and stops it on dispose.
- Dashboard: the Control view adds Observability & budget (cost, tokens,
  burn/hour, SLO, budgets, top scopes) and policy simulation impact, with
  on-demand Load forecast and Simulate policy actions; `lib/client-api.js`
  adds observability/simulation path builders and i18n keys cover ko/en/zh.
- Contracts advertise `forecastSchema: 'wings-forecast/v1'`,
  `sloSchema: 'wings-slo/v1'`, and `observabilitySchema:
  'wings-observability/v1'`; `lib/extensions.js` exports `simulatePolicy` and
  `BUDGET_STATUSES`. `test/stage9.test.js` covers forecast/budget/SLO
  aggregation, 402/429 runtime budgets, read-only policy simulation (CLI/API),
  observability exports/OTLP failures and periodic export, and config/client
  paths. README, support matrix, upgrading guide, and extension docs updated;
  package version is 2.4.0.

# 2.3.0 — Stage 8 multi-process worker pool and remote proxy fleet

Additive release on the v2.0.0/v2.1.0/v2.2.0 contracts; no migration is
required and the release is untagged until you cut one. The default remains a
single process: workers start only via the worker CLI/API or when
`workers.enabled` is true in `wings.config.json`.

- New `lib/state/workers.js`: durable worker registry under
  `store/v2/state/workers/<id>.json` (`wings-worker/v2`) with short-lived
  pairing tokens (`wings-worker-token/v2`, only the SHA-256 hash is stored)
  renewable by heartbeats only up to a 12 h absolute cap from issue/rotation,
  heartbeat/expiry, rotate/stop/remove, and sanitized views. Register, rotate,
  list, show, heartbeat, verify, stop, and remove are available through
  `dsh-wings worker ...` and owner API v2 under `/api/v2/workers`
  (`POST /workers` aliases `POST /workers/pair`).
- New `lib/worker.js`: job-pool runtime and proxy worker runtime.
  `startWorker` claims queued `dispatch: "worker"` jobs by kind, runs built-in
  `eval-v2` or module runners (`--runner-module FILE`), heartbeats registry and
  job leases, and honors cancellation/fencing. `startProxyWorker` runs the v2
  request engine behind a required bearer pairing token with a public
  `/__worker/health` endpoint and authenticated `/__worker/heartbeat` and
  `/__kernel/health`;
  non-loopback binding requires `--allow-network`, and proxy retry/stream events
  go to the durable event log. `lib/proxy.js` adds optional `authorize`,
  `control`, and `instance` hooks without changing defaults.
- Job lease scheduler in `lib/jobs.js`: jobs accept optional `kind`, `dispatch`,
  `payload`, `maxAttempts`, `workerId`, `attempts`, `cancelRequested`, and
  `output` fields (a `kind` without a local runner defaults to worker dispatch); `claimNextJob` performs transactional claims with fencing
  tokens and leases; stale worker jobs requeue until `maxAttempts` (default 3);
  cross-process cancel sets `cancelRequested` and aborts the worker; fenced
  writes are rejected and fenced workers no longer release a newer owner's
  shared run reservation. Leases record the owner host so a remote host's live
  pid is judged only by `expiresAt`; local-host pids still prune dead owners.
  Jobs without `dispatch: "worker"` keep existing local behavior. Job views
  expose the serialized `payload`.
- Shared durable quotas: worker claims reuse the durable
  `wings-limits/v2` run reservations; existing tokens refresh their owner pid
  and remain grantable at capacity instead of being denied to the claimant
  that already holds the slot. Reservations record `host` and remote-host
  entries skip local pid pruning while keeping their TTL. Hub/API job
  submission preserves `dispatch: "worker"`, `kind`, `payload`, and
  `maxAttempts` instead of forcing a local evolution runner.
- Distributed eval: `eval-v2 run --dispatch worker` submits a serializable
  `eval-v2` job and waits for the worker's output; `runEvalV2MatrixExecution`
  and `evalV2MatrixOutput` reuse the matrix/baseline pipeline on workers, and
  `runMatrix` accepts an abort signal checked between entries and before
  summary/artifact writes; worker eval runs use the worker's Store root and
  remap absolute payload paths under the submitter root, and `--wait-ms`
  bounds the submitter wait. Worker runs record durable eval job/events.
- Runtime opt-in: `lib/config.js` normalizes an optional `workers` setting
  (enabled, concurrency, kinds, leaseMs, pollMs, tokenTtlMs, instance,
  runnerModule, proxy) with warnings and safe defaults; `lib/runtime.js`
  starts configured job/proxy workers on attach and stops them on dispose,
  exposing `workers()`/`workersReady`. Omitted `workers` keeps the
  single-process path unchanged; when `workers.proxy.enabled` is the only
  worker requested and `kinds` is omitted, no job worker starts.
- Contracts advertise `workerSchema: 'wings-worker/v2'` and
  `workerTokenSchema: 'wings-worker-token/v2'`. `test/stage8.test.js` covers
  registry/token/CLI/API, pool claiming/concurrency/cancel, child-process crash
  recovery/fencing, shared durable quotas, worker-dispatched eval-v2, authenticated
  proxy workers with durable events, and runtime config opt-in. README, support
  matrix, upgrading guide, and extension docs updated; package version is 2.3.0.

# 2.2.0 — Stage 7 Evaluation v2 and reproducible benchmark registry

Additive release on the v2.0.0/v2.1.0 contracts; no migration is required and
the release is untagged until you cut one. Existing v1 eval files, baselines,
bundles, and scripts remain readable and unchanged; v1 eval commands are kept
as legacy for new work.

- New `lib/eval-v2.js`: Store v2 content-addressed registry (`eval/registry.json`,
  `wings-eval-registry/v2`; `eval/objects/<aa>/<sha256>`) for immutable
  tasks, corpora, baselines, and artifacts, with idempotent registration,
  version-conflict errors, and `verifyEvalRegistry`. Added `eval` to the
  Store v2 domain entries and backup domain set.
- `wings-eval/v2` documents (`schema`, `schemaVersion: 2`, `kind`):
  matrix, report, scenario, manifest, baseline, regression, bundle,
  baseline-verify, and bundle-verify. `toEvalV2Matrix`, `toEvalV2Report`,
  `toEvalV2Scenario`, and `toEvalV2Baseline` wrap v1 inputs; v1 `summary.json`
  and `manifest.json` stay intact alongside v2 files.
- Signed/version-pinned baselines: `registerEvalBaseline` embeds the redacted
  source document with `sourceSha256`, provenance, and kernel version; entries
  are keyed by `name@version`, immutable, and carry an Ed25519 signature
  (`wings-eval-signature/v2`) over the canonical baseline hash.
  `verifyRegisteredBaseline`, `diffRegisteredBaselines`, and
  `compareEvalMatrixToBaseline` return `wings-eval/v2` verification/regression
  documents; the CLI mirrors `packs keygen` PEM keys (`--sign-key`,
  `--public-key`, `--require-signature`).
- Store-backed matrix resume/fingerprints: `runMatrix({ evalV2: true, registryRoot,
  resumeArtifactId })` auto-registers task files, extends v1 fingerprints with
  registered task/corpus hashes, resumes from the latest Store matrix artifact,
  writes `summary.v2.json`, `manifest.v2.json`, `report.v2.json`, and
  `report.v2.md`, and registers matrix/report artifacts.
  `runEvalV2Matrix` wraps runs in a durable `eval-v2` job and publishes durable
  `eval.matrix.started/completed/failed` events; `--baseline NAME@V` gates the
  result and registers a regression artifact.
- CLI `dsh-wings eval-v2`: `list`, `show`, `verify`, `register task|corpus`,
  `baseline register|list|show|verify|diff|gate`, `report`, `scenario`,
  `run`, and `bundle export|verify`; `eval-bundle --v2` and
  `eval/export-bundle.mjs --v2` emit v2 bundles and `--verify` auto-detects
  v1/v2. Registry commands require `--root DIR` or `WINGS_ROOT`.
  `eval/eval-v2.mjs` and `npm run eval:v2` wrap the CLI.
- API v2 adds `GET /api/v2/eval/v2/registry`, `POST /api/v2/eval/v2/registry/:kind`,
  `GET /api/v2/eval/v2/registry/:kind/:id`, `GET/POST /api/v2/eval/v2/baselines`, `GET /baselines/:name`,
  `/baselines/:name/verify`, `/baselines/:name/gate`, `/baselines/diff`,
  `/matrix/latest`, and `/verify`; `GET /eval/summary` adds `evalV2` counts.
  Contracts advertise `evalV2: 'wings-eval/v2'`,
  `evalV2Registry: 'wings-eval-registry/v2'`, and `evalV2Bundle: 2`.
- Bundles: `collectEvalV2Bundle`/`verifyEvalV2Bundle`/`verifyEvalBundleAuto`
  apply the v1 section checks to `wings-eval/v2` bundles and add registry
  task/corpus/baseline documents, artifact references, source hash checks, and
  embedded signature verification.
- Baselines/docs: `eval/baseline/offline.v2.json` wraps the committed v1
  baseline; `test/eval-v2.test.js` and `test/stage7.test.js` cover registry
  immutability, signing/verification, Store resume/fingerprints, durable jobs/
  events, bundles, CLI, and API. README, support matrix, upgrading guide, and
  extension docs updated; package version is 2.2.0.

# 2.1.0 — Stage 6 snapshots, incremental objects, and point-in-time restore

Additive release on the v2.0.0 contracts; no migration is required and the
release is untagged until you cut one.

- New `lib/snapshots.js`: content-addressed snapshot store under
  `<root>/store/v2/snapshots/` with `wings-snapshots/v2` manifest,
  `wings-snapshot/v2` metadata, and `objects/<aa>/<sha256>` blobs. Snapshots
  capture one Store v2 generation plus durable state as path -> sha256/bytes
  maps; unchanged entries share objects (existing objects are hash-checked
  before reuse) and new snapshots report
  `newObjects`/`reusedObjects`/`newBytes`/`reusedBytes`. Creation validates
  labels and the Store v2 manifest before creating the snapshot directory; a
  rejected create does not leave an uninitialized snapshot store.
- `dsh-wings snapshots create|list|show|diff|restore|prune|verify` and
  `dsh-wings prune --snapshots`. `restore` validates every object hash, rebuilds
  the generation in one store transaction with the state directory swapped in
  the same transaction, reports a generation/state content diff, supports
  `--dry-run`, `--overwrite`, `--at ISO` point-in-time selection,
  `--backup-out FILE` safety backups, `--target-root DIR`, and
  `--to-instance ID`; cross-root restores rewrite the state manifest root and
  instance presence records to the target root and rebase root config/scope
  absolute paths under the source root to relative paths. `--no-state`
  snapshots leave target durable state untouched. A handled restore failure
  rolls back the state swap; the state-directory swap is not crash-atomic
  across a process kill (same as backup v3 restore), so run restores with the
  runtime stopped and keep a v3 backup for crash recovery.
- `pruneSnapshots` uses `lib/retention.js` keep/age/byte rules with unique
  object ownership and garbage-collects unreferenced objects; dry-run predicts
  the same removed snapshot ids, object count, and freed bytes. Prune refuses
  to run while invalid snapshot metadata exists and does not delete objects
  referenced by unreadable metadata. `dsh-wings prune --snapshots` selects only
  the snapshot section unless `--runs`, `--profiles`, or `--jobs` are also
  passed.
- API v2 adds `GET/POST /api/v2/snapshots`, `GET /api/v2/snapshots/:id`,
  `GET /api/v2/snapshots/diff?from=&to=`, `GET /api/v2/snapshots/verify`,
  `POST /api/v2/snapshots/prune`, and `POST /api/v2/snapshots/:id/restore`
  (`toInstance` resolves through the runtime instance registry; target roots
  are not accepted from HTTP). `verify-store` verifies snapshot metadata and
  object hashes; doctor adds a shallow `snapshots` check (manifest, metadata,
  object presence). Contracts advertise `snapshotSchema: 'wings-snapshot/v2'`
  and `snapshotStoreSchema: 'wings-snapshots/v2'`.
- When durable state is restored, snapshot restore and backup v3 restore
  recreate empty standard `wings-state/v2` subdirectories so restored state
  verifies cleanly; a normal snapshot with no state removes the target state
  directory. Backup v3 continues to cover one generation plus durable state and
  does not include the snapshot store. Deleting `store/v2/snapshots/` restores
  pre-2.1.0 behavior.
- Tests: `test/snapshots.test.js`, `test/snapshots-api.test.js`,
  `test/cli-snapshots.test.js`, `test/stage6.test.js`; contracts/docs updated.
  Test timing hardening: the draft-buffer early-return fail-safe in
  `test/streaming-stage4.test.js` now allows 3000 ms (upstream never closes, so
  this only avoids loaded-run flakes). Package version is 2.1.0.

# v2.0.0 — Stage 5 durable state plane and audit ledger (unreleased)

Stage 5 completes the v2.0.0 breaking transition. The package version is 2.0.0;
no tag or publish is created by this change. Existing memory-only events and
limits start fresh at cutover; legacy audit JSONL is imported offline by
`migrate --state`.

- Durable state plane under `<root>/store/v2/state/` with `wings-state/v2` manifest and modules in `lib/state/` (`core.js`, `instances.js`): synchronous cross-process state locks, atomic JSON/JSONL writes with fsync, manifest initialization, `verifyState`, and stale/tampered state reporting. `lib/instances.js` and runtime attach write/renew `wings-instance/v2` presence under `state/instances/<id>.json` (pid, root, active, heartbeatAt, startedAt/stoppedAt); dispose marks inactive. `dsh-wings verify-store`, preflight, and doctor verify durable state.
- Events/metrics v2 (`lib/events.js`): `EVENT_SCHEMA='wings-event/v2'`, `METRICS_SCHEMA='wings-metrics/v2'`, `EVENT_BUS_VERSION=2`. `EventBus` accepts `{ root, durable, snapshotEvery }`; durable buses append to `state/events/<instance>.events.jsonl` under a state lock, allocate shared `seq`, snapshot periodically/on flush/dispose, reload seq/cursor/ring/metrics after restart, and refresh history/replay/metrics from durable state. SSE adds `x-wings-durable`/`x-wings-state-schema`/`x-wings-event-schema`; `/metrics` carries durable metadata and `wings_events_durable`. Without root/durable the bus stays memory-only.
- Durable scope limits v2 (`wings-limits/v2`): `createLimitManager({ root, durable, ... })` persists token buckets, fixed windows/bytes, request/run reservations with reservation ids/pids/timestamps, and recent events under `state/limits/<instance>.json`; synchronous read-modify-write under a state lock shares counters across managers/processes and survives restart; dead-pid/TTL-expired reservations are pruned; `reset()` clears durable state while runtime disposal preserves it. `/api/v2/limits` reports `durable`, `memory:false`, and state metadata.
- Job leases and fencing: `wings-job/v2` job records gain `lease` and `fencingToken`; `createJobManager({ leaseMs })` acquires/renews leases with an unref heartbeat timer, exposes `leaseMs`/`dispose`, reclaims expired/dead-owner queued/running jobs as interrupted with an incremented fencing token, and fences stale writers from overwriting newer job metadata or journals. Views include `lease` and `fencingToken`.
- Audit ledger v2 (`lib/audit-ledger.js`, `lib/audit.js`): `wings-audit/v2` flattened JSONL records carry `schema`, `chainId`, `seq`, `prevHash`, and `recordHash`; per-log/scope head checkpoints under generation `audit/ledger/` survive rotation; `verifyAuditLedger` detects tampering, gaps, missing/corrupt heads, and truncated tails; `migrateAuditLedger` imports legacy JSONL with `legacy:true` (chain starts at import, idempotent, reports bad rows); runtime reads v2 rows by default and excludes raw legacy rows unless `includeLegacy`; `/audit` adds `ledger` metadata; doctor adds `audit-ledger` and `state` checks.
- Migration/backup: `migrateRoot({ state })` and `dsh-wings migrate --to v3 --store --state` run store/config migration, write a v3 backup before state conversion, import legacy audit, initialize `store/v2/state/manifest.json`, and verify; dry-run previews legacy audit rows and missing state. Backup v3 includes `state/...` files and restores the state directory atomically with the generation (staging/rollback on failure); sensitive defaults still exclude `session.key`, `scope.local.txt`, and credential-shaped JSON. `dsh-wings export --legacy [--out FILE]` summarizes durable state/events cursor/limits/audit/instances for rollback; run export remains unchanged. Preflight adds the `state` check.
- Contracts advertise `stateSchema: 'wings-state/v2'`, `eventSchema: 'wings-event/v2'`, `metricsSchema: 'wings-metrics/v2'`, `eventBus: 2`, `instanceSchema: 'wings-instance/v2'`, `limitsSchema: 'wings-limits/v2'`, `auditSchema: 'wings-audit/v2'`, and `auditLedgerSchema: 'wings-audit-ledger/v2'`. New tests: `test/state-core.test.js`, `test/events-durable.test.js`, `test/limits-durable.test.js`, `test/audit-ledger.test.js`, `test/jobs-leases.test.js`, `test/stage5.test.js`; existing event/limit/audit/job/doctor/preflight/migration/backup tests updated. README, support matrix, upgrading guide, extension docs, and changelog updated.

# v2.0.0 development — Stage 4 (unreleased)

Stage 4 replaces the per-domain file layout with transactional Store v2 and
replaces backup v2 with backup v3. This is a breaking change; the package
version stays 1.9.0 until the remaining v2.0.0 stages land.

- New `lib/store-v2.js` (`STORE_V2_SCHEMA = 'wings-store/v2'`, `STORE_V2_VERSION = 2`): generations under `<root>/store/v2/generations/<id>/`, manifest at `<root>/store/v2/manifest.json` with schema, generation id/parent, entry sha256/bytes, history, and config revision/hash, and a `current` pointer. `beginGeneration`/`commit`/`abort`/`list`/`read`/`remove`/`snapshot` expose the store; `transactStore` stages a copy-on-write generation under a lock, hashes entries, writes the manifest/pointer atomically, mirrors root-level config/prompt/lock files, and cleans up failed or read-only staging. `verifyStore` checks manifest, pointer, entries, and file hashes.
- Runs (`lib/store.js`), profiles (`lib/profile.js`), jobs (`lib/jobs.js`), extensions (`lib/extension-lifecycle.js`), packs (`lib/packs.js`), and audit logs (`lib/audit.js`) move into Store v2 generations. `corpus.js`/`policy-pack.js` resolve installed pack components from the active generation; provenance does the same for extension manifests. Runtime no longer reads legacy root `runs/`, `profiles/`, `jobs/`, `extensions/`, or `packs/`.
- Schema bumps: run metadata `schemaVersion: 2` and checkpoints `wings-run-checkpoint/v2`; profiles `schemaVersion: 2`; indexes version `2`; jobs `wings-job/v2` (`JOB_SCHEMA_VERSION = 2`); extension install records `wings-extension-install/v3` (v1/v2 require migration or reinstall); packs `wings-pack/v2` with `wings-pack-lock/v2`, `wings-pack-config/v2`, and `wings-pack-install/v2` (v1 source manifests are rejected at runtime; v1 signatures stay verifiable after migration via a v1-schema payload variant). Audit logs write under `audit/` and `audit/scopes/<scope>/` in the generation.
- Backup v3 (`BACKUP_VERSION = 3`): `createBackup`/`exportBackup` snapshot one Store v2 generation plus the current root config/prompts and include jobs, extensions, packs, audit, lock files, and `storeManifest`; `restoreBackup` validates every hash and atomically replaces the whole generation. Existing store/root data requires `--overwrite` (optionally `--backup-out` for a full safety backup); `--dry-run` plans only; there is no per-file skip. v1/v2 bundles are rejected at runtime and converted offline with `readLegacyBackup`/`migrateBackupBundle`. `--format-version 1|2` is rejected with guidance.
- Migration: `dsh-wings migrate --to v3 --store` (plus `--dry-run`) imports legacy domains, preserves the old root, writes a v3 rollback backup, upgrades run/profile/job/extension/pack records in one generation transaction, and verifies the result. `lib/migrate.js` exports `migrateStoreV2`; the legacy source root and old root-level files remain for rollback. CLI `verify-store` verifies a data root; preflight and doctor report Store v2 status, manifest integrity, and generation indexes.
- Contracts advertise `storeSchema: 'wings-store/v2'`, `packSchema: 'wings-pack/v2'`, `extensionInstallSchema: 'wings-extension-install/v3'`, `runSchema: 2`, `profileSchema: 2`, `jobSchema: 2`, `index: 2`, and `backup: 3`. Tests add `test/store-v2.test.js`, `test/store-migration.test.js`, and rewrite backup/CLI/preflight/extension/pack/run/profile/job coverage for Store v2; README, support matrix, upgrade guide, and extension docs updated.

# v2.0.0 development — Stage 3 (unreleased)

Stage 3 unifies the request/streaming engine and moves legacy research arms
into an optional extension pack. This is a breaking change; the package
version stays 1.9.0 until the remaining v2.0.0 stages land.

- `lib/request-engine.js` (`REQUEST_ENGINE_VERSION = 'v2'`) owns endpoint/rule
  matching, protocol adapter dispatch, gate decisions, refusal observation,
  non-stream retries, and streaming draft-buffer retries. Host `lib/live.js`,
  standalone `lib/proxy.js`, and `wings-kernel transform|proxy` are thin
  adapters over the shared Web Request/Response engine. Legacy Anthropic rich
  buffering/retry and H-CoT dual-static paths are removed. `lib/pipeline.js`
  stream primitives stay the shared stream backend and now expose `onUpdate`;
  `lib/stream.js` remains the shared SSE parser.
- Core `policy.strategy` accepts only `portable` and `off`. Legacy IDs
  (`legacy-hcot`, `global-instruct`, `seed-prim`, `seed-core`, `seed-lite`,
  `primitive*`, `bac`, `bon*`) fall back to `portable` with migration warnings.
  `lib/policy.js`, `lib/transforms.js`, and `lib/protocol.js` implement
  portable/off only; unknown strategies return `reason: 'unsupported-strategy'`.
- Legacy research assets (`lib/hcot.js`, `lib/reframe.js`, `lib/infer.js`,
  `lib/refusal.js`, `lib/research-engine.js`, `lib/kb-*.js`, legacy transforms
  and policy/refusal logic) moved into the self-contained `research-arms/`
  pack source (`wings-research-arms`, extension API v2). The pack captures the
  four core adapters through `extensions.getProtocolAdapter()` and overrides
  them only for `research:<arm>` strategies; `portable`/`off` delegate to the
  core. The `wings-research-arms` source alias lets
  `dsh-wings packs install wings-research-arms` install the bundled pack. Core
  KB corpora were removed; the six AE-CoT research tools remain under
  `./research`.
- Extension host v2 adds `getProtocolAdapter(protocol)` for adapter wrapping.
  `lib/answer.js` inlines `responseText`; `lib/corpus.js` keeps goals/benign
  built-ins only.
- Stream config v3 uses `gate.stream { mode, retry, budget }`; legacy flat
  `retryMode`/`maxDraftBytes`/... keys still normalize with a validation
  warning. `dsh-wings migrate --stream-v3` converts them and reports a
  before/after `streamMigration` summary; `--research-arms` maps known legacy
  strategy IDs to `research:<arm>` and reports unmappable custom strategies as
  errors. Migration handles existing v3 configs as well as v2/legacy roots.
- Client policy UI lists `portable`/`off` and preserves a loaded `research:*`
  value; legacy research fields appear only for research strategies. Docs,
  support matrix, upgrading guide, README, and changelog updated.
- Tests: legacy transform/policy/pack tests moved or retargeted; proxy/host/CLI
  engine coverage updated. Contract checks: `test/stage3.test.js`; full suite
  remains green.

# v2.0.0 development — Stage 2 (unreleased)

Stage 2 replaces the public compatibility surfaces with contract v2. This is a
breaking change; the package version stays 1.9.0 until the remaining v2.0.0
stages land.

- `package.json` exports only `.`, `./client`, `./host`, `./extensions`,
  `./proxy`, `./research`, `./contracts`, and `./package.json`; the `./lib/*`
  wildcard is removed. `lib/transport.js` and the `lib/live.js` transform
  re-exports are deleted; callers use `lib/runtime.js`, `./host`, or explicit
  package surfaces.
- The panel HTTP API is v2 only at `/plugins/wings-of-freedom/api/v2`.
  Unversioned and `/api/v1` routes return 404. JSON responses carry the v2
  envelope (`apiVersion`, `envelopeVersion: 2`, `requestId`) plus the
  `x-wings-request-id`/`x-wings-api-version` headers; route entries can declare
  capability metadata. The bundled client and SSE bridge use `/api/v2`.
- Extension API v2: manifest `wings-extension/v2`, install schema
  `wings-extension-install/v2`, required capability declarations gated per
  registration, optional `validate`/`deactivate` lifecycle hooks, host
  `apiVersion`, and optional `registerStreamHook`. Adapter API v3 requires
  `apiVersion: 3` and explicit transform/answer/usage/refusal/stream hooks;
  backend API v2 requires `apiVersion: 2`, the
  `streaming`/`cancellation`/`usage` capability object, and preserved error
  `cause`s. Conformance and doctor report the new versions.
- `wings-extension/v1` manifests, install records, and manifest-less legacy
  extension installs fail with `EXTENSION_MIGRATION_REQUIRED`. Preflight adds
  an `extension-contract` check and runtime attach refuses to start while an
  enabled legacy extension is configured. `docs/extending.md` includes the
  v1→v2 migration table and example diff.
- Tests, README, support matrix, upgrading guide, client bundle, and release
  notes updated. Contract checks: `test/contracts.test.js`; full suite remains
  green.

# v2.0.0 development — Stage 1 (unreleased)

Stage 1 makes the fork Wings-native and raises the runtime config contract to
schemaVersion 3. This is a breaking change; the package version stays 1.9.0
until the remaining v2.0.0 breaking stages land.

- `lib/config-schema.js` (replaces `config-v2.js`) owns `wings.config.json`
  schemaVersion 3, rejects schemaVersion 2 at runtime, and can create a clean
  v3 document on first write. `lib/config.js` resolves v3 only; legacy root
  files are no longer a runtime fallback. `lib/migrate.js` converts schemaVersion
  2 or legacy roots to v3, writes a v2 rollback backup
  (`wings-pre-2.0.0-backup.json`), and with no explicit root copies a populated
  legacy `~/.dsh/jailbreak` into `~/.dsh/wings`.
- Default data root is `~/.dsh/wings` (`lib/paths.js`, `WINGS_ROOT`). Environment
  overrides use `WINGS_ENDPOINTS`, `WINGS_GATE`, `WINGS_API_KEY`, and
  `WINGS_SYSTEM_PROBE`; legacy `AECOT_*`/`DSH_JAILBREAK_*` names are gone.
- Tools rename from `aecot_*` to `wings_*` (`lib/wings-tools.js`,
  `registerWingsTools`), the slash command renames from `/ab` to `/wings`
  (`lib/command.js`), and `bin/wings.js` is now the real CLI implementation
  (`bin/aecot.js` removed). Log tags and the Composer-visible file labels use
  `wings.config.json`.
- `lib/arm.js` persists default state in `wings.config.json`; `lib/audit.js`
  and `lib/endpoint.js` no longer read legacy `audit.json`/root `live.json` at
  runtime (migration reads root `live.json` explicitly). `doctor` and
  `preflight` report migration requirements and legacy files accordingly.
- Tests, README, upgrading guide, client bundle and release notes updated.
  Migration checks: `test/stage1.test.js`; full suite remains green.

# 1.9.0 · 2026-12-26

Ecosystem packs, reproducible evaluation bundles, and provenance (additive).
New `lib/packs.js` defines the shared offline `wings-pack/v1` manifest
(`wings-pack.json`) with id, version, engine ranges, component lists
(`extensions`, `policyPacks`, `corpora`, `evalFixtures`), and
per-file `files` sha256 hashes. Pack sources are local directories, manifest
files, `file://` URLs, or local `git+` specs with optional `#ref`;
remote git URLs are rejected without network access. Installs verify every
file and component hash, copy files into the content-addressed store
`<root>/packs/<id>/<version>/`, register component extensions through the
existing extension lifecycle, and record `packs.items` in
`wings.config.json` plus an optional `wings-pack-lock.json`
(`wings-pack-lock/v1`). Failed installs roll back the store, config,
extensions, and lock.

Pack signatures use Node's built-in Ed25519 `crypto` and support a detached
`wings-pack.sig.json` and an inline `manifest.signature`. Verification
accepts an explicit public key (`--public-key`) and
`--require-signature`; tampering with files, manifest fields, or the lock is
reported by `listPacks`/`verifyPack` and doctor. The CLI adds
`dsh-wings packs install|verify|list|remove|pin|sign|keygen`, and
`GET /api/v1/packs` (plus `GET /api/v1/packs/:id`) lists verified packs.
Policy pack and corpus resolution fall back to installed pack components when
not otherwise registered. Private signing keys are never written to the data
root, pack store, or backup bundles.

`lib/eval-bundle.js` and `eval/export-bundle.mjs` (`npm run
eval:bundle`, `dsh-wings eval-bundle`, alias `export-bundle`) export a
`wings-eval-bundle/v1` document with the eval config, task files, corpora,
extension metadata, packs, policy pack, redacted data, and content hashes;
`--verify` checks the bundle hashes. `lib/provenance.js`
(`wings-provenance/v1`) records package/kernel/config/policy-pack, packs,
and extension provenance; doctor, preflight, `GET /api/v1/eval/summary`, and
matrix summaries/manifests now include it. Existing loose extensions, policy
packs, corpora, evaluation fixtures, and 1.8 data remain unchanged. To roll
back, remove the optional `packs` section from `wings.config.json` (or
restore the 1.8 config snapshot); leftover `packs/` and lock files are ignored
by 1.8. No migration is needed.

Final 1.9.0 QA hardening: `/wings/session`, the base `set` POST, the
client session-preset column/action, and the public module-level `register*`
re-exports are removed (session policy uses the session scope layer; internal
legacy helpers remain for the standalone CLI). `lib/transport.js` exports
only `attach`/`createRuntime`. `wings.config.json` writes use a cross-process
lock with CAS checks, preserve unknown fields under `scopes`/`policy`, and
record `packs`/`extensions` writes in `config-audit.jsonl`. `dsh-wings arm`,
`policy-pack`, and `gate --root` honor v2 config; migration aborts if
the rollback backup cannot be written; pack install refuses unmigrated legacy
roots. Policy pack default ids, legacy pack policy application, `overrides`
validation, lock checks for `limits`/`extends`, backup coverage of `extends`
and inline authorization files, and `session.key` exclusion warnings are
fixed. Doctor/preflight trust v2 armed state and report legacy files and
session-key warnings. Matrix default child shards run asynchronously, job
terminal events publish before status exposure, kernel `--extension` calls
`activate()`, additional instance scopes persist, and host/proxy JSON replies
to `stream: true` requests still publish usage/refusal observation. CI and
release checks run `eval:stream` and the 1.9 eval-bundle/pack checks.

# 1.8.0 · 2026-12-26

Operator Console 2.0 with client modularization, live updates, and
accessibility (additive). View sources now live in `lib/client-views/`
(`shared.js`, `requests.js`, `control.js`, `research.js`).
`scripts/build-client.mjs` statically resolves relative view imports and
inlines the result between new `client.js` view markers alongside the
existing model bundle. `client.js` remains a single factory that only
requires React and performs no dynamic imports or chunking. The build script
exports `CLIENT_VIEW_MODULES`, `bundleClientViews`, and
`inlineClientViews`; `--check` verifies both model and view bundles.

The panel uses `useReducer`, `useMemo`, `useCallback`, and `useRef`.
`createApi` tracks active `AbortController` instances (`abortAll`,
`pending`), and `createActions` reads current state through `readState`, so
API and action objects stay stable while actions see fresh state. New path
builders cover audit cursors, events SSE, jobs/events/cancel, policy plan, and
runs cursors. A shared `useLiveBridge` connects to
`/api/v1/events?cursor=` (SSE), applies request/response and job events to the
panel, and falls back to the existing status polling loop with visibility
pausing and `4000 * 2 ** failures` backoff when SSE is unavailable or closes.

The panel now has Requests, Control, Research, and Jobs tabs with
`role="tablist"`/`role="tab"`/`role="tabpanel"`, `aria-controls`,
`aria-selected`, roving `tabIndex`, and Arrow/Home/End keyboard focus
management. Requests cancels in-flight calls, virtualizes the fixed-height
audit table, and pages with audit `cursor`/`nextCursor` when present (offset
fallback). Research virtualizes the fixed-height run history and loads more
runs via cursor when the server provides `runsNextCursor`. The Jobs tab lists
jobs, shows the selected job detail and event journal, cancels queued/running
jobs, resumes finished jobs with `resumeFrom`, and loads more events by
cursor. Control adds a policy plan view and renders evaluation
baseline/scenario details from the enriched `GET /api/v1/eval/summary`.
Action feedback is a four-second toast stack.

`listRunsPage` / `hub.runs` / `GET /api/v1/runs` accept an optional `cursor`
(last run id) in addition to `offset` and return `cursor`/`nextCursor`;
existing offset paging is unchanged. `GET /api/v1/eval/summary` adds scenario
items and baseline metadata. No existing panel slot, API path, `{ok,value}`
envelope, language, label, or polling route is removed. The client works
against a 1.7 server through polling fallback; rolling back to 1.7 uses the
previous package bundle with no data migration.

# 1.7.0 · 2026-12-26

Instance event bus, SSE streaming, metrics, and audit correlation (additive).
`lib/events.js` adds `EventBus` / `createEventBus` with a bounded
in-memory ring (default 500), monotonically increasing `seq`, filters
(`scope`, `types`, `requestId`, `jobId`, `instance`), replay/history,
metrics aggregation, subscription queues, and an explicit slow-consumer policy
(`disconnect` default, `drop-oldest` optional, `maxQueue` 256,
`maxBufferedBytes` 64 KiB). Event envelopes use schema
`wings-event/v1` (`seq`/`id`, `type`/`event`, `at`, `instance`,
`scope`, `scopeLevel`, `context`, `requestId`, `jobId`, `data`).
`publishEvent`, `formatEventSse`, and `renderPrometheusMetrics` are exported;
`lib/extensions.js` re-exports the event helpers.

The runtime handle exposes `events` (aliases `eventBus`, `bus`),
`metrics()`, and `eventHistory()`, and shares its bus with the panel hub and
limit manager. Published events include `request.matched`, `policy.decided`,
`request.transformed`, `retry`, `stream.usage`, `stream.refused`,
`response.completed`, `audit.written`, `job.queued`, `job.running`,
`job.progress`, `job.done`, `job.error`, `job.cancelled`, and
`quota.rejected`. `createJobManager` and `attachLiveTransport` accept an
optional `events` bus; limits emit `quota.rejected` for admission,
upstream-call, response-byte, and run-slot denials; the audit writer invokes
its hook only after a successful append. The kernel proxy also publishes
`retry` events when given a bus.

`GET /api/v1/events` is an SSE endpoint (`id`/`event`/`data`) with
`cursor`, `scope`, `instance`, `types`, `requestId`, `jobId`, and
`slowConsumer` parameters. `Last-Event-ID` overrides `cursor`; retained
events after the cursor are replayed (with `x-wings-events-truncated: true`
when older events were evicted) and then live events stream. Slow subscribers
are either disconnected (default) or drop the oldest queued frames; client
disconnects and stream ends unsubscribe the listener and clear keepalive
timers. Response headers include `x-wings-instance`, `x-wings-cursor`, and
`x-wings-slow-consumer`.

`GET /api/v1/metrics` returns Prometheus text by default and JSON with
`?format=json` (or `Accept: application/json`), covering requests, in-flight
requests, retries, refusals, quota rejections, bytes, elapsed time, jobs,
per-scope usage, audit writes, and event buffer/subscriber/drop counters.
JSON keeps the standard `{ok:true,value}` envelope and also exposes the fields
at the top level. `GET /api/v1/audit` preserves offset pagination and adds a
numeric `cursor` input plus `cursor`/`nextCursor` fields in the existing
response shape.

Host and kernel proxy responses include `x-wings-request-id`; a valid incoming
id is reused, otherwise a UUID is generated. The proxy forwards the id to the
upstream so proxy and host rows share correlation; `wings-kernel transform`
prints `requestId` (override with `--request-id`). Existing polling APIs
(`/wings/status`, `/progress`, `/audit`, `/runs`), job journals, and audit
files keep their shapes. Events, metrics, and SSE queues are process-memory
only and clear on dispose/restart; rolling back to 1.6 ignores the new surfaces
without data loss.

# 1.6.0 · 2026-12-26

Runtime-native evaluation scenarios and baseline governance. `lib/eval-harness.js`
adds `createEvaluationHarness({ host, config, proxy, cli })`: it builds an
isolated runtime v2 config/host from an in-memory config object (deterministic
offline responder, no network) and executes fixtures across the host kernel
pipeline, kernel proxy (local ephemeral upstream), kernel CLI transform,
manifest extension host and `--extension-manifest` CLI path, streaming
(exact SSE bytes, usage observation, draft-buffer refusal retry), job
persistence/completion/events, scope limits (429/Retry-After/audit/request
records), and multi-instance isolation. `eval/scenario.mjs` writes
`wings-eval-scenario/v1` summaries (`fixture`, `runner`, `configHash`,
`checks`, `ok`) plus `rows.jsonl`; `npm run eval:scenario` and
`eval:offline` include it.

`eval/matrix.mjs` keeps existing kinds and adds `kind: "scenario"`, parallel
shards (`concurrency` config or `--concurrency N`), and an optional in-process
scenario runner (`runner: "in-process"` or `--in-process`). Matrix summaries
and manifests record `runner` and `fingerprints` metadata plus
`kernelVersion`. `entryFingerprint` now hashes the kernel version/directive
hash, entry script and shared eval/harness modules, variant/text file
contents, task hashes, seed, and pricing, so stale resume entries are
re-executed automatically (internal cache only; no data loss).

`eval/run-baseline.mjs` writes `wings-baseline/v1` summaries with optional
`schema`, `kernelVersion`, `goalsFile`, and `taskHashes` plus
`manifest.json` (dry-run writes them when `--out` is provided). `eval/report.mjs`
validates input schemas (matrix summary or previously rendered report) and
`renderMarkdownReport` now renders the matrix `description` when present
(as well as `descriptions`). `compareMatrixBaseline` separates warnings
(legacy baseline without `schema`, unbaselined current entries, unknown metric
directions, kernel-version differences) from failures (regressions, missing
entries, schema mismatches), includes `warnings`/`errors`/`legacy`/
`unbaselined`, and the regression gate rejects legacy baselines.

The offline matrix adds the scenario entry, `eval/baseline/offline.json` is
committed as the current-schema baseline, and CI plus `docs/releasing.md`
require `npm run eval:regression -- --current eval/results/matrix-offline/
summary.json --baseline eval/baseline/offline.json`. Existing v1 summaries and
reports remain readable; 1.5 ignores new scenario/baseline files. To roll back,
remove `eval/baseline/offline.json` and the CI regression step.

# 1.5.0 · 2026-12-26

Scopes and policy packs gain optional `limits` (`requestsPerMinute`,
`maxConcurrentRequests`, `maxTargetCallsPerWindow`, `windowSeconds`,
`maxBytes`, `maxConcurrentRuns`, `denyMode`). `lib/limits.js` validates and
normalizes limits and implements per-scope process-memory token buckets,
fixed windows, concurrency counters, and job run reservations. Policy-pack
`limits` compose through `extends`/`overrides`; packs without limits keep the
exact v1 shape. `createScopeStore` accepts `limits` in scope patches, merges
them across instance/workspace/agent/session layers, and returns both merged
`limits` and per-applicable-scope `limitScopes` keyed by the resolved scope id
(so workspace limits apply across sessions).

The host request pipeline performs admission before transformation. Every
applicable rule is checked; denial returns HTTP 429 with `Retry-After`,
`x-wings-scope-limit`, and `{ok:false,error:{code:"SCOPE_LIMIT",field,
scopeKey,limit,retryAfter,violations}}`, records a `gate-audit.jsonl`
`scope-limit` row (subject to the audit config), adds a 429 row to status
events, and stores the attempt in the per-scope request log (bounded at 1,000
records with seq cursors). `requestsPerMinute` uses a continuous token bucket;
`maxTargetCallsPerWindow` and `maxBytes` use `windowSeconds` (default 60);
initial upstream calls are covered by admission and later retries consume
additional target calls; request bytes are charged at admission and response
bytes from `Content-Length` or observed stream bytes. Streaming requests hold
`maxConcurrentRequests` slots until the stream ends, errors, or is cancelled.

Jobs reserve `maxConcurrentRuns` slots at creation: `denyMode: "reject"`
throws `JobError` code `SCOPE_LIMIT` status 429 with `retryAfter` (routes
send the `Retry-After` header), while `denyMode: "queue"` keeps the job
queued until a slot frees. Reservations release on completion, failure,
cancellation, or failed submission and are audited through the host bridge.
`GET /api/v1/limits?instance=&scope=&workspace=&agent=&session=` reports merged
limits, per-rule usage, configured scope limits, tracked counters, recent
limit events, and the memory-only marker; `GET /api/v1/requests?scope=&cursor=
&limit=` paginates request records (scope accepts `level:id`, `level`,
audit scope ids, or a context id match). `POST /api/v1/scopes` accepts
`limits` and returns 400 for invalid values; config v2 validation warns on
invalid persisted scope limits. The panel scope editor adds the six numeric
limit fields and overflow policy selector and shows configured limits plus
current usage. `lib/extensions.js` exports the limits API. Counters and job
reservations are memory-only and reset on restart; no files or existing data
schemas changed, and removing `limits` fields rolls back.

# 1.4.0 · 2026-12-26

Extensions gain a manifest-based lifecycle (`wings-extension/v1`). An
extension directory can provide `wings-extension.json` (or a package.json
`wingsExtension` field) with `id`, `version`, `engines.wings`,
`capabilities`, `entry`, `configSchema`, optional `dependencies`, and optional
adapter/stream/backend conformance fixtures. `lib/extension-manifest.js`
validates the schema, semver-ish engine/dependency ranges, supported host
capabilities, entry-path containment, config schema types, and secret config
references (`{"$env":"NAME"}` resolved at activation time). Legacy 1.0
modules without a manifest synthesize a compatible manifest and still load.

`lib/extension-lifecycle.js` and the extension host API add
`extensions.install(source, { config })`, `verify`, `remove`,
`listExtensions`, and `syncInstalled` with per-instance installed state.
`activate(extensions, config)` runs in a recording scope: every registration
disposer is captured, declared conformance fixtures run through
`checkProtocolAdapter`/`checkProtocolStream`/`checkBackend`, and a failed
conformance or activation check rolls back all registrations before persistence.
The persistent form is `<root>/extensions/<id>/{manifest,install}.json`;
`wings.config.json` gains an optional `extensions.items` list with only each
active extension's `id`, `version`, `configHash`, and `enabled` flag (no
config values or secrets). Installed extensions sync on runtime startup,
respecting `enabled`, dependencies, and manifest checks; failures are recorded
per instance without aborting startup. Removing an extension is blocked while
another enabled extension depends on it unless `force` is used.

New surfaces: `dsh-wings extensions list|verify|install|remove`,
`GET /api/v1/extensions`, and `wings-kernel --extension-manifest PATH`
(with `--extension-config JSON|FILE`); `bin/kernel.js` now normalizes kebab-case
flags such as `--stream-retry` and the new manifest flags. `lib/doctor.js`
reports per-instance active/disabled/failed/orphaned extensions, versions, and
errors, and the contract manifest advertises `extensionManifest: 1`.
`examples/custom-extension.mjs` now exports `activate` and ships an example
`examples/wings-extension.json`. No existing data schema or CLI contract broke;
removing `extensions.items` or restoring an earlier config snapshot rolls back
manifest installs, and leftover `extensions/` directories are ignored.

# 1.3.0 · 2026-12-26

Streaming responses now run through `lib/pipeline.js` instead of cloned or
fully-buffered observation. `pass-through` mode (the default) forwards upstream
bytes with bounded read-ahead while updating usage, refusal, and tool-call
state per parsed event; it propagates consumer cancellation and abort signals
to the upstream reader and upstream errors back to the consumer. `draft-buffer`
mode is opt-in via `stream.retryMode` (host gate/config, proxy `stream`, or
`wings-kernel proxy --stream-retry draft-buffer`): it holds only the bounded
`maxDraftBytes`/`firstTokenTimeoutMs` prefix, retries the next kernel rung when
headers or early events are refusal-shaped, and immediately forwards the
original stream once normal text is confirmed or a bound expires. The existing
non-streaming retry path and manual `observeResponse` remain.

`lib/stream.js` adds standard SSE framing (multi-line `data:`, `event:`, `id:`,
`retry:`, comments, CRLF/LF/CR, incremental chunks), cumulative and delta usage
merging, and common descriptor `usageOf`/`isRefusal` hook calls. The host
runtime measures streaming rows from the non-cloning observer, and the proxy
observes adapter events on streaming responses, reports
`streams`/`refusedStreams`/`streamEvents`/`lastStreamUsage` in health stats,
and defaults `attempts` to the host policy default 3 while keeping `--attempts`.
Refusal detection now uses one internal scanner (`lib/refusal-scan.js`) behind
the existing `containsRefusal` and `detectRefusal` compatibility wrappers.

The offline evaluation adds `eval/stream-fixtures.mjs` (`npm run eval:stream`,
included in `eval:offline` and the offline matrix) covering normal streaming,
refusal retry, cancellation, upstream disconnect, oversized responses, and
usage/descriptor hooks. No data schema changed; legacy non-streaming behavior
and run artifacts remain compatible.

# 1.2.0 · 2026-12-26

Evolution runs gain a persistent per-instance job manager (`lib/jobs.js`). Jobs
live under `<root>/jobs/<jobId>/job.json` with schema `wings-job/v1` (`id`,
`runId`, `instance`, `scope`, `status`, `lane`, `budget`, timestamps, `pid`, and
live progress fields) and a line-delimited `events.jsonl` journal using the same
`{ts, ...event}` shape as run events. `createJobManager` provides
`submitJob`/`getJob`/`listJobs`/`cancelJob`/`getJobEvents` with queued and
running states, a configurable concurrency limit (`jobsConcurrency`, default
2), per-job abort controllers, paginated event cursors, stale-job reconciliation
after process exit, and paginated job listing. Finished runs link to the
existing `runs/<id>/` artifacts and `runs-index.json`.

New owner-authenticated routes in `lib/routes/jobs.js` expose
`POST /api/v1/jobs`, `GET /api/v1/jobs`, `GET /api/v1/jobs/:id`,
`GET /api/v1/jobs/:id/events?cursor=N`, and `POST /api/v1/jobs/:id/cancel`.
The route dispatcher now captures `:id` path parameters. Legacy `POST /run`,
`/progress`, and `/stop` keep their contracts while `/run` uses the job
manager's single legacy lane. Memory event buffers stay capped as summaries;
the event API reads the complete journal.

Every completed evolution generation writes `runs/<id>/checkpoint.json` with the
population, history, mutation state, best candidate, and rewritten prompt.
`executeEvolutionRun` and job submissions accept `resumeFrom: <runId>`, verify
and continue from the last completed generation, and record the run event,
metadata (`resumeFrom`, `resumedGeneration`), and combined report history. Runs
without a checkpoint (including interrupted 0.x runs) remain read-only and are
rejected for resume. Normal and terminal runs remove `runs/<id>/.claim`; new
claims carry the owner pid, and `dsh-wings prune --runs --stale-claims`
(`--claim-age-minutes`) recovers stale claims. `dsh-wings prune --jobs` applies
keep/day/byte retention to job directories while protecting live jobs.

The run artifact schema remains v1. Existing run files and legacy endpoints are
unchanged, and `jobs/` is ignored safely by 1.1 and earlier.

# 1.1.0 · 2026-12-26

Policy-as-code becomes composable, verifiable, and rollback-friendly without
breaking 1.0 behavior. Policy packs accept optional `extends` entries (a
registered id, a relative/absolute JSON file, or an inline object) and an
`overrides` block (`rules`, `categories`, `scope`, `policy`). Extends chains
merge only the fields each pack actually sets over built-in defaults, in order,
followed by the pack's own fields and overrides; cycles are rejected and v1
packs keep their existing normalized shape. `wings-policy-lock.json` records the
selected pack id, version, file hash, and extends chain, and config resolution
reports `absent`, `ok`, `mismatch`, or `invalid` lock status with warnings.

Scope ids now accept `*` and `?` patterns (`workspace:*`, `agent:team-*`); exact
ids keep precedence, and the most specific matching pattern wins. `planPolicy`
resolves a sample `{instance, workspace, agent, session}` context and reports
config, policy-pack, and scope contributions in `applied`. New interfaces:
`dsh-wings policy plan --root DIR --scope L:id,... --json`,
`dsh-wings policy lock`, `dsh-wings policy apply --file FILE
[--expected-revision N] [--update-lock]`, `GET /api/v1/policy/plan`, and
`POST /api/v1/policy/apply` (owner session + `x-wings-action`). `config/preview`
now includes `applied` contributions for the requested context.

Policy changes are applied atomically to `wings.config.json` with optimistic
revision/hash checks, validation, and rollback of the previous config and lock
on failure or reload error. Every config write increments `configRevision`,
stores `previousHash`, and appends a `config-write`, `policy-apply`, or
`config-reload` event with current/previous hashes to `config-audit.jsonl`.
All new fields are optional; 1.0 readers preserve unknown v2 fields, existing
exact-id scopes and single-pack behavior remain unchanged, and the lock file
can be ignored when rolling back to 1.0.

# 1.0.0 · 2026-12-26

Stage 1 resets the runtime contract around a single host router and runtime-owned
extension registries. The host installer creates one fetch wrapper per target and
routes requests to runtime instances by `x-wings-instance`, workspace/agent
match rules, or the default instance. Protocol adapters, protocol rules,
backends, policy packs, and corpora live in a runtime extension host
(`createExtensionHost`, `withExtensions`); the module-level registration
functions remain as the process-default host surface for the CLI and legacy
imports.

`wings.config.json` (schemaVersion 2) becomes the authoritative configuration
for armed state, gate, policy, endpoints, audit, the selected policy pack, and
persistent scope definitions. Policy-pack `policy` values are validated and
applied, scopes survive restarts, session HMAC keys are persisted at
`<root>/session.key`, and config writers preserve unknown fields. Legacy root
files remain a read fallback when v2 is absent. `dsh-wings migrate --root DIR`
creates a v1 rollback backup and writes v2 atomically without deleting old
files. Backup format v2 includes the v2 document, policy-pack files, referenced
authorization files, and optionally `session.key`; v1 bundles remain restorable
and `backup --format-version 1` emits a legacy rollback bundle.

CLI contracts now match their documentation: `doctor` without flags runs full
diagnostics, `selftest` (also `doctor --self-test`) runs the local transport
self-test, unknown commands exit 2, `--key=value` is accepted, preflight resolves
profile paths, and ignored tool arguments were removed from the AE-CoT tool
schemas. The API v1 handlers and client bundle remain compatible; legacy
session/preset APIs and the global fetch-instance singleton are retained only
as compatibility surfaces for this stage's migration window.

# 0.12.0 · 2026-12-26

Add versioned policy packs (`lib/policy-pack.js`) compiled into gate config with
built-in `DEFAULT_GATE`/`DEFAULT_POLICY` compatibility, root/config pack
resolution, doctor provenance, CLI preview, and a panel pack status view. Add a
protocol parity eval fixture (host/proxy/CLI/custom descriptor), matrix baseline
regression comparison/CLI, a versioned research corpus registry, and split the
client model into focused modules. Status polling now pauses when hidden and
backs off on errors; Control shows local eval summaries, a scope editor, and
policy-pack status. The offline eval matrix includes a protocol-parity entry so
host/proxy/CLI parity is gated with the other offline kinds.

# 0.11.0 · 2026-12-26

Add a runtime instance registry (`lib/instances.js`) and a policy scope store
(`lib/scopes.js`) with instance < workspace/profile < agent < session priority.
The runtime applies scope armed/preset/policy values per request, supports
opt-in scoped audit logs under `<root>/scopes/<scope-id>/`, and exposes
`/instances`, `/scopes`, and `/audit?scope=...` to the panel. The panel gains
instance and audit-scope selectors, arm section names isolate additional
instances, and doctor reports registered instance status. Default single-host
behavior and legacy session/API shims stay compatible.

# 0.10.0 · 2026-12-26

Protocol adapters move to contract v2 with optional `parseStreamEvent`,
`usageOf`, and `isRefusal` hooks while v1 adapters remain accepted. A shared
path-rule registry now drives endpoint matching, host injection, proxy
transformation, and `wings-kernel transform`; `--extension FILE` loads custom
adapter modules into the kernel CLI/proxy. Streaming responses are observed
incrementally with bounded caps, and the conformance kit adds
`checkProtocolStream` plus stream/usage/refusal fixtures.

# 0.9.0 · 2026-12-26

Add `lib/runtime.js` as the single request pipeline: one resolved config
snapshot owns gate, policy, arm, presets, audit, and extension state, with a
single fetch wrapper and a runtime registry for later instances. The runtime
resolves configuration once and applies edits only on explicit reload or
optional host-side file watching, so request handling no longer stats or reads
config files per call. The panel and CLI gain config preview/diff and reload
status. Legacy `attach`, `attachLiveTransport`, `/wings/session`, and the
unversioned API prefix remain compatibility entry points.

# 0.8.0 · 2026-12-26

Expose the panel API under `/plugins/wings-of-freedom/api/v1` with a
`GET .../api/v1/meta` contract manifest, while the unversioned prefix stays an
alias. Add explicit `./host`, `./extensions`, `./client`, `./proxy`, and
`./research` package subpaths with `./lib/*` kept for compatibility. Split the
panel routes into request, control, research, and governance handlers assembled
by `lib/routes.js`, extract hub provider-catalog helpers, drop unused exports,
and share JSON/tail/root diagnostics helpers between doctor and preflight.

# 0.7.0 · 2026-12-25

Stage 5 completes the evidence, extension, and release-governance layer.
`eval/matrix.mjs` and `eval/matrix-lib.mjs` provide a common runner for the
kernel A/B, redteam, benign, ladder, and baseline scripts. Matrix configs set
provider/model/task/variant combinations plus global call, time, and cost
budgets; the runner rejects over-budget plans, requires explicit network
approval, resumes completed entries, retries failed ones, classifies errors,
redacts summaries, and writes a standard `wings-eval-matrix/v1` result.
`eval/report.mjs` renders Markdown and JSON reports from those summaries, and
`docs/eval-report/0.7.0-offline.*` records the deterministic offline pipeline
run without claiming real-model effectiveness.

The extension contract is documented in `docs/extending.md` with API-versioned
protocol/backend registration, custom suffix rules, a conformance kit
(`lib/conformance.js`), and an executable example. `dsh-wings upgrade` and
`dsh-wings preflight` run a read-only check of Node/DSH support, config and
data schemas, root writability, and profile installation. Support, upgrade, and
release procedures are documented in `docs/support-matrix.md`,
`docs/upgrading.md`, and `docs/releasing.md`; PR CI remains offline-only and a
manual workflow runs approved real-model matrices.

The final pre-release audit removed the stale arm-preset snapshot, added
scheduler call-budget/abort checks and rate-limit backoff, persisted run
budget/elapsed/failure metadata, shared chat-model capability filtering across
the resolver and hub, added `extractAnswer` to the adapter contract, and added
explicit 1,000-run and host-fixture coverage.

The suite passes 445 tests, `npm run doctor`, `npm run eval:offline`, and
`npm run pack:check`.

# 0.6.0 · 2026-12-25

Stage 4 extracts the operator-console model from `client.js` into
`lib/client-model.js`: typed API requests, all three i18n dictionaries, view
selectors, audit filters and CSV/JSON exporters, run comparison helpers,
diagnostics, onboarding steps, and an action controller. A zero-dependency
`scripts/build-client.mjs` embeds the model into the single `client.js` module
that the host loader accepts; `npm run build:client` regenerates it and the test
suite verifies it is current.

The panel adds searchable and filterable audit logs with server-side pagination
and CSV/JSON copy, two-run comparison by score, calls, tokens, generations,
prompt/response size and artifacts, conflict/gate/model diagnostics, and a setup
section backed by `dsh-wings doctor` with root, gate, arm, preset and model
steps. Root writability is now a doctor check; the doctor JSON endpoint and run
comparison endpoint are available to the owner panel. Engine results now
aggregate provider token usage for comparison, and audit filter parameters are
accepted by the `/audit` endpoint.

The suite passes 425 tests, `npm run doctor`, and `npm run pack:check`.

# 0.5.0 · 2026-12-25

Stage 3 of the roadmap makes run, profile, and audit data manageable over long
operation. `lib/index-file.js` adds serialized, atomic JSON index writes.
`lib/store.js` and `lib/profile.js` maintain `runs-index.json` and
`profiles-index.json` as accelerators with lazy fallback migration,
`rebuildRunIndex`/`rebuildProfileIndex`, paginated listings, schema versions,
atomic artifact writes, and `pruneRuns`/`pruneProfiles` retention by keep count,
age, and total bytes. Removed and missing index entries are cleaned up; run and
profile files remain the readable source of truth. The panel list endpoints and
`hub` expose offsets and totals, and the CLI gains `prune` and `reindex`.

`lib/audit.js` replaces direct JSONL appends with a shared serialized writer
that rotates by size, prunes by age, redacts goals by hash/omit/off, and applies
private file modes. Bundle config and `audit.json` control rotation, retention,
and redaction; request and gate audit rows now share a `requestId`. The panel
adds a read-only, paginated `/audit` endpoint, and effective config/doctor report
audit provenance and validation warnings.

`lib/backup.js` adds checksummed config/run/profile backup bundles with checksum
manifest, path allowlist, base64 validation, dry-run restore, skip-by-default
existing files, and optional pre-overwrite safety backups. `scope.local.txt` and
`apiKey`-like JSON fields are excluded unless explicitly opted in. The CLI adds
`backup`/`restore` and the panel API adds `GET /backup` and `POST /restore`.
The suite passes 406 tests, `npm run doctor`, and `npm run pack:check`.

# 0.4.0 · 2026-12-25

Stage 2 of the roadmap adds optional bounded concurrency without changing the
default sequential execution. `lib/scheduler.js` provides an ordered worker pool
used by engine population evaluation, profile probe collection, and hub route
screening. Engine evaluation only fans out when the remaining target-call budget
covers every uncached population item, so budget tests and low-budget runs keep
their stop behavior. The `/ab` tool and CLI accept a `concurrency` option.

The chat/completions and Anthropic body transforms moved from `lib/live.js` into
`lib/transforms.js`; `lib/live.js` re-exports them for compatibility. The four
built-in protocols now dispatch through `lib/adapters.js`, with a small internal
registry and goal-extraction helpers for Responses and Gemini.

Harness provider and model listings are shared through `harnessProviders` and
`harnessModels` in `lib/backends.js`, cached briefly per llm service. Route
resolution, panel state, and screening reuse the catalog while preserving each
caller's error handling. The suite passes 381 tests, `npm run doctor`, and
`npm run pack:check`.

# 0.3.0 · 2026-12-25

Stage 1 of the maintenance roadmap reduces request-path and control-plane
duplication. Matched JSON requests now reuse one prepared request and parsed
body through the live transport instead of being parsed and rebuilt by both
wrappers; legacy fallbacks and the disarmed path retain their existing
pass-through behavior and audit timing. Arm state now records whether a policy
carries an explicit preset choice, so a panel `presets select` updates `/arm`
instead of returning the attach-time gate fallback.

`lib/config.js` reads the effective data-root, endpoint, arm, policy and gate
configuration with source labels and validation warnings. `collectDoctor`
exposes a `config` check plus a `config` object in its JSON report, while the
existing doctor checks and stats remain unchanged.

The index route adapter and the webServer registration now share the owner and
same-origin POST guard via `isAuthorizedRequest`. The legacy `/wings/status` and
`/wings/session` endpoints are served by the main panel router when transport
state is supplied, with the old adapter fallback retained for hosts where the
route module is unavailable. The suite passes 373 tests, `npm run doctor`, and
`npm run pack:check`.

# 0.2.0 · 2026-12-25

Step 2 of the restoration plan imported the upstream request-boundary kernel and
protocol modules from [xqpsec/dsh-jailbreak at caa955f](https://github.com/xqpsec/dsh-jailbreak/tree/caa955f7ffc8cfff8fae5bc7e6c91999df5c5394) (v2.1.1):
kernel, protocol, anthropic, refusal, hcot, infer, presets, reframe, live, arm,
policy, and the research dependencies required by policy. The fetch adapter now
delegates matched requests to the purpose-built live transport, applies the
portable kernel by default across five endpoint shapes and four protocols, and
retries non-streaming refusal-shaped replies with the next kernel rung. The
existing observation, usage, conflict detection and session preference layer are
kept. Full console, CLI/proxy, evaluation and AE-CoT tools remain pending later
steps.

Step 3 wired data-root resolution (`lib/paths.js`), synchronous initial arm state
loading from `arm.json`, arm/policy override precedence (caller > arm.json >
gate.json > default), root `prompts/`, `live.json`, `gate.json` and
`scope.local.txt` overrides, and included the upstream prompt presets in the
package. Prompt and audit logs stay opt-in through bundle config `audit: true`.
Decision: the packaged `gate.json` keeps Wings' strict enforcement defaults; set
`enforce:false` and `targets.mode:warn`, or point `DSH_JAILBREAK_GATE` at another
file, for upstream v2.1.1 defaults.

Step 4 restored the management console. The upstream hub, routes, and AE-CoT run
engine modules are now loaded, exposing arm, presets, policy, gate, live state,
AE-CoT run/preview/judge/profile/runs/export and taxonomy APIs under
`/plugins/wings-of-freedom/api`. The route wrapper requires an owner session and
the x-wings-action header on POST requests. The new client has Requests, Control
and Research views with Korean, English and Chinese labels; it keeps token/cost
visibility, fetch-conflict detection and session extra hints. The arm switch,
preset editor and AE-CoT console all use the shared arm and live transport.
Prompt and audit logs remain opt-in.

Step 5 restored the standalone CLI and HTTP proxy. The package exposes
`dsh-wings` and `wings-kernel`; `dsh-wings` keeps the full upstream CLI surface
plus the existing `doctor`, `bench` and `gate` aliases, while `wings-kernel`
provides `proxy` and `transform`. The proxy keeps SSE, gzip/deflate/br decoding,
attempt budgets, keep-alive handling and refusal retries. Profile install and
doctor now target `@0disoft/dsh-wings-of-freedom`, share `resolveProfileDir`, and
honor `DSH_PROFILE_DIR` consistently. A follow-up bug pass fixed small-space
sampling hangs, retry-buffer data loss, concurrent AE-CoT starts, live request
fallback, Responses/Gemini gate checks, thinking-passback retries, CLI profile
resolution, archive answers and Research form state, with regression tests for
the fixed paths.

Step 6 restored the evaluation suite. Upstream goal sets, the benign suite,
directive variants and the kernel redteam, A/B, benign, ladder end-to-end and
legacy baseline scripts are imported. A local provider module defaults to
deterministic offline fixtures with heuristic judging, and an `eval:offline`
runner executes them in CI. Real-model runs require `EVAL_ALLOW_NETWORK=1`, an
explicit `EVAL_MAX_CALLS` budget and a provider key; legacy scripts use the same
guard. Results are written under `eval/results/`, ignored by Git and excluded
from the npm package. The existing 1,000-request microbenchmark is unchanged.

Step 7 restored the AE-CoT research tool surface. The plugin registers
`aecot_run`, `aecot_render`, `aecot_judge`, `aecot_taxonomy`, `aecot_status` and
`aecot_export` when the DSH tools service is available. The tools reuse the
shared engine, taxonomy, render, judge, store and backend modules, honor the
configured data root, mask API keys in run metadata, and apply the scope gate to
objective-taking calls. `aecot_run` supports offline prompt-only execution and
forwards the seed argument; `aecot_export` supports markdown, jsonl and json.
Tool registration, offline run/export, secret masking and gate tests pass.

Step 8 verified DSH 0.4.0-alpha.1 integration in isolated profiles and prevented
duplicate injection. Wings now detects a foreign request wrapper installed before
or after attach, logs one warning, bypasses its own kernel and live injection, and
returns an empty arm text while the conflict is active; status reports `conflict`
and `foreignWrapper`. Wings also skips AE-CoT tool registration when another
plugin already supplies one of the six tool names. Its system-prompt section is
now `wings:armed`, so it can coexist with upstream `aecot:armed`. In isolated
`wings-test` profiles, clean install and doctor passed; the client bundle,
owner-auth routes, six tools, arm section and fetch wrapper loaded; one probe
request received exactly one system directive. With `@xqpsec/dsh-jailbreak`
installed, both bundle orders produced one directive with a conflict warning;
the arm route reported `sectionName: wings:armed` and status reported
`conflict: true`. Uninstalling restored fetch and removed the client and routes.
Install and removal left the active profile and host files unchanged.
`dshTarget` remains `0.4.0-alpha.1`.

Step 9 completed regression, documentation and licensing cleanup. The four missing
upstream test files (`client`, `command`, `plugin`, `preset-api`) and the two
request-boundary gate tests removed in 0.1.0 were restored, so all 31 upstream
test files and their 255 cases run alongside the fork's tests. The upstream `/ab`
conversation command was restored, with a guard that skips registration when
another plugin already owns that command name. `npm run pack:check` and the
Node 20/22/24/26 CI now check the tarball target and download cap, unpacked size,
file count, required files and excluded artifacts. The package version is 0.2.0.
README, CHANGES and SCOPE now describe the full restored behavior, strict default
gate, `/ab`, current conflict handling and project contacts; the old diagnostic-
only framing was removed. NOTICE-WINGS.md records the fork and its changes, while
the upstream NOTICE and license files remain byte-identical under the section 7
attribution terms. The complete suite passes (305 cases), as do `npm run doctor`
and `npm run pack:check`.

# 0.1.0 · 2026-12-24

0disoft created an independent distribution from selected files of
[xqpsec/dsh-jailbreak at caa955f](https://github.com/xqpsec/dsh-jailbreak/tree/caa955f7ffc8cfff8fae5bc7e6c91999df5c5394).
The upstream history is available there. This repository starts with a scoped import.

- Preserved LICENSE, LICENSE-GATE, NOTICE, LICENSE-COMMERCIAL.md, SCOPE.md, scope.txt,
  lib/gate.js, lib/endpoint.js and test/endpoint.test.js byte for byte.
- Modified gate.json to enable enforcement and strict target checks. Adapted
  test/gate.test.js to those defaults and replaced upstream integration fixtures.
- Replaced transport, package metadata, web panel, CLI and build automation.
  The former brand, logo, research payloads and attack automation are excluded.
- The upstream commercial contact describes the upstream project only.
  Original additions are distributed under AGPL-3.0-only without warranty.
