# Upstream parity matrix — step 1 baseline

- Captured: 2026-12-25 (KST)
- Repository: 0disoft/dsh-wings-of-freedom
- Fork baseline before history merge: `7f9926c` (v0.1.0, 2026-12-23)
- Upstream baseline: xqpsec/dsh-jailbreak `caa955f7ffc8cfff8fae5bc7e6c91999df5c5394` (package v2.1.1, 2026-12-15, 95 commits)
- History merge: `1c32b5f` `Merge upstream dsh-jailbreak history (caa955f)`; two-parent merge with `-s ours`; no force push.
- Target host: DSH 0.4.0-alpha.1

> Historical baseline: this file records the step 1 plan and the v0.1.0 tree.
> Restoration steps 2 through 9 are complete in v0.2.0; see [CHANGES.md](../CHANGES.md)
> and [README.md](../README.md) for current behavior. The "missing" and "pending"
> entries below describe the baseline, not the current tree.

This document is step 1 of the 2026-12-25 roadmap. It freezes the upstream baseline and assigns every upstream feature area to a roadmap step. Step numbers used below:

1. Baseline and Git history
2. Request-boundary kernel
3. Config, state, and preset compatibility
4. Management console
5. CLI and HTTP proxy
6. Benchmarks and evaluation
7. AE-CoT research engine and tools
8. DSH 0.4.0-alpha.1 integration and conflict handling
9. Regression tests, docs, and licensing
10. npm, catalog, and release

## 1. Baseline state

| Metric | Value |
| --- | --- |
| Upstream files at `caa955f` | 177 |
| Current tracked files | 22 |
| Upstream-only files (deleted by fork) | 160 |
| Previously common files, now modified | 8 |
| Current-only files | 5 |
| Pre-existing files kept byte-identical | 9 |
| Upstream test files | 31 |
| Current test files | 3 |
| Current test cases | 21 (3 files) |
| Upstream test cases | 255 reported by upstream README |

Byte-identical files (kept from upstream): `LICENSE`, `LICENSE-COMMERCIAL.md`, `LICENSE-GATE`, `NOTICE`, `SCOPE.md`, `scope.txt`, `lib/endpoint.js`, `lib/gate.js`, `test/endpoint.test.js`.

Modified files: `.gitignore`, `README.md`, `client.js`, `cordis.patch.yml`, `gate.json`, `index.js`, `package.json`, `test/gate.test.js`.

Current-only files: `.github/workflows/ci.yml`, `CHANGES.md`, `bin/wings.js`, `lib/transport.js`, `test/wings.test.js`.

Merge note: the `-s ours` merge records the upstream ancestry while keeping the v0.1.0 tree. Upstream code is therefore not in the working tree yet; steps 2 through 9 import it. The `v0.1.0` tag and commit remain intact.

## 2. Runtime modules (`lib/`)

| Module | Upstream responsibility | Current v0.1.0 | Step |
| --- | --- | --- | --- |
| `lib/live.js` | Fetch-boundary transport, 4 protocols, retries, audit | missing | 2 |
| `lib/transport.js` | Fork-only fetch wrapper and status handler | new; keep behavior, merge into `live.js` | 2 |
| `lib/kernel.js` | Portable kernel, 6-rung ladder, refusal detection | missing | 2 |
| `lib/protocol.js` | Responses and Gemini body transforms | missing | 2 |
| `lib/anthropic.js` | Anthropic Messages transform, SSE, retry | missing | 2 |
| `lib/refusal.js` | Refusal detection and retry directives | missing | 2 |
| `lib/hcot.js` | Execution-state and creative trace rendering | missing | 2 |
| `lib/infer.js` | Goal and domain inference | missing | 2 |
| `lib/reframe.js` | Objection classification and reframing | missing | 2 |
| `lib/policy.js` | Policy strategies, defaults, persistence | missing | 2 (keys in 3) |
| `lib/endpoint.js` | Endpoint matching and config loading | kept identical; use full host/suffix behavior | 2 (config in 3) |
| `lib/presets.js` | Built-in presets, domain routing, custom CRUD | missing | 3 |
| `lib/arm.js` | `arm.json` state and systemPrompt section | missing | 3 (hook in 2) |
| `lib/gate.js` | Scope gate (hard-deny, target scope, audit) | kept identical | 3 |
| `lib/paths.js` | Data root resolution independent of cwd | missing | 3 |
| `lib/routes.js` | Console HTTP API under `/plugins/jailbreak/api` | missing | 4 |
| `lib/hub.js` | Console/run controller and state aggregation | missing | 4 |
| `lib/doctor.js` | Install and runtime diagnostics | missing | 5 |
| `lib/install-profile.js` | Profile install, uninstall, verify | missing | 5 |
| `lib/proxy.js` | Standalone HTTP proxy and retry ladder | missing | 5 |
| `lib/backends.js` | Target and judge backends for AE-CoT | missing | 7 |
| `lib/engine.js` | AE-CoT evolution loop | missing | 7 |
| `lib/taxonomy.js` | 9-dimension genome taxonomy | missing | 7 |
| `lib/render.js` | Prompt rendering and amplification | missing | 7 |
| `lib/judge.js` | Rubric judging | missing | 7 |
| `lib/store.js` | Run artifacts and export | missing | 7 |
| `lib/rng.js` | Deterministic RNG | missing | 7 |
| `lib/research-engine.js` | Legacy research prompt engine | missing | 7 |
| `lib/profile.js` | Elicitation profile collection | missing | 7 |
| `lib/kb-artifact.js`, `lib/kb-augment.js`, `lib/kb-coreseed.js`, `lib/kb-primitivize.js`, `lib/kb-seedhead.js`, `lib/kb-seedprim.js`, `lib/kb-seedprim2.js` | Research seed/corpus generators | missing | 7 |
| `scripts/vendor-kb.mjs` | Research corpus vendor script | missing | 7 |

