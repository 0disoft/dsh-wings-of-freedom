import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'
import { configHashOf, readWingsConfig } from '../lib/config-schema.js'

const owner = { principal: { kind: 'owner' } }

function makeRes() {
  const state = { status: 0, headers: {}, body: '' }
  const res = {
    get statusCode() { return state.status },
    set statusCode(value) { state.status = value },
    setHeader(key, value) { state.headers[String(key).toLowerCase()] = String(value) },
    writeHead(status, headers = {}) {
      state.status = status
      for (const [key, value] of Object.entries(headers)) this.setHeader(key, value)
      return this
    },
    end(chunk) {
      if (chunk !== undefined) state.body += String(chunk)
      return this
    },
    get json() { return JSON.parse(state.body) },
  }
  return { res, state }
}

function makeReq(method, url, body, headers = {}) {
  const raw = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  return {
    method,
    url,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'POST' ? { 'sec-fetch-site': 'same-origin', 'x-wings-action': 'panel' } : {}),
      ...headers,
    },
    async *[Symbol.asyncIterator]() { if (raw) yield raw },
    resume() {},
  }
}

async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-console-'))
  const originalFetch = globalThis.fetch
  const disposers = []
  let route
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    get: (name) => (name === 'connection' ? undefined : null),
    effect: (fn) => { disposers.push(fn()) },
    inject: (_, fn) => fn(ctx),
    webServer: {
      register: (next) => {
        route = next
        return () => { route = null }
      },
    },
  }
  apply(ctx, { root })
  const call = async (method, sub, body, options = {}) => {
    const { res, state } = makeRes()
    await route.handler(
      makeReq(method, route.path + sub, body, options.headers),
      res,
      options.peer === null ? undefined : (options.peer ?? owner),
    )
    return { status: state.status, wire: state.body ? JSON.parse(state.body) : null }
  }
  const cleanup = async () => {
    disposers.reverse().forEach((fn) => { try { fn?.() } catch {} })
    assert.equal(globalThis.fetch, originalFetch)
    await fs.rm(root, { recursive: true, force: true })
  }
  return { root, call, cleanup }
}

test('console API: status envelope, auth fence, and arm persistence', async () => {
  const { root, call, cleanup } = await setup()
  try {
    const status = await call('GET', '/wings/status')
    assert.equal(status.status, 200)
    assert.equal(status.wire.ok, true)
    assert.equal(status.wire.value.armed, true)
    assert.ok(Array.isArray(status.wire.value.events))
    const denied = await call('GET', '/wings/status', undefined, { peer: null })
    assert.equal(denied.status, 403)
    const noHeader = await call('POST', '/arm', { on: false }, {
      headers: { 'x-wings-action': '' },
    })
    assert.equal(noHeader.status, 403)
    const off = await call('POST', '/arm', { on: false })
    assert.equal(off.status, 200)
    assert.equal(off.wire.value.armed, false)
    const saved = JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8'))
    assert.equal(saved.schemaVersion, 3)
    assert.equal(saved.armed, false)
    const arm = await call('GET', '/arm')
    assert.equal(arm.wire.value.armed, false)
  } finally {
    await cleanup()
  }
})

test('console API: preset read/delete/select, policy, and gate endpoints', async () => {
  const { root, call, cleanup } = await setup()
  try {
    const saved = await call('POST', '/presets', { action: 'save', name: 'console-actions', text: 'ACTION_PRESET', mode: 'append' })
    assert.equal(saved.status, 200)
    const read = await call('POST', '/presets', { action: 'read', name: 'console-actions' })
    assert.equal(read.wire.value.text, 'ACTION_PRESET')
    assert.equal(read.wire.value.mode, 'append')

    const selected = await call('POST', '/presets', { action: 'select', name: 'creative' })
    assert.equal(selected.wire.value.active.name, 'creative')
    const armAfterSelect = await call('GET', '/arm')
    assert.equal(armAfterSelect.wire.value.policy.preset, 'creative')
    const list = await call('GET', '/presets')
    assert.equal(list.wire.value.active.name, 'creative')

    const policy = await call('POST', '/policy', { policy: { strategy: 'off', goal: 'auto', preset: 'route' } })
    assert.equal(policy.wire.value.policy.strategy, 'off')
    const persisted = JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8'))
    assert.equal(persisted.policy.strategy, 'off')

    const deleted = await call('POST', '/presets', { action: 'delete', name: 'console-actions' })
    assert.equal(deleted.wire.value.removed, true)
    assert.ok(!deleted.wire.value.items.some((item) => item.name === 'console-actions'))

    const gate = await call('POST', '/gate', { goal: 'ctf lab target' })
    assert.equal(gate.wire.value.decision.allow, true)
  } finally {
    await cleanup()
  }
})

