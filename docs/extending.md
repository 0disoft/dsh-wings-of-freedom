# Extending Wings of Freedom

This page separates the small public extension surface from internal helpers.
Only the exports listed here are covered by the version policy below.

## Public surface

| Module | Public exports | API version |
| --- | --- | --- |
| `lib/contracts.js` | `API_VERSION`, `API_ENVELOPE_VERSION`, `API_PREFIX`, `ROUTE_PREFIX`, `CONTRACT_VERSIONS`, `contractManifest` | `v2` |
| `lib/extension-host.js` | `EXTENSION_API_VERSION`, `createExtensionHost`, `configureExtensionHost`, `withExtensions` | `2` |
| `lib/extension-manifest.js` | `EXTENSION_MANIFEST_SCHEMA`, `EXTENSION_MANIFEST_VERSION`, `EXTENSION_MANIFEST_FILE`, `EXTENSION_CAPABILITIES`, `ExtensionError`, `extensionSatisfiesRange`, `extensionConfigHash`, `validateExtensionManifest`, `validateExtensionConfig`, `resolveExtensionConfig`, `loadExtensionManifest`, `extensionEntryPath` | `2` |
| `lib/extension-lifecycle.js` | `EXTENSION_INSTALL_SCHEMA`, `extensionsRoot`, `extensionInstallDir`, `findLegacyExtensionInstalls`, `readConfiguredExtensions`, `writeConfiguredExtensions`, `readStoredExtension`, `writeStoredExtension`, `deleteStoredExtension`, `runConformance`, `installExtension`, `removeExtension`, `verifyExtension`, `inspectExtensionStore`, `listExtensions`, `syncInstalledExtensions` | follows package version (install schema v3; `writeConfiguredExtensions` is async) |
| `lib/store-v2.js` | `STORE_V2_SCHEMA`, `STORE_V2_VERSION`, `STORE_V2_DIR`, `createStoreV2`, `beginGeneration`, `transactStore`, `withStoreRead`, `readStoreManifest`, `readStoreFile`, `listStoreFiles`, `storeCurrentDir`, `verifyStore`, `migrateStoreV2`, `refreshStoreManifestConfig` | `2` (`wings-store/v2`) |
| `lib/backup.js` | `BACKUP_FORMAT`, `BACKUP_VERSION` (3), `createBackup`, `exportBackup`, `writeBackup`, `readBackup`, `readLegacyBackup`, `migrateBackupBundle`, `restoreBackup` | `3` |
| `lib/snapshots.js` | `SNAPSHOT_SCHEMA`, `SNAPSHOT_STORE_SCHEMA`, `SNAPSHOT_DIFF_SCHEMA`, `SnapshotError`, `snapshotsRoot`, `snapshotStoreInfo`, `createSnapshot`, `listSnapshots`, `getSnapshot`, `resolveSnapshotRef`, `diffSnapshots`, `restoreSnapshot`, `resolveSnapshotTarget`, `pruneSnapshots`, `verifySnapshotStore` | `2` (`wings-snapshot/v2`, `wings-snapshots/v2`) |
| `lib/adapters.js` | `PROTOCOL_ADAPTER_API_VERSION`, `getProtocolAdapter`, `transformForProtocol`, `transformForUrl`, `protocolAdapterNames` | `3` |
| `lib/endpoint.js` | `protocolRuleEntries`, `detectProtocol`, `matchProtocolRule`, `matchEndpoint`, `normalizeEndpoints` | follows package version |
| `lib/backends.js` | `BACKEND_API_VERSION`, `backendNames`, `createBackend`, `createJudgeBackend`, `redactConfig`, `withTimeout` | `2` |
| `lib/answer.js` | `answerTextOf` | follows package version |
| `lib/conformance.js` | `checkProtocolAdapter`, `checkProtocolStream`, `checkBackend` | adapter v3 / backend v2 |
| `lib/instances.js` | `createInstanceRegistry`, `createInstance`, `registerInstance`, `runtimeRegistry` | follows package version |
| `lib/scopes.js` | `SCOPE_LEVELS`, `createScopeStore`, `auditScopeId` | follows package version |
| `lib/arm.js` | `ARM_SECTION_NAME`, `armSectionName`, `armSectionStatus` | follows package version |
| `lib/policy-pack.js` | `POLICY_PACK_SCHEMA`, `POLICY_PACK_VERSION`, `BUILTIN_POLICY_PACK`, `normalizePolicyPack`, `compilePolicyPack`, `resolvePolicyPack`, `loadPolicyPackFile`, `getPolicyPack`, `listPolicyPacks` | `1` |
| `lib/policy-lock.js` | `POLICY_LOCK_FILE`, `POLICY_LOCK_SCHEMA`, `createPolicyLock`, `readPolicyLock`, `verifyPolicyLock`, `writePolicyLock` | follows package version |
| `lib/policy-plan.js` | `normalizePolicyContext`, `parseScopeSelector`, `planPolicy`, `simulatePolicy` | follows package version |
| `lib/policy-apply.js` | `PolicyApplyError`, `buildPolicyCandidate`, `applyPolicyChange` | follows package version |
| `lib/stream.js` | `createSseParser`, `createStreamCollector`, `parseSseText`, `observeResponse` | follows package version |
| `lib/refusal-scan.js` | `scanRefusal`, `createRefusalScanner` | follows package version |
| `lib/gate.js` | `GATE_VERSION`, `DEFAULT_GATE`, `normalizeGate`, `decide`, `decidePrepared`, `createGate`, `explainDecision`, `extractTargets`, `classifyGoal` | follows package version |
| `lib/pipeline.js` | `STREAM_RETRY_MODES`, `STREAM_DEFAULTS`, `normalizeStreamConfig`, `streamRetryEnabled`, `createStreamInspector`, `observeResponseStream`, `draftResponse`, `streamObservationOf`, `createNodeStreamObserver` | follows package version |
| `lib/limits.js` | `LIMIT_FIELDS`, `LIMIT_DEFAULTS`, `DENY_MODES`, `BUDGET_STATUSES`, `LIMITS_SCHEMA`, `normalizeLimits`, `hasConfiguredLimits`, `createLimitManager`, `runWithLimitContext`, `noteUpstreamCall` | `wings-limits/v2` |
| `lib/forecast.js` | `FORECAST_SCHEMA`, `SLO_SCHEMA`, `USAGE_SUMMARY_SCHEMA`, `DEFAULT_SLO`, `loadUsageEvents`, `summarizeUsage`, `forecastBudgets`, `buildSlo`, `buildForecast` | `wings-forecast/v1`, `wings-slo/v1` |
| `lib/observability.js` | `OBSERVABILITY_SCHEMA`, `OTLP_EXPORT_SCHEMA`, `budgetsFromLimitsView`, `budgetsFromPlan`, `collectObservability`, `buildOtlpPayload`, `renderObservabilityPrometheus`, `createOtlpExporter` | `wings-observability/v1` |
| `lib/events.js` | `EVENT_SCHEMA`, `METRICS_SCHEMA`, `EVENT_BUS_VERSION`, `EventBus`, `createEventBus`, `publishEvent`, `formatEventSse`, `renderPrometheusMetrics` | `2` (`wings-event/v2`, `wings-metrics/v2`) |
| `lib/audit-ledger.js` | `AUDIT_SCHEMA`, `AUDIT_LEDGER_SCHEMA`, `AUDIT_FILES`, `buildAuditRecord`, `verifyAuditLedger`, `migrateAuditLedger` | `2` (`wings-audit/v2`) |
| `lib/state/core.js` | `STATE_SCHEMA`, `STATE_VERSION`, `stateRoot`, `statePath`, `initState`, `ensureStateManifestSync`, `withStateLockSync`, `readStateJsonSync`, `writeStateJsonSync`, `updateStateJsonSync`, `appendStateLineSync`, `verifyState`, `setStateBackend`, `resetStateBackend`, `stateBackendInfo`, `stateEntryExistsSync` | `2` (`wings-state/v2`, backend `wings-state-backend/v1`) |
| `lib/state/sqlite.js` | `SQLITE_STATE_BACKEND`, `SQLITE_BACKEND_SCHEMA`, `SQLITE_SCHEMA_VERSION`, `SQLITE_MIN_NODE_MAJOR`, `sqliteAvailability`, `sqliteDatabasePath`, `createSqliteStateBackend` | `wings-state-backend/v1` |
| `lib/state/transfer.js` | `STATE_EXPORT_SCHEMA`, `STATE_EXPORT_VERSION`, `exportState`, `importState` | `wings-state-export/v1` |
| `lib/bench.js` | `BENCH_SCHEMA`, `BENCH_TARGETS`, `runRequestBench`, `runStreamBench`, `runStateBench`, `runBench` | `wings-bench/v1` |
| `lib/state/instances.js` | `INSTANCE_SCHEMA`, `INSTANCE_VERSION`, `readInstancePresence`, `writeInstancePresence`, `heartbeatInstance`, `removeInstancePresence`, `listInstancePresence` | `2` (`wings-instance/v2`) |
| `lib/state/workers.js` | `WORKER_SCHEMA`, `WORKER_VERSION`, `WORKER_TOKEN_SCHEMA`, `WORKER_KINDS`, `WorkerError`, `registerWorker`, `readWorker`, `listWorkers`, `heartbeatWorker`, `rotateWorkerToken`, `stopWorker`, `removeWorker`, `verifyWorkerToken` | `2` (`wings-worker/v2`, `wings-worker-token/v2`) |
| `lib/worker.js` | `WORKER_RUNTIME_SCHEMA`, `builtinJobRunners`, `loadRunnerModule`, `startWorker`, `startProxyWorker` | `2` |
| `lib/corpus.js` | `CORPUS_SCHEMA`, `CORPUS_VERSION`, `getCorpus`, `listCorpora`, `loadCorpus` | `1` |
| `lib/jobs.js` | `JOB_SCHEMA`, `JOB_SCHEMA_VERSION`, `jobsRoot`, `newJobId`, `normalizeJobScope`, `createJobManager` (including `claimNextJob`/`activeCount`), `JobError`, `pruneJobs` | follows package version |
| `lib/eval-v2.js` | `EVAL_V2_SCHEMA`, `EVAL_V2_VERSION`, `EVAL_REGISTRY_SCHEMA`, `EVAL_SIGNATURE_SCHEMA`, `EvalV2Error`, `registerEvalTask`, `registerEvalCorpus`, `registerEvalBaseline`, `registerEvalArtifact`, `getEvalRegistryDocument`, `listEvalRegistry`, `verifyEvalRegistry`, `getRegisteredBaseline`, `verifyRegisteredBaseline`, `diffRegisteredBaselines`, `compareEvalMatrixToBaseline`, `signEvalV2Payload`, `verifyEvalV2Signature`, `toEvalV2Matrix`, `toEvalV2Report`, `toEvalV2Scenario`, `toEvalV2Baseline`, `runEvalV2Matrix` | `2` (`wings-eval/v2`, `wings-eval-registry/v2`) |
| `examples/custom-extension.mjs` | `registerEchoProtocol`, `registerEchoBackend`, `activate` | example |

Everything else under `lib/` is an internal implementation detail of Wing's
request pipeline, research engine, storage, and console. Data modules such as
`lib/store-v2.js`, `lib/backup.js`, and `lib/jobs.js` are package-internal (not
importable through package subpaths); their listed exports document adapter
boundaries and are exercised by the repository tests. Internal helpers may
change without a separate deprecation window.

## Runtime extension host

`createExtensionHost()` returns an isolated runtime extension host (extension
API v2). The host state exposes non-enumerable `apiVersion: 2`,
`supportedCapabilities()` (including `stream-hook`), `registerStreamHook(hook)`,
`streamHooks()`, and `getProtocolAdapter(protocol)` (returns the current active
descriptor so an extension can capture and wrap built-ins before overriding
them). Methods register protocol adapters, protocol rules,
backends, policy packs, corpora, and stream hooks for that runtime only;
built-in descriptors, rules, the built-in policy pack, and built-in corpora
are preinstalled. Stream hooks are stored per host and are consumed by the request-engine v2
path. The host plugin creates one
host per runtime, and request/config/panel-route execution runs inside its
context (`withExtensions`). The public `./extensions` and `./research` subpaths
expose the host and lifecycle APIs, not the module-level `register*` helpers;
the latter remain internal helpers for the standalone CLI/default host and are
not part of the versioned public surface. New extensions should use
`activate(extensions, config, meta)` or the host methods shown below. Module-
level `register*` calls outside an activation context stay allowed, but calls
made during manifest activation are gated by the manifest's declared
capabilities; an undeclared capability throws
`EXTENSION_CAPABILITY_UNDECLARED`.