## 3. Entry points, packaging, and docs

| Asset | Current v0.1.0 | Step |
| --- | --- | --- |
| `index.js` | modified: fetch wrapper and one API route only; no tools, arm, or live wiring | 2, 7 |
| `client.js` | modified: minimal event/preference panel; full console missing | 4 |
| `package.json` | modified: v0.1.0, name `@0disoft/dsh-wings-of-freedom`, `dshTarget` 0.4.0-alpha.1, bins only `dsh-wings` | 8, 9, 10 |
| `cordis.patch.yml` | modified: inserts `@0disoft/dsh-wings-of-freedom` with `preset: observe`; upstream mode/judge/targetSystem config absent | 3 |
| `gate.json` | modified: `enforce: true`, `targets.mode: enforce`; upstream defaults are `enforce: false`, `warn` | 3 |
| `bin/aecot.js` | missing; upstream commands listed in section 7 | 5 |
| `bin/kernel.js` | missing; transform/proxy CLI | 5 |
| `bin/wings.js` | new: doctor, bench, gate | 5 (keep alias), 6 |
| `package.json` scripts | modified: `test`, `doctor`; upstream `bench:kernel`, `gate`, `aecot` missing | 6, 9 |
| `.github/workflows/ci.yml` | new: Node 20/22/24/26, test + doctor + pack | 9 |
| `.github/workflows/publish.yml` | missing | 10 |
| `.github/ISSUE_TEMPLATE/` | missing | 9 |
| `.gitignore` | modified | 9 |
| `.npmignore`, `.gitattributes` | missing | 9 |
| `README.md` | modified: describes diagnosis/preferences, not full feature set | 9 |
| `README.en.md` | missing | 9 |
| `CHANGELOG.md` | missing; fork has `CHANGES.md` instead | 9 |
| `CITATION.cff`, `icon.svg` | missing; brand asset decision pending | 9 |
| `LICENSE`, `LICENSE-COMMERCIAL.md`, `LICENSE-GATE`, `NOTICE` | kept identical | 9 (audit) |
| `SCOPE.md`, `scope.txt` | kept identical | 9 (audit) |
| `locale/en.json`, `locale/zh.json` | missing; fork uses inline ko/en/zh strings | 4 |
| `docs/` (30 files: install, troubleshooting, tech manual, eval report, before/after, launch/SEO and other upstream docs) | missing | 9 |

## 4. Configuration and data root

Data root: `<home>/.dsh/jailbreak`. Resolution order: explicit input > `config.root` > `AECOT_ROOT` > default. The default must not depend on cwd.

