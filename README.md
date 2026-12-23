# DSH Wings of Freedom

Independent DeepSeek Harness plugin **based on [dsh-jailbreak](https://github.com/xqpsec/dsh-jailbreak)**.
Maintained by 0disoft. No upstream endorsement. [Changes and provenance](CHANGES.md).

Inspect model requests without saving prompts. See the latest HTTP status, session
alias, streaming flag and reported token usage. Choose a response preference per
session. The default **Observe** leaves prompt content alone.

한국어 · 설정 또는 사이드바에서 Wings of Freedom을 열고 새로고침하세요.
세션별 설정은 다음 요청부터 적용되며 재시작 시 초기화됩니다.

中文 · 从设置或侧边栏打开 Wings of Freedom 并刷新。会话偏好从下一次请求开始生效，重启后重置。

## Try it locally

Use Node 20 or later. No third-party runtime dependencies or API credentials are needed.

```sh
npm test
npm run doctor
node bin/wings.js bench
echo 'Review this documentation' | node bin/wings.js gate
```

The benchmark sends 1,000 synthetic requests to an in-process mock. It measures
local overhead only. To evaluate the plugin in a separate Harness web profile
with the owner-authenticated web API, use the GitHub package source
`github:0disoft/dsh-wings-of-freedom`. The bundle targets Harness 0.4.0-alpha.1.
Do not stack multiple request rewriting plugins. Check the panel for a changed
fetch wrapper. The warning detects wrappers installed after Wings only.

## How it works

- By default only HTTPS POSTs to api.commandcode.ai and api.deepseek.com on
  recognized model routes are inspected. The Command Code badge identifies
  /provider/v1/chat/completions. No endpoint, key or billing switch is configured.
- The transport normalizes the Request once, forwards once and returns the original
  Response. It does not retry failed requests. A bounded copy is used for parsing.
  Non-JSON, oversized or unrecognized bodies pass through. An earlier plugin
  that already consumed the body cannot be repaired here.
- Observe, Concise and Review are available in Korean, English and Chinese.
  Optional preferences add a stable instruction for supported Chat Completions,
  Responses, Anthropic Messages and Gemini bodies only after the gate allows it.
  The original tools, reasoning and cache key are retained. A changed prefix
  may cause a cache miss. Scope checks are heuristic and govern additions only.
- Session aliases use a process-local keyed hash of the Harness session header
  or prompt_cache_key. No identifier means no session override. The panel
  retains up to 100 events and 100 overrides in memory. Refresh after a turn.
  Only explicit provider refusal fields are flagged. HTTP status is separate
  from model success. A missing usage report is shown as a dash.
- Set bundle config `rates` with numeric `input`, `cached` and `output` prices
  per million tokens in USD for a **single rate schedule**. Leave unset for
  mixed pricing. Estimates exclude subscriptions and discounts. Streaming
  measurements stop at 4 MiB or 120 seconds. Token details vary by provider.
- This edition includes endpoint recognition, scope checks, diagnostics, session
  preferences, an offline benchmark and usage reporting. It omits the original
  attack search, refusal-driven prompt retries, research corpus, standalone
  relay and historical console. No upstream effectiveness numbers transfer.

## License and corresponding source

[AGPL-3.0-only](LICENSE) with [MIT](LICENSE-GATE) for lib/gate.js, gate.json
and scope.txt. See [NOTICE](NOTICE) and the original [scope statement](SCOPE.md).
This software comes without warranty. [Download the source for this edition](https://github.com/0disoft/dsh-wings-of-freedom/tree/v0.1.0).
Network operators distributing modifications must offer users the corresponding
source for the running version and update the source link in the panel.