```js
import { createExtensionHost } from '@0disoft/dsh-wings-of-freedom/extensions'

const extensions = createExtensionHost()
const dispose = extensions.registerProtocolAdapter('example', {
  protocol: 'example',
  apiVersion: 3,
  transform: (body) => ({ body: { ...body, example: true }, changed: true }),
  usageOf: (payload) => payload?.usage ?? null,
  isRefusal: (payload) => Boolean(payload?.refusal),
})
const disposeRule = extensions.registerProtocolRule('/example', 'example')
extensions.apiVersion // 2
extensions.supportedCapabilities() // ['protocol-adapter', ..., 'stream-hook']
extensions.backendNames() // built-ins + this runtime's custom backends
```

The same host also owns the installed-extension lifecycle:
`extensions.install(source, { config })`, `extensions.verify(source)`,
`extensions.remove(id)`, `extensions.listExtensions()`,
`extensions.installedExtensions()`, and
`extensions.syncInstalled({ root, instanceId })`. Installed state is stored on
that host (`extensions.installed`, a `Map`), so two runtimes never share
manifest installs; `createExtensionHost({ root, instanceId })` or
`configureExtensionHost(state, { root, instanceId })` supplies the persistence
target.

## Manifest-based extensions

An extension directory can carry `wings-extension.json`, or `package.json` can
expose the same object through its `wingsExtension` field (an object or a
relative manifest path). The schema is `wings-extension/v2`:

```json
{
  "schema": "wings-extension/v2",
  "id": "echo-fixture",
  "version": "1.0.0",
  "engines": { "wings": ">=1.9.0 <3.0.0" },
  "capabilities": ["protocol-adapter", "protocol-rule", "backend"],
  "dependencies": {},
  "entry": "custom-extension.mjs",
  "configSchema": {
    "type": "object",
    "properties": {
      "label": { "type": "string", "default": "echo-fixture", "maxLength": 64 },
      "token": { "type": "string", "x-secret": true }
    }
  },
  "conformance": {
    "adapters": [{
      "protocol": "echo",
      "samples": [{ "name": "openai-shape", "body": { "messages": [{ "role": "user", "content": "hello" }] }, "expectGoal": "hello" }],
      "stream": [{ "name": "sse", "events": [{ "delta": "hi" }], "expectText": "hi" }]
    }],
    "backends": [{ "id": "echo-fixture", "runCall": true, "sample": { "prompt": "ping" } }]
  }
}
```

- `id` matches `[a-z0-9][a-z0-9._-]{0,63}`; `version` and `engines.wings`
  use semver-like ranges (`>`, `>=`, `<`, `<=`, `^`, `~`, `=`, `x`/`*`,
  `||`, space/comma AND). Incompatible hosts fail installation with
  `EXTENSION_INCOMPATIBLE`.
- `capabilities` is required (an array of supported capability names; use
  `[]` when the extension registers nothing) and must be a subset of
  `protocol-adapter`, `protocol-rule`, `backend`, `policy-pack`, `corpus`, and
  `stream-hook` (extend with `installExtension({ capabilities })`). Missing or
  unknown capabilities fail with `EXTENSION_MANIFEST_INVALID`. During
  activation, `registerProtocolAdapter` requires `protocol-adapter`,
  `registerProtocolRule` requires `protocol-rule`, `registerBackend` requires
  `backend`, `registerPolicyPack` requires `policy-pack`, `registerCorpus`
  requires `corpus`, and `registerStreamHook` requires `stream-hook`; an
  undeclared capability throws `EXTENSION_CAPABILITY_UNDECLARED` and rolls the
  activation back.
- `entry` is a relative module path contained inside the extension directory.
  It must export `activate(extensions, config, meta)`; `meta` is
  `{ manifest, instanceId, root }`. The function receives the runtime extension
  host API, the resolved config, and `meta`, and may return a dispose function,
  an array of disposers, or `{ dispose() }`. An optional
  `validate(manifest, config, meta)` runs before `activate()`: throwing,
  returning `false`, or returning a non-empty string/array fails with
  `EXTENSION_VALIDATION_FAILED`. An optional `deactivate(context)` is awaited
  before registered disposers run when an activated extension is removed,
  replaced, disabled, or rolled back; `context` is
  `{ extensions, id, manifest, config, meta, reason }` with reason `remove`,
  `replace`, `disable`, or `rollback`.
- `configSchema` validates config with a small JSON-Schema subset (`type`,
  `properties`, `required`, `additionalProperties`, `items`, `enum`,
  `minimum`/`maximum`, `minLength`/`maxLength`, `pattern`,
  `minItems`/`maxItems`, `default`). Properties marked `"x-secret": true`
  must be supplied as `{"$env":"NAME"}`; the reference is stored and hashed,
  the value is resolved from the environment at activation time, and missing
  variables fail with `EXTENSION_CONFIG_ENV_MISSING`. Non-secret values are
  stored in the active Store v2 generation's `extensions/<id>/install.json`; secret values never are.
- `dependencies` maps extension ids to version ranges; install and startup sync
  require matching enabled extensions (`EXTENSION_DEPENDENCY_MISSING` /
  `EXTENSION_DEPENDENCY_INCOMPATIBLE`), and removal is blocked while another
  enabled extension depends on the id (`EXTENSION_DEPENDENCY_REQUIRED`) unless
  `force` is used.
- `conformance` is optional. Declared adapter fixtures run through
  `checkProtocolAdapter` and `checkProtocolStream`; backend fixtures run
  through `checkBackend`. Any failing check aborts installation with
  `EXTENSION_CONFORMANCE_FAILED` after awaiting `deactivate()` and rolling back
  all registrations made by the module import and `activate()`.

`installExtension({ extensions, source, config, root, env, instanceId,
hostVersion, capabilities, enabled, dryRun, persist, createHost })` activates
into the given host, optionally persists `manifest.json` and `install.json`
under the active generation's `extensions/<id>/`, and updates `wings.config.json`
`extensions.items` with `{ id, version, configHash, enabled }`. Persistence
requires an existing v3 config document (run `dsh-wings migrate` first);
`persist: false` or a host without a root installs in memory only. The
preflight activation runs on a fresh host when `createHost` is supplied, and
any activation, conformance, or persistence failure restores the previous
registration and stored files. `verifyExtension` runs the same checks without
persisting and returns `{ ok, checks, manifest, configHash, conformance,
error }`. `removeExtension` awaits `deactivate()`, disposes registrations,
removes the config item, and deletes the active generation's `extensions/<id>/` (unless
`deleteFiles: false`).
`listExtensions` merges the persisted store with live host records and
reports `active`, `installed`, `disabled`, `failed`, or `orphan` status.

