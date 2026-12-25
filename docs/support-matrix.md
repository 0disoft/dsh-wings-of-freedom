# Support matrix

Wings of Freedom is a DSH plugin plus a standalone CLI. The supported surface
is intentionally narrower than the set of environments where the files happen
to load.

| Component | Supported / tested | Behavior outside the range |
| --- | --- | --- |
| Node.js | `>=20`; CI tests `20`, `22`, `24`, `26` | Preflight fails below 20 and warns on untested majors |
| DSH host | `0.4.0-alpha.1` (`package.json` `dshTarget`) | Preflight warns when `DSH_VERSION` differs from the tested target |
| Host fetch wrapper | `globalThis.fetch` / `Request` / `Response`; one host router per target | Preflight fails if global fetch is unavailable; multiple runtimes route by `x-wings-instance` or workspace/agent match rules |
| Configuration | `wings.config.json` v2 (`schemaVersion: 2`) with legacy root fallback; optional policy `extends`/`overrides`, `wings-policy-lock.json`, scope id patterns, `config-audit.jsonl`, `extensions.items` (id/version/configHash/enabled), and scope/policy-pack `limits` | Run `dsh-wings migrate`; v1 config files remain readable when v2 is absent; lock mismatches warn and block unchecked policy apply; extension installs require v2; invalid limits warn and are ignored |
| Scope limits | Optional `requestsPerMinute`, `maxConcurrentRequests`, `maxTargetCallsPerWindow`, `windowSeconds`, `maxBytes`, `maxConcurrentRuns`, `denyMode` in scope patches and policy packs; per-scope process-memory counters; 429 + `Retry-After` + `SCOPE_LIMIT`; streaming slot release; job reject/queue; `GET /api/v1/limits`; `GET /api/v1/requests?scope=&cursor=`; panel limits/usage | Limits are opt-in and unlimited when absent; counters/reservations reset on restart and are not persisted; host requests always reject with 429 (queue applies to job run slots); rollback by removing optional limits fields |
| Events and metrics | Instance `EventBus` (`lib/events.js`) bounded ring with monotonic `seq`; SSE `GET /api/v1/events?cursor=&scope=&instance=` with `Last-Event-ID` replay, slow-consumer `disconnect`/`drop-oldest`, and listener cleanup; Prometheus/JSON `GET /api/v1/metrics`; request/policy/transform/stream/retry/audit/quota/job events; audit `cursor`/`nextCursor`; `x-wings-request-id` on host/proxy/CLI | Events, metrics, replay history, and SSE queues are process-memory only and reset on dispose/restart; clients handle SSE reconnect/truncated replay; existing polling routes and audit files remain unchanged; rollback by ignoring the new surfaces |
| Evaluation | Offline suite (`eval:offline`, `eval:matrix`, `eval:scenario`), matrix `kind: "scenario"`, parallel shards, optional in-process scenario runner, deterministic `runner`/`fingerprints` metadata, `wings-baseline/v1` summary + `manifest.json`, committed `eval/baseline/offline.json` and required `eval:regression` gate | Real-model matrix requires explicit approval, credentials, and `EVAL_ALLOW_NETWORK=1`; legacy baselines without `schema` parse but fail the gate; fingerprint changes invalidate old resume caches and re-run entries |
| Extensions | `wings-extension/v1` manifest (`wings-extension.json` or package.json `wingsExtension`), engine/capability/dependency/config-schema validation, conformance-gated install with rollback, `extensions.install|verify|remove`, `dsh-wings extensions`, `GET /api/v1/extensions`, kernel `--extension-manifest`, startup sync from `extensions.items`, per-instance state | Legacy single-file `--extension FILE` modules still load; a module without `activate()` or import-time registration is rejected; secret values must use `{"$env":"NAME"}`; failed installs leave no config entry or stored files |
| Run jobs | `jobs/` metadata (`wings-job/v1`) and event journals; per-generation `runs/<id>/checkpoint.json`; `jobsConcurrency` (default 2) | Jobs from a dead process reconcile as interrupted; runs without checkpoints stay read-only; `dsh-wings prune --jobs` cleans job retention |
| Streaming | `pass-through` (default) and opt-in `draft-buffer` via `stream.retryMode`; SSE multi-line/event/id/retry; proxy streaming observation and default `attempts=3` | Draft buffers are bounded by `maxDraftBytes`/`firstTokenTimeoutMs`; legacy Anthropic high-risk buffered retry remains |
| Host services | optional `webServer`, `tools`, `systemPrompt`, `llm` | Missing optional services disable the corresponding surface; doctor reports it |
| Module format | Node ESM, zero runtime dependencies | Bundlers and non-Node runtimes are untested |
| Operator console | Requests/Control/Research/Jobs tabs with `role="tablist"`/`tab`/`tabpanel`, `aria-controls`, roving tabindex, Arrow/Home/End navigation; SSE live request/job updates with polling fallback; virtualized audit/run lists; audit and run cursor pagination; request cancellation; 4-second toast stack; policy plan and evaluation baseline/scenario views | Existing slots, API paths, `{ok,value}` envelopes, languages, and labels remain; SSE requires 1.7+ and falls back to polling; audit/run cursors are optional fields while offset paging remains |
| Client loader | single `client.js` factory with `require('react')` only; model and view sources are bundled from `lib/client-*.js` and `lib/client-views/` by `scripts/build-client.mjs` (relative view imports resolved statically) | Dynamic imports, chunks, and relative imports at runtime are unsupported; edit the model/view source modules or `client.js` and run `npm run build:client` |
| Browser API | owner-authenticated same-origin panel routes | Non-owner requests are rejected with 403 |

The matrix is exercised by the repository test suite, including the local host
fixture tests (`test/host-fixture.test.js`, `test/plugin.test.js`,
`test/wings-console.test.js`, and `test/client*.test.js`) and the CI workflow on
every supported Node major.
DSH alpha host-service changes can still break an untested DSH version; run
`dsh-wings preflight --json` or `dsh-wings upgrade --json` before upgrading and
report the host version in issues.
