import { randomBytes, createHmac } from 'node:crypto'
import { mkdirSync, readFileSync, watch, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createGate } from './gate.js'
import { loadEndpointConfig, matchEndpoint, normalizeEndpoints } from './endpoint.js'
import { createArm } from './arm.js'
import { loadPolicy } from './policy.js'
import { attachLiveTransport, responseMetaOf } from './live.js'
import { getProtocolAdapter } from './adapters.js'
import { requestInit } from './request.js'
import { observeResponse } from './stream.js'
import { observeResponseStream, streamObservationOf } from './pipeline.js'
import { createPresetResolver } from './presets.js'
import { diffConfigSnapshots, PLUGIN_ROOT, resolveEffectiveConfig } from './config.js'
import { createScopeStore } from './scopes.js'
import { compilePolicyPack } from './policy-pack.js'
import { appendConfigAudit, configHashOf, readWingsConfig, updateWingsConfig, WINGS_CONFIG_VERSION } from './config-v2.js'
import { getHostRouter } from './host.js'
import { defaultExtensions, withExtensions } from './extension-context.js'
import { configureExtensionHost } from './extension-host.js'
import { planPolicy as buildPolicyPlan } from './policy-plan.js'

function stableSessionSalt(root) {
  if (!root) return randomBytes(32)
  const file = path.join(root, 'session.key')
  try {
    const raw = readFileSync(file, 'utf8').trim()
    if (raw) return Buffer.from(raw, 'base64')
  } catch { /* create below */ }
  const salt = randomBytes(32)
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    writeFileSync(file, `${salt.toString('base64')}\n`, { encoding: 'utf8', mode: 0o600 })
  } catch { /* a read-only root keeps an ephemeral salt */ }
  return salt
}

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
  const observedStream = streamObservationOf(response)
  if (observedStream) {
    const apply = (snapshot) => {
      if (snapshot?.usage) row.usage = usage(snapshot.usage, rates)
      if (snapshot?.refused) row.refused = true
      if (snapshot?.toolCalls) row.toolCalls = true
      if (snapshot?.truncated) row.truncated = true
    }
    apply(observedStream.snapshot())
    const unsubscribe = observedStream.subscribe((_event, snapshot) => apply(snapshot))
    try {
      await observedStream.done
      apply(observedStream.snapshot())
    } catch {
      /* observation failures must not break the response */
    } finally {
      unsubscribe?.()
    }
    return
  }
  const cached = responseMetaOf(response)
  if (cached) {
    if (cached.usage) row.usage = usage(cached.usage, rates)
    if (cached.refused) row.refused = true
    return
  }
  const observer = observeResponse(response, getProtocolAdapter(row.protocol ?? 'openai'), {
    maxBytes: 4 * limit,
    onEvent: (_event, partial) => {
      if (partial.usage) row.usage = usage(partial.usage, rates)
      if (partial.refused) row.refused = true
      if (partial.toolCalls) row.toolCalls = true
    },
  })
  if (!observer) return
  try {
    const result = await observer.done
    if (result.usage) row.usage = usage(result.usage, rates)
    if (result.refused) row.refused = true
    if (result.toolCalls) row.toolCalls = true
    if (result.truncated) row.truncated = true
  } catch {
    /* observation failures must not break the response */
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

function readEndpoints(config, root, base = loadEndpointConfig({ root })) {
  if (config.endpoints !== undefined) return normalizeEndpoints(config.endpoints)
  const overrides =
    config.hosts !== undefined ||
    config.suffixes !== undefined ||
    config.skipHosts !== undefined
  if (!overrides) return base
  return normalizeEndpoints({
    ...base,
    ...(config.hosts !== undefined ? { hosts: config.hosts } : {}),
    ...(config.suffixes !== undefined ? { suffixes: config.suffixes } : {}),
    ...(config.skipHosts !== undefined ? { skipHosts: config.skipHosts } : {}),
  })
}

export function attach(target = globalThis, config = {}) {
  const instanceId = String(config.instanceId ?? config.instance ?? 'default')
  const host = getHostRouter(target)
  if (host.entries.has(instanceId)) throw Error('Wings already attached')
  const send = host.originalFetch
  const foreignAtAttach = host.foreignAtAttach
  const extensions = config.extensions ?? defaultExtensions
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
  const sessions = new Map()
  const events = []
  const fallback = Object.hasOwn(presets, config.preset) ? config.preset : 'observe'
  const root =
    config.root === undefined || config.root === null
      ? undefined
      : path.resolve(config.root)
  configureExtensionHost(extensions, { root: root ?? null, instanceId })
  const salt = stableSessionSalt(root)
  let snapshot = null
  const scopeStore = config.scopeStore ?? createScopeStore({
    instance: instanceId,
    onChange: (data) => {
      if (snapshot?.configVersion === WINGS_CONFIG_VERSION && root) {
        const previousHash = snapshot.configHash ?? null
        updateWingsConfig(root, (draft) => { draft.scopes = data; })
        syncConfigMeta('scope', previousHash)
      }
    },
  })
  const workspaceDefault = config.workspace ?? config.profile ?? undefined
  const scopedAudit = config.scopedAudit === true
  const explicit = explicitPolicy(config)
  const applySnapshotOverrides = (base) => {
    const endpointOverrides = config.endpoints !== undefined || config.hosts !== undefined || config.suffixes !== undefined || config.skipHosts !== undefined
    const endpoints = readEndpoints(config, root, base.endpoints.config)
    const policy = loadPolicy({ ...(base.arm?.policy ?? {}), ...explicit })
    if (Object.hasOwn(presets, policy.preset)) policy.preset = 'route'
    const strategyOff = String(explicit.strategy ?? '').toLowerCase() === 'off'
    return {
      ...base,
      endpoints: {
        ...base.endpoints,
        config: endpoints,
        ...(endpointOverrides ? { source: 'runtime' } : {}),
      },
      policy,
      arm: {
        ...base.arm,
        armed: config.armed === false || strategyOff ? false : base.arm?.armed !== false,
        policy,
      },
    }
  }
  const resolveSnapshot = () => withExtensions(extensions, () => applySnapshotOverrides(resolveEffectiveConfig({
    root,
    pluginRoot: PLUGIN_ROOT,
    env: process.env,
    gateFile: config.gateFile,
    rootSource: config.rootSource,
    audit: config.audit,
    auditLogs: Boolean(config.audit),
    policyPack: config.policyPack,
    policyPackFile: config.policyPackFile,
    defaultRoot: false,
  })))
  snapshot = resolveSnapshot()
  if (!config.scopeStore && snapshot.scopes) scopeStore.load?.(snapshot.scopes)
  const packGate = snapshot.policyPack && snapshot.policyPack.id !== 'builtin'
    ? compilePolicyPack(snapshot.policyPack).gate
    : null
  let scopeGate = createGate({
    file: snapshot.gate.file,
    logger: config.logger,
    cacheOnly: true,
    ...(snapshot.gate.memo !== undefined ? { memo: snapshot.gate.memo } : {}),
    ...(packGate ? { packCfg: packGate } : {}),
  })
  const gate = {
    get file() { return scopeGate.file },
    get config() { return scopeGate.config },
    scope() { return scopeGate.scope() },
    decide(goal) { return scopeGate.decide(goal) },
    summary() { return scopeGate.summary() },
    reload() { return scopeGate.reload() },
  }
  const presetResolver = createPresetResolver({ root })
  const v2Config = snapshot.configVersion === WINGS_CONFIG_VERSION && Boolean(root)
  const baseArm =
    config.arm ??
    (root ? createArm(v2Config ? {
      root,
      defaultArmed: snapshot.arm.armed,
      initial: { armed: snapshot.arm.armed, policy: snapshot.arm.policy },
      explicitPreset: snapshot.arm.hasExplicitPreset === true,
      file: snapshot.arm.file,
      persist: async (state) => {
        const previousHash = snapshot?.configHash ?? null
        updateWingsConfig(root, (draft) => { draft.armed = state.armed; draft.policy = state.policy; })
        syncConfigMeta('arm', previousHash)
      },
      read: () => {
        const { config: raw } = readWingsConfig(root)
        return raw ? { armed: raw.armed !== false, policy: raw.policy } : null
      },
    } : { root, defaultArmed: config.armed !== false }) : null)
  const strategyOff = String(explicit.strategy ?? '').toLowerCase() === 'off'
  const policyFor = () => {
    const merged = {
      ...(baseArm ? baseArm.policy : loadPolicy({})),
      ...explicit,
    }
    if (explicit.preset === undefined) {
      if (baseArm?.hasExplicitPreset) merged.preset = baseArm.policy.preset
      else if (baseArm && !baseArm.file) merged.preset = baseArm.policy.preset
      else if (gate.config?.preset !== undefined) merged.preset = gate.config.preset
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
        reload: () => baseArm.reload?.(),
        set: (on) => baseArm.set?.(on),
        setPolicy: (next) => baseArm.setPolicy?.(next),
        text: (goal) => {
          if (foreignAtAttach || target.fetch !== host.wrapper || config.armed === false || strategyOff) return ''
          return baseArm.text?.(goal)
        },
      }
    : {
        get armed() {
          return config.armed !== false && !strategyOff
        },
        policy: policyFor(),
      }
  let endpoints = readEndpoints(config, root, snapshot.endpoints.config)
  const live = attachLiveTransport(arm, {
    target,
    fetchImpl: fetchRequest,
    root,
    logger: config.logger,
    gate,
    endpoints,
    presetResolver,
    auditConfig: snapshot.audit.config,
    scopedAudit,
    stream: config.stream,
    install: false,
  })
  if (!live || live.registered !== true) {
    if (host.size === 0) host.dispose()
    throw Error(live?.reason ?? 'Wings transport unavailable')
  }
  const liveWrapped = fetchRequest
  let active = true
  let unregister = null

  async function processInner(input, init) {
    if (foreignAtAttach) {
      warnConflict('installed before Wings')
      return send.call(target, input, init)
    }
    if (target.fetch !== host.wrapper) {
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
    const basePolicy = arm.policy
    const scopeState = scopeStore.resolve({
      instance: instanceId,
      workspace: req.headers.get('x-deepseek-harness-workspace-id') || req.headers.get('x-wings-workspace') || workspaceDefault,
      agent: req.headers.get('x-deepseek-harness-agent-id') || req.headers.get('x-wings-agent') || undefined,
      session: session ?? undefined,
    }, {
      armed: arm.armed,
      policy: basePolicy,
      preset: basePolicy.preset,
      legacyPreset: sessions.get(session) ?? fallback,
    })
    const preset = scopeState.legacyPreset ?? fallback
    let bodyText = raw
    let changed = false
    let outgoingBody = body
    try {
      const next = transform(body, hit.protocol, preset, gate)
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
      scope: scopeState.scope.auditId,
      scopeLevel: scopeState.scope.level,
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
        response = await live.processMatched.call(target, prepared, outgoingBody, hit, true, true, undefined, scopeState)
      } else {
        response = await liveWrapped.call(target, req.url, requestInit(req, bodyText))
      }
    } catch (error) {
      row.status = 'TRANSPORT'
      throw error
    }
    const responseType = String(response.headers?.get?.('content-type') ?? '')
    if (row.stream || /event-stream/i.test(responseType)) {
      const observed = observeResponseStream(response, getProtocolAdapter(hit.protocol), {
        signal: req.signal,
        sse: row.stream === true || /event-stream/i.test(responseType),
      })
      if (observed?.response) response = observed.response
    }
    row.status = response.status
    measure(response, row, config.rates).catch(() => {})
    return response
  }

  let watchers = []
  let watchDirs = []
  let watchTimer = null
  let reloading = null
  let reloadState = {
    revision: 0,
    lastReloadAt: null,
    lastReason: null,
    lastChanged: false,
    lastError: null,
    configRevision: snapshot?.configRevision ?? 0,
    configHash: snapshot?.configHash ?? null,
    previousConfigHash: snapshot?.previousConfigHash ?? null,
  }

  function syncConfigMeta(kind, previousHash = null) {
    if (!root || snapshot?.configVersion !== WINGS_CONFIG_VERSION) return
    const { config: raw } = readWingsConfig(root)
    if (!raw) return
    const meta = {
      revision: Number.isInteger(raw.revision) ? raw.revision : 0,
      hash: configHashOf(raw),
    }
    const prev = previousHash ?? snapshot?.configHash ?? null
    if (snapshot) {
      let next = null
      try { next = resolveSnapshot() } catch { /* keep previous snapshot fields */ }
      snapshot = next
        ? { ...next, configRevision: meta.revision, configHash: meta.hash, previousConfigHash: prev }
        : { ...snapshot, configRevision: meta.revision, configHash: meta.hash, previousConfigHash: prev }
    }
    reloadState = {
      ...reloadState,
      revision: reloadState.revision + 1,
      lastReloadAt: new Date().toISOString(),
      lastReason: `config:${kind}`,
      lastChanged: true,
      lastError: null,
      configRevision: meta.revision,
      configHash: meta.hash,
      previousConfigHash: prev,
    }
    appendConfigAudit(root, {
      event: 'config-write',
      kind,
      configRevision: meta.revision,
      configHash: meta.hash,
      previousConfigHash: prev,
    })
  }

  function reloadStatus() {
    return {
      ...reloadState,
      watching: watchers.length > 0,
      watchDirs: watchDirs.slice(),
      root: root ?? null,
      files: {
        gate: gate.file ?? null,
        arm: baseArm?.file ?? null,
      },
    }
  }

  function watchDir(dir) {
    if (!dir || watchDirs.includes(dir)) return
    try {
      const watcher = watch(dir, { persistent: false }, (event, filename) => {
        scheduleWatchReload(filename ? `${dir}/${filename}` : dir)
      })
      watcher.on?.('error', () => {})
      watcher.unref?.()
      watchers.push(watcher)
      watchDirs.push(dir)
    } catch {
      /* missing or unwatchable directories fall back to explicit reload */
    }
  }

  function ensureWatchDirs() {
    if (!config.watch || !root) return
    watchDir(root)
    watchDir(path.join(root, 'prompts'))
    const gateDir = gate.file ? path.dirname(gate.file) : null
    if (gateDir && gateDir !== root && gateDir !== PLUGIN_ROOT) watchDir(gateDir)
  }

  function scheduleWatchReload(where) {
    if (!active) return
    ensureWatchDirs()
    if (watchTimer) clearTimeout(watchTimer)
    watchTimer = setTimeout(() => {
      watchTimer = null
      void applyReload(`watch:${where}`).catch(() => {})
    }, 100)
    watchTimer.unref?.()
  }

  async function applyReload(reason = 'manual') {
    if (!active) throw new Error('Wings transport disposed')
    if (reloading) return reloading
    reloading = (async () => {
      const previousHash = snapshot?.configHash ?? null
      const previousRevision = snapshot?.configRevision ?? 0
      const next = resolveSnapshot()
      const diff = diffConfigSnapshots(snapshot, next)
      const packGate = next.policyPack && next.policyPack.id !== 'builtin'
        ? compilePolicyPack(next.policyPack).gate
        : null
      scopeGate = createGate({
        file: next.gate.file,
        logger: config.logger,
        cacheOnly: true,
        ...(next.gate.memo !== undefined ? { memo: next.gate.memo } : {}),
        ...(packGate ? { packCfg: packGate } : {}),
      })
      endpoints = readEndpoints(config, root, next.endpoints.config)
      handle.endpoints = endpoints
      live.endpoints = endpoints
      live.setAuditConfig?.(next.audit.config)
      if (baseArm?.reload) await baseArm.reload()
      presetResolver.clear()
      if (live.setPreset) live.setPreset(arm.policy?.preset ?? 'route')
      if (!config.scopeStore && next.scopes) scopeStore.load?.(next.scopes)
      snapshot = next
      reloadState = {
        revision: reloadState.revision + 1,
        lastReloadAt: new Date().toISOString(),
        lastReason: reason,
        lastChanged: diff.length > 0,
        lastError: null,
        configRevision: next.configRevision ?? previousRevision,
        configHash: next.configHash ?? null,
        previousConfigHash: previousHash,
      }
      if (root && next.configVersion === WINGS_CONFIG_VERSION && previousHash !== (next.configHash ?? null)) {
        appendConfigAudit(root, {
          event: 'config-reload',
          kind: reason,
          configRevision: next.configRevision ?? previousRevision,
          configHash: next.configHash ?? null,
          previousConfigHash: previousHash,
        })
      }
      return {
        changed: diff.length > 0,
        diff,
        snapshot: structuredClone(next),
        reload: reloadStatus(),
      }
    })().catch((error) => {
      reloadState = {
        ...reloadState,
        lastReloadAt: new Date().toISOString(),
        lastReason: reason,
        lastError: String(error?.message ?? error),
      }
      throw error
    }).finally(() => {
      reloading = null
    })
    return reloading
  }

  function previewConfig(context = {}) {
    const next = resolveSnapshot()
    const diff = diffConfigSnapshots(snapshot, next)
    const plan = buildPolicyPlan({ root, snapshot: next, context })
    return {
      changed: diff.length > 0,
      diff,
      snapshot: structuredClone(next),
      reload: reloadStatus(),
      context: plan.context,
      applied: plan.applied,
      armed: plan.armed,
      policy: plan.policy,
      policyPack: plan.policyPack,
      warnings: plan.warnings,
    }
  }

  const baseScopeState = () => ({
    armed: arm.armed,
    policy: arm.policy,
    preset: arm.policy.preset,
    legacyPreset: fallback,
  })
  const resolveScope = (context = {}) => scopeStore.resolve({
    instance: context.instance ?? instanceId,
    workspace: context.workspace ?? workspaceDefault,
    agent: context.agent,
    session: context.session,
  }, baseScopeState())

  const handle = {
    arm,
    live,
    gate,
    root: root ?? null,
    instanceId,
    extensions,
    scopeStore,
    scopedAudit,
    endpoints,
    resolveScope,
    setScope: (level, id, patch) => scopeStore.set(level, id, patch),
    clearScope: (level, id) => {
      if (level === 'session') sessions.delete(String(id ?? ''));
      return scopeStore.clear(level, id);
    },
    listScopes: () => scopeStore.list(),
    planPolicy: (context = {}) => buildPolicyPlan({ root, snapshot, scopeStore, context }),
    policyPack: () => structuredClone(snapshot.policyPack),
    snapshot: () => {
      const out = structuredClone(snapshot)
      if (out.arm) {
        out.arm.armed = Boolean(arm.armed)
        out.arm.policy = arm.policy
      }
      out.policy = arm.policy
      if (out.scopes && typeof scopeStore.serialize === 'function') out.scopes = scopeStore.serialize()
      return out
    },
    reloadStatus,
    previewConfig,
    reload: (options) => applyReload(
      typeof options === 'string' ? options : options?.reason ?? 'manual',
    ),
    status: () => ({
      events: structuredClone(events),
      conflict: foreignAtAttach || target.fetch !== host.wrapper,
      foreignWrapper: foreignAtAttach,
      gate: gate.config.enforce && !gate.config.dryRun,
      presets: Object.keys(presets),
      fallback,
      sessions: Object.fromEntries(sessions),
      armed: Boolean(arm.armed),
      strategy: arm.policy.strategy,
      instanceId,
      policyPack: `${snapshot.policyPack.id}@${snapshot.policyPack.version}`,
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
      try { scopeStore.set('session', session, { legacyPreset: preset }) } catch { /* scope store is optional metadata */ }
      return true
    },
    dispose() {
      if (!active) return
      active = false
      if (watchTimer) {
        clearTimeout(watchTimer)
        watchTimer = null
      }
      for (const watcher of watchers) {
        try { watcher.close?.() } catch {}
      }
      watchers = []
      watchDirs = []
      unregister?.()
      unregister = null
      try {
        live.dispose()
      } catch {}
      events.length = 0
      sessions.clear()
    },
  }
  const extensionsReady = (async () => {
    if (!extensions || typeof extensions.syncInstalled !== 'function' || !root || !active || config.syncExtensions === false) return null
    try {
      return await extensions.syncInstalled({ root, instanceId, env: process.env, logger: config.logger })
    } catch (error) {
      try { config.logger?.warn?.(`[wings] extension sync failed: ${error?.message ?? error}`) } catch {}
      return null
    }
  })()
  handle.extensionsReady = extensionsReady
  const processRequest = (input, init) => withExtensions(extensions, async () => {
    await extensionsReady
    return processInner(input, init)
  })
  unregister = host.register(instanceId, processRequest, { match: config.match ?? null })
  ensureWatchDirs()
  return handle
}

export const createRuntime = attach