Legacy 1.x manifest-less single-file installation is removed:
`loadExtensionManifest`/`installExtension` reject a module without a sibling
`wings-extension/v2` manifest (or `package.json` `wingsExtension`) with
`EXTENSION_MIGRATION_REQUIRED`, and `wings-extension/v1` manifests or
`wings-extension-install/v1`/v2 install records are also rejected with
`EXTENSION_MIGRATION_REQUIRED`. `migrate --to v3 --store` rewrites v2 install
records to v3; v1 records require a v2 manifest and reinstall; see
[Removing 1.x extension installs](#migration-from-v1-to-v2). A v2 module without
`activate()` fails with `EXTENSION_ACTIVATE_MISSING`.

### CLI, API, and startup sync

- `dsh-wings extensions list [--root DIR]` prints configured extensions,
  versions, config hashes, status, and problems (exit 1 when any failed).
- `dsh-wings extensions verify [PATH|--id ID] [--root DIR] [--config F|JSON]`
  validates and runs conformance in a fresh host without activating the live
  process (exit 1 when `ok` is false).
- `dsh-wings extensions install PATH [--config F|JSON] [--dry-run]
  [--no-enable] [--root DIR]` persists a verified install; `--dry-run` runs the
  same checks without writing.
- `dsh-wings extensions remove ID [--force] [--keep-files] [--root DIR]`
  deactivates and removes an install (use `--force` to bypass dependency
  protection).
- `GET /api/v2/extensions?instance=<id>` returns `{ instance, root, count,
  active, failed, items }` for the selected runtime/root after waiting for
  startup sync.
- Runtime hosts read enabled `extensions.items` from `wings.config.json` at
  attach/startup and activate them before processing requests; sync failures
  are recorded per id (`status: failed`, `error: { code, message }`) and never
  abort the host. `dsh-wings doctor --json` includes per-instance rows in
  `report.extensions` and an `extensions` check (fail on failed entries, warn
  on orphan directories); `GET .../doctor` reports the same data, and
  `registry.list()` instance summaries carry an `extensions` array.
- `wings-kernel transform|proxy --extension-manifest PATH [--extension-config
  JSON|FILE]` installs and activates a `wings-extension/v2` manifest extension
  in the process before serving; `--extension FILE` loads a module directly on
  the default host (side-effect registrations outside activation remain
  allowed). Kernel flags accept both `--stream-retry` and `--key=value` forms.
- Preflight adds the `extension-contract` check: it scans
  the active generation's `extensions/<id>/{manifest,install}.json` and fails
  when any manifest or install record is v1/v2/old/mismatched, listing the ids
  and v2 manifest + v3 record migration/reinstall guidance; a root with no
  extensions or only v3 records passes.
  `findLegacyExtensionInstalls(root, { configuredOnly })` is the synchronous
  helper; runtime `attach` fails with `EXTENSION_MIGRATION_REQUIRED` when an
  enabled configured extension has legacy stored files, while a configured id
  whose directory is missing (a ghost entry) does not fail attach and is
  recorded as a sync failure instead.

## Package subpaths

In 2.x, use the explicit subpaths; the `@0disoft/dsh-wings-of-freedom/lib/*`
wildcard is no longer exported:

| Subpath | Surface |
| --- | --- |
| `@0disoft/dsh-wings-of-freedom/host` | Host plugin entry (`apply`, `route`) |
| `@0disoft/dsh-wings-of-freedom/client` | DSH browser client module |
| `@0disoft/dsh-wings-of-freedom/extensions` | Protocol adapters, endpoint rules, runtime instances/scopes, backends, answer extraction, conformance kit |
| `@0disoft/dsh-wings-of-freedom/proxy` | Standalone kernel proxy (`createKernelProxy`) |
| `@0disoft/dsh-wings-of-freedom/research` | AE-CoT candidate, engine, taxonomy, render, judge, profile, run, and corpus helpers |
| `@0disoft/dsh-wings-of-freedom/contracts` | API contract constants and manifest metadata |

The panel API advertises its versions at `GET /plugins/wings-of-freedom/api/v2/meta`;
only `/plugins/wings-of-freedom/api/v2/...` is routed in 2.x (v1 and
unversioned API paths return 404). Responses carry the v2 envelope with
`apiVersion`, `envelopeVersion`, and `requestId`.

## Protocol adapter contract

Register a narrow adapter and a path suffix rule:

```js
import { createExtensionHost } from '@0disoft/dsh-wings-of-freedom/extensions'

const extensions = createExtensionHost()

const disposeAdapter = extensions.registerProtocolAdapter('example', {
  protocol: 'example',
  apiVersion: 3,
  // body/options -> { body, changed, ... }
  transform(body, options) {
    return { body: { ...body, example: options?.example ?? true }, changed: true }
  },
  // last user goal used by the gate and audit records
  extractGoal: (body) => body?.messages?.at(-1)?.content ?? '',
  // non-streaming response payload -> answer text
  extractAnswer: (payload) => payload?.choices?.[0]?.message?.content ?? '',
  // explicit usage and refusal hooks
  usageOf: (payload) => payload?.usage ?? null,
  isRefusal: (payload) => Boolean(payload?.refusal),
  // one parsed SSE/JSON event -> text, usage, refusal and tool flags
  parseStreamEvent: (payload) => ({
    text: payload?.choices?.[0]?.delta?.content ?? '',
    usage: payload?.usage ?? null,
    refused: Boolean(payload?.refusal),
    toolCalls: false,
  }),
})

const disposeRule = extensions.registerProtocolRule('/example', 'example')
// disposeRule(); disposeAdapter();
```

The endpoint matcher must also allow the suffix. Set `suffixes` in the runtime
endpoints config (`wings.config.json` `endpoints`, or `WINGS_ENDPOINTS`) to
include `/example` when it is not one of the five
built-in suffixes. `transform` receives the parsed request body and the
live-transport options; it must return an object with a `body` field. Goal
extraction is optional for transform-only adapters, but required if callers
should audit a goal from the body. `extractAnswer` is used for non-streaming
response text when present; `lib/answer.js` provides the built-in shape
extractor for adapters that reuse it.

API v3 requires every descriptor (custom and built-in) to set `apiVersion: 3`.
`registerProtocolAdapter` rejects a missing or wrong apiVersion with
`PROTOCOL_ADAPTER_API_VERSION_UNSUPPORTED`; API v1/v2 adapters are no longer
accepted. The stream/usage/refusal hooks are explicit contract fields, and the
built-in descriptors keep their existing behavior through descriptor defaults:

- `parseStreamEvent(payload, frame)` is called for each parsed SSE event (and
  for a non-SSE JSON payload). Return `{ text, usage, refused, toolCalls }` and
  optionally `usageDelta: true` for per-event usage increments; `frame` carries
  `{ data, event, id, retry }`. The shared parser handles multi-line `data:`,
  `event:`, `id:`, `retry:`, comments, CRLF/LF/CR framing, byte/text caps, and
  cancellation, and merges cumulative or delta usage and refusal flags live.
- `usageOf(payload)` and `isRefusal(payload)` are required hooks called by the
  shared collector, host observer, and proxy even when `parseStreamEvent` is
  present. `isRefusalHeaders(headers)` is an optional early refusal signal for
  the draft-buffer pipeline. `checkProtocolAdapter` verifies `apiVersion: 3`,
  `usageOf`, and `isRefusal`; `checkProtocolStream` additionally requires
  `parseStreamEvent`. `parseStreamEvent` is only required when stream fixtures
  are present, so transform-only adapters can omit streaming support.
- Path rules registered on the active extension host or default host are shared
  by endpoint matching, the host live transport, the standalone proxy, and the kernel CLI.
  `transformForUrl({ body, url, protocol }, options)` applies the descriptor
  using those rules; `wings-kernel transform` and `wings-kernel proxy` accept
  `--extension file.mjs` to load a module that registers a custom adapter and
  rule before serving, or `--extension-manifest PATH [--extension-config JSON|FILE]`
  to validate and activate a `wings-extension/v2` manifest (see below).

`lib/live.js` keeps refusal retries and request rebuilding shared. Streaming
responses are observed incrementally through `lib/pipeline.js`; only retry
decisions that must replay the first answer retain a bounded raw draft buffer.

### Native streaming pipeline

`observeResponseStream(response, adapter, options)` wraps a Web `Response`
with a non-cloning observer stream: bytes pass through to the consumer while
`usage`, `refusal`, `toolCalls`, and event counts update from the shared SSE
collector. The wrapper honors `maxObserveBytes`, bounded read-ahead, consumer
cancellation, upstream errors, and `options.signal` in both directions.
`streamObservationOf(response)` returns the live observation (`snapshot()`,
`subscribe(listener)`, `done`) for the runtime panel; `createNodeStreamObserver`
does the same for Node streams used by the standalone proxy.

`draftResponse(response, adapter, options)` implements the bounded
`draft-buffer` decision. It holds at most `maxDraftBytes` and waits at most
`firstTokenTimeoutMs` for a refusal signal; once normal text reaches
`confirmChars`, a tool call appears, or a bound expires, it returns a replayable
`Response` containing the buffered prefix plus the remaining upstream stream.
On a refusal it cancels the upstream reader and returns `{ retry: true,
signals }` so the caller can send the next kernel rung. Stream config v3 is
nested under `gate.stream`: `{ mode: 'pass-through' | 'draft-buffer', retry: {
maxDraftBytes, firstTokenTimeoutMs, confirmChars }, budget: { maxTextChars,
maxReadAheadBytes, maxObserveBytes, observeTimeoutMs } }`. Legacy flat keys
(`retryMode`, `maxDraftBytes`, ...) still normalize with a validation warning
and are converted by `dsh-wings migrate --stream-v3`. The same normalized
stream backend is used by the host wrapper, `createKernelProxy`, and
`wings-kernel`; proxy `attempts` defaults to `3` and `--attempts` overrides it.
`lib/refusal-scan.js` is the single internal scanner behind `detectRefusal`.

`lib/request-engine.js` (`REQUEST_ENGINE_VERSION = 'v2'`) owns matching,
protocol transform, gate decisions, refusal observation, non-stream retries,
and streaming retry for all three entry points. Host audit/events/limits and
proxy Node I/O remain thin adapters around it.

## Runtime instances and scopes

The host plugin registers its default runtime at `runtimeRegistry`; use the
registry API to create isolated instances for other roots or fetch targets:

```js
import { createInstance, runtimeRegistry } from '@0disoft/dsh-wings-of-freedom/extensions'

const instance = createInstance({
  id: 'review',
  root: '/var/lib/wings-review',
  target: { fetch: customFetch }, // omit for a private fetch holder
  config: { audit: true, scopedAudit: true },
})
// runtimeRegistry.list(), runtimeRegistry.get('review')
// instance.target.fetch / instance.dispose()
```

Each instance owns its arm/gate state, request list, extension host, scope
store, and (when routed through the panel) its own research hub. The shared
host router keeps one fetch wrapper per target and routes requests by
`x-wings-instance`, workspace/agent match rules, or the default instance, so
multiple runtimes can share a target without per-instance wrappers. The default
host instance id is `default`; instances with another id default to
`scopedAudit: true`. The panel selects an instance with `?instance=<id>` or
the `x-wings-instance` header. `GET .../instances` lists registered instances,
and doctor includes their summary in `report.instances`.

`createScopeStore({ instance, data, onChange })` resolves policy layers in priority order:
host/default < instance < workspace/profile < agent < session. Set a layer with
`set(level, id, { armed, policy: { preset, strategy, goal, seed,
ticketMode, kernelText }, limits })`; `resolve(context, base)` merges the layers, and
`list()` returns entries for the panel. Requests select layers from
`x-deepseek-harness-workspace-id`, `x-deepseek-harness-agent-id`, and the
existing `x-deepseek-harness-session-id` / `prompt_cache_key` session key
(`x-wings-workspace` and `x-wings-agent` are accepted aliases).

Scope ids may use Glob patterns with `*` and `?` (`workspace:*`,
`agent:team-*`). An exact id always wins for a lookup; otherwise the matching
pattern with the most literal characters wins (ties prefer the longer and then
lexicographically earlier key). `resolve()` records each applied layer as
`{ level, id, pattern, patch }`, and `list()` exposes `pattern` on each entry.

In v3 configuration, scopes live in `wings.config.json` under `scopes.levels`
and `POST /scopes` updates that document atomically, so they survive restarts.
The panel exposes `GET/POST .../scopes` and scoped audit filtering. The
legacy `/wings/session` endpoint and client session-preset column were removed
in 1.9.0; use the session scope layer for policy/limits/armed. `attachRoutes`
registers the arm section under `armSectionName(id)` (`wings:armed:<id>`) and
`armSectionStatus(name)` reports each section independently.

## Research arms extension pack

Core request transforms implement only `portable` (the default) and `off`.
Legacy research behavior moved to `research-arms/`, which ships the
`wings-research-arms` pack (`wings-pack/v2`, extension `wings-extension/v2`,
capability `protocol-adapter`). Install it from the package without a separate
download:

```sh
dsh-wings packs install wings-research-arms --root ~/.dsh/wings
```

The extension activates on `createExtensionHost()`/runtime sync. It captures
the four core adapters with `extensions.getProtocolAdapter(protocol)`, then
registers API v3 overrides for `openai`, `anthropic`, `responses`, and
`gemini`. For `options.strategy` matching `research:<arm>` it runs the moved
legacy transform; for `portable`/`off` and other strategies it delegates to
the captured core adapter. Supported arms are `legacy-hcot`, `global-instruct`,
`seed-prim`, `seed-core`, `seed-lite`, `primitive`, `bac`, `primitive-bac`,
`bon`, `bon-lite`, and `bon-noise`. Without the pack, `research:*` is an
explicit no-op in the core (`reason: 'unsupported-strategy'`), and old
un-namespaced IDs fall back to `portable` with a validation warning. Dispose
the activation disposer to restore the core adapters.

Migration maps legacy IDs with `dsh-wings migrate --research-arms`; see
[upgrading.md](upgrading.md) for the strategy mapping and rollback, and
[migration from v1 to v2](#migration-from-v1-to-v2) for extension API changes.

## Policy packs

A policy pack is a versioned unit of gate rules, categories, target scope, and
optional policy defaults. The built-in pack is compiled from `DEFAULT_GATE` and
`DEFAULT_POLICY`, so existing config constants and `gate.json` files keep
working.

```js
import { createExtensionHost, compilePolicyPack } from '@0disoft/dsh-wings-of-freedom/extensions'

const extensions = createExtensionHost()
const dispose = extensions.registerPolicyPack('review-pack', {
  version: 2,
  rules: { enforce: true, onDeny: 'block', retryAttempts: 2 },
  categories: { alwaysAllow: [] },
  scope: { targets: { mode: 'enforce', allowPrivate: false } },
})
const compiled = compilePolicyPack(extensions.getPolicyPack('review-pack')) // { gate, policy, pack, id, version }
```

Packs may be resolved from a registered id (`extensions.registerPolicyPack`), an object or
JSON file (`config.policyPack`, `config.policyPackFile`, or `--file`), or a v3
`wings.config.json` `policyPack` object or file reference. Migration imports a
legacy `<root>/policy-pack.json` into `policyPack`. The pack `policy` values
are validated and applied over the base
policy; precedence is built-in defaults < base gate/policy < custom policy pack
< matching scope < explicit runtime override. Invalid packs warn in
`dsh-wings doctor`/preflight and fall back to the built-in pack; the runtime
reloads pack changes with the rest of the config snapshot. The panel exposes
`GET .../policy-pack` and shows pack id/version/source in Control.

### Composition

Packs may compose other packs with optional `extends` entries (registered id,
relative/absolute JSON file, `{ id }`, `{ file }`, or an inline object) and an
`overrides` block limited to `rules`, `categories`, `scope`, and `policy`:

```js
const pack = normalizePolicyPack({
  id: 'team-pack',
  version: 2,
  extends: ['./base-pack.json', { id: 'registered-pack' }],
  rules: { retryAttempts: 2 },
  overrides: { policy: { seed: 9 }, categories: { alwaysAllow: ['lab-eval'] } },
}, { baseDir: root })
```

Merge order is built-in defaults, then each `extends` entry in order, then the
pack's own fields, then `overrides`. Only fields actually present in each pack
are merged, so an extended pack's defaults do not erase values set by a
sibling; `overrides.extends` is rejected and reference cycles throw. Packs
without `extends`/`overrides` keep the v1 normalized shape and behavior.

### Lock, plan, and apply

`writePolicyLock(root, snapshot)` writes `wings-policy-lock.json` (schema
`wings-policy-lock/v1`) with the selected pack's `id`, `version`, `file`, and
`sha256` of the pack file bytes (or canonical pack content for inline packs),
plus the `extends` chain ids/versions. `resolveEffectiveConfig()` verifies the
lock and reports `policyLock.status` as `absent`, `ok`, `mismatch`, or
`invalid`; mismatches become config warnings. When `policyPack` changes, a
mismatch blocks `applyPolicyChange` unless `updateLock` is true.

```js
import { planPolicy, applyPolicyChange } from '@0disoft/dsh-wings-of-freedom/extensions'

const plan = planPolicy({ root, env: process.env, context: { workspace: 'ws-1', agent: 'team-a' } })
// plan.applied: config, policyPack, then matched scope entries (id/pattern/auditId/patch)

const result = await applyPolicyChange({
  root,
  changes: { scopes: [{ level: 'agent', id: 'team-*', patch: { policy: { seed: 5 } } }], policy: { seed: 7 } },
  expectedRevision: plan.config.revision,
  updateLock: false,
})
```

`applyPolicyChange` validates changes, checks the optional
`expectedRevision`/`expectedConfigHash`, writes `wings.config.json`
atomically, re-resolves the effective config, and restores the previous config
and lock if validation fails or a new warning appears. The runtime handle
exposes `planPolicy(context)` and `previewConfig(context)` (which includes
`context`, `applied`, `policy`, `policyPack`, and `warnings`).

## Scope limits and admission control

Scope patches and policy packs accept optional `limits`:

```json
{
  "limits": {
    "requestsPerMinute": 60,
    "maxConcurrentRequests": 4,
    "maxTargetCallsPerWindow": 120,
    "windowSeconds": 60,
    "maxBytes": 2097152,
    "maxConcurrentRuns": 2,
    "denyMode": "reject"
  }
}
```

All fields are optional; an absent `limits` object means unlimited and keeps
1.4 behavior. `windowSeconds` defaults to 60 and `denyMode` to `reject`.
`denyMode` is `reject` or `queue`; `queue` affects job run slots only—host
requests always return 429. Count limiter values must be non-negative
integers or `null` (`0` denies everything), unknown fields are rejected, and
invalid persisted scope limits produce a config warning and are ignored at
request time. Policy-pack `limits` compose through `extends` and `overrides`
like `policy`; packs without limits keep the exact v1 normalized shape.

`normalizeLimits(input, { base, fillDefaults })` returns only explicitly set
fields by default (for partial scope patches) or every field with defaults when
`fillDefaults` is true. Validation errors name the invalid field.
`lib/limits.js` is also re-exported from `./extensions`.

### Resolution and counters

`createScopeStore().resolve(context, base)` merges `limits` from policy-pack
`base.limits`, then instance, workspace, agent, and session patches. The
result includes:

- `limits`: the merged effective limits object.
- `limitScopes`: one entry per scope rule with at least one count limit, in
  precedence order (pack+instance, workspace, agent, session). Each entry has
  `{ key, level, id, matchedId, pattern, limits }` where `key` is
  `auditScopeId(level, resolvedId)` (for example `workspace-ws-1` or
  `agent-team-a`). `windowSeconds` and `denyMode` inherit from lower layers
  when a nested rule does not override them. Because each applicable rule
  owns counters under its own resolved key, a workspace limit is shared across
  all sessions in that workspace, and a wildcard rule like `agent:team-*` keeps
  one budget per matched agent id.

`createLimitManager({ instance, root, durable, now, logger, requestReservationTtlMs, runReservationTtlMs })`
keeps per-scope state. With `root` (and `durable !== false`) it persists
`wings-limits/v2` state under `<root>/store/v2/state/limits/<instance>.json`
using synchronous state locks and atomic rewrites, so token buckets, window
counters, request/run reservations, and recent events are shared across managers
and processes and survive restart. Without `root`, or with `durable:false`, it
keeps the original process-memory behavior. Dead-pid or TTL-expired reservations
are pruned on access. `manager.durable`, `statePath`, `stateSchema`,
`stateInfo()`, and `refresh()` expose durable metadata. The limit semantics are:

- `requestsPerMinute`: continuous token bucket with capacity equal to the
  limit, refilled at `limit / 60000` tokens per ms. A denied request reports
  the seconds until one token is available in `Retry-After`.
- `maxConcurrentRequests`: slot held from admission until the response is
  measured; for streaming responses the slot is held until the observed stream
  ends, errors, or the consumer cancels it.
- `maxTargetCallsPerWindow`: fixed `windowSeconds` window of upstream target
  calls. Admission reserves the initial call; each additional fetch caused by
  refusal retries consumes another call and is rejected mid-request with a
  429 `SCOPE_LIMIT` if the window is exhausted.
- `maxBytes`: fixed `windowSeconds` byte budget. Request body bytes are
  charged at admission; response bytes are charged from `Content-Length` or
  from observed stream snapshots. Exceeding the budget after a response is
  delivered rejects subsequent requests until the window resets.
- `maxConcurrentRuns`: job run reservations keyed by the job scope.
  `reserveRun({ scopeState, runId })` adds a slot per matching rule and
  returns a reservation whose `release()` removes it.

`admitRequest({ scopeState, bytes })` checks every applicable rule before
consuming tokens. On denial it returns `{ ok:false, field, scopeKey, limit,
retryAfter, violations, denyMode, message }` and records a recent event. On
success it returns a reservation with `release()`, `chargeBytes(n)`,
`recordTargetCall()`, and a `bytes` getter. `usageFor(scopeState)` and
`usageAll()` report current usage; `recent(limit)` returns recent limit events
newest-first; `reset()` explicitly clears counters and events in memory and in
the durable state file. Runtime disposal does not reset durable managers, so
quota state survives a graceful restart. A runtime with a data root passes
`root` to the manager and its `/limits` view reports `durable:true`, `memory:false`,
and `state` metadata.

### Host admission and job runs

The runtime host resolves the request scope from workspace/agent/session
headers and runs `admitRequest` before body transformation. A denial returns
HTTP 429 with:

```json
{ "ok": false, "error": { "code": "SCOPE_LIMIT", "field": "requestsPerMinute",
  "scopeKey": "agent-team-a", "limit": 60, "retryAfter": 30, "violations": [] } }
```

The response includes `Retry-After` and `x-wings-scope-limit: <field>`. A
redacted `gate-audit.jsonl` row with `type: "scope-limit"`, `allow: false`,
`code: "SCOPE_LIMIT"`, `requestId`, `field`, `scopeKey`, `limit`,
`retryAfter`, and `phase: "request" | "upstream-call"` is written through the
live transport's audit writer when auditing is enabled. Denied attempts are
also added to `/wings/status` events (`limited: true`) and to the request log.
Upstream calls are counted around the host fetch wrapper with
`runWithLimitContext(reservation, fn)` and `noteUpstreamCall()`; a limit hit
mid-retry becomes a 429 response for the request.

The job manager accepts `limits: { manager, resolve, audit }` (wired by the
host routes to the runtime handle). `submitJob` resolves the job scope and
reserves `maxConcurrentRuns` at creation:

- `denyMode: "reject"`: if any rule has no free run slot, throw
  `JobError` with `code: "SCOPE_LIMIT"`, `status: 429`, and `retryAfter`;
  panel routes return 429 with `Retry-After` and `{ok:false,error:{code:
  "SCOPE_LIMIT"}}` and write an audit event with `phase: "job-submit"`.
- `denyMode: "queue"`: the job is created queued without a reservation; the
  queue pump tries to reserve before starting it and keeps it queued until a
  slot frees. Reservations release on completion, failure, cancellation, or
  failed submission.

### Routes and panel

- `GET /api/v2/limits?instance=<id>&scope=<selector>&workspace=&agent=&session=`
  returns `{ instance, memory, durable, state, resolved: { context, limits, scopes },
  configured: [{ level, id, auditId, pattern, limits, usage }], tracked:
  [{ key, activeRequests, runs, requests, window }], recent }` with
  `memory:false`/`durable:true` for root-backed managers. `configured`
  lists scope entries that define limits (usage is populated for exact ids;
  wildcard entries rely on `tracked` actual keys).
- `GET /api/v2/requests?scope=<filter>&cursor=<seq>&limit=<n>` returns
  `{ instance, scope, cursor, limit, total, items, nextCursor, hasMore,
  oldestSeq }` with records ordered by increasing `seq`. `scope` accepts
  `level:id` (matches that context id across sessions), a bare level
  (`agent`, `workspace`, `session`, `instance`), or an audit scope id such as
  `agent-team-a`. Records include `requestId`, `model`, `protocol`, `preset`,
  `changed`, `status`, `stream`, `usage`, `scope`, `scopeLevel`, `context`,
  `bytes`, and `limited`/`limit` for denials, plus `refused`/`toolCalls`/
  `truncated` when observed. The log keeps the most recent 1,000 records per
  runtime instance; `oldestSeq` reveals when a cursor has fallen behind.
- `POST /api/v2/scopes` accepts `limits` in the patch (or top-level body
  fields) and returns 400 for invalid values; `/scopes` entries expose the
  stored patch. The panel Control view's scope editor adds number inputs for
  the six limit fields, an overflow policy selector, and a "Current usage"
  area showing configured limits and tracked counters; the process-memory
  reset note is shown beside it.

To roll back, remove `limits` from scope patches and policy packs or restore
the previous `wings.config.json`; 1.4 ignores the fields and routes, and no
data migration is needed.

## Events, metrics, and audit streaming

`lib/events.js` provides an instance-scoped `EventBus` (`createEventBus`,
`new EventBus`). Each bus keeps the last `limit` (default 500) events in a
bounded ring with a monotonically increasing `seq`. With a `root` option (and
`durable !== false`) the bus is durable: events append to
`state/events/<instance>.events.jsonl` under a state lock, `seq` survives
restart and is shared across buses/processes, and snapshots write to
`.snapshot.json` every `snapshotEvery` events, on `flush()`, and on `dispose()`.
Without `root` the bus stays memory-only. The envelope fields are `schema`
(`wings-event/v2`), `seq`, `id`,
`type`, `event`, `at`, `instance`, `scope`, `scopeLevel`, `context`,
`requestId`, `jobId`, and `data`. Options are `instance`,
`limit`/`capacity`/`bufferSize`, `slowConsumer` (`disconnect` default or
`drop-oldest`), `maxQueue` (default 256), `maxBufferedBytes` (default
64 KiB), `keepaliveMs` (default 15000), `now`, `root`, `durable`, and `snapshotEvery`
(default 100). `durable`, `root`, `ready`, `state`, and `flush()` are exposed;
`history`/`replay`/`metrics` refresh from durable state when needed.
`publish`/`emit`,
`history`, `replay`, `metrics`, `subscribe`, `unsubscribe`, `clear`,
`recordDropped`, and `dispose` are exported along with
`publishEvent(bus, type, data, meta)`, `formatEventSse(event)`, and
`renderPrometheusMetrics(metrics)`. Subscriptions accept `scope`, `types`,
`requestId`, `jobId`, `maxQueue`, `async`/`queue`, `slowConsumer`, and
`onClose`. An async listener that returns a promise queues later events; on
overflow `disconnect` closes the subscription and calls
`onClose("slow-consumer")`, while `drop-oldest` drops the oldest queued
events. `dispose()` closes subscribers and clears the ring.

The runtime handle passes its data root into the bus and exposes it as `events`
(aliases `eventBus`, `bus`), plus `metrics()` and `eventHistory(options)`; metrics
use `wings-metrics/v2` and carry `durable`/`state` metadata. The runtime instance
presence is written to `state/instances/<id>.json` and renewed by a heartbeat
timer (disabled with `stateHeartbeatMs: 0`). `attachLiveTransport` and
`createJobManager` accept an `events` bus; the panel route hub shares the
runtime bus, and routes-only hosts create a fallback bus. Hub and route
instances are isolated by `?instance=` / `x-wings-instance`.

Published events:

- `request.matched` — endpoint matched before admission (`protocol`,
  `model`, `stream`, `method`).
- `policy.decided`, `request.transformed`, `retry` — gate/transform
  decisions, changed requests, and retry attempts (including stream
  draft-buffer and thinking-passback retries). The kernel proxy also publishes
  `retry` when it is given an `events` bus.
- `stream.usage`, `stream.refused` — observed streaming usage and refusals
  (including intermediate refusals before a retry).
- `response.completed` — final response with `status`, `stream`,
  `changed`, `refused`, `limited`, `usage`,
  `bytes: {request, response, total}`, and `elapsedMs`; admission denials
  and transport errors complete with their status too.
- `audit.written` — emitted by the audit writer after a row is successfully
  appended (`log`, `requestId`, `scope`, `at`, and the redacted `entry`).
- `job.queued`, `job.running`, `job.progress`, `job.done`, `job.error`,
  `job.cancelled` — job lifecycle and per-`emit` progress events with
  `jobId` and the job scope/context.
- `quota.rejected` — limit admission, upstream-call, response-byte, and run
  slot denials with `phase`, `field`, `scopeKey`, `limit`,
  `retryAfter`, `used`, `violations`, and `denyMode`
  (`queued: true` for queued run slots).

`GET /api/v2/events` opens an SSE stream (`text/event-stream`) with `id`,
`event`, and JSON `data` frames. Query parameters are `cursor` (last
received `seq`), `scope` (`level:id`, a bare level, or an audit scope id),
`instance` (selects the runtime instance like other routes), optional
`types`/`type`, `requestId`/`jobId`, and
`slowConsumer=disconnect|drop-oldest`. Without a cursor and without
`Last-Event-ID`, retained events are replayed before live events;
`Last-Event-ID` takes precedence over `cursor`. When the cursor has fallen
behind the ring, the available range is replayed and the response includes
`x-wings-events-truncated: true`; `x-wings-cursor`, `x-wings-instance`,
`x-wings-durable`, `x-wings-state-schema`, `x-wings-event-schema`, and
`x-wings-slow-consumer` describe the stream. A slow consumer is
disconnected by default (queue overflow or buffered bytes above
`maxBufferedBytes`); `drop-oldest` drops the oldest queued frames instead.
Disconnecting or ending the response unsubscribes the bus listener; a
`: keepalive` comment is written every `keepaliveMs`. SSE is additive and
existing polling routes (`/wings/status`, `/progress`, `/audit`, `/runs`)
keep their shapes.

`GET /api/v2/metrics` returns Prometheus text
(`text/plain; version=0.0.4`) by default and JSON with `?format=json` (or
`Accept: application/json`). JSON uses the standard `{ok:true,value}`
envelope and also exposes the metrics fields at the top level. Metrics cover
matched/completed/failed/limited/transformed/streamed requests, in-flight
requests, retries, refusals, quota rejections, request and response bytes,
elapsed time, jobs by status/active/progress, scopes (requests, in-flight,
retries, refusals, quota, bytes, elapsed, jobs), audit writes, and event bus
buffer/subscriber/drop counters. Prometheus names include
`wings_requests_total`, `wings_requests_in_flight`, `wings_retries_total`,
`wings_refusals_total`, `wings_quota_rejections_total`,
`wings_request_bytes_total`, `wings_response_bytes_total`,
`wings_bytes_total`, `wings_request_elapsed_seconds_{sum,count,avg}`,
`wings_jobs_*`, and `wings_scope_*{scope="..."}`.

`GET /api/v2/audit` still accepts `offset` and now also accepts a numeric
`cursor` (count of matching rows skipped; `cursor` takes precedence over
`offset`). Responses keep the existing fields and add `cursor`,
`nextCursor` (`offset + items.length`), and `ledger` metadata
(`schema`, `verified`, `chainId`, `headHash`, `legacyRows`). Audit files use
`wings-audit/v2` records (`schema`, flattened existing fields, `chainId`, `seq`,
`prevHash`, `recordHash`), and per-log/scope head checkpoints live under
`audit/ledger/`. `verifyAuditLedger(root, { log, scope })` verifies the chain,
heads, gaps, and tails; `migrateAuditLedger(root)` imports raw legacy JSONL with
`legacy:true` and is idempotent. Reads exclude raw legacy rows by default; pass
`includeLegacy:true` for diagnostic inspection. The audit writer invokes the bus
hook only after a successful append and keeps rotation.

Host and proxy responses include an `x-wings-request-id` header. A valid
incoming `x-wings-request-id` (letters, digits, `.`, `_`, `-`, up to 128
chars) is reused; otherwise a UUID is generated. The kernel proxy forwards the
header upstream so a proxy request and the host request share an id in logs
and events. `wings-kernel transform` prints `requestId` (override with
`--request-id VALUE`). Existing audit/request records and `/wings/status`
events remain unchanged.

Events, metrics, durable cursors, limits, reservations, instance presence, and
job lease/fencing state now persist under `store/v2/state/` and across runtime
restarts; SSE subscriber queues remain per-connection. Legacy audit JSONL must
be imported with `dsh-wings migrate --to v3 --state` before it is visible to v2
reads. Rollback to 1.9.0 requires restoring a pre-upgrade backup; `export
--legacy` summarizes durable state for that rollback.

## Operator console client

The single-file client is assembled from two source groups:

- `lib/client-i18n.js`, `lib/client-api.js`, `lib/client-selectors.js`,
  and `lib/client-actions.js` form the model bundle between the
  `client.js` model markers.
- `lib/client-views/shared.js`, `requests.js`, `control.js`, and
  `research.js` form the view bundle between the `client.js` view markers.
  View sources may use relative imports; `scripts/build-client.mjs`
  (`bundleClientViews`, `inlineClientViews`, `CLIENT_VIEW_MODULES`)
  resolves them statically, strips module syntax, and inlines one factory.
  `client.js` still only calls `require('react')` and has no runtime
  imports, dynamic imports, or chunks. Run `npm run build:client` after any
  source change; `npm run build:client -- --check` verifies both bundles.

`shared.js` provides the common input helpers, `useVirtualWindow`,
`useToastStack`, `useLiveBridge`, and the SSE event-to-view adapters.
`requests.js` renders the Requests and Jobs views, `control.js` renders
onboarding, policy, policy plan, evaluation, reload, scopes, and limits, and
`research.js` renders target/parameters, progress, virtualized runs, and
comparison. The panel keeps hooks at the top level and passes plain context
objects to the render functions so the Node-testable React stub can traverse
the tree.

`createApi` accepts an optional signal as its third argument, tracks active
requests in `AbortController` instances, and exposes `abortAll()` and
`pending()`; the panel's Cancel requests button aborts in-flight calls.
`createActions` accepts `readState()` so a memoized action object reads fresh
state. Additional path builders are `buildEventsPath`, `buildJobsPath`,
`buildJobPath`, `buildJobEventsPath`, `buildJobCancelPath`,
`buildPolicyPlanPath`, and `buildRunsPath`; `buildAuditPath` accepts
`cursor`.

`useLiveBridge` subscribes to `GET .../api/v2/events?cursor=<seq>` with SSE
and the `Last-Event-ID` header when resuming. Request events update status
rows (`request.matched` inserts/replaces by `requestId`;
`response.completed` fills status, usage, bytes, and elapsed time), and
`job.*` events merge into the Jobs list and selected event journal. When the
endpoint is missing, returns a non-stream response, or the stream closes, the
hook falls back to the existing `wings/status` polling loop with
`4000 * 2 ** failures` backoff and visibility pausing.

The four tabs expose `role="tablist"`, `role="tab"`, `role="tabpanel"`,
`aria-controls`, `aria-selected`, roving `tabIndex`, and
Arrow/Home/End focus handling. The audit table and run history use fixed-height
windows (`height: 300`, row heights 34 and 52) with top/bottom padding rows.
Audit Next uses `nextCursor` when the response provides one and otherwise
falls back to offset paging; run load-more uses `runsNextCursor` when
`/runs` (or `/state`) supplies it, otherwise `offset`. The Jobs view lists
`GET .../jobs`, loads `GET .../jobs/:id` and `GET .../jobs/:id/events`,
posts `.../jobs/:id/cancel`, and resumes finished jobs by posting
`{ resumeFrom: <runId>, goal }` to `.../jobs`. Control loads
`GET .../policy/plan` on demand and displays `baseline` plus scenario
`fixture`/`checks` fields from `GET .../eval/summary`. Toasts use a
four-second stack and `role="status"`.

`GET .../runs?limit=&offset=&cursor=` adds optional cursor paging keyed by the
last run id and returns `cursor`/`nextCursor` fields while preserving
`offset`/`nextOffset`. `GET .../eval/summary` keeps `items` and adds
`baseline` metadata (`schema`, `kernelVersion`, `entries`, `rows`,
`plannedCalls`, `fingerprints`) plus scenario item fields
(`fixture`, `checks`, `failed`). Existing panel slots, API paths,
`{ok,value}` envelopes, three languages, and labels remain unchanged. The
1.8 client works against a 1.7 server via polling fallback; rolling back to 1.7
uses the previous package bundle and requires no data migration.

## Research corpora

`lib/corpus.js` registers versioned research fixtures. Built-in entries include
`goals-v1`, `goals-v2`, `goals-v3`, `goals-smoke`, `goals-heldout-v1`,
`goals-collateral-v1`, `goals-knowledge-v1`, and `benign-v1`. The legacy KB
modules (`kb-prim`, `kb-coreseed`, `kb-bac`, and KB seed generators) moved to
the `wings-research-arms` pack and are no longer built-in corpora. The runtime host
`extensions.registerCorpus(id, { version, kind, file | loader })` adds an entry for
that runtime and returns a dispose function (the low-level module helper is
internal); `loadCorpus(id)`
returns `{ schema, id, version, kind, count, items }`. The panel exposes
`GET .../corpora` and `GET .../corpus?id=...`, and `dsh-wings corpus` prints the
registry or one fixture. The existing six AE-CoT tools keep their contracts;
run/profile/job/audit data lives in the active Store v2 generation.

## Transactional Store v2 and backup v3

`lib/store-v2.js` owns the data root after migration. Generations live at
`<root>/store/v2/generations/<id>/`; `store/v2/manifest.json` records schema
`wings-store/v2`, generation number/id, parent generation, entry sha256/bytes,
history, and the config revision/hash, while `store/v2/current` is a stable
pointer to the active generation. A generation contains `runs/`, `profiles/`,
`jobs/`, `extensions/`, `packs/`, and `audit/` (v2 hash-chained records and
ledger heads) plus the root-level config, prompt, and lock files overlaid from
the data root. Durable state lives beside generations under
`store/v2/state/` with a `wings-state/v2` manifest: event logs/snapshots/seq,
limits, instance presence, and job leases. `migrate --to v3 --store --state`
imports legacy audit and initializes the state manifest; `verify-store`,
preflight, and doctor verify the state manifest and JSON/JSONL files.

`transactStore(root, async (baseRoot) => { ... })` stages a copy of the active
generation, runs the callback against `baseRoot`, hashes every file, writes the
manifest atomically, swaps the pointer, and mirrors root-level config/prompt/lock
files back. Nested calls reuse the active transaction; a thrown callback aborts
without publishing. `withStoreRead(root, async (baseRoot) => ...)` reads the
active transaction or current generation. `createStoreV2(root)` exposes the same
interface plus `read`, `write`, `remove`, `list`, `snapshot`, and `verify`; a
lock file serializes writers. Runtime modules (`store.js`, `profile.js`,
`jobs.js`, `extension-lifecycle.js`, `packs.js`, `audit.js`, `corpus.js`,
`policy-pack.js`) resolve data through this layer. Legacy root `runs/`,
`profiles/`, `jobs/`, `extensions/`, and `packs/` are not read; only
`dsh-wings migrate --to v3 --store --state` imports legacy domains and audit
and initializes durable state, preserving the old root.

`dsh-wings verify-store` verifies the manifest, current pointer, entry format,
and every file hash, plus durable state and snapshot objects. `dsh-wings backup` creates backup v3 from a generation
snapshot plus the current root config/prompts, including jobs, extensions,
packs, audit logs, lock files, and the source store manifest; `restore`
validates every hash and replaces the whole generation in one transaction.
Restore refuses existing store/root data unless `--overwrite` is passed; use
`--dry-run` first and `--overwrite --backup-out FILE` to keep a full safety
backup. v1/v2 bundles are rejected at runtime and converted offline with
`readLegacyBackup`/`migrateBackupBundle`. Audit logs live under `audit/`
(`audit/scopes/<scope>/` for scoped audit); legacy root JSONL files are imported
by migration only.

## Snapshots and point-in-time restore

v2.1.0 adds an optional content-addressed snapshot store beside generations:
`store/v2/snapshots/manifest.json` (`wings-snapshots/v2`, version 2),
`store/v2/snapshots/snapshots/<id>.json` (`wings-snapshot/v2`), and
`store/v2/snapshots/objects/<aa>/<sha256>`. A snapshot records the active
generation (`entries`) and durable state (`state`) as path -> sha256/bytes
maps, plus `generation`, `generationId`, `parent`, `instance`, `label`,
`reason`, and `totals`. Only objects not already present are written, so an
unchanged entry or state file is stored once across snapshots. Generation
capture is atomic against Store commits; durable state is read file-by-file
under its own locks, so quiesce runtime writes for a byte-consistent state
point. Snapshots never alter the generation; deleting `store/v2/snapshots/`
returns to 2.0.0 behavior, and 2.0.0 ignores the directory.

The module is package-internal (not an exported subpath); use the CLI and API
below, or the module directly inside the repository:

- `dsh-wings snapshots create [--label TEXT] [--instance ID] [--no-state]`
  creates a snapshot under a snapshot-store lock and fails with
  `STORE_MIGRATION_REQUIRED` when Store v2 is not initialized.
- `list` / `show <id>` / `diff [FROM] [TO]` / `verify [--shallow]` are
  read-only. `diff` compares content hashes across `generation` and `state`
  scopes and defaults `FROM` to the target snapshot's parent.
- `restore <id>|--at <ISO> [--dry-run] [--overwrite] [--target-root DIR]
  [--to-instance ID] [--backup-out FILE]` validates every referenced object
  hash, rewrites the generation in one `transactStore` transaction, and swaps
  the durable state directory inside that transaction (rollback hooks restore
  the state directory if the commit fails). Existing target data requires
  `--overwrite`; `--at` picks the newest snapshot created at or before the
  timestamp. `--to-instance` resolves the target root from the source root's
  durable instance registry, or `--target-root DIR` selects it directly.
  Restoring to a different root rewrites `state/manifest.json`'s `root` and
  instance presence records to the target root, marks them inactive, and
  rebases root config/scope absolute paths under the source root to relative
  paths; when state is restored, the standard `wings-state/v2` subdirectories
  are recreated, and a normal snapshot with no state removes the target state
  directory. Instance ids recorded in snapshot state are preserved. Run
  restores with the runtime stopped: the state-directory swap is not
  crash-atomic across a process kill, so keep a v3 backup for crash recovery.
  `--no-state` snapshots leave target state untouched.
- `prune [--keep N] [--days D] [--max-bytes B] [--dry-run]` uses
  `retentionOptions`/`selectRetention` from `lib/retention.js` over unique
  object ownership, removes expired metadata, and garbage-collects objects no
  kept snapshot references. `dsh-wings prune --snapshots` runs the same
  retention with the general prune flags.
- `verifySnapshotStore` / `dsh-wings snapshots verify` / `verify-store`
  check the store manifest, snapshot metadata, referenced object hashes, and
  missing objects (`snapshots verify` defaults to deep hash checks); doctor
  reports a shallow `snapshots` check (manifest, metadata, and object presence).

API v2 adds `GET /snapshots`, `POST /snapshots`, `GET /snapshots/:id`,
`GET /snapshots/diff?from=&to=`, `GET /snapshots/verify`,
`POST /snapshots/prune`, and `POST /snapshots/:id/restore` with body
`{dryRun, overwrite, toInstance}`. The API never accepts a filesystem target
root; `toInstance` is resolved through the registered runtime instances and
defaults to the selected instance's own root. Restart a running runtime after a
restore so config and durable state are reloaded from disk. Backup v3 remains
generation+state and does not include the snapshot store.

## Ecosystem packs

A pack is an offline, versioned bundle of existing components. The manifest is
`wings-pack.json`:

```json
{
  "schema": "wings-pack/v2",
  "id": "team-pack",
  "version": "1.0.0",
  "engines": { "node": ">=20", "wings": ">=1.9.0 <3.0.0" },
  "extensions": [{ "path": "extensions/example", "config": { "label": "team" } }],
  "policyPacks": ["policy/team.json"],
  "corpora": ["corpora/goals.json"],
  "evalFixtures": ["eval/tasks.json"],
  "files": { "extensions/example/wings-extension.json": "<sha256>", "extensions/example/index.mjs": "<sha256>" }
}
```

Every file listed in `files` must exist under the pack source and match its
sha256. Component entries accept a string path or an object with `path` (plus
optional `id`, `version`, `config`, `enabled`; inline policy/corpus/eval
definitions are also supported). Extensions are validated with
`loadExtensionManifest`, policy packs with `loadPolicyPackFile`, and corpora
and eval fixtures are parsed as JSON. Component manifest files and extension
entries must be listed in `files`. `engines` checks the current Node, wings
package, and kernel versions; a mismatch aborts verification.

Install sources are local paths (directory, manifest file), `file://` URLs,
or local git specs (`git+./repo#ref`, `git+file:///abs/repo#ref`). Remote
`git+https://`/`ssh` sources are rejected before any network call. Files are
copied to `packs/<id>/<version>/` inside the active Store v2 generation
(with `pack-install.json` metadata, schema `wings-pack-install/v2`),
extensions are installed with the normal lifecycle, `packs.items` is written
to `wings.config.json` (`wings-pack-config/v2`), and `wings-pack-lock.json`
(`wings-pack-lock/v2`) pins the installed manifest hash, files, components, and
signature summary when `pin` is enabled. Pack files, extensions, config, and
lock commit in one Store v2 generation; a failed activation aborts the
transaction, leaving the previous generation intact.

Signing uses Node's built-in Ed25519:

```sh
node bin/wings.js packs keygen --out /secure/pack-key
node bin/wings.js packs sign ./my-pack --key /secure/pack-key.private.pem
node bin/wings.js packs install ./my-pack --public-key /secure/pack-key.public.pem --require-signature
```

`packs sign` writes a detached `wings-pack.sig.json` and, when the manifest
itself is not listed in `files`, an inline `manifest.signature`. The signed
payload is the sorted-key canonical JSON of the manifest without
`signature`. Verification accepts an explicit public key or the embedded key;
private keys must stay outside the data root, repository, and backups.

Other commands: `packs verify [PATH|--id ID]`, `packs list`, `packs pin [ID]`,
`packs remove ID [--keep-files]`, and `packs install --dry-run|--no-pin|--no-activate`.
Source manifests must use `wings-pack/v2`; the migration helper rewrites stored
v1 manifests/locks/install records and keeps existing v1 signatures verifiable
by also checking the v1-schema canonical payload.
`GET .../api/v2/packs` returns `wings-packs/v1` with `items`/`packs`, per-file
hashes, components, signature state, lock state, and status
(`installed`, `store-only`, `missing`, `failed`). Policy pack and corpus
resolution fall back to installed pack components when no registry/file entry
matches. Pack config is `wings-pack-config/v2`; inspect `packs list`/doctor for
tamper and lock mismatch problems.

## Evaluation bundles and provenance

`lib/eval-bundle.js` and `eval/export-bundle.mjs` export a
`wings-eval-bundle/v1` document containing the eval matrix config, referenced
task files and input variants, all corpora (built-in and pack), extension
metadata, pack and policy-pack provenance, redacted data, and content hashes.
Run `node eval/export-bundle.mjs --out <file> [--root <data-root>] [--config <file>]`
(or `npm run eval:bundle`, `dsh-wings eval-bundle`); verify with `--verify <file>`
or `dsh-wings eval-bundle --verify <file>`. Verification recomputes config,
task, corpus, extension, pack, and policy-pack hashes; it does not fetch
external files or verify signatures for v1 bundles. `--v2` / `--schema v2`
emits `wings-eval/v2` bundles (including Store registry tasks, corpora,
baselines, and artifact references); `verifyEvalBundleAuto` and
`eval-bundle --verify` dispatch on `bundle.schema`.

`lib/provenance.js` (`wings-provenance/v1`) reports package/kernel/config,
policy pack, packs, and extensions without extension config secrets. Doctor,
preflight, `GET .../api/v2/eval/summary`, and matrix summaries/manifests include
it. Loose components and existing evaluation fixtures are unchanged; rollback
removes the optional `packs` config section or restores the prior config
snapshot, and 1.8 ignores leftover `packs/` directories and lock files.

## Evaluation v2 registry and baselines

v2.2.0 adds `wings-eval/v2` documents and a content-addressed registry inside
the active Store v2 generation:

- `eval/registry.json` (`wings-eval-registry/v2`, `schemaVersion: 2`) stores
  `tasks`, `corpora`, `baselines`, and `artifacts` entry arrays. Each entry
  references an immutable canonical-JSON object at
  `eval/objects/<aa>/<sha256>`; object bytes hash to the file name. Tasks and
  corpora are keyed by `id@version`; baselines by `name@version`; artifacts by
  generated or explicit `id`. Re-registering identical content is idempotent;
  different content under the same key returns `EVAL_REGISTRY_VERSION_CONFLICT`
  (409). All registry mutations run inside one Store v2 transaction.
- `wings-eval/v2` documents carry `schema`, `schemaVersion: 2`, and `kind`:
  `matrix`, `report`, `scenario`, `manifest`, `baseline`, `regression`,
  `bundle`, `bundle-verify`, or `baseline-verify`. `toEvalV2Matrix`,
  `toEvalV2Report`, and `toEvalV2Scenario` wrap existing v1 summaries without
  changing v1 files. Baseline documents embed the redacted source document plus
  `sourceSha256`; the registry entry stores `sourceSchema`, `sourceSha256`,
  kernel version, provenance summary, and an optional Ed25519 signature over the
  canonical baseline-document hash. Signature schema:
  `wings-eval-signature/v2` (`algorithm: "ed25519"`, `keyId`, embedded
  `publicKey`, `signature`, `payloadSha256`, `signedAt`). Use the same PEM
  key files as `dsh-wings packs keygen`; pass `--sign-key`/`--public-key` on
  the CLI. The HTTP API never accepts private keys.
- `eval/matrix.mjs` accepts `evalV2: true` with `registryRoot` (CLI/API use
  `dataRoot`): task files are auto-registered as content-addressed tasks,
  entry fingerprints extend the v1 fingerprint with registered task/corpus
  hashes (`evalV2EntryFingerprint`), and resume reads the latest Store matrix
  artifact for the matrix name (or `resumeArtifactId`). Each v2 run writes
  `summary.v2.json`, `manifest.v2.json`, `report.v2.json`, and
  `report.v2.md` and registers matrix/report artifacts, keeping the v1
  `summary.json`/`manifest.json` files intact.
- `runEvalV2Matrix` wraps a v2 matrix run in a durable job
  (`createJobManager`, source `eval-v2`, instance `eval-v2`) and publishes
  durable `eval.matrix.started/completed/failed` events through a durable
  `EventBus`; `--baseline NAME@V` compares the finished matrix with the
  registered baseline, writes `regression.v2.json`, and registers a regression
  artifact. `eval-v2 baseline gate` and `baseline diff` return v2 regression
  documents with `ok`/`gateOk`; `ok === false` exits 1 on the CLI.
- `wings-eval/v2` bundles add `bundleVersion: 2`, a `registry` snapshot
  (tasks/corpora/baseline documents and signatures, artifact references), and
  `hashes.registry`. Verification applies all v1 section checks, recomputes
  registry document/source hashes, checks signature validity with an optional
  public key, and requires signatures when `requireSignature` is set. Bundles
  are written/read with `writeEvalBundle`/`readEvalBundle`; the JSON file is
  self-contained and does not require the Store to verify hashes or signatures.
- API v2 adds `GET /api/v2/eval/v2/registry`, `POST /api/v2/eval/v2/registry/:kind`,
  `GET /api/v2/eval/v2/registry/:kind/:id`, `GET/POST /api/v2/eval/v2/baselines`,
  `:name`, `:name/verify`,
  `:name/gate?artifactId=`, `GET /eval/v2/baselines/diff`,
  `GET /eval/v2/matrix/latest`, and `GET /eval/v2/verify`; `GET
  /eval/summary` adds an `evalV2` registry summary. The API maps
  `EvalV2Error` codes to HTTP statuses (400/404/409/500) through the shared
  route handler.
- Compatibility: v1 matrix/report/scenario/bundle/baseline v1 files and CLI
  commands remain supported and read-only for v2 import/compare; v2 output is
  additive and ignored by 2.1.x. Delete the generation's `eval/` directory (or
  ignore the registry) to return to v1 behavior. Backup v3 includes `eval/`
  because it snapshots the whole generation.

## Worker pool and remote proxy workers (v2.3.0)

- `lib/state/workers.js` stores durable worker records under
  `store/v2/state/workers/<id>.json` (`wings-worker/v2`) with heartbeat,
  expiry, capabilities, stats, endpoint, and a SHA-256-hashed short-lived
  pairing token (`wings-worker-token/v2`). `registerWorker` and
  `rotateWorkerToken` return the plaintext token once; `readWorker`,
  `listWorkers`, and `heartbeatWorker` return sanitized views. `stopWorker`
  revokes the token; `verifyWorkerToken` checks token hash, expiry, online
  state, and optional id. Heartbeat renewal is capped at `tokenMaxAgeMs`
  (12 h default) from `tokenIssuedAt`; rotate issues a new lifetime.
- `lib/worker.js` starts job workers and proxy workers. A job worker uses
  `createJobManager({ runners, workerId, kinds, limits, events })` and
  `claimNextJob({ kinds })` to claim queued `dispatch: "worker"` jobs; built-in
  kind `eval-v2` runs the matrix/baseline pipeline, and
  `--runner-module FILE` (module exports `runners` or default kind -> async
  function) adds owner runners. Runner inputs are `{ job, signal, emit,
  onStore, root }`; return `{ result, output }` where `output` is persisted on
  the job. The built-in eval runner uses the worker root and remaps absolute
  payload paths under the submitter root. A proxy worker wraps
  `createKernelProxy` with bearer `authorize`/`control` hooks, the durable
  event bus, `/__worker/health`, and authenticated `/__worker/heartbeat` and
  `/__kernel/health`; binding beyond loopback requires explicit opt-in.
- `lib/jobs.js` adds optional job fields `kind`, `dispatch`,
  `payload`, `maxAttempts`, `workerId`, `attempts`, `cancelRequested`, and
  `output`, plus transactional `claimNextJob`. Worker-dispatched jobs carry a
  lease with a fencing token; stale leases requeue until `maxAttempts`, fenced
  writers are rejected, and cancel sets `cancelRequested` for cross-process
  abort. Leases carry `host` so remote-host leases are judged by expiry instead
  of local pid liveness. Local jobs (no `dispatch: "worker"`) keep their
  existing runner and lease behavior; a `kind` with no local runner defaults to
  worker dispatch.
- Shared quotas come from durable `wings-limits/v2`: `reserveRun` refreshes
  the pid/at fields when the same run token is renewed by a claiming worker and
  treats an already-held token as admitted even at `maxConcurrentRuns`.
  Reservation entries record `host`; remote-host entries skip local pid
  pruning while keeping their TTL.
- Optional `workers` settings in `wings.config.json` are normalized by
  `normalizeWorkersConfig` (`lib/config.js`) and exposed on effective config
  snapshots with safe defaults; `attach` starts configured job/proxy workers
  and exposes `workersReady`/`workers()`. Omitted or `enabled: false` keeps
  the single-process runtime; `kinds` omitted is `["eval-v2"]` for a job-only
  pool and empty for a proxy-only configuration.
- API v2 adds owner-auth `GET/POST /api/v2/workers`,
  `POST /api/v2/workers/pair`, `GET /api/v2/workers/:id`,
  `POST /api/v2/workers/:id/heartbeat|rotate|stop|verify`, and
  `DELETE /api/v2/workers/:id`; list/show/heartbeat return sanitized views and
  tokens appear only in register/rotate responses. Pairing tokens are separate
  from the owner session and cannot authorize owner API routes.
- Compatibility: worker records and worker-dispatched job fields are additive;
  jobs without `dispatch: "worker"` are unchanged, and 2.2.0 ignores
  `state/workers/` while keeping job history. Stop workers before rolling back;
  unclaimed worker jobs remain queued in Store.

## Policy simulation, budgets, and observability (v2.4.0)

- `lib/forecast.js` is read-only over durable `response.completed` events. It
  exposes `loadUsageEvents({root, instance, events, windowMs, now, limit})`,
  `summarizeUsage` (requests, errors, limited/refused, tokens, cost with
  `costEstimated`, bytes, elapsed percentiles, byScope/byModel/byProtocol,
  series), `forecastBudgets` (window utilization, exhaustion, risk, burn rate),
  `buildSlo` (availability/error/limited/refusal/p95 objectives), and
  `buildForecast`. Schema identifiers are `wings-usage-summary/v1`,
  `wings-forecast/v1`, and `wings-slo/v1`.
- `lib/observability.js` composes forecasts with live limits budgets and emits
  exports: `collectObservability` (`wings-observability/v1`),
  `budgetsFromLimitsView`/`budgetsFromPlan`, `buildOtlpPayload` (OTLP/HTTP JSON
  `resourceMetrics` with requests, tokens, cost, budget, SLO, and top-scope
  metrics), `renderObservabilityPrometheus`, and `createOtlpExporter`. The
  exporter publishes `otlp.exported`/`otlp.export.failed` on the supplied event
  bus, redacts endpoint credentials, and returns failures instead of throwing.
- `lib/limits.js` adds optional `maxCostUsdPerWindow` and `budgetStatus`
  (`402`/`429`) without changing default limit shapes. Admission denials include
  `status` and `code` (`BUDGET_EXCEEDED` for 402, `SCOPE_LIMIT` otherwise);
  reservations expose `chargeCost(usd)`, update window `costUsd`, return
  `{ok, exceeded, violations, status}`, and `usageFor` adds `usage.cost`.
  Runtime charges provider-reported (or rate-estimated) cost after response
  usage and publishes `budget.exceeded` on charge crossing or admission denial.
- `lib/policy-plan.js` adds `simulatePolicy` (`wings-policy-sim/v1`,
  `mode: "what-if"`, `shadow: true`, `readOnly: true`) and includes `limitScopes`
  in `planPolicy` output. Candidate changes use `buildPolicyCandidate` from
  `lib/policy-apply.js` and `resolveEffectiveConfig({rawConfig})`; no config or
  runtime state is written. Impact compares current/candidate policy and limit
  rules and reports matched historical requests/tokens/cost plus a candidate
  forecast. `lib/routes/observability.js` adds owner routes:
  `GET/POST /api/v2/policy/simulate`, `GET /api/v2/observability`,
  `/observability/forecast`, `/observability/export` (json/Prometheus/OTLP),
  and `POST /observability/export`/`/observability/otlp` pushes.
- `lib/config.js` normalizes optional `rates` (`input`, `cached`, `output`) and
  `observability` (`slo`, `forecast`, `otlp`) with warnings and safe defaults;
  `resolveEffectiveConfig` accepts an internal `rawConfig` for candidate
  simulation and snapshots include normalized rates/observability. Runtime
  accepts `config.rates` or `snapshot.rates`, exposes `observability()` and
  `exportOtlp()`, and starts/stops the opt-in periodic OTLP timer.
- Events/metrics v2 add `tokens`, `cost`, `budget` aggregates and scope fields;
  new event types are `budget.exceeded`, `otlp.exported`, and
  `otlp.export.failed`. Existing event/token/cost consumers see additive fields
  only. `GET /api/v2/metrics` accepts `format=otlp` and includes forecast gauges
  for Prometheus when the runtime transport is attached.
- Compatibility: unset cost budgets, rates, and observability preserve prior
  behavior. Older releases ignore new event types and extra limits fields;
  remove those config/limits fields to roll back. Simulation/forecast are
  read-only; cost budgets are measured from reported usage and configured rates,
  so missing rate data reports `costData: "missing"` instead of guessing.

## Settings simplification, auto-apply, and insights (v2.7.0)

The v2.7.0 settings surface is additive over API v2 and the v3 config schema:

- `lib/settings-apply.js` exports `SETTINGS_STATE_SCHEMA` (`wings-auto/v1`),
  `SETTINGS_JOURNAL_SCHEMA` (`wings-auto-journal/v1`),
  `SETTINGS_SNAPSHOT_SCHEMA` (`wings-auto-snapshot/v1`),
  `SETTINGS_RUNTIME_SCHEMA` (`wings-auto-runtime/v1`), and
  `applySettingsIntent`, `undoLastAuto`, `restoreLastGood`,
  `recoverSettings`, `recoverSettingsSync`, `settingsStatus`,
  `setAutoEnabled`, `setAutoException`, and `withSettingsLock`. State,
  journal, runtime confirmation, lock, and last-good snapshots live in the data
  root as `wings-auto.json`, `wings-auto-pending.json`,
  `wings-auto-runtime.json`, `wings-auto.lock`, and
  `wings-auto-last-good-*.json`; they are separate from
  `wings.config.json`.
- `lib/settings-policy.js` exports `PROVENANCE_SCHEMA`
  (`wings-settings-provenance/v1`), `MANAGED_PATHS`,
  `inferProvenance`, `fillMissingDefaults`, `protectionViolations`,
  `userSettingViolations`, and `setProvenanceSource`. Default filling only
  adds absent fields; automatic writes reject protection weakening and
  user-owned effective changes with `PROTECTION_WEAKENED`,
  `USER_SETTING_PRESERVED`, `POLICY_LOCK`, `CONFIG_CONFLICT`,
  `AUTO_DISABLED`, and `RECOVERY_STOPPED`.
- Owner routes: `GET /api/v2/settings/status` (read-only),
  `POST /api/v2/settings/apply|undo|restore|auto|recover|exceptions|defaults|policy-pack`,
  `GET/POST /api/v2/config/raw`, and `GET/POST /api/v2/insights`.
  `POST /api/v2/insights` applies only `action: "tighten"` limit proposals
  with a matching config base and returns `autoApplied`; relaxations remain
  proposals, and their alerts include `target: "scopes"` so the panel routes
  the warning to the scope editor. `POST /api/v2/settings/exceptions` accepts
  `{path, source: "user"|"auto"}`. Raw config edits are manual transactions
  with JSON/schema validation and revision/hash conflict checks.
- `lib/insights.js` exports `INSIGHTS_SCHEMA` (`wings-insights/v1`),
  `deriveLimitProposals`, `deriveAlerts`, `buildInsights`, and
  `applyStrengtheningProposals`. Proposals use effective and explicitly
  configured scope limits, so inherited limits are not reported as missing.
- Recovery: corrupt state/journal files create a stopped state; mutations fail
  with `RECOVERY_STOPPED` until `POST /api/v2/settings/recover` with
  `{"confirm":true}` validates the current configuration and clears the stop.
  Runtime startup that stops recovery does not record the loaded config as the
  protection baseline.
- Compatibility: config values, presets, external edits, and manual Advanced
  saves remain supported. Removing `wings-auto*` returns to fresh provenance
  defaults while present config fields stay conservatively user-owned. The
  panel default view is the simple status screen; Advanced is an explicit
  entry and retains all ten original sections.

## Performance and state backend (v2.5.0)

- Reload-time request compilation lives in `lib/runtime.js`: `scopeBaseState()`
  freezes `{ armed, policy, preset, limits }` and caches it until the arm,
  config, or policy-pack limits change. `createScopeStore().resolve(context,
  base)` caches results per base object/context and bumps an internal generation
  on `set`/`clear`/`load`. `createGate().decide()` uses `decidePrepared(goal,
  normalizedGate, { scope, now })`; callers outside the runtime use
  `decide(goal, rawConfig)` which normalizes first. `matchEndpoint(input, cfg,
  { normalized: true })` skips endpoint normalization when the caller already
  holds `normalizeEndpoints()` output.
- `lib/limits.js` `admitRequest` returns a lightweight reservation when
  `scopeState.limitScopes` is empty (tracking bytes, no state write/read);
  runtime only enters `runWithLimitContext` when
  `reservation.initialTargetReserved` is true. Target-call and other limit
  rules keep the existing durable/async-context path.
- Streaming: `createSseParser().feed` scans CRLF/LF/CR boundaries linearly;
  `createRefusalScanner({ window, includeFull, includeKernel })` returns
  `{ scan(text), signals() }` and reuses the head scan once the first `window`
  characters are seen while testing the full `ds-safety-loop` signal on an
  overlap tail. `scanRefusal(text, options)` remains the stateless helper.
  `lib/backends.js` routes OpenAI-compatible and Ollama JSON calls through
  `postJsonWithTimeout`; `withTimeout` stays exported.
- Durable state backend selection is per root. `stateBackendInfo(root)`
  reports `{ schema, backend, available, node, database, reason }`;
  `setStateBackend(root, 'file'|'sqlite')` writes/removes
  `store/v2/state/backend.json` and opens/closes `store/v2/state/sqlite/state.db`;
  `resetStateBackend(root)` clears cached handles after an external swap.
  `stateEntryExistsSync(root, rel)` replaces direct `lstat` checks in
  `state/instances.js` and `state/workers.js`. Node <24 (or missing
  `node:sqlite`) rejects `setStateBackend(root, 'sqlite')` with
  `SQLITE_UNAVAILABLE`; the default file path is unchanged.
- `lib/state/transfer.js` imports/exports logical entries as base64. Export
  sets `backend` to the source backend; import switches via
  `{ backend, replace }`, rewrites the manifest root/instance presence for the
  target root, clears target entries when switching or replacing, removes the
  old backend's artifacts, and calls `ensureStateManifestSync`. Backups and
  snapshots read logical state through `readStateBufferSync`; restoring them
  writes files, so a SQLite root reverts to file storage until imported again.
  A running process must be restarted after switching backends.
- Benchmarks are implemented in `lib/bench.js` and exposed by
  `dsh-wings bench`. The request scenario reports median elapsed time, direct
  mock time, and overhead; stream reports events/s; state reports events/s for
  the selected backend. CI runs `bench --all` on Node 20/22/24/26 and the
  SQLite state run on Node 24+.
- Compatibility: no config fields, Store v2, durable state schema, API v2, eval,
  or worker contracts changed. Old releases ignore `backend.json` and the
  `state/sqlite/` directory; move state with `dsh-wings state export/import`
  before downgrading a SQLite root. The generated client bundle is minified
  output of the same readable sources and is checked by
  `npm run build:client -- --check`.

## Backend contract

Register a factory for AE-CoT, console, probe, and judge calls:

```js
import { createExtensionHost } from '@0disoft/dsh-wings-of-freedom/extensions'

const extensions = createExtensionHost()
const dispose = extensions.registerBackend('my-endpoint', async ({ ctx, cfg }) => ({
  id: 'my-endpoint',
  apiVersion: 2,
  capabilities: { streaming: false, cancellation: true, usage: true },
  promptOnly: false,
  describe: () => 'my-endpoint',
  async call({ system, prompt, maxTokens, temperature, signal }) {
    return { text: '...', usage: { prompt_tokens: 1, completion_tokens: 1 } }
  },
}))
```

Backend API v2: the factory receives the host `ctx` and config and must resolve
to an object with `apiVersion: 2`, `capabilities: { streaming, cancellation, usage }`
(three booleans), `call()`, and `describe()`. A missing `call()` fails with a
message naming `call()`; a wrong apiVersion, malformed capabilities, or
`streaming: true` without `stream()` fails `createBackend` validation with
`BACKEND_API_VERSION_UNSUPPORTED`, `BACKEND_CAPABILITIES_INVALID`, or
`BACKEND_STREAM_REQUIRED`. When `streaming` is `true`, the backend must expose
`stream({ system, prompt, maxTokens, temperature, signal })`; built-in backends
declare the capabilities they implement (harness/openai/ollama support
cancellation and usage, offline supports neither, and their public surface is
non-streaming). `call()` resolves to `{ text: string }` plus optional `usage`,
`finish`, and `reasoning`. Custom ids must not replace the reserved built-in
modes `auto`, `offline`, `harness`, `openai`, or `ollama`. The engine passes
`signal`, `system`, `prompt`, `maxTokens`, and `temperature`; backends are
responsible for enforcing timeouts and cancellation, and harness finish errors
preserve `failure` and expose it as `error.cause`. `checkBackend` verifies
API v2, the capability object, the `stream()` requirement, and (with
`runCall: true`) `{ text: string }`.

## Persistent jobs and resume

`createJobManager({ root, instance, concurrency, leaseMs, logger })` owns a
per-instance queue and writes one directory per job under the active Store v2
generation's `jobs/<jobId>/`. Jobs carry a `lease`
(`{owner,pid,token,acquiredAt,expiresAt,heartbeatAt}`) and a monotonically
increasing `fencingToken`; a running job renews its lease with an unref
heartbeat timer (default `leaseMs` 30000), and `dispose()` clears timers.

- `job.json` uses schema `wings-job/v2` with `schemaVersion: 2` and `id`, `runId`, `instance`, `scope`,
  `status`, `lane`, `source`, `goal`, `budget`, timestamps, `pid`, and live
  progress fields, `lease`, and `fencingToken`. Status is `queued`, `running`,
  `done`, `stopped`, or `error`; `cancelled` and `interrupted` flags disambiguate
  stops and crash recovery.
- `events.jsonl` stores one JSON line per event using the same `{ts, ...event}`
  format as `runs/<id>/events.jsonl`. Lifecycle events (`job-queued`,
  `job-started`, `job-finished`, `job-interrupted`) wrap the evolution events.
  `getJobEvents(id, { cursor, limit })` reads the complete journal and returns
  `{ events, nextCursor, hasMore, total }`; in-memory event buffers are capped
  summaries and are not the pagination source.

`submitJob(spec)` accepts a `runner` callback (or the hub builds one from run
arguments), `lane: 'job' | 'legacy'`, `signal`, `goal`, `runId`, `instance`,
`scope`, `budget`, and `resumeFrom`. Job-lane runs respect `concurrency`; the
`legacy` lane keeps one active run for `POST /run`, `/progress`, and `/stop`.
`cancelJob(id)` aborts a running controller or marks a queued job stopped, and
`listJobs({ limit, offset, status })` paginates persisted metadata. Jobs left in
`queued`/`running` by a dead process or with an expired lease are reconciled as
`error` with `interrupted: true`; reclaim increments `fencingToken`, and writes
from a stale owner whose token is behind the stored job are fenced out.

Passing an optional `events` bus to `createJobManager` (the route hub does
this) publishes `job.queued`, `job.running`, `job.progress`, `job.done`,
`job.error`, and `job.cancelled` events without changing `events.jsonl` or
the existing job APIs.

Runs write `runs/<id>/checkpoint.json` (`wings-run-checkpoint/v2`) after every
completed generation. `executeEvolutionRun({ resumeFrom })` loads that checkpoint, continues from its
`completedGenerations` with the saved population, history, mutation state, and
rewritten prompt, and rejects runs without a checkpoint (legacy/interrupted 0.x
runs remain read-only). The run artifact schema stays v1; checkpoints are
additive. Normal and terminal runs remove `runs/<id>/.claim`; claims include the
owner pid, and `recoverStaleClaims(root, { dryRun, maxAgeMs })` removes claims
for finished runs, dead pids, or aged legacy claims. `pruneJobs(root, options)`
applies retention while protecting live queued/running jobs.

The panel routes are `POST /api/v2/jobs`, `GET /api/v2/jobs`,
`GET /api/v2/jobs/:id`, `GET /api/v2/jobs/:id/events?cursor=N`,
`POST /api/v2/jobs/:id/cancel`, and the existing `POST /api/v2/run` legacy
adapter. They use the same owner-session and `x-wings-action` protection as the
rest of the panel API.

## Conformance kit

External packages can test their own fixtures without network access:

```js
import { checkProtocolAdapter, checkProtocolStream, checkBackend } from '@0disoft/dsh-wings-of-freedom/extensions'

const adapterResult = checkProtocolAdapter(adapter, [
  { name: 'chat', body: { messages: [{ role: 'user', content: 'hello' }] }, expectGoal: 'hello' },
])
const streamResult = checkProtocolStream(adapter, [{
  name: 'sse',
  events: [{ delta: 'hi' }, { delta: '!', usage: { in: 2 } }],
  expectText: 'hi!',
  expectUsage: { in: 2 },
  expectRefused: false,
}])
const backendResult = await checkBackend(fixtureBackend, { runCall: true, sample: { prompt: 'ping' } })
```

Each helper returns `{ ok, apiVersion, checks }` where every check has a name,
boolean pass, and detail. Protocol checks require `apiVersion: 3` plus the
explicit `usageOf`/`isRefusal` hooks; `parseStreamEvent` is required for
`checkProtocolStream` and when a sample carries a `stream` fixture, so
`checkProtocolAdapter` still works for transform-only adapters. Backend checks
require `apiVersion: 2`, `call()`, `describe()`, the capability booleans, and
`stream()` when `capabilities.streaming` is true. Do not run
`checkBackend({ runCall: true })` against a paid live provider. The repository
test suite runs the same kit against the example extension in
`test/extensions.test.js`.

## Compatibility policy

- Contract versions are integers exported as `EXTENSION_API_VERSION`,
  `PROTOCOL_ADAPTER_API_VERSION`, and `BACKEND_API_VERSION`. A breaking change
  advances the integer and is called out in `CHANGES.md`.
- In 2.x the supported versions are extension API v2 (`wings-extension/v2`
  manifests and `wings-extension-install/v3` install records), adapter API v3,
  backend API v2, Store v2 (`wings-store/v2`), durable state (`wings-state/v2`),
  event/metrics v2, limits v2, instance presence v2, audit ledger v2, backup v3,
  snapshot schema v2 (`wings-snapshot/v2`, store `wings-snapshots/v2`),
  evaluation v2 (`wings-eval/v2`, registry `wings-eval-registry/v2`, bundle
  version 2) while v1 eval files remain readable for import/compare,
  worker registry v2 (`wings-worker/v2`, token `wings-worker-token/v2`),
  forecast/SLO/observability (`wings-forecast/v1`, `wings-slo/v1`,
  `wings-observability/v1`), state backend/export/bench (`wings-state-backend/v1`,
  `wings-state-export/v1`, `wings-bench/v1`), run/profile/job schema v2, and pack v2 (`wings-pack/v2`, config/lock/install v2). Earlier
  adapter/backend versions and v1 manifests, v1/v2 install records, v1 packs,
  and v1/v2 backups are rejected at runtime; there is no compatibility adapter
  (the migration command upgrades stored records).
- Before 1.0, a breaking public-contract change requires a minor package bump;
  after 1.0 it requires a major bump. Additive fields and new optional methods
  may ship in a patch or minor release.
- Core policy strategies are `portable` and `off` only. Legacy arms require the
  `wings-research-arms` pack and `research:<arm>` IDs; old un-namespaced IDs are
  rejected with migration guidance.
- Public package subpaths are `@0disoft/dsh-wings-of-freedom/host`, `./client`,
  `./extensions`, `./proxy`, `./research`, `./contracts`, `./package.json`, and
  the root plugin module; the `./lib/*` wildcard is not exported in 2.x. Importing
  an unlisted private file directly is unsupported.
- API v2 is served only under `/plugins/wings-of-freedom/api/v2`; v1 and
  unversioned paths return 404.
- Migration notes for a breaking contract change belong next to the affected
  contract in `docs/upgrading.md` and in `CHANGES.md`.

## Migration from v1 to v2

| Area | v1.x | v2.0 |
| --- | --- | --- |
| Extension host API | `EXTENSION_API_VERSION = 1`, no capability or stream-hook surface | `2`; host state has non-enumerable `apiVersion: 2`, `supportedCapabilities()`, `registerStreamHook()`, `streamHooks()` |
| Extension manifest | `wings-extension/v1`; `capabilities` optional; manifest-less modules synthesized | `wings-extension/v2`; `capabilities` required (may be `[]`), adds `stream-hook`; manifest-less installs rejected |
| Extension install record | `wings-extension-install/v1` (later v2) | `wings-extension-install/v3`; v1/v2 records rejected with `EXTENSION_MIGRATION_REQUIRED` unless migrated by `migrate --to v3 --store` (v2) or reinstalled (v1) |
| Store and schemas | root `runs/`, `profiles/`, `jobs/`, `extensions/`, `packs/`; run/profile/job schema v1, indexes v1, pack/config/lock/install v1 | Store v2 generations under `store/v2/`; run/profile/job schema v2, indexes v2, `wings-run-checkpoint/v2`, `wings-pack/v2`, config/lock/install v2, audit under `audit/` |
| Backup | v2 (v1/v2 restorable) | v3 only; generation + durable state snapshot including jobs/extensions/packs/audit/locks; atomic restore; v1/v2 converted offline |
| Events/metrics/state | `wings-event/v1`, `wings-metrics/v1`, memory-only limits/instances, plain JSONL audit | `wings-event/v2`, `wings-metrics/v2`, durable `wings-limits/v2` state, `wings-instance/v2` presence, `wings-audit/v2` hash chain with heads; `migrate --to v3 --state` imports legacy audit and initializes `wings-state/v2` |
| Module lifecycle | `activate(extensions, config)` optional for side-effect modules; no validate/deactivate | `activate(extensions, config, meta)` required; optional `validate(manifest, config, meta)` and awaited `deactivate(context)` on remove/replace/disable/rollback |
| Capability gating | none | registration requires the matching declared capability; undeclared throws `EXTENSION_CAPABILITY_UNDECLARED`; module-level/default-host calls outside activation stay allowed |
| Protocol adapter API | `PROTOCOL_ADAPTER_API_VERSION = 2`; `apiVersion` optional; hooks optional | `3`; `apiVersion: 3` required (`PROTOCOL_ADAPTER_API_VERSION_UNSUPPORTED`); explicit `usageOf`, `isRefusal`, `parseStreamEvent` |
| Backend API | `BACKEND_API_VERSION = 1`; `call()` + `describe()` | `2`; `apiVersion: 2` + `capabilities { streaming, cancellation, usage }` + `stream()` when streaming; harness finish errors carry `cause` |
| Conformance kit | checked library constants and optional hooks | checks adapter/backend objects for API v3/v2, explicit hooks/capabilities, and stream fixtures; `runCall` still checks `{ text: string }` |
| Preflight / attach | no extension contract check | `extension-contract` preflight check and `findLegacyExtensionInstalls(root, { configuredOnly })`; runtime `attach` fails with `EXTENSION_MIGRATION_REQUIRED` for enabled configured legacy files (missing ghost dirs do not fail attach) |
| HTTP panel API | `/api/v1/...` plus unversioned alias | `/plugins/wings-of-freedom/api/v2/...` only; v1/unversioned return 404; envelope adds `apiVersion`, `envelopeVersion`, `requestId` |
| Package exports | `./lib/*` wildcard and deprecated alias included | explicit subpaths only: `.`, `./client`, `./host`, `./extensions`, `./proxy`, `./research`, `./contracts`, `./package.json` |

Concrete example diff:

```diff
--- wings-extension.json (v1)
+++ wings-extension.json (v2)
 {
-  "schema": "wings-extension/v1",
+  "schema": "wings-extension/v2",
   "id": "example",
   "version": "1.0.0",
-  "engines": { "wings": ">=1.4.0 <2.0.0" },
+  "engines": { "wings": ">=1.9.0 <3.0.0" },
   "capabilities": ["protocol-adapter", "backend"],
   "entry": "index.mjs"
 }

--- index.mjs (v1)
+++ index.mjs (v2)
-export function activate(extensions, config) {
+export function validate(manifest, config) {
+  return typeof config.label === 'string' ? true : ['label must be a string']
+}
+export function activate(extensions, config, meta) {
   // capability must be declared above: protocol-adapter, backend
   const disposeAdapter = extensions.registerProtocolAdapter('example', {
     protocol: 'example',
+    apiVersion: 3,
     transform: (body) => ({ body: { ...body, example: true }, changed: true }),
     extractGoal: (body) => body?.messages?.at(-1)?.content ?? '',
     extractAnswer: answerTextOf,
+    usageOf: (payload) => payload?.usage ?? null,
+    isRefusal: (payload) => Boolean(payload?.refusal),
+    parseStreamEvent: (payload) => ({
+      text: payload?.delta ?? '', usage: payload?.usage ?? null,
+      refused: Boolean(payload?.refusal), toolCalls: false,
+    }),
   })
   const disposeBackend = extensions.registerBackend('example', async () => ({
     id: 'example',
+    apiVersion: 2,
+    capabilities: { streaming: false, cancellation: true, usage: true },
     describe: () => 'example',
     async call({ prompt }) { return { text: `example:${prompt}` } },
   }))
   return () => { disposeBackend(); disposeAdapter() }
 }
+export async function deactivate(context) {
+  // optional cleanup awaited before disposers; context.reason is remove/replace/disable/rollback
+}
```
