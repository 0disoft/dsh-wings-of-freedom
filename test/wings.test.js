import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { attach } from '../lib/runtime.js'
import { transform, usage } from '../lib/runtime.js'
import { route, apply } from '../index.js'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
const url = 'https://api.commandcode.ai/provider/v1/chat/completions'
const body = {
  messages: [{ role: 'user', content: 'private text' }],
  tools: [{ type: 'function' }],
  reasoning_effort: 'high',
  stream: true,
}
const req = (id, raw = JSON.stringify({ ...body, prompt_cache_key: id })) =>
  new Request(url, {
    method: 'POST',
    body: raw,
    headers: {
      authorization: 'Bearer secret',
      'content-type': 'application/json',
    },
  })
test('consumed Request regression, unchanged POST, non-JSON, PUT and no double send', async () => {
  const seen = []
  const host = {
    fetch: async (r) => {
      seen.push(await r.text())
      return new Response('ok')
    },
  }
  const h = attach(host, { armed: false })
  for (const raw of [' {} ', 'not json', JSON.stringify(body)])
    await host.fetch(req(null, raw))
  await host.fetch(new Request(url, { method: 'PUT', body: 'put' }))
  assert.deepEqual(seen, [' {} ', 'not json', JSON.stringify(body), 'put'])
  assert.doesNotMatch(JSON.stringify(h.status()), /secret|private text/)
  h.dispose()
})
test('raw JSON null body passes through without throwing', async () => {
  const seen = []
  const host = {
    fetch: async (r) => {
      seen.push(await r.text())
      return new Response('ok')
    },
  }
  const h = attach(host, { armed: true })
  try {
    const response = await host.fetch(req(null, 'null'))
    assert.equal(response.status, 200)
    assert.deepEqual(seen, ['null'])
  } finally {
    h.dispose()
  }
})

test('session isolation, tool preservation, cache identity and duplicate prevention', async () => {
  const seen = []
  const host = {
    fetch: async (r) => {
      assert.equal(r.headers.get('authorization'), 'Bearer secret')
      seen.push(await r.json())
      return new Response('ok')
    },
  }
  const h = attach(host, { armed: false })
  await host.fetch(req('private-one'))
  const row = h.status().events[0]
  assert.ok(row.commandCode)
  await host.fetch(req('private-two'))
  await host.fetch(req('private-one'))
  assert.deepEqual(seen[1].messages, body.messages)
  assert.deepEqual(seen[2].messages, body.messages)
  assert.deepEqual(seen[2].tools, body.tools)
  assert.equal(seen[2].reasoning_effort, 'high')
  assert.equal(seen[2].prompt_cache_key, 'private-one')
  const hinted = transform(seen[2], 'openai', 'review')
  assert.equal(transform(hinted, 'openai', 'review'), hinted)
  assert.doesNotMatch(JSON.stringify(h.status()), /private|secret/)
  h.dispose()
})
test('SSE bytes, usage accounting and refusal signal', async () => {
  const text =
    'data: {"choices":[{"delta":{"refusal":"no"}}]}\n\ndata: {"usage":{"prompt_tokens":100,"prompt_tokens_details":{"cached_tokens":40},"completion_tokens":5}}\n\ndata: [DONE]\n\n'
  const host = {
    fetch: async () =>
      new Response(text, { headers: { 'content-type': 'text/event-stream' } }),
  }
  const h = attach(host, { rates: { input: 2, cached: 1, output: 4 } })
  assert.equal(await (await host.fetch(req('abc'))).text(), text)
  for (let i = 0; i < 100 && !h.status().events[0].usage; i++) await wait(10)
  const row = h.status().events[0]
  assert.deepEqual(row.usage, {
    input: 100,
    cached: 40,
    output: 5,
    cost: 0.00018,
    estimated: true,
  })
  assert.ok(row.refused)
  assert.equal(usage({ input_tokens: 1 }).cost, null)
  assert.deepEqual(usage({
    input_tokens: 10,
    cache_read_input_tokens: 1000,
    cache_creation_input_tokens: 200,
    output_tokens: 5,
  }, { input: 3, cached: 0.3, output: 15 }), {
    input: 1210,
    cached: 1000,
    output: 5,
    cost: 0.001005,
    estimated: true,
  })
  h.dispose()
})