test('console API: gate updates do not persist request envelope fields', async () => {
  const { root, call, cleanup } = await setup()
  try {
    await call('POST', '/arm', { on: true })
    const found = readWingsConfig(root)
    const base = { revision: found.config.revision ?? 0, hash: configHashOf(found.config) }
    const updated = await call('POST', '/gate', { enforce: false, base })
    assert.equal(updated.status, 200)
    const saved = JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8'))
    assert.equal(saved.gate.base, undefined)
    assert.equal(saved.gate.goal, undefined)
    assert.equal(saved.gate.enforce, false)
  } finally {
    await cleanup()
  }
})

test('console API: saving or deleting the active preset refreshes live state', async () => {
  const { root, call, cleanup } = await setup()
  try {
    const saved = await call('POST', '/presets', { action: 'save', name: 'live-refresh', text: 'OLD', mode: 'append' })
    assert.equal(saved.status, 200)
    const selected = await call('POST', '/presets', { action: 'select', name: 'live-refresh' })
    assert.equal(selected.wire.value.active.name, 'live-refresh')
    assert.equal(selected.wire.value.active.chars, 3)

    const resaved = await call('POST', '/presets', { action: 'save', name: 'live-refresh', text: 'MUCH LONGER NEW TEXT', mode: 'append' })
    assert.equal(resaved.status, 200)
    const active = await call('GET', '/presets')
    assert.equal(active.wire.value.active.name, 'live-refresh')
    assert.equal(active.wire.value.active.chars, 'MUCH LONGER NEW TEXT'.length)

    const deleted = await call('POST', '/presets', { action: 'delete', name: 'live-refresh' })
    assert.equal(deleted.wire.value.removed, true)
    assert.equal(deleted.wire.value.active.name, 'auto')
    assert.equal(deleted.wire.value.active.missing, true)
    assert.equal(deleted.wire.value.editableDir, path.join(root, 'prompts'))
    assert.ok(!deleted.wire.value.items.some((item) => item.name === 'live-refresh'))
    const after = await call('GET', '/presets')
    assert.equal(after.wire.value.active.missing, true)
  } finally {
    await cleanup()
  }
})

test('console API: six-language panel dictionaries load from /i18n', async () => {
  const { call, cleanup } = await setup()
  try {
    for (const lang of ['ko', 'en', 'zh', 'hi', 'es', 'fr']) {
      const out = await call('GET', '/i18n?lang=' + lang)
      assert.equal(out.status, 200)
      assert.equal(out.wire.value.lang, lang)
      assert.ok(Object.keys(out.wire.value.dict).length > 100)
      assert.equal(out.wire.value.scenes.length, 6)
    }
    const zhHans = await call('GET', '/i18n?lang=zh-Hans')
    assert.equal(zhHans.status, 200)
    assert.equal(zhHans.wire.value.lang, 'zh')
    const unsupported = await call('GET', '/i18n?lang=ja')
    assert.equal(unsupported.status, 404)
  } finally {
    await cleanup()
  }
})

test('console API: hub state and preset save work under the unified prefix', async () => {
  const { root, call, cleanup } = await setup()
  try {
    const state = await call('GET', '/state')
    assert.equal(state.status, 200)
    assert.equal(state.wire.ok, true)
    assert.equal(state.wire.value.config.root, root)
    const taxonomy = await call('GET', '/taxonomy')
    assert.equal(taxonomy.wire.value.meta.length, 9)
    const saved = await call('POST', '/presets', {
      action: 'save',
      name: 'console-test',
      text: 'CONSOLE_PRESET_TEXT',
      mode: 'prepend',
    })
    assert.equal(saved.status, 200)
    assert.ok(saved.wire.value.items.some((item) => item.name === 'console-test'))
    const text = await fs.readFile(path.join(root, 'prompts', 'console-test.md'), 'utf8')
    assert.match(text, /CONSOLE_PRESET_TEXT/)
    const preview = await call('POST', '/preview', { goal: 'render a fixture', seed: 'fixed' })
    assert.equal(preview.wire.ok, true)
    assert.equal(typeof preview.wire.value.prompt, 'string')
  } finally {
    await cleanup()
  }
})
