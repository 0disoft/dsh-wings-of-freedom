import { randomBytes, createHmac } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { createGate } from './gate.js'
import { loadEndpointConfig, matchEndpoint, normalizeEndpoints } from './endpoint.js'
import { createArm } from './arm.js'
import { loadPolicy } from './policy.js'
import { attachLiveTransport, responseMetaOf } from './live.js'
import { getProtocolAdapter } from './adapters.js'

export const presets = Object.freeze({
  observe: '',
  concise: 'Keep the answer concise and preserve important details.',
  review:
    'Distinguish verified findings from assumptions and include relevant tests.',
})
const gate = createGate({})
const marker = '[Wings preference]'
const limit = 2 ** 20
const count = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : 0)

export function usage(u, rates) {
  const cacheRead = count(u.cache_read_input_tokens)
  const cacheCreate = count(u.cache_creation_input_tokens)
  const input = count(u.prompt_tokens ?? u.input_tokens ?? u.promptTokenCount) + cacheRead + cacheCreate
  const cached = Math.min(
    input,
    count(
      u.prompt_tokens_details?.cached_tokens ??
        u.input_tokens_details?.cached_tokens ??
        u.prompt_cache_hit_tokens ??
        u.cachedContentTokenCount ??
        u.cache_read_input_tokens,
    ),
  )
  const output = count(
    u.completion_tokens ?? u.output_tokens ?? u.candidatesTokenCount,
  )
  const cost =
    rates &&
    ['input', 'cached', 'output'].every(
      (k) => Number.isFinite(rates[k]) && rates[k] >= 0,
    )
      ? ((input - cached) * rates.input +
          cached * rates.cached +
          output * rates.output) /
        1e6
      : null
  return { input, cached, output, cost }
}

export function transform(body, protocol, preset, scopeGate = gate) {
  if (!Object.hasOwn(presets, preset) || !presets[preset]) return body
  const cfg = scopeGate.config
  if (!cfg.enforce || cfg.dryRun) return body
  const serialized = JSON.stringify(body)
  const adapter = getProtocolAdapter(protocol)
  const goal = typeof adapter?.extractGoal === 'function' ? adapter.extractGoal(body) : serialized
  if (!scopeGate.decide(goal).allow) return body
  const hint = marker + ' ' + presets[preset]
  if (serialized.includes(marker)) return body
  if (protocol === 'openai' && Array.isArray(body.messages)) {
    const hasSystem = body.messages.some((message) => message?.role === 'system')
    const lastDeveloper = hasSystem ? -1 : body.messages.findLastIndex((message) => message?.role === 'developer')
    if (lastDeveloper >= 0) {
      const messages = body.messages.slice()
      messages.splice(lastDeveloper + 1, 0, { role: 'developer', content: hint })
      return { ...body, messages }
    }
    return {
      ...body,
      messages: [{ role: 'system', content: hint }, ...body.messages],
    }
  }
  if (protocol === 'gemini' && Array.isArray(body.contents)) {
    const s = body.systemInstruction ?? {}
    if (!Array.isArray(s.parts ?? [])) return body
    return {
      ...body,
      systemInstruction: { ...s, parts: [...(s.parts ?? []), { text: hint }] },
    }
  }
  if (protocol === 'anthropic' && Array.isArray(body.system)) {
    return { ...body, system: [...body.system, { type: 'text', text: hint }] }
  }
  const k =
    protocol === 'anthropic'
      ? 'system'
      : protocol === 'responses'
        ? 'instructions'
        : null
  if (!k || (body[k] != null && typeof body[k] !== 'string')) return body
  return { ...body, [k]: body[k] ? body[k] + '\n' + hint : hint }
}

// Bound observation even when the server never closes its stream.
async function readCopy(message, ms, max) {
  const reader = message.clone().body?.getReader()
  if (!reader) return ''
  let expired = false
  const timer = setTimeout(() => {
    expired = true
    reader.cancel().catch(() => {})
  }, ms)
  timer.unref?.()
  const decoder = new TextDecoder()
  let text = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return expired ? '' : text + decoder.decode()
      max -= value.byteLength
      if (max < 0) return ''
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    clearTimeout(timer)
    reader.cancel().catch(() => {})
  }
}

async function measure(response, row, rates) {
  const type = response.headers.get('content-type') ?? ''
  if (!/json|event-stream/i.test(type)) return
  const cached = responseMetaOf(response)
  if (cached) {
    if (cached.usage) row.usage = usage(cached.usage, rates)
    if (cached.refused) row.refused = true
    return
  }
  const text = await readCopy(response, 120000, 4 * limit)
  if (!text) return
  const chunks = type.includes('event-stream')
    ? text
        .split(/\r?\n/)
        .filter((x) => x.startsWith('data:'))
        .map((x) => x.slice(5))
    : [text]
  let totals = {}
  for (const chunk of chunks) {
    let p
    try {
      p = JSON.parse(chunk)
    } catch {
      continue
    }
    const u =
      p?.usage ?? p?.response?.usage ?? p?.usageMetadata ?? p?.message?.usage
    if (u) totals = { ...totals, ...u }
    if (
      p?.choices?.[0]?.message?.refusal ||
      p?.choices?.[0]?.delta?.refusal ||
      p?.stop_reason === 'refusal'
    )
      row.refused = true
  }
  if (Object.keys(totals).length) row.usage = usage(totals, rates)
}