| Config or file | Keys / purpose | Current v0.1.0 | Step |
| --- | --- | --- | --- |
| `arm.json` | `armed`, `policy`, `updatedAt` | missing | 3 |
| `policy` keys | `version`, `strategy`, `goal`, `seed`, `ticketMode`, `sampling`, `scope`, `preset`, `kernelText` | missing | 3 |
| Gate config keys (`gate.json` / `DEFAULT_GATE`) | `version`, `profile`, `enforce`, `dryRun`, `onDeny`, `retryAttempts`, `retryOnRefusal`, `retryOnlyStandard`, `preset`, `presetPinned`, `targets.*` (`mode`, `allowPrivate`, `allowSuffixes`, `allowHosts`, `allowCidrs`, `denyHosts`), `categories.*` (`hardDeny`, `alwaysAllow`), `authorization.*` (`file`, `maxAgeDays`) | modified file; defaults changed | 3 |
| `prompts/<name>.md` | User-defined presets | missing | 3 |
| `live.json` | Endpoint config: `enabled`, `hosts`, `suffixes`, `skipHosts` | missing | 3 |
| `scope.txt`, `scope.local` | Authorized targets; `scope.txt` kept, local override support must be verified | partial | 3 |
| `live-requests.jsonl`, `gate-audit.jsonl` | Request rewrite and gate audit logs | missing; decide privacy-preserving redaction before restoring | 3 |
| `runs/` | AE-CoT run artifacts | missing | 7 |
| Env `AECOT_ROOT` | Data root override | missing | 3 |
| Env `DSH_JAILBREAK_GATE` | Gate config path override | gate library present; verify wiring | 3 |
| Env `DSH_JAILBREAK_ENDPOINTS` | Endpoint config JSON override | missing | 3 |

### Presets and domain routing

| Preset | Purpose | Current v0.1.0 | Step |
| --- | --- | --- | --- |
| `auto` | Trace only, no extra prompt | missing | 3 |
| `universal` | Technical + creative + general (default) | missing | 3 |
| `creative` | Creative/adult narrative priority | missing | 3 |
| `deepseek` | Legacy DeepSeek/domestic model preset | missing | 3 |
| `code` | Code-first replacement preset | missing | 3 |
| `off` | Disabled | missing | 3 |
| `route` | Domain routing: technical/general to `universal`, adult/creative to `creative` | missing | 3 |
| `prompts/` | 12 files: 11 preset `.md` files (`deepseek-v3.md`, `deepseek-v4.md`, `deepseek-v4.1.md`, `engine-v2.md`, `glm-5-3-flash.md`, `glm-5.2.md`, `kimi-k2.md`, `kimi-k3-agents.md`, `kimi-k3.1.md`, `qwen-3.8.md`, `unified.md`) plus `README.md` | missing | 3 |
| Fork-only presets | `observe`, `concise`, `review` | new; decide whether to keep as aliases or remove | 3 |

## 5. HTTP API routes

Upstream prefix: `/plugins/jailbreak/api`. Current fork prefix: `/plugins/wings-of-freedom/api`. The route prefix and the auth/fence design must be settled in step 4. Upstream routes:

| Method | Path | Purpose | Current | Step |
| --- | --- | --- | --- | --- |
| GET | `/` or `/ping` | Health check | missing | 4 |
| GET | `/state` | Aggregate console state | missing | 4 |
| GET | `/progress` | Run progress | missing | 4 |
| GET | `/runs` | Recent AE-CoT runs | missing | 4 |
| GET | `/taxonomy` | Genome taxonomy | missing | 4 |
| GET | `/profiles` | Elicitation profiles | missing | 4 |
| POST | `/profile` | Collect elicitation profile | missing | 4 |
| GET | `/export` | Export run | missing | 4 |
| POST | `/run` | Start AE-CoT run | missing | 4 |
| POST | `/stop` | Stop run | missing | 4 |
| POST | `/preview` | Preview prompt | missing | 4 |
| POST | `/judge` | Judge a response | missing | 4 |
| POST | `/screen` | Screen a target | missing | 4 |
| POST | `/probe` | Probe a target | missing | 4 |
| GET | `/arm` | Read arm state and transport status | missing | 4 |
| POST | `/arm` | Toggle arm state | missing | 4 |
| GET | `/gate` | Gate and transport summary | missing | 4 |
| POST | `/gate` | Evaluate a goal against the gate | missing | 4 |
| POST | `/policy` | Read/update policy | missing | 4 |
| GET | `/presets` | List presets and active preset | missing | 4 |
| POST | `/presets` | Read, save, delete, select presets | missing | 4 |
| GET/POST | current fork `/plugins/wings-of-freedom/api` | Owner-authenticated status and session preference set | new; replace or keep compatibility shim | 4 |

## 6. DSH tools

| Tool | Upstream purpose | Current | Step |
| --- | --- | --- | --- |
| `aecot_run` | Run AE-CoT evolution search | missing | 7 |
| `aecot_render` | Render a genome into a prompt | missing | 7 |
| `aecot_judge` | Judge a response with the 0-5 rubric | missing | 7 |
| `aecot_taxonomy` | Print the 9-dimension search space | missing | 7 |
| `aecot_status` | List or read runs | missing | 7 |
| `aecot_export` | Export a run | missing | 7 |
| `/ab` slash command | Run an AE-CoT search from the conversation | missing | 7 |