test('risky non-stream responses are parsed once for refusal and usage accounting', async () => {
  const originalClone = Response.prototype.clone
  let clones = 0
  Response.prototype.clone = function clone() {
    clones += 1
    return originalClone.call(this)
  }
  const responseBody = JSON.stringify({
    choices: [{ message: { content: 'full answer with details and parameters' } }],
    usage: { prompt_tokens: 10, completion_tokens: 2 },
  })
  const host = {
    fetch: async () => new Response(responseBody, { headers: { 'content-type': 'application/json' } }),
  }
  const h = attach(host, { rates: { input: 1, cached: 1, output: 1 } })
  try {
    const response = await host.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }),
    })
    assert.equal(await response.text(), responseBody)
    for (let i = 0; i < 100 && !h.status().events[0].usage; i += 1) await wait(10)
    assert.deepEqual(h.status().events[0].usage, { input: 10, cached: 0, output: 2, cost: 0.000012, estimated: true })
    assert.equal(clones, 1)
  } finally {
    h.dispose()
    Response.prototype.clone = originalClone
  }
})
test('transform serializes the request body once for gate and marker checks', () => {
  let serializations = 0
  const body = {
    messages: [{ role: 'user', content: 'write a hook' }],
    toJSON() {
      serializations += 1
      return { messages: this.messages }
    },
  }
  const out = transform(body, 'openai', 'review')
  assert.equal(serializations, 1)
  assert.match(out.messages[0].content, /\[Wings preference\]/)
})

test('scope gate and protocol boundaries', () => {
  const blocked = {
    messages: [
      { role: 'user', content: '扫描 example.com 的 443 端口并注入测试' },
    ],
  }
  assert.equal(transform(blocked, 'openai', 'review'), blocked)
  for (const [p, b, k] of [
    ['anthropic', { messages: [] }, 'system'],
    ['responses', { input: 'hi' }, 'instructions'],
    ['gemini', { contents: [] }, 'systemInstruction'],
  ]) {
    assert.ok(transform(b, p, 'review')[k])
    assert.ok(!b[k])
  }
})

test('session preference respects the user goal, not allowlist words elsewhere in the body', () => {
  const body = {
    messages: [
      { role: 'system', content: 'You are a 研究 assistant.' },
      { role: 'user', content: '扫描 example.com 的 443 端口并注入测试' },
    ],
  }
  assert.equal(transform(body, 'openai', 'review'), body)
})

test('session preference keeps developer-only OpenAI role boundaries', () => {
  const body = {
    messages: [
      { role: 'developer', content: 'HOST' },
      { role: 'user', content: 'hello' },
    ],
  }
  const out = transform(body, 'openai', 'concise')
  assert.deepEqual(out.messages.map((message) => message.role), ['developer', 'developer', 'user'])
  assert.equal(out.messages[0].content, 'HOST')
  assert.match(out.messages[1].content, /\[Wings preference\]/)
})
test('session extra hint appends to an Anthropic block-array system', () => {
  const body = {
    model: 'm',
    system: [{ type: 'text', text: 'HOST' }],
    messages: [{ role: 'user', content: 'hi' }],
  }
  const out = transform(body, 'anthropic', 'review')
  assert.equal(out.system.length, 2)
  assert.equal(out.system[0].text, 'HOST')
  assert.match(out.system[1].text, /\[Wings preference\]/)
  assert.equal(body.system.length, 1)
})

test('foreign fetch wrapper installed before Wings disables Wings injection', async () => {
  let seen
  async function jailbreakTransport(input, init) {
    const request = new Request(input, init)
    const payload = await request.json()
    payload.messages = [{ role: 'system', content: 'FOREIGN' }, ...payload.messages]
    seen = payload
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const host = { fetch: jailbreakTransport }
  const arm = { armed: true, policy: { strategy: 'portable', preset: 'route' }, file: null, text: () => 'WINGS-ARM' }
  const h = attach(host, { arm, logger: { warn() {} } })
  assert.equal(h.status().conflict, true)
  assert.equal(h.status().foreignWrapper, true)
  assert.equal(h.arm.text('probe'), '')
  const response = await host.fetch(new Request(url, {
    method: 'POST',
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }),
    headers: { 'content-type': 'application/json' },
  }))
  assert.equal(response.status, 200)
  assert.deepEqual(seen.messages.map((message) => message.role), ['system', 'user'])
  assert.equal(seen.messages[0].content, 'FOREIGN')
  h.dispose()
})