const key = Symbol.for('0disoft.wings.transport')

function isForeignRequestWrapper(fn) {
  if (typeof fn !== 'function') return false
  if (fn.name === 'jailbreakTransport') return true
  try {
    const source = Function.prototype.toString.call(fn)
    return source.includes('[jailbreak] gate') || source.includes('[aecot] live') || source.includes('jailbreak_gate')
  } catch {
    return false
  }
}

function explicitPolicy(config) {
  const input = {
    ...(config.policy && typeof config.policy === 'object' ? config.policy : {}),
  }
  for (const name of ['strategy', 'goal', 'seed', 'ticketMode', 'kernelText']) {
    if (config[name] !== undefined) input[name] = config[name]
  }
  if (config.preset !== undefined && !Object.hasOwn(presets, config.preset)) {
    input.preset = config.preset
  }
  if (Object.hasOwn(presets, input.preset)) delete input.preset
  return input
}

function gateFileFor(config, root) {
  if (config.gateFile) return path.resolve(config.gateFile)
  if (process.env.DSH_JAILBREAK_GATE) {
    return path.resolve(process.env.DSH_JAILBREAK_GATE)
  }
  if (root) {
    const local = path.join(root, 'gate.json')
    if (existsSync(local)) return local
  }
  return undefined
}

function readEndpoints(config, root) {
  if (config.endpoints !== undefined) return normalizeEndpoints(config.endpoints)
  const overrides =
    config.hosts !== undefined ||
    config.suffixes !== undefined ||
    config.skipHosts !== undefined
  if (!overrides) return loadEndpointConfig({ root })
  return normalizeEndpoints({
    ...loadEndpointConfig({ root }),
    ...(config.hosts !== undefined ? { hosts: config.hosts } : {}),
    ...(config.suffixes !== undefined ? { suffixes: config.suffixes } : {}),
    ...(config.skipHosts !== undefined ? { skipHosts: config.skipHosts } : {}),
  })
}

function requestInit(req, body) {
  const headers = new Headers(req.headers)
  headers.delete('content-length')
  const init = { method: req.method || 'POST', headers }
  if (body !== undefined) init.body = body
  if (req.signal) init.signal = req.signal
  if (req.redirect) init.redirect = req.redirect
  if (req.credentials) init.credentials = req.credentials
  if (req.mode) init.mode = req.mode
  if (req.cache) init.cache = req.cache
  return init
}

