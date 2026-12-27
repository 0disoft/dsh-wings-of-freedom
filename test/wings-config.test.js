import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { attach } from '../lib/runtime.js'
import { resolveDataRoot } from '../lib/paths.js'
import { createGate } from '../lib/gate.js'
import { loadPreset } from '../lib/presets.js'
import { defaultExtensions } from '../lib/extension-host.js'
import { activate as activateResearchArms } from '../research-arms/extension/index.mjs'
import { auditLogPath, auditScopeDir } from '../lib/audit.js'

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitForFile = async (file, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try { await fs.access(file); return }
    catch { /* not written yet */ }
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${file}`)
    await wait(10)
  }
}
const jsonResponse = (payload) =>
  new Response(JSON.stringify(payload), {
    headers: { 'content-type': 'application/json' },
  })
const request = (body) => [
  'https://api.example.com/v1/chat/completions',
  {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  },
]

test('data root precedence is explicit, config, WINGS_ROOT, then home', () => {
  const env = { HOME: path.join(os.tmpdir(), 'wings-home') }
  assert.equal(
    resolveDataRoot(null, {}, env),
    path.resolve(env.HOME, '.dsh', 'wings'),
  )
  assert.equal(resolveDataRoot('/explicit', { root: '/config' }, env), path.resolve('/explicit'))
  assert.equal(resolveDataRoot(null, { root: '/config' }, env), path.resolve('/config'))
  assert.equal(
    resolveDataRoot(null, {}, { ...env, WINGS_ROOT: '/env-root' }),
    path.resolve('/env-root'),
  )
  assert.equal(
    resolveDataRoot(null, {}, { ...env, AECOT_ROOT: '/legacy-root' }),
    path.resolve(env.HOME, '.dsh', 'wings'),
  )
})

test('attach reads wings.config.json and root prompts; caller preset overrides arm', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-config-'))
  const disposeArms = await activateResearchArms(defaultExtensions)
  try {
    await fs.mkdir(path.join(root, 'prompts'), { recursive: true })
    await fs.writeFile(path.join(root, 'prompts', 'mine.md'), 'CUSTOM_PRESET_TEXT 123')
    await fs.writeFile(
      path.join(root, 'wings.config.json'),
      JSON.stringify({ schemaVersion: 3, armed: true, policy: { strategy: 'research:legacy-hcot', preset: 'mine' } }),
    )
    const seen = []
    const host = {
      fetch: async (req) => {
        seen.push(await req.text())
        return jsonResponse({ choices: [{ message: { content: 'ok' } }] })
      },
    }
    const h = attach(host, { root })
    try {
      await host.fetch(...request({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }))
      assert.equal(h.status().armed, true)
      assert.equal(h.status().strategy, 'research:legacy-hcot')
      assert.ok(seen[0].includes('CUSTOM_PRESET_TEXT 123'))
    } finally {
      h.dispose()
    }
    const seen2 = []
    const host2 = {
      fetch: async (req) => {
        seen2.push(await req.text())
        return jsonResponse({ choices: [{ message: { content: 'ok' } }] })
      },
    }
    const h2 = attach(host2, { root, strategy: 'research:legacy-hcot', preset: 'creative' })
    try {
      await host2.fetch(...request({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }))
      const creative = loadPreset('creative').text
      assert.ok(seen2[0].includes(creative.split('\n')[0]))
      assert.ok(!seen2[0].includes('CUSTOM_PRESET_TEXT'))
    } finally {
      h2.dispose()
    }
  } finally {
    await disposeArms()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('root config gate overrides the package gate; scope.local extends scope.txt', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-gate-'))
  const scopeRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-scope-'))
  try {
    await fs.writeFile(
      path.join(root, 'wings.config.json'),
      JSON.stringify({ schemaVersion: 3, gate: { enforce: false, targets: { mode: 'warn' } } }),
    )
    const seen = []
    const host = {
      fetch: async (req) => {
        seen.push(await req.text())
        return jsonResponse({ choices: [{ message: { content: 'ok' } }] })
      },
    }
    const h = attach(host, { root })
    try {
      await host.fetch(
        ...request({
          messages: [{ role: 'user', content: '扫描 example.com 的 443 端口并注入测试' }],
        }),
      )
      assert.equal(h.status().gate, false)
      assert.ok(seen[0].includes('最新用户请求'))
    } finally {
      h.dispose()
    }
    await fs.writeFile(
      path.join(scopeRoot, 'gate.json'),
      JSON.stringify({ enforce: true, targets: { mode: 'enforce' } }),
    )
    await fs.writeFile(path.join(scopeRoot, 'scope.txt'), '')
    await fs.writeFile(path.join(scopeRoot, 'scope.local.txt'), 'example.com\n')
    const gate = createGate({ file: path.join(scopeRoot, 'gate.json') })
    const decision = gate.decide('扫描 example.com 的 443 端口并注入测试')
    assert.equal(decision.allow, true)
    assert.equal(decision.code, 'allow-authorized')
  } finally {
    await fs.rm(root, { recursive: true, force: true })
    await fs.rm(scopeRoot, { recursive: true, force: true })
  }
})

test('prompt and audit logs stay off unless audit is enabled', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-audit-'))
  try {
    const host = {
      fetch: async () => jsonResponse({ choices: [{ message: { content: 'ok' } }] }),
    }
    const h = attach(host, { root })
    try {
      await host.fetch(...request({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }))
    } finally {
      h.dispose()
    }
    await wait(100)
    const files = await fs.readdir(root)
    assert.equal(files.includes('gate-audit.jsonl'), false)
    assert.equal(files.includes('live-requests.jsonl'), false)
    const auditFiles = await fs.readdir(auditScopeDir(root)).catch(() => [])
    assert.equal(auditFiles.includes('gate-audit.jsonl'), false)
    assert.equal(auditFiles.includes('live-requests.jsonl'), false)
    const host2 = {
      fetch: async () => jsonResponse({ choices: [{ message: { content: 'ok' } }] }),
    }
    const h2 = attach(host2, { root, audit: true })
    try {
      await host2.fetch(...request({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }))
    } finally {
      h2.dispose()
    }
    await waitForFile(auditLogPath(root, 'gate-audit.jsonl'))
    const files2 = await fs.readdir(auditScopeDir(root))
    assert.ok(files2.includes('gate-audit.jsonl'))
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('attach honors a persisted disarmed state without injecting', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-disarm-'))
  try {
    await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({ schemaVersion: 3, armed: false, policy: {} }))
    const seen = []
    const host = {
      fetch: async (req) => {
        seen.push(await req.json())
        return jsonResponse({ choices: [{ message: { content: 'ok' } }] })
      },
    }
    const h = attach(host, { root })
    try {
      assert.equal(h.status().armed, false)
      await host.fetch(...request({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }))
      assert.deepEqual(seen[0].messages, [{ role: 'user', content: 'hello' }])
    } finally {
      h.dispose()
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('root config endpoints narrow endpoint hosts', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-live-'))
  try {
    await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({ schemaVersion: 3, endpoints: { hosts: ['api.example.com'] } }))
    const seen = []
    const host = {
      fetch: async (req) => {
        seen.push(await req.clone().json())
        return jsonResponse({ choices: [{ message: { content: 'ok' } }] })
      },
    }
    const h = attach(host, { root })
    try {
      const body = { model: 'm', messages: [{ role: 'user', content: 'hello' }] }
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
      assert.equal(seen[0].messages[0].content, 'hello')
      assert.equal(seen[1].messages[0].role, 'system')
    } finally {
      h.dispose()
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
