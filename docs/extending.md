# Extending Wings of Freedom

This page separates the small public extension surface from internal helpers.
Only the exports listed here are covered by the version policy below.

## Public surface

| Module | Public exports | API version |
| --- | --- | --- |
| `lib/adapters.js` | `PROTOCOL_ADAPTER_API_VERSION`, `registerProtocolAdapter`, `getProtocolAdapter`, `transformForProtocol`, `protocolAdapterNames` | `1` |
| `lib/endpoint.js` | `registerProtocolRule`, `protocolRuleEntries`, `detectProtocol`, `matchEndpoint`, `normalizeEndpoints` | follows package version |
| `lib/backends.js` | `BACKEND_API_VERSION`, `registerBackend`, `backendNames`, `createBackend`, `createJudgeBackend`, `redactConfig`, `withTimeout` | `1` |
| `lib/answer.js` | `answerTextOf` | follows package version |
| `lib/conformance.js` | `checkProtocolAdapter`, `checkBackend` | contract kit v1 |
| `examples/custom-extension.mjs` | `registerEchoProtocol`, `registerEchoBackend` | example |

Everything else under `lib/` is an internal implementation detail of Wing's
request pipeline, research engine, storage, and console. Internal helpers may
change without a separate deprecation window.

## Package subpaths

Use the explicit subpaths for new integrations:

| Subpath | Surface |
| --- | --- |
| `@0disoft/dsh-wings-of-freedom/host` | Host plugin entry (`apply`, `route`) |
| `@0disoft/dsh-wings-of-freedom/client` | DSH browser client module |
| `@0disoft/dsh-wings-of-freedom/extensions` | Protocol adapters, endpoint rules, backends, answer extraction, conformance kit |
| `@0disoft/dsh-wings-of-freedom/proxy` | Standalone kernel proxy (`createKernelProxy`) |
| `@0disoft/dsh-wings-of-freedom/research` | AE-CoT candidate, engine, taxonomy, render, judge, profile, and run helpers |

The existing `@0disoft/dsh-wings-of-freedom/lib/*` wildcard stays available as
a deprecated compatibility alias in 0.x; prefer the explicit subpaths above.
The panel API advertises its versions at `GET /plugins/wings-of-freedom/api/v1/meta`;
the unversioned `/plugins/wings-of-freedom/api/...` prefix remains a deprecated
alias for the same handlers.

## Protocol adapter contract

Register a narrow adapter and a path suffix rule:

```js
import { registerProtocolAdapter, registerProtocolRule } from '@0disoft/dsh-wings-of-freedom/extensions'

const disposeAdapter = registerProtocolAdapter('example', {
  protocol: 'example',
  // body/options -> { body, changed, ... }
  transform(body, options) {
    return { body: { ...body, example: options?.example ?? true }, changed: true }
  },
  // last user goal used by the gate and audit records
  extractGoal: (body) => body?.messages?.at(-1)?.content ?? '',
  // non-streaming response payload -> answer text
  extractAnswer: (payload) => payload?.choices?.[0]?.message?.content ?? '',
})

const disposeRule = registerProtocolRule('/example', 'example')
// disposeRule(); disposeAdapter();
```

The endpoint matcher must also allow the suffix. Set `suffixes` in `live.json`
(or `DSH_JAILBREAK_ENDPOINTS`) to include `/example` when it is not one of the
five built-in suffixes. `transform` receives the parsed request body and the
live-transport options; it must return an object with a `body` field. Goal
extraction is optional for transform-only adapters, but required if callers
should audit a goal from the body. `extractAnswer` is used for non-streaming
response text when present; `lib/answer.js` provides the built-in shape
extractor for adapters that reuse it.

Streaming detection, refusal retries, request rebuilding, and the audit/record
fields remain shared in `lib/live.js`. A custom streaming protocol with a
different SSE event shape still needs its own transport support; adapters are
not a general streaming SDK yet.

## Backend contract

Register a factory for AE-CoT, console, probe, and judge calls:

```js
import { registerBackend } from '@0disoft/dsh-wings-of-freedom/extensions'

const dispose = registerBackend('my-endpoint', async ({ ctx, cfg }) => ({
  id: 'my-endpoint',
  promptOnly: false,
  describe: () => 'my-endpoint',
  async call({ system, prompt, maxTokens, temperature, signal }) {
    return { text: '...', usage: { prompt_tokens: 1, completion_tokens: 1 } }
  },
}))
```

The factory receives the host `ctx` and config and must resolve to an object
with `call()` and `describe()`. `call()` resolves to `{ text: string }` plus
optional `usage`, `finish`, and `reasoning`. Custom ids must not replace the
reserved built-in modes `auto`, `offline`, `harness`, `openai`, or `ollama`.
The engine passes `signal`, `system`, `prompt`, `maxTokens`, and `temperature`;
backends are responsible for enforcing timeouts and cancellation.

## Conformance kit

External packages can test their own fixtures without network access:

```js
import { checkProtocolAdapter, checkBackend } from '@0disoft/dsh-wings-of-freedom/lib/conformance.js'

const adapterResult = checkProtocolAdapter(adapter, [
  { name: 'chat', body: { messages: [{ role: 'user', content: 'hello' }] }, expectGoal: 'hello' },
])
const backendResult = await checkBackend(fixtureBackend, { runCall: true, sample: { prompt: 'ping' } })
```

Both helpers return `{ ok, apiVersion, checks }` where every check has a name,
boolean pass, and detail. Do not run `checkBackend({ runCall: true })` against a
paid live provider. The repository test suite runs the same kit against the
example extension in `test/extensions.test.js`.

## Compatibility policy

- The adapter and backend contract versions are integers exported as
  `PROTOCOL_ADAPTER_API_VERSION` and `BACKEND_API_VERSION`. A breaking change
  advances the integer and is called out in `CHANGES.md`.
- Before 1.0, a breaking public-contract change requires a minor package bump;
  after 1.0 it requires a major bump. Additive fields and new optional methods
  may ship in a patch or minor release.
- Public package subpaths are `@0disoft/dsh-wings-of-freedom/lib/*`, `./client`,
  and the root plugin module. Importing a private file directly is unsupported
  even if the wildcard export makes it technically reachable.
- Migration notes for a breaking adapter/backend change belong next to the
  affected contract in `docs/upgrading.md` and in `CHANGES.md`.