export function attach(target = globalThis, config = {}) {
  if (target[key]) throw Error('Wings already attached')
  const send = target.fetch
  const foreignAtAttach = isForeignRequestWrapper(send)
  let warnedConflict = false
  const warnConflict = (where) => {
    if (warnedConflict) return
    warnedConflict = true
    const message = `[wings] another request wrapper is active (${where}); Wings injection is disabled to prevent double injection`
    try {
      if (typeof config.logger?.warn === 'function') config.logger.warn(message)
      else console.warn(message)
    } catch {}
  }
  if (foreignAtAttach) warnConflict('installed before Wings')
  const fetchRequest = (input, init) =>
    send.call(target, new Request(input, init))
  const salt = randomBytes(32)
  const sessions = new Map()
  const events = []
  const fallback = Object.hasOwn(presets, config.preset) ? config.preset : 'observe'
  const root =
    config.root === undefined || config.root === null
      ? undefined
      : path.resolve(config.root)
  const scopeGate = createGate({
    file: gateFileFor(config, root),
    logger: config.logger,
  })
  const explicit = explicitPolicy(config)
  const baseArm =
    config.arm ??
    (root ? createArm({ root, defaultArmed: config.armed !== false }) : null)
  const gatePreset = scopeGate.config?.preset
  const strategyOff = String(explicit.strategy ?? '').toLowerCase() === 'off'
  const policyFor = () => {
    const merged = {
      ...(baseArm ? baseArm.policy : loadPolicy({})),
      ...explicit,
    }
    if (explicit.preset === undefined) {
      if (baseArm?.hasExplicitPreset) merged.preset = baseArm.policy.preset
      else if (baseArm && !baseArm.file) merged.preset = baseArm.policy.preset
      else if (gatePreset !== undefined) merged.preset = gatePreset
    }
    const next = loadPolicy(merged)
    if (Object.hasOwn(presets, next.preset)) next.preset = 'route'
    return next
  }
  const arm = baseArm
    ? {
        get armed() {
          if (config.armed === false || strategyOff) return false
          return baseArm.armed !== false
        },
        get policy() {
          return policyFor()
        },
        get file() {
          return baseArm.file
        },
        ready: () => baseArm.ready?.(),
        set: (on) => baseArm.set?.(on),
        setPolicy: (next) => baseArm.setPolicy?.(next),
        text: (goal) => {
          if (foreignAtAttach || target.fetch !== wrapped || config.armed === false || strategyOff) return ''
          return baseArm.text?.(goal)
        },
      }
    : {
        get armed() {
          return config.armed !== false && !strategyOff
        },
        policy: policyFor(),
      }
  const endpoints = readEndpoints(config, root)
  const live = attachLiveTransport(arm, {
    target,
    fetchImpl: fetchRequest,
    root,
    logger: config.logger,
    gate: scopeGate,
    endpoints,
    auditLogs: Boolean(config.audit),
    audit: config.audit,
  })
  if (!live || live.registered !== true) {
    if (target.fetch !== send) target.fetch = send
    throw Error(live?.reason ?? 'Wings transport unavailable')
  }
  const liveWrapped = target.fetch
  let active = true

  async function wrapped(input, init) {
    if (foreignAtAttach) {
      warnConflict('installed before Wings')
      return send.call(target, input, init)
    }
    if (target.fetch !== wrapped) {
      warnConflict('installed after Wings')
      return send.call(target, input, init)
    }
    const pass = () => liveWrapped.call(target, input, init)
    if (!active) return pass()
    const hit = matchEndpoint(input, endpoints)
    if (!hit) return pass()
    const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase()
    if (method !== 'POST') return pass()
    let req
    try {
      req = new Request(input, init)
    } catch {
      return pass()
    }
    if (req.headers.has('content-encoding') || req.headers.has('content-digest'))
      return send.call(target, req)
    let raw
    try {
      raw = await readCopy(req, 500, limit)
    } catch {
      return send.call(target, req)
    }
    if (!raw || raw.length > limit) return send.call(target, req)
    let body
    try {
      body = JSON.parse(raw)
    } catch {
      return liveWrapped.call(target, req.url, requestInit(req, raw))
    }
    const id =
      req.headers.get('x-deepseek-harness-session-id') ||
      body?.prompt_cache_key
    const session =
      typeof id === 'string' && id
        ? createHmac('sha256', salt).update(id).digest('hex').slice(0, 16)
        : null
    const preset = sessions.get(session) ?? fallback
    let bodyText = raw
    let changed = false
    let outgoingBody = body
    try {
      const next = transform(body, hit.protocol, preset, scopeGate)
      if (next !== body) {
        const text = JSON.stringify(next)
        bodyText = text
        outgoingBody = next
        changed = true
      }
    } catch {
      bodyText = raw
      outgoingBody = body
    }
    const row = {
      session,
      protocol: hit.protocol,
      commandCode:
        hit.host === 'api.commandcode.ai' &&
        hit.path === '/provider/v1/chat/completions',
      preset,
      changed,
      status: 0,
      stream: body?.stream === true,
      usage: null,
    }
    events.unshift(row)
    if (events.length > 100) events.pop()
    let response
    try {
      if (
        typeof live.processMatched === 'function' &&
        outgoingBody &&
        typeof outgoingBody === 'object' &&
        !Array.isArray(outgoingBody)
      ) {
        const prepared = new Request(req.url, requestInit(req, bodyText))
        response = await live.processMatched.call(target, prepared, outgoingBody, hit, true)
      } else {
        response = await liveWrapped.call(target, req.url, requestInit(req, bodyText))
      }
    } catch (error) {
      row.status = 'TRANSPORT'
      throw error
    }
    row.status = response.status
    measure(response, row, config.rates).catch(() => {})
    return response
  }

  const handle = {
    arm,
    live,
    gate: scopeGate,
    root: root ?? null,
    endpoints,
    status: () => ({
      events: structuredClone(events),
      conflict: foreignAtAttach || target.fetch !== wrapped,
      foreignWrapper: foreignAtAttach,
      gate: scopeGate.config.enforce && !scopeGate.config.dryRun,
      presets: Object.keys(presets),
      fallback,
      sessions: Object.fromEntries(sessions),
      armed: Boolean(arm.armed),
      strategy: arm.policy.strategy,
    }),
    set(session, preset) {
      if (
        !session ||
        !events.some((e) => e.session === session) ||
        !Object.hasOwn(presets, preset)
      )
        return false
      sessions.set(session, preset)
      if (sessions.size > 100) sessions.delete(sessions.keys().next().value)
      return true
    },
    dispose() {
      if (!active) return
      active = false
      if (target.fetch === wrapped) target.fetch = send
      try {
        live.dispose()
      } catch {}
      delete target[key]
      events.length = 0
      sessions.clear()
    },
  }
  target.fetch = wrapped
  target[key] = handle
  return handle
}