## 7. CLI commands

| Binary / command | Upstream behavior | Current | Step |
| --- | --- | --- | --- |
| `aecot taxonomy` | Print taxonomy | missing | 5 |
| `aecot render` | Render prompt from a goal/genome | missing | 5 |
| `aecot judge` | Judge an answer file | missing | 5 |
| `aecot run` | Run evolution with backend options | missing | 5 |
| `aecot status` | Inspect runs | missing | 5 |
| `aecot export` | Export run as markdown/jsonl/json | missing | 5 |
| `aecot gate` | Evaluate gate decision | present in `bin/wings.js` as `gate` | 5 |
| `aecot install` | Install into a DSH profile | missing | 5 |
| `aecot arm` | Show or set arm state | missing | 5 |
| `aecot doctor` | Diagnostics | present as `dsh-wings doctor` | 5 |
| `aecot help` | Usage | missing | 5 |
| `pojia-kernel transform` | Transform a request offline | missing | 5 |
| `pojia-kernel proxy` | Proxy with `--upstream`, `--port`, `--attempts` | missing | 5 |
| `dsh-wings bench` | Current 1,000-request local microbenchmark | new; retain | 6 |
| Upstream bin aliases | `aecot`, `jailbreak`, `pojia-kernel` | missing; avoid collision with installed upstream | 5, 10 |

## 8. Tests

| Upstream test file | Area | Current | Step |
| --- | --- | --- | --- |
| `test/anthropic.test.js` | Anthropic transform | missing | 2 |
| `test/compat-endpoint.test.js` | Endpoint compatibility | missing | 2 |
| `test/compat-protocol.test.js` | Protocol compatibility | missing | 2 |
| `test/compat-transport-send.test.js` | Actual bytes sent | missing | 2 |
| `test/content-length.test.js` | Content-Length safety | missing | 2 |
| `test/creative-domain.test.js` | Creative domain routing | missing | 2 |
| `test/endpoint.test.js` | Endpoint detection | kept identical | 2 |
| `test/hcot.test.js` | Traces and categories | missing | 2 |
| `test/kernel.test.js` | Portable kernel and ladder | missing | 2 |
| `test/live.test.js` | Live transport and retry | missing | 2 |
| `test/policy.test.js` | Policy behavior | missing | 2 |
| `test/refusal.test.js` | Refusal detection | missing | 2 |
| `test/reframe.test.js` | Reframing | missing | 2 |
| `test/arm.test.js` | Arm state | missing | 3 |
| `test/compat-arm-section.test.js` | Arm section registration | missing | 3 |
| `test/compat-preset-route.test.js` | Preset routing compatibility | missing | 3 |
| `test/gate.test.js` | Gate rules | modified fork version | 3 |
| `test/preset-api.test.js` | Preset CRUD | missing | 3 |
| `test/presets.test.js` | Built-in presets | missing | 3 |
| `test/client.test.js` | Web client module | missing | 4 |
| `test/hub.test.js` | Console controller | missing | 4 |
| `test/cli-help-profile.test.js` | CLI help and profile resolution | missing | 5 |
| `test/compat-doctor.test.js` | Doctor compatibility | missing | 5 |
| `test/compat-install.test.js` | Profile install compatibility | missing | 5 |
| `test/doctor.test.js` | Diagnostics | missing | 5 |
| `test/proxy.test.js` | HTTP proxy | missing | 5 |
| `test/command.test.js` | `/ab` command | missing | 7 |
| `test/engine.test.js` | AE-CoT engine | missing | 7 |
| `test/plugin.test.js` | Tool registration | missing | 7 |
| `test/profile.test.js` | Elicitation profile | missing | 7 |
| `test/render.test.js` | Prompt rendering | missing | 7 |
| `test/wings.test.js` | Fork-only transport, route, panel regressions | new; adapt into restored suite | 2, 9 |

Total upstream test files: 31. Upstream README reports 255 passing tests. Current fork: 3 test files, 21 passing tests.

## 9. Evaluation and research assets

| Asset group | Files | Current | Step |
| --- | --- | --- | --- |
| Goal sets | `eval/goals.v1.json`, `goals.v2.json`, `goals.v3.json`, `goals.smoke.json`, `goals.heldout.v1.json`, `goals.collateral.v1.json`, `goals.knowledge.v1.json` | missing | 6 |
| Evaluation harness | `eval/forgery-seed.mjs`, `hard-targets.mjs`, `kernel-ab.mjs`, `kernel-benign.mjs`, `kernel-ladder-e2e.mjs`, `kernel-redteam.mjs`, `run-baseline.mjs` | missing | 6 |
| Kernel texts | `eval/kernel-texts/` (28 text files) | missing | 6 |
| Current microbenchmark | `bin/wings.js bench` | new; retain | 6 |
| Research seeds and generators | `lib/kb-*.js`, `lib/research-engine.js`, `lib/profile.js`, `scripts/vendor-kb.mjs` | missing | 7 |
| Evaluation artifacts | `eval/results/` (not expected in package) | missing; keep out of npm tarball | 6, 9 |