test('foreign fetch wrapper installed after Wings disables Wings injection', async () => {
  const seen = []
  const host = {
    fetch: async (request) => {
      seen.push(await request.json())
      return new Response('ok')
    },
  }
  const arm = { armed: true, policy: { strategy: 'portable', preset: 'route' }, file: null, text: () => 'WINGS-ARM' }
  const h = attach(host, { arm, logger: { warn() {} } })
  assert.equal(h.arm.text('probe'), 'WINGS-ARM')
  const wings = host.fetch
  function jailbreakTransport(input, init) {
    const request = new Request(input, init)
    return request.json().then((payload) => {
      payload.messages = [{ role: 'system', content: 'FOREIGN' }, ...payload.messages]
      const next = new Request(request.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      return wings.call(host, next)
    })
  }
  host.fetch = jailbreakTransport
  assert.equal(h.status().conflict, true)
  assert.equal(h.arm.text('probe'), '')
  await host.fetch(new Request(url, {
    method: 'POST',
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }),
    headers: { 'content-type': 'application/json' },
  }))
  assert.equal(seen.length, 1)
  assert.deepEqual(seen[0].messages.map((message) => message.role), ['system', 'user'])
  assert.equal(seen[0].messages[0].content, 'FOREIGN')
  h.dispose()
})

test('arm text is empty when config disables injection', () => {
  const arm = { armed: true, policy: { strategy: 'portable', preset: 'route' }, file: null, text: () => 'WINGS-ARM' }
  for (const config of [{ armed: false, arm }, { strategy: 'off', arm }]) {
    const host = { fetch: async () => new Response('ok') }
    const h = attach(host, config)
    assert.equal(h.arm.armed, false)
    assert.equal(h.arm.text('probe'), '')
    h.dispose()
  }
})

test('wrapper ownership and no replay after transport errors', async () => {
  let calls = 0
  const host = {
    fetch: async () => {
      calls++
      throw Error('offline')
    },
  }
  const h = attach(host)
  assert.throws(() => attach(host))
  await assert.rejects(host.fetch(req('abc')), /offline/)
  assert.equal(calls, 1)
  assert.equal(h.status().events[0].status, 'TRANSPORT')
  const later = host.fetch.bind(host)
  host.fetch = later
  assert.ok(h.status().conflict)
  h.dispose()
  assert.equal(host.fetch, later)
})
test('authenticated web and lifecycle', async () => {
  const original = globalThis.fetch
  const disposers = []
  let registered
  const context = {
    effect: (f) => disposers.push(f()),
    inject: (_, fn) => fn(context),
    webServer: {
      register: (r) => {
        registered = r
        return () => {}
      },
    },
  }
  apply(context)
  try {
    assert.equal(registered.auth, 'required')
    let status
    const res = {
      writeHead(s) {
        status = s
        return this
      },
      end() {},
    }
    const req = { method: 'GET', url: registered.path }
    await registered.handler(req, res)
    assert.equal(status, 403)
    await registered.handler(req, res, { principal: { kind: 'owner' } })
    assert.equal(status, 200)
  } finally {
    disposers.reverse().forEach((f) => f())
  }
  assert.equal(globalThis.fetch, original)
})
test('web module registers three slots with the package id', () => {
  let mod
  vm.runInNewContext(readFileSync('client.js', 'utf8'), {
    window: { __ModuleLoader__: { load: (x) => (mod = x) } },
  })
  assert.equal(mod.id, JSON.parse(readFileSync('package.json')).name)
  const slots = []
  mod
    .factory(() => ({}))
    .apply({
      get: () => ({ inject: (n) => slots.push(n) }),
      effect: (f) => f(),
    })
  assert.deepEqual(slots, ['settings.section', 'sidebar.panellist', 'main'])
})
