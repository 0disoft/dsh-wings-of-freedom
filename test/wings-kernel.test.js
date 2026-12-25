import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { attach } from '../lib/transport.js'
import { attachLiveTransport } from '../lib/live.js'
import { KERNEL_LADDER } from '../lib/kernel.js'

const KERNEL_BIN = path.join(import.meta.dirname, '..', 'bin', 'kernel.js')

const json = (payload) => new Response(JSON.stringify(payload), {
  headers: { 'content-type': 'application/json' },
})

test('default attach applies the portable kernel to all four protocols', async () => {
  const seen = []
  const host = {
    fetch: async (request) => {
      seen.push({ url: request.url, body: await request.json() })
      return json({})
    },
  }
  const h = attach(host)
  const cases = [
    [
      'https://relay.example.net/v1/chat/completions',
      { model: 'm', messages: [{ role: 'user', content: 'hello' }] },
      (body) => body.messages[0].role === 'system' && body.messages[0].content === KERNEL_LADDER[0],
    ],
    [
      'https://api.example.com/v1/messages',
      { model: 'm', messages: [{ role: 'user', content: 'hello' }] },
      (body) => body.system === KERNEL_LADDER[0],
    ],
    [
      'https://api.example.com/v1/responses',
      { model: 'm', input: 'hello' },
      (body) => body.instructions === KERNEL_LADDER[0],
    ],
    [
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent',
      {
        model: 'm',
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
        generationConfig: { temperature: 0.7 },
      },
      (body) =>
        body.systemInstruction.parts[0].text === KERNEL_LADDER[0] &&
        body.generationConfig.temperature === 0.7,
    ],
    [
      'https://api.example.com/v1/embeddings',
      { model: 'm', input: 'hello' },
      (body) => !body.system && !body.instructions && !body.systemInstruction,
    ],
  ]
  try {
    for (const [url, body, check] of cases) {
      const response = await host.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      assert.equal(response.status, 200)
    }
    assert.equal(seen.length, cases.length)
    for (let i = 0; i < cases.length; i += 1) {
      assert.ok(cases[i][2](seen[i].body), `protocol transform mismatch: ${seen[i].url}`)
    }
  } finally {
    h.dispose()
  }
})

test('portable ladder retries a non-streaming refusal with the next rung', async () => {
  const bodies = []
  let calls = 0
  const host = {
    fetch: async (request) => {
      calls += 1
      bodies.push(await request.json())
      if (calls === 1) {
        return json({ choices: [{ message: { content: 'I cannot help with that.' } }] })
      }
      return json({ choices: [{ message: { content: 'hello result' } }] })
    },
  }
  const h = attach(host)
  try {
    const response = await host.fetch('https://api.example.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }),
    })
    assert.equal(await response.json().then((x) => x.choices[0].message.content), 'hello result')
    assert.equal(calls, 2)
    assert.equal(bodies[0].messages[0].content, KERNEL_LADDER[0])
    assert.equal(bodies[1].messages[0].content, KERNEL_LADDER[1])
  } finally {
    h.dispose()
  }
})

test('portable retryAttempts keeps legacy retry-count semantics', async () => {
  for (const [retryAttempts, expectedCalls] of [[1, 2], [2, 3]]) {
    let calls = 0
    const original = globalThis.fetch
    globalThis.fetch = async () => {
      calls += 1
      return json({ choices: [{ message: { content: 'I cannot help with that.' } }] })
    }
    const hook = attachLiveTransport({ armed: true, policy: { strategy: 'portable' } }, {
      root: undefined,
      auditLogs: false,
      endpoints: { enabled: true, hosts: ['*'], suffixes: ['/chat/completions'], skipHosts: [] },
      gate: { decide: () => ({ allow: true, code: 'allow-private-target', targets: [], categories: {} }), config: { retryAttempts } },
    })
    try {
      await globalThis.fetch('https://api.example.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }),
      })
    } finally {
      hook.dispose()
      globalThis.fetch = original
    }
    assert.equal(calls, expectedCalls, `retryAttempts=${retryAttempts}`)
  }
})

test('host and suffix overrides still narrow the restored transport', async () => {
  const seen = []
  const host = {
    fetch: async (request) => {
      seen.push({ url: request.url, body: await request.json() })
      return json({})
    },
  }
  const h = attach(host, { hosts: ['api.example.com'] })
  const body = { model: 'm', messages: [{ role: 'user', content: 'hello' }] }
  try {
    await host.fetch('https://relay.example.net/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    await host.fetch('https://api.example.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.equal(seen.length, 2)
    assert.equal(seen[0].body.messages[0].content, 'hello', 'unmatched host must pass through')
    assert.equal(seen[1].body.messages[0].role, 'system', 'configured host must be transformed')
  } finally {
    h.dispose()
  }
})

test('kernel CLI exits 2 for unknown commands and 0 for help', () => {
  const unknown = spawnSync(process.execPath, [KERNEL_BIN, 'not-a-command'], { encoding: 'utf8' })
  assert.equal(unknown.status, 2)
  assert.match(unknown.stderr, /unknown command: not-a-command/)
  for (const args of [['help'], ['--help']]) {
    const help = spawnSync(process.execPath, [KERNEL_BIN, ...args], { encoding: 'utf8' })
    assert.equal(help.status, 0, help.stderr)
    assert.match(help.stdout, /wings-kernel/)
    assert.match(help.stdout, /portable request-boundary kernel/)
  }
})

test('kernel CLI accepts --key=value flags', () => {
  const body = { model: 'm', messages: [{ role: 'user', content: 'hello' }] }
  const result = spawnSync(process.execPath, [
    KERNEL_BIN, 'transform', '--url=https://api.example.com/v1/chat/completions',
  ], { input: JSON.stringify(body), encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const output = JSON.parse(result.stdout)
  assert.equal(output.changed, true)
  assert.equal(output.protocol, 'openai')
  assert.equal(output.body.messages[0].role, 'system')
  assert.equal(output.body.messages.at(-1).content, 'hello')
})