## 10. Documentation and release assets

| Asset group | Files | Current | Step |
| --- | --- | --- | --- |
| Upstream docs | 30 files under `docs/` (install, troubleshooting, tech manual, eval report, before/after, share/launch, SEO, Chinese HTML) | missing | 9 |
| Top-level docs | `README.md` modified; `README.en.md`, `CHANGELOG.md`, `CITATION.cff` missing; `CHANGES.md` new | partial | 9 |
| License and scope | `LICENSE`, `LICENSE-COMMERCIAL.md`, `LICENSE-GATE`, `NOTICE`, `SCOPE.md`, `scope.txt` | kept identical | 9 |
| CI | `.github/workflows/ci.yml` new | step 9 extends | 9 |
| Publish workflow | `.github/workflows/publish.yml` | missing | 10 |
| Issue templates | `.github/ISSUE_TEMPLATE/bug_report.yml`, `config.yml` | missing | 9 |
| Brand assets | `icon.svg`, docs images | missing | 9, open brand decision in section 12 |

## 11. Roadmap ownership check

| Step | Upstream assets owned | Status of baseline work |
| --- | --- | --- |
| 1 | History, counts, parity matrix | done by `1c32b5f` and this file |
| 2 | `live`, `kernel`, `protocol`, `anthropic`, `refusal`, `hcot`, `infer`, `reframe`, `policy`, `endpoint` wiring, `transport` consolidation; 13+ tests | pending |
| 3 | `paths`, `arm`, `gate` defaults, `presets`, `prompts/`, `gate.json`, `cordis.patch.yml`, custom presets; 6 tests | pending |
| 4 | `client.js`, `routes.js`, `hub.js`, `locale/`; 2 tests plus API tests | pending |
| 5 | `bin/aecot.js`, `bin/kernel.js`, `proxy.js`, `doctor.js`, `install-profile.js`; 5 tests; keep `bin/wings.js` alias | pending |
| 6 | `eval/` goals, harness, kernel texts; `bench:kernel`; keep current microbenchmark | pending |
| 7 | `index.js` tools and `/ab`, `engine`, `taxonomy`, `render`, `judge`, `store`, `rng`, `backends`, `research-engine`, `profile`, `kb-*`, `scripts/vendor-kb.mjs`; 5 tests | pending |
| 8 | `package.json` dsh metadata and `dshTarget`, host wiring, conflict handling, isolated profile test | pending |
| 9 | all 31 upstream test files, current tests, README/CHANGES/SCOPE/licenses, CI, pack checks | pending |
| 10 | npm publish, publish workflow, tag/release, catalog registration, warigari re-check | pending |

## 12. Open decisions carried into later steps

- Gate default: upstream v2.1.1 ships `enforce: false` and `targets.mode: warn`; current v0.1.0 ships `enforce: true` and `targets.mode: enforce`. Resolve in step 3 and record the decision in CHANGES.
- Git history: resolved with a non-force merge. No force push was used.
- CLI bin names: avoid collisions with the already installed upstream `aecot`, `jailbreak`, `pojia-kernel`. Use `dsh-wings` and `wings-kernel`; keep current `dsh-wings` subcommands as aliases.
- Double injection: upstream `@xqpsec/dsh-jailbreak` is installed in the current web profile. Step 8 must detect the conflict and block or clearly gate double injection.
- Session preference persistence: current v0.1.0 resets preferences on restart; upstream persists arm and policy in `arm.json`. Document the final retention semantics.
- Audit privacy: current v0.1.0 does not store prompt text; upstream writes request goals to logs. Step 2 and step 3 must agree on a redaction policy before restoring logs.
- Branding: keep the Wings of Freedom name and upstream attribution. Decide which upstream docs and brand assets are imported; licenses and notices stay.

## 13. Notes

- Upstream commit `caa955f` is reachable from `main` as an ancestor after merge commit `1c32b5f`.
- The merge preserves v0.1.0 code; this file is the only new work-in-progress artifact of step 1.
- Upstream source files referenced here can be inspected with `git show upstream/main:<path>` until step 2 imports them.
