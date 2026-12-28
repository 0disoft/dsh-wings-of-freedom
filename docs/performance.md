# Performance and capacity baseline (v2.5.0)

This document records the Stage 10 baseline, targets, and measured results.
Numbers are local microbenchmarks, not network or model timings; compare
results on the same machine and Node version.

## Method

- Environment: Linux, Node `v26.15.1`, 2026-12-27 KST.
- Baseline: commit `29e66e8` (v2.4.0). Current: the v2.5.0 Stage 10 tree.
- Request: 2,000 in-process requests per round, 600 warmup requests, 5 rounds;
  a deterministic echo mock returns the request body. Reported overhead is
  median Wings elapsed time minus median direct mock elapsed time.
- Stream: 400 SSE events (52 chunks), 3 warmup runs, 5 rounds through
  `observeResponseStream` (SSE parser, usage collector, refusal scan).
- State: 100 durable `response.completed` publishes per round, 3 rounds on
  the file backend and on the opt-in SQLite backend.
- Client: checked-in `client.js` byte size after `npm run build:client`.

```sh
node bin/wings.js bench --all --requests 2000 --rounds 5
node bin/wings.js bench --state --state-backend sqlite --rounds 3
```

## Targets and results

| Area | v2.4.0 baseline | Stage 10 target | v2.5.0 result |
| --- | --- | --- | --- |
| Request hot-path overhead | 0.0996 ms/request | at least 20% lower (<= 0.0797 ms/request) | 0.0423 ms/request (-57.5%) |
| Request total (2,000 requests) | 216.92 ms | lower | 100.22 ms |
| Stream observation (400 events) | 1.586 ms (252,148 events/s) | no regression | 1.268 ms (315,517 events/s, +25.1% throughput) |
| Durable state, file backend (100 events) | 389.19 ms | no material regression | 401.00 ms (within run-to-run noise) |
| Durable state, SQLite backend (100 events) | not available | lower than file | 194.51 ms (-51.5% vs file) |
| Client bundle | 159,219 bytes | <= 120,000 bytes | 119,972 bytes (-24.6%) |

The hot-path target was fixed after measuring the baseline. The largest
reductions came from reusing Web `Request` objects, compiling gate/scope/policy
state at reload and caching resolved scope results, skipping limit state and
async context work when no rule applies, and scanning SSE refusal signals
incrementally. The request path still performs the same gate, endpoint,
policy, audit, and event work; the benchmark checks echoed bytes and gate
status on every run.

## Notes

- Absolute times vary by CPU, Node version, and load. CI runs the same scenarios
  with `bench --check` (500 requests, 2 rounds) using broad ceilings
  (`maxRequestOverheadMs`, `maxStreamElapsedMs`, `maxStateMsPerEvent` in
  `BENCH_TARGETS`) rather than comparing wall time across runners; the
  2,000-request/5-round numbers above are measured locally.
- The SQLite backend is opt-in on Node 24+ and uses `wings-state-backend/v1`;
  the file backend remains the default and the Node 20/22 path.
- Client size is enforced by `test/client-build.test.js` and
  `npm run build:client -- --check`.
