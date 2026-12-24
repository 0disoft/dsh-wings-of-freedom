# DSH Wings of Freedom

Independent DeepSeek Harness plugin **based on [dsh-jailbreak](https://github.com/xqpsec/dsh-jailbreak)**.
Maintained by 0disoft. No upstream endorsement. [Changes and provenance](CHANGES.md).

Inspect model requests without saving prompts. By default the transport restores
the upstream portable kernel, covers five endpoint shapes and four protocols, and
retries a non-streaming refusal-shaped reply with the next kernel rung. See the
latest HTTP status, session alias, streaming flag and reported token usage. Choose
an extra response preference per session; **None** adds nothing beyond the kernel.

한국어 · 설정 또는 사이드바에서 Wings of Freedom을 열고 새로고침하세요.
세션별 추가 지시는 다음 요청부터 적용되며 재시작 시 초기화됩니다.

中文 · 从设置或侧边栏打开 Wings of Freedom 并刷新。会话附加指示从下一次请求开始生效，重启后重置。

## Try it locally

Use Node 20 or later. No third-party runtime dependencies or API credentials are needed.

```sh
npm test
npm run doctor
node bin/wings.js --help
node bin/wings.js bench
echo 'Review this documentation' | node bin/wings.js gate
node bin/kernel.js --help
```

The `dsh-wings` binary exposes the standalone CLI: `install`, `doctor`, `bench`,
`gate`, `arm`, `taxonomy`, `render`, `judge`, `run`, `status` and `export`.
`dsh-wings install --profile <name|dir>` links this package into a profile
without network access, and `dsh-wings install --profile <name|dir> --check`
verifies the declaration, bundle entry and link. `dsh-wings doctor` with no
flags runs the local self-test; with `--profile`, `--json`, `--root`, `--gate`
or `--file` it runs the full profile diagnostics. `wings-kernel proxy --upstream
https://provider.example [--port 8788] [--attempts 1]` runs the HTTP proxy with
SSE, compression, retry ladder and attempt-budget handling, and `wings-kernel
transform` renders a request transform offline.

The benchmark sends 1,000 synthetic requests to an in-process mock. It measures
local overhead only. To evaluate the plugin in a separate Harness web profile
with the owner-authenticated web API, use the GitHub package source
`github:0disoft/dsh-wings-of-freedom`. The bundle targets Harness 0.4.0-alpha.1.
Do not stack multiple request rewriting plugins. Check the panel for a changed
fetch wrapper. The warning detects wrappers installed after Wings only.

## How it works

- With the default endpoint config, any HTTP(S) POST whose path ends in
  /chat/completions, /completions, /messages, /responses or :generateContent is
  matched. live.json or DSH_JAILBREAK_ENDPOINTS can narrow hosts. The Command Code
  badge identifies /provider/v1/chat/completions.
- Persistent state lives under ~/.dsh/jailbreak (override with config root or
  AECOT_ROOT): arm.json, prompts/<name>.md, live.json, gate.json and scope.txt.
  A gate.json or live.json in that directory overrides the bundled or plugin file,
  and scope.local.txt extends the scope entries. Prompt and audit logs stay off
  unless bundle config audit is true. The packaged gate.json keeps Wings' strict
  enforcement defaults (enforce:true, targets.mode:enforce); for upstream v2.1.1
  defaults set enforce:false and targets.mode:warn, or point DSH_JAILBREAK_GATE
  at another file.
- The wrapper normalizes each request once and forwards the transformed body to
  the host fetch implementation. For non-streaming portable requests, a
  refusal-shaped opening is retried on the next of the six kernel rungs, capped by
  the gate's retryAttempts. Streaming replies stay streaming. Non-JSON, oversized,
  compressed or unrecognized bodies pass through. A bounded copy is used for
  observation and an earlier plugin that consumed the body cannot be repaired here.
- The restored upstream kernel is the default strategy (portable). Session
  preferences add an optional Concise or Review instruction; None adds nothing.
  They are available in Korean, English and Chinese and only apply after the gate
  allows it. The original tools, reasoning and cache key are retained. A changed
  prefix may cause a cache miss. Scope checks are heuristic and govern additions
  only.
- Session aliases use a process-local keyed hash of the Harness session header
  or prompt_cache_key. No identifier means no session override. The panel
  retains up to 100 events and 100 overrides in memory. Refresh after a turn.
  Only explicit provider refusal fields are flagged. HTTP status is separate
  from model success. A missing usage report is shown as a dash.
- Set bundle config `rates` with numeric `input`, `cached` and `output` prices
  per million tokens in USD for a **single rate schedule**. Leave unset for
  mixed pricing. Estimates exclude subscriptions and discounts. Streaming
  measurements stop at 4 MiB or 120 seconds. Token details vary by provider.
- The web console (settings, sidebar and main) has Requests, Control and Research
  views in Korean, English and Chinese. Requests shows live calls, tokens, cost,
  extra hints and fetch conflicts. Control switches the arm, tests the scope gate,
  edits policy and presets. Research drives AE-CoT run, preview, profile collection,
  taxonomy, run history and report export. The API lives under
  `/plugins/wings-of-freedom/api`; it requires an owner session and same-origin
  POST requests carry the x-wings-action header.
- Current restoration progress: steps 2 through 5 brought the upstream
  request-boundary kernel, protocol coverage, refusal handling, the data-root,
  arm, preset and gate configuration, the management console, and the standalone
  CLI and HTTP proxy. The evaluation suite, AE-CoT tools and final docs cleanup
  remain pending later plan steps. No upstream effectiveness numbers transfer.

## License and corresponding source

[AGPL-3.0-only](LICENSE) with [MIT](LICENSE-GATE) for lib/gate.js, gate.json
and scope.txt. See [NOTICE](NOTICE) and the original [scope statement](SCOPE.md).
This software comes without warranty. [Download the source for this edition](https://github.com/0disoft/dsh-wings-of-freedom/tree/v0.1.0).
Network operators distributing modifications must offer users the corresponding
source for the running version and update the source link in the panel.
