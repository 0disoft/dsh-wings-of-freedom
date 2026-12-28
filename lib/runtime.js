import { randomBytes, createHash, createHmac, randomUUID } from 'node:crypto'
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
import { diffConfigSnapshots, normalizeWorkersConfig, PLUGIN_ROOT, resolveEffectiveConfig } from './config.js'
import { createScopeStore, SCOPE_LEVELS, auditScopeId } from './scopes.js'
import { compilePolicyPack } from './policy-pack.js'
import { appendConfigAudit, configHashOf, readWingsConfig, updateWingsConfig, WINGS_CONFIG_VERSION } from './config-schema.js'
import { getHostRouter } from './host.js'
import { defaultExtensions, withExtensions } from './extension-context.js'
import { configureExtensionHost } from './extension-host.js'
import { findLegacyExtensionInstalls } from './extension-lifecycle.js'
import { ExtensionError } from './extension-manifest.js'
import { planPolicy as buildPolicyPlan } from './policy-plan.js'
import { createLimitManager, noteUpstreamCall, normalizeLimits, runWithLimitContext } from './limits.js'
import { createEventBus, publishEvent } from './events.js'
import { collectObservability, budgetsFromLimitsView, createOtlpExporter } from './observability.js'
import { heartbeatInstance, readInstancePresence, writeInstancePresence } from './state/instances.js'
import { ensureStateManifestSync } from './state/core.js'
import { markRuntimeDetached, recordRuntimeSnapshot, recoverSettingsSync } from './settings-apply.js'
import { protectionBaseline, protectionViolations } from './settings-policy.js'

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
const EMPTY_LIMITS = Object.freeze({})
const count = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : 0)
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/

function responseWithRequestId(response, requestId) {
  if (!response || !response.headers || !requestId) return response
  try {
    response.headers.set('x-wings-request-id', requestId)
    if (response.headers.get('x-wings-request-id') === requestId) return response
  } catch { /* immutable network response headers fall through to a wrapper */ }
  try {
    const headers = new Headers(response.headers)
    headers.set('x-wings-request-id', requestId)
    const wrapped = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
    for (const key of ['url', 'redirected', 'type']) {
      try { Object.defineProperty(wrapped, key, { value: response[key], configurable: true }) } catch { /* optional metadata */ }
    }
    return wrapped
  } catch {
    return response
  }
}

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
  const reportedCost = u.cost !== null && u.cost !== undefined && Number.isFinite(Number(u.cost)) && Number(u.cost) >= 0
    ? Number(u.cost)
    : null
  let cost = reportedCost
  let estimated = false
  if (cost === null) {
    if (rates && ['input', 'cached', 'output'].every((k) => Number.isFinite(rates[k]) && rates[k] >= 0)) {
      cost = ((input - cached) * rates.input + cached * rates.cached + output * rates.output) / 1e6
      estimated = true
    }
  }
  return estimated ? { input, cached, output, cost, estimated: true } : { input, cached, output, cost }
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

async function measure(response, row, rates, reservation = null, onUpdate = null, hooks = {}) {
  let chargedBytes = 0
  let chargedCost = 0
  let budgetReported = false
  let usageReported = false
  let refusedReported = false
  const reportUsage = () => {
    if (usageReported || !row.usage) return
    usageReported = true
    try { hooks.onUsage?.(row.usage) } catch {}
  }
  const reportRefused = () => {
    if (refusedReported || !row.refused) return
    refusedReported = true
    try { hooks.onRefused?.() } catch {}
  }
  const chargeTotal = (total) => {
    const value = Number(total)
    if (!reservation || !Number.isFinite(value) || value <= chargedBytes) return
    try { reservation.chargeBytes(value - chargedBytes) } catch {}
    chargedBytes = value
  }
  const chargeCost = () => {
    const value = Number(row.usage?.cost)
    if (!reservation || typeof reservation.chargeCost !== 'function' || !Number.isFinite(value) || value <= chargedCost) return
    const delta = value - chargedCost
    chargedCost = value
    try {
      const result = reservation.chargeCost(delta)
      if (result?.exceeded === true && !budgetReported) {
        budgetReported = true
        try { hooks.onBudgetExceeded?.(result) } catch {}
      }
    } catch { /* cost accounting must not break the response */ }
  }
  const note = () => {
    try { onUpdate?.() } catch {}
    chargeCost()
    reportUsage()
    reportRefused()
  }
  const headerLength = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(headerLength) && headerLength > 0) chargeTotal(headerLength)
  const type = response.headers.get('content-type') ?? ''
  if (!/json|event-stream/i.test(type)) { note(); return }
  const observedStream = streamObservationOf(response)
  if (observedStream) {
    const apply = (snapshot) => {
      if (snapshot?.usage) row.usage = usage(snapshot.usage, rates)
      if (snapshot?.refused) row.refused = true
      if (snapshot?.toolCalls) row.toolCalls = true
      if (snapshot?.truncated) row.truncated = true
      if (Number.isFinite(snapshot?.bytes) && snapshot.bytes > 0) chargeTotal(snapshot.bytes)
      note()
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
    if (Number.isFinite(cached.bytes) && cached.bytes > 0) chargeTotal(cached.bytes)
    note()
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
  if (!observer) { note(); return }
  try {
    const result = await observer.done
    if (result.usage) row.usage = usage(result.usage, rates)
    if (result.refused) row.refused = true
    if (result.toolCalls) row.toolCalls = true
    if (result.truncated) row.truncated = true
    if (Number.isFinite(result.bytes) && result.bytes > 0) chargeTotal(result.bytes)
  } catch {
    /* observation failures must not break the response */
  }
  note()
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
  const runtimeId = randomUUID()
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
  const fetchRequest = (input, init) => {
    const limited = noteUpstreamCall()
    if (limited && limited.ok === false) {
      const error = new Error(limited.message ?? 'scope limit exceeded')
      error.name = 'ScopeLimitError'
      error.code = 'SCOPE_LIMIT'
      error.status = 429
      error.retryAfter = limited.retryAfter ?? 1
      error.limit = limited
      throw error
    }
    const request = init === undefined && input instanceof Request ? input : new Request(input, init)
    return send.call(target, request)
  }
  const events = []
  const root =
    config.root === undefined || config.root === null
      ? undefined
      : path.resolve(config.root)
  let stateHeartbeat = null
  let settingsRecoveryStopped = false
  if (root) {
    try { ensureStateManifestSync(root) } catch { /* durable presence must not block attach */ }
    try {
      const recovery = recoverSettingsSync(root, { env: process.env })
      if (recovery?.stopped) {
        settingsRecoveryStopped = true
        try { config.logger?.warn?.(`[wings] settings recovery stopped: ${recovery.error ?? 'recovery conflict'}`) } catch { /* best effort */ }
      }
    } catch (error) {
      try { config.logger?.warn?.(`[wings] settings recovery failed: ${error?.message ?? error}`) } catch { /* best effort */ }
    }
  }
  if (root) {
    const legacyExtensions = findLegacyExtensionInstalls(root, { configuredOnly: true })
    if (legacyExtensions.length) {
      const ids = legacyExtensions.map((item) => item.id).join(', ')
      throw new ExtensionError(
        'EXTENSION_MIGRATION_REQUIRED',
        `legacy extension installs (wings-extension/v1 manifests or wings-extension-install v1/v2 records) are not loaded by Wings 2.x: ${ids}; run dsh-wings migrate --root <dir> --to v3 --store or reinstall them with a wings-extension/v2 manifest (dsh-wings extensions install <path>)`,
        { extensions: legacyExtensions.map((item) => item.id) },
      )
    }
  }
  configureExtensionHost(extensions, { root: root ?? null, instanceId })
  const salt = stableSessionSalt(root)
  const sessionHashes = new Map()
  const sessionHash = (id) => {
    const key = String(id)
    let hashed = sessionHashes.get(key)
    if (hashed === undefined) {
      hashed = createHmac('sha256', salt).update(key).digest('hex').slice(0, 16)
      if (sessionHashes.size >= 256) sessionHashes.delete(sessionHashes.keys().next().value)
      sessionHashes.set(key, hashed)
    }
    return hashed
  }
  let snapshot = null
  const scopeStore = config.scopeStore ?? createScopeStore({
    instance: instanceId,
    onChange: (data) => {
      if (snapshot?.configVersion === WINGS_CONFIG_VERSION && root) {
        const previousHash = snapshot.configHash ?? null
        updateWingsConfig(root, (draft) => {
          const existing = draft.scopes && typeof draft.scopes === 'object' && !Array.isArray(draft.scopes) ? draft.scopes : {}
          draft.scopes = { ...existing, ...data }
        })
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
  const resolveSnapshot = () => {
    const next = withExtensions(extensions, () => applySnapshotOverrides(resolveEffectiveConfig({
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
    if (next.requiresMigration) {
      const message = next.warnings?.length ? next.warnings.join('; ') : 'wings.config.json v3 migration required';
      throw Object.assign(new Error(message), { code: 'CONFIG_MIGRATION_REQUIRED', status: 409 })
    }
    return next
  }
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
    reload() {
      const out = scopeGate.reload()
      invalidateCompiledRequest()
      return out
    },
  }
  const presetResolver = createPresetResolver({ root })
  const baseArm =
    config.arm ??
    (root ? createArm({
      root,
      logger: config.logger ?? null,
      defaultArmed: snapshot.arm.armed,
      initial: { armed: snapshot.arm.armed, policy: snapshot.arm.policy },
      explicitPreset: snapshot.arm.hasExplicitPreset === true,
      file: snapshot.arm.file ?? undefined,
      persist: async (state) => {
        const previousHash = snapshot?.configHash ?? null
        updateWingsConfig(root, (draft) => {
          draft.armed = state.armed
          draft.policy = {
            ...(draft.policy && typeof draft.policy === 'object' && !Array.isArray(draft.policy) ? draft.policy : {}),
            ...state.policy,
          }
        })
        syncConfigMeta('arm', previousHash)
      },
      read: () => {
        const { config: raw } = readWingsConfig(root)
        return raw ? { armed: raw.armed !== false, policy: raw.policy } : null
      },
    }) : null)
  const strategyOff = String(explicit.strategy ?? '').toLowerCase() === 'off'
  let policyCache = null
  let scopeBase = null
  let scopeBasePolicy = null
  let scopeBaseLimits = null
  let scopeBaseArmed = null
  const cachePolicy = !config.arm
  const invalidateCompiledRequest = () => {
    policyCache = null
    scopeBase = null
  }
  const policyFor = () => {
    if (policyCache) return policyCache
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
    if (cachePolicy) policyCache = next
    return next
  }
  const arm = baseArm
    ? {
        get armed() {
          if (config.armed === false || strategyOff) return false
          return baseArm.armed !== false
        },
        get policy() {
          return { ...policyFor() }
        },
        get file() {
          return baseArm.file
        },
        ready: () => baseArm.ready?.(),
        reload: async () => {
          const out = await baseArm.reload?.()
          invalidateCompiledRequest()
          return out
        },
        set: async (on) => {
          const out = await baseArm.set?.(on)
          invalidateCompiledRequest()
          return out
        },
        setPolicy: async (next) => {
          const out = await baseArm.setPolicy?.(next)
          invalidateCompiledRequest()
          return out
        },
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
  const eventBus = createEventBus({
    instance: instanceId,
    root: root ?? null,
    ...(config.events && typeof config.events === 'object' && !Array.isArray(config.events) ? config.events : {}),
  })
  const publish = (type, data = {}, meta = {}) => publishEvent(eventBus, type, data, meta)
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
    events: eventBus,
    instance: instanceId,
  })
  if (!live || live.registered !== true) {
    if (host.size === 0) host.dispose()
    throw Error(live?.reason ?? 'Wings transport unavailable')
  }
  if (root) {
    try {
      const presence = readInstancePresence(root, instanceId)
      if (!presence) {
        writeInstancePresence(root, { id: instanceId, instanceId, root, pid: process.pid, active: true })
      } else if (presence.active === false || presence.pid !== process.pid || presence.root !== root) {
        heartbeatInstance(root, instanceId, { active: true, pid: process.pid, root })
      }
      const heartbeatMs = Number(config.stateHeartbeatMs ?? 15000)
      if (Number.isFinite(heartbeatMs) && heartbeatMs > 0) {
        stateHeartbeat = setInterval(() => {
          try { heartbeatInstance(root, instanceId) } catch { /* presence is best effort */ }
        }, Math.max(100, Math.trunc(heartbeatMs)))
        stateHeartbeat.unref?.()
      }
    } catch { /* durable presence must not block attach */ }
  }
  const liveWrapped = fetchRequest
  let active = true
  let unregister = null
  const limitManager = createLimitManager({ instance: instanceId, root: root ?? null, logger: config.logger, events: eventBus })
  const REQUEST_LOG_LIMIT = 1000
  const requestRecords = []
  let requestSeq = 0

  const logRequest = (entry) => {
    requestSeq += 1
    const record = {
      seq: requestSeq,
      at: new Date().toISOString(),
      instance: instanceId,
      ...entry,
    }
    requestRecords.push(record)
    if (requestRecords.length > REQUEST_LOG_LIMIT) requestRecords.shift()
    return record
  }

  const syncRecord = (record, row, reservation = null) => {
    if (!record) return
    record.status = row.status
    record.usage = row.usage ?? null
    if (row.changed !== undefined) record.changed = row.changed
    if (row.refused) record.refused = true
    if (row.toolCalls) record.toolCalls = true
    if (row.truncated) record.truncated = true
    if (row.limited) {
      record.limited = true
      record.limit = row.limit ?? null
    }
    if (reservation && Number.isFinite(reservation.bytes)) record.bytes = reservation.bytes
  }

  const requestScopeFilter = (scope) => {
    const raw = String(scope ?? '').trim()
    if (!raw) return () => true
    const colon = raw.indexOf(':')
    if (colon > 0 && SCOPE_LEVELS.includes(raw.slice(0, colon))) {
      const level = raw.slice(0, colon)
      const id = raw.slice(colon + 1)
      const audit = auditScopeId(level, id)
      return (record) => record.scope === audit || record.context?.[level] === id
    }
    if (SCOPE_LEVELS.includes(raw)) return (record) => record.scopeLevel === raw || Boolean(record.context?.[raw])
    return (record) => record.scope === raw
  }

  const listRequests = ({ scope = '', cursor = 0, limit: pageLimit = 50 } = {}) => {
    const rawScope = String(scope ?? '').trim()
    const after = Number.isFinite(Number(cursor)) && Number(cursor) > 0 ? Math.trunc(Number(cursor)) : 0
    const max = Math.max(1, Math.min(200, Number.isFinite(Number(pageLimit)) ? Math.trunc(Number(pageLimit)) : 50))
    const matching = requestRecords.filter(requestScopeFilter(rawScope))
    const page = matching.filter((record) => record.seq > after).slice(0, max)
    const nextCursor = page.length ? page[page.length - 1].seq : after
    return {
      instance: instanceId,
      scope: rawScope || null,
      cursor: after,
      limit: max,
      total: matching.length,
      items: page.map((record) => structuredClone(record)),
      nextCursor,
      hasMore: matching.some((record) => record.seq > nextCursor),
      oldestSeq: requestRecords[0]?.seq ?? null,
    }
  }

  const auditLimit = (scopeState, entry) => {
    const requestId = entry?.requestId ?? randomUUID()
    const code = entry?.code ?? 'SCOPE_LIMIT'
    try {
      live.writeAudit?.({ requestId, allow: false, code, type: code === 'BUDGET_EXCEEDED' ? 'budget-limit' : 'scope-limit', ...entry, code }, scopeState)
    } catch { /* audit failures must not break admission */ }
    return requestId
  }

  const scopeLimitResponse = (info, requestId = null, status = 429, code = 'SCOPE_LIMIT') => {
    const retryAfter = Math.max(1, Math.trunc(Number(info.retryAfter) || 1))
    const error = {
      code,
      message: info.message ?? 'scope limit exceeded',
      field: info.field ?? null,
      scopeKey: info.scopeKey ?? null,
      limit: info.limit ?? null,
      retryAfter,
    }
    if (Array.isArray(info.violations) && info.violations.length) error.violations = info.violations
    return new Response(JSON.stringify({ ok: false, error }), {
      status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'retry-after': String(retryAfter),
        ...(info.field ? { 'x-wings-scope-limit': String(info.field) } : {}),
        ...(requestId ? { 'x-wings-request-id': requestId } : {}),
      },
    })
  }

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
    const hit = matchEndpoint(input, endpoints, { normalized: true })
    if (!hit) return pass()
    const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase()
    if (method !== 'POST') return pass()
    let req
    try {
      req = init === undefined && input instanceof Request ? input : new Request(input, init)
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
        ? sessionHash(id)
        : null
    const requestBase = baseScopeState()
    const basePolicy = requestBase.policy
    const scopeState = scopeStore.resolve({
      instance: instanceId,
      workspace: req.headers.get('x-deepseek-harness-workspace-id') || req.headers.get('x-wings-workspace') || workspaceDefault,
      agent: req.headers.get('x-deepseek-harness-agent-id') || req.headers.get('x-wings-agent') || undefined,
      session: session ?? undefined,
    }, requestBase)
    const preset = scopeState.preset ?? basePolicy.preset
    const incomingRequestId = String(req.headers.get('x-wings-request-id') ?? '')
    const requestId = REQUEST_ID_PATTERN.test(incomingRequestId) ? incomingRequestId : randomUUID()
    const startedAt = Date.now()
    const requestBytes = Buffer.byteLength(raw, 'utf8')
    const eventMeta = {
      requestId,
      scope: scopeState.scope.auditId,
      scopeLevel: scopeState.scope.level,
      context: scopeState.context,
    }
    publish('request.matched', {
      ...eventMeta,
      method,
      protocol: hit.protocol,
      model: body?.model ?? null,
      stream: body?.stream === true,
    }, eventMeta)
    const admission = limitManager.admitRequest({ scopeState, bytes: requestBytes, requestId })
    if (!admission.ok) {
      const limitStatus = Number.isInteger(admission.status) ? admission.status : 429
      const limitCode = admission.code ?? (limitStatus === 402 ? 'BUDGET_EXCEEDED' : 'SCOPE_LIMIT')
      const limitInfo = {
        field: admission.field ?? null,
        scopeKey: admission.scopeKey ?? null,
        limit: admission.limit ?? null,
        retryAfter: admission.retryAfter ?? 1,
        status: limitStatus,
        code: limitCode,
        ...(Array.isArray(admission.violations) ? { violations: admission.violations } : {}),
      }
      auditLimit(scopeState, {
        requestId,
        code: limitCode,
        phase: 'request',
        field: limitInfo.field,
        scopeKey: limitInfo.scopeKey,
        limit: limitInfo.limit,
        retryAfter: limitInfo.retryAfter,
        protocol: hit.protocol,
        model: body?.model ?? null,
        ...(admission.violations ? { violations: admission.violations } : {}),
      })
      const row = {
        requestId,
        session,
        protocol: hit.protocol,
        model: body?.model ?? null,
        commandCode:
          hit.host === 'api.commandcode.ai' &&
          hit.path === '/provider/v1/chat/completions',
        preset,
        changed: false,
        status: limitStatus,
        stream: body?.stream === true,
        usage: null,
        scope: scopeState.scope.auditId,
        scopeLevel: scopeState.scope.level,
        limited: true,
        limit: limitInfo,
      }
      events.unshift(row)
      if (events.length > 100) events.pop()
      logRequest({
        requestId,
        session,
        model: body?.model ?? null,
        protocol: hit.protocol,
        preset,
        changed: false,
        status: limitStatus,
        stream: row.stream,
        usage: null,
        scope: row.scope,
        scopeLevel: row.scopeLevel,
        context: scopeState.context,
        limited: true,
        limit: limitInfo,
        bytes: requestBytes,
      })
      publish('response.completed', {
        ...eventMeta,
        protocol: hit.protocol,
        model: body?.model ?? null,
        status: limitStatus,
        stream: row.stream,
        changed: false,
        limited: true,
        refused: false,
        usage: null,
        bytes: { request: requestBytes, response: 0, total: requestBytes },
        elapsedMs: Date.now() - startedAt,
        error: limitCode,
      }, eventMeta)
      if (limitInfo.field === 'maxCostUsdPerWindow') {
        publish('budget.exceeded', {
          ...eventMeta,
          protocol: hit.protocol,
          model: body?.model ?? null,
          field: limitInfo.field,
          scopeKey: limitInfo.scopeKey,
          limit: limitInfo.limit,
          used: admission.used ?? null,
          retryAfter: limitInfo.retryAfter,
          budgetStatus: limitStatus,
        }, eventMeta)
      }
      return responseWithRequestId(scopeLimitResponse({ ...limitInfo, message: admission.message }, requestId, limitStatus, limitCode), requestId)
    }
    const reservation = admission.reservation
    const withLimitContext = (fn) => (reservation?.initialTargetReserved ? runWithLimitContext(reservation, fn) : fn())
    const bodyText = raw
    const changed = false
    const outgoingBody = body
    const row = {
      requestId,
      session,
      protocol: hit.protocol,
      model: body?.model ?? null,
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
    const record = logRequest({
      requestId,
      session,
      model: body?.model ?? null,
      protocol: hit.protocol,
      preset,
      changed,
      status: 0,
      stream: row.stream,
      usage: null,
      scope: row.scope,
      scopeLevel: row.scopeLevel,
      context: scopeState.context,
      bytes: requestBytes,
    })
    if (changed) {
      publish('request.transformed', {
        ...eventMeta,
        protocol: hit.protocol,
        model: body?.model ?? null,
        preset,
        changed: true,
        mode: 'preset',
        strategy: scopeState.policy?.strategy ?? null,
      }, eventMeta)
    }
    let response
    try {
      if (
        typeof live.processMatched === 'function' &&
        outgoingBody &&
        typeof outgoingBody === 'object' &&
        !Array.isArray(outgoingBody)
      ) {
        response = await withLimitContext(() => live.processMatched.call(target, req, outgoingBody, hit, true, true, requestId, scopeState))
      } else {
        publish('policy.decided', {
          ...eventMeta,
          protocol: hit.protocol,
          model: body?.model ?? null,
          allow: true,
          code: 'gate-absent',
          reason: null,
          armed: Boolean(scopeState.armed),
          preset,
          strategy: scopeState.policy?.strategy ?? null,
          changed,
        }, eventMeta)
        response = await withLimitContext(() => liveWrapped.call(target, req.url, requestInit(req, bodyText)))
      }
    } catch (error) {
      if (error?.code === 'SCOPE_LIMIT') {
        const limitInfo = {
          field: error.limit?.field ?? 'maxTargetCallsPerWindow',
          scopeKey: error.limit?.scopeKey ?? scopeState.scope.auditId,
          limit: error.limit?.limit ?? null,
          retryAfter: error.retryAfter ?? error.limit?.retryAfter ?? 1,
          ...(Array.isArray(error.limit?.violations) ? { violations: error.limit.violations } : {}),
        }
        auditLimit(scopeState, {
          requestId,
          phase: 'upstream-call',
          field: limitInfo.field,
          scopeKey: limitInfo.scopeKey,
          limit: limitInfo.limit,
          retryAfter: limitInfo.retryAfter,
          protocol: hit.protocol,
          model: body?.model ?? null,
          ...(limitInfo.violations ? { violations: limitInfo.violations } : {}),
        })
        row.status = 429
        row.limited = true
        row.limit = limitInfo
        syncRecord(record, row, reservation)
        reservation.release()
        publish('response.completed', {
          ...eventMeta,
          protocol: hit.protocol,
          model: body?.model ?? null,
          status: 429,
          stream: row.stream,
          changed: row.changed,
          limited: true,
          refused: false,
          usage: null,
          bytes: { request: requestBytes, response: 0, total: requestBytes },
          elapsedMs: Date.now() - startedAt,
          error: error.message ?? error.limit?.message ?? 'SCOPE_LIMIT',
        }, eventMeta)
        return responseWithRequestId(scopeLimitResponse({ ...limitInfo, message: error.message ?? error.limit?.message }, requestId), requestId)
      }
      row.status = 'TRANSPORT'
      syncRecord(record, row, reservation)
      reservation.release()
      publish('response.completed', {
        ...eventMeta,
        protocol: hit.protocol,
        model: body?.model ?? null,
        status: 'TRANSPORT',
        stream: row.stream,
        changed: row.changed,
        limited: false,
        refused: false,
        usage: null,
        bytes: { request: requestBytes, response: 0, total: requestBytes },
        elapsedMs: Date.now() - startedAt,
        error: String(error?.message ?? error),
      }, eventMeta)
      throw error
    }
    let streaming
    try {
      response = responseWithRequestId(response, requestId)
      const responseType = String(response.headers?.get?.('content-type') ?? '')
      const eventStreamResponse = /event-stream/i.test(responseType)
      streaming = row.stream || eventStreamResponse
      if (eventStreamResponse || (row.stream && !/json/i.test(responseType))) {
        const observed = observeResponseStream(response, getProtocolAdapter(hit.protocol), {
          signal: req.signal,
          sse: true,
        })
        if (observed?.response) response = observed.response
      }
      row.status = response.status
      syncRecord(record, row, reservation)
    } catch (error) {
      row.status = 'TRANSPORT'
      syncRecord(record, row, reservation)
      reservation.release()
      publish('response.completed', {
        ...eventMeta,
        protocol: hit.protocol,
        model: body?.model ?? null,
        status: 'TRANSPORT',
        stream: row.stream,
        changed: row.changed,
        limited: false,
        refused: false,
        usage: null,
        bytes: { request: requestBytes, response: 0, total: requestBytes },
        elapsedMs: Date.now() - startedAt,
        error: String(error?.message ?? error),
      }, eventMeta)
      throw error
    }
    measure(response, row, config.rates ?? snapshot.rates ?? null, reservation, () => syncRecord(record, row, reservation), {
      onUsage: (usageValue) => {
        if (!streaming) return
        publish('stream.usage', {
          ...eventMeta,
          protocol: hit.protocol,
          model: body?.model ?? null,
          stream: true,
          usage: usageValue,
        }, eventMeta)
      },
      onRefused: () => {
        if (!streaming) return
        publish('stream.refused', {
          ...eventMeta,
          protocol: hit.protocol,
          model: body?.model ?? null,
          stream: true,
          refused: true,
        }, eventMeta)
      },
      onBudgetExceeded: (budget) => {
        const violation = Array.isArray(budget?.violations) ? budget.violations[0] : null
        if (!violation) return
        publish('budget.exceeded', {
          ...eventMeta,
          protocol: hit.protocol,
          model: body?.model ?? null,
          field: violation.field ?? 'maxCostUsdPerWindow',
          scopeKey: violation.scopeKey ?? null,
          limit: violation.limit ?? null,
          used: violation.used ?? null,
          windowSeconds: violation.windowSeconds ?? null,
          retryAfter: violation.retryAfter ?? 1,
          budgetStatus: violation.budgetStatus ?? 402,
        }, eventMeta)
      },
    })
      .catch(() => {})
      .finally(() => {
        syncRecord(record, row, reservation)
        reservation.release()
        const totalBytes = Number.isFinite(Number(reservation?.bytes)) ? Number(reservation.bytes) : requestBytes
        publish('response.completed', {
          ...eventMeta,
          protocol: hit.protocol,
          model: body?.model ?? null,
          status: row.status,
          stream: streaming,
          changed: row.changed,
          refused: Boolean(row.refused),
          limited: Boolean(row.limited),
          usage: row.usage ?? null,
          bytes: { request: requestBytes, response: Math.max(0, totalBytes - requestBytes), total: totalBytes },
          elapsedMs: Date.now() - startedAt,
        }, eventMeta)
      })
    return response
  }

  let watchers = []
  let watchDirs = []
  let watchTimer = null
  let reloading = null
  const selfWrites = new Map()
  const selfWriteActive = new Set()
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
      invalidateCompiledRequest()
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
        scheduleWatchReload(dir, filename ?? null)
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

  function watchFileState(file) {
    try {
      const buffer = readFileSync(file)
      return { exists: true, sha256: createHash('sha256').update(buffer).digest('hex') }
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'EISDIR') return { exists: false, sha256: null }
      throw error
    }
  }

  function ignoredWatchEvent(dir, filename) {
    if (selfWriteActive.size) return true
    const now = Date.now()
    const base = filename ? path.basename(filename) : ''
    if (base && (/\.tmp$/.test(base) || /\.lock$/.test(base) || /^wings-auto(?:-.*)?\.json$/.test(base) || base === 'config-audit.jsonl')) return true
    const prune = () => {
      for (const [key, entry] of selfWrites) if (entry.expiresAt <= now) selfWrites.delete(key)
    }
    if (filename) {
      const target = path.resolve(dir, filename)
      const entry = selfWrites.get(target)
      if (entry) {
        const state = watchFileState(target)
        if (entry.exists === state.exists && (!state.exists || entry.sha256 === state.sha256)) return true
        selfWrites.delete(target)
      }
      prune()
      return false
    }
    // Directory events often accompany our own atomic renames and metadata
    // writes. Ignore while every fresh ledger entry still matches disk.
    let sawEntry = false
    for (const [key, entry] of selfWrites) {
      if (entry.expiresAt <= now) { selfWrites.delete(key); continue }
      if (path.dirname(key) !== dir) continue
      sawEntry = true
      const state = watchFileState(key)
      if (entry.exists !== state.exists || (state.exists && entry.sha256 !== state.sha256)) {
        selfWrites.delete(key)
        return false
      }
    }
    prune()
    return sawEntry
  }

  function scheduleWatchReload(dir, filename = null) {
    if (!active) return
    if (ignoredWatchEvent(dir, filename)) return
    ensureWatchDirs()
    if (watchTimer) clearTimeout(watchTimer)
    watchTimer = setTimeout(() => {
      watchTimer = null
      if (ignoredWatchEvent(dir, filename)) return
      const where = filename ? `${dir}/${filename}` : dir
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
      if (typeof reason === 'string' && reason.startsWith('watch:') && snapshot) {
        const violations = protectionViolations(snapshot, next)
        const previousWarnings = new Set(snapshot.warnings ?? [])
        const newWarnings = (next.warnings ?? []).filter((warning) => !previousWarnings.has(warning))
        const reasons = [
          ...violations.map((item) => item.message),
          ...newWarnings,
          ...(next.policyLock?.present === true && next.policyLock.ok === false ? ['policy lock mismatch'] : []),
        ]
        if (reasons.length) {
          const message = `automatic reload rejected: ${reasons.join('; ')}`
          if (root) {
            try {
              appendConfigAudit(root, {
                event: 'config-reload-rejected',
                kind: reason,
                violations: violations.map((item) => item.path),
                warnings: newWarnings,
                configRevision: next.configRevision ?? previousRevision,
                configHash: next.configHash ?? null,
                previousConfigHash: previousHash,
              })
            } catch { /* best effort */ }
          }
          throw new Error(message)
        }
      }
      const packGate = next.policyPack && next.policyPack.id !== 'builtin'
        ? compilePolicyPack(next.policyPack).gate
        : null
      const nextGate = createGate({
        file: next.gate.file,
        logger: config.logger,
        cacheOnly: true,
        ...(next.gate.memo !== undefined ? { memo: next.gate.memo } : {}),
        ...(packGate ? { packCfg: packGate } : {}),
      })
      const nextEndpoints = readEndpoints(config, root, next.endpoints.config)
      if (baseArm?.reload) await baseArm.reload()
      scopeGate = nextGate
      endpoints = nextEndpoints
      handle.endpoints = endpoints
      live.endpoints = endpoints
      live.setAuditConfig?.(next.audit.config)
      invalidateCompiledRequest()
      presetResolver.clear()
      if (live.setPreset) live.setPreset(arm.policy?.preset ?? 'route')
      if (!config.scopeStore && next.scopes) scopeStore.load?.(next.scopes)
      snapshot = next
      invalidateCompiledRequest()
      restartOtlpTimer()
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
      if (root) {
        try { recordRuntimeSnapshot(root, { revision: next.configRevision ?? reloadState.configRevision, hash: next.configHash ?? null, runtimeId, baseline: protectionBaseline(next) }) } catch { /* status metadata is best effort */ }
      }
      try {
        publish('config.reloaded', {
          reason,
          changed: diff.length > 0,
          configRevision: next.configRevision ?? previousRevision,
          configHash: next.configHash ?? null,
          instance: instanceId,
        }, { context: { instance: instanceId } })
      } catch { /* event publication is best effort */ }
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

  const baseScopeState = () => {
    const policy = policyFor()
    const armed = arm.armed
    const limits = snapshot.policyPack?.limits ?? EMPTY_LIMITS
    if (!scopeBase || scopeBasePolicy !== policy || scopeBaseLimits !== limits || scopeBaseArmed !== armed) {
      scopeBase = Object.freeze({ armed, policy, preset: policy.preset, limits })
      scopeBasePolicy = policy
      scopeBaseLimits = limits
      scopeBaseArmed = armed
    }
    return scopeBase
  }
  const resolveScope = (context = {}) => scopeStore.resolve({
    instance: context.instance ?? instanceId,
    workspace: context.workspace ?? workspaceDefault,
    agent: context.agent,
    session: context.session,
  }, baseScopeState())

  function limitsView(context = {}) {
    const resolved = resolveScope(context && typeof context === 'object' ? context : {})
    const configuredEntries = scopeStore.list().entries
      .filter((entry) => entry.patch && entry.patch.limits !== undefined)
    const entryStates = []
    const configuredBase = configuredEntries.map((entry) => {
      let limits = null
      try { limits = normalizeLimits(entry.patch.limits, { fillDefaults: true }) } catch { limits = entry.patch.limits }
      let entryState = null
      let effectiveLimits = null
      if (!entry.pattern) {
        const entryContext = { instance: entry.level === 'instance' ? entry.id : (context?.instance ?? instanceId) }
        if (entry.level !== 'instance') entryContext[entry.level] = entry.id
        try {
          entryState = scopeStore.resolve(entryContext, baseScopeState())
          effectiveLimits = entryState?.limits ?? null
        } catch { entryState = null }
      }
      entryStates.push(entryState)
      return {
        entry,
        limits,
        effectiveLimits,
      }
    })
    const view = limitManager.usageView({ scopeStates: [resolved, ...entryStates], recent: 20 })
    const resolvedScopes = view.scopes[0] ?? []
    const configured = configuredBase.map(({ entry, limits, effectiveLimits }, index) => {
      const usage = entry.pattern
        ? null
        : (view.scopes[index + 1] ?? []).find((item) => item.key === entry.auditId) ?? null
      return {
        level: entry.level,
        id: entry.id,
        auditId: entry.auditId,
        pattern: entry.pattern === true,
        limits,
        patchLimits: entry.patch.limits,
        effectiveLimits,
        usage,
      }
    })
    const durable = Boolean(limitManager.durable);
    return {
      instance: instanceId,
      memory: !durable,
      durable,
      state: typeof limitManager.stateInfo === 'function' ? limitManager.stateInfo() : null,
      resolved: {
        context: resolved.context,
        limits: resolved.limits,
        scopes: resolvedScopes,
      },
      configured,
      tracked: view.tracked,
      recent: view.recent,
    }
  }

  const observabilityView = ({ context = {}, windowMs = null, scope = null, now = Date.now() } = {}) => {
    const limits = limitsView(context)
    const budgets = budgetsFromLimitsView(limits)
    return collectObservability({
      root: root ?? null,
      instance: instanceId,
      events: root ? null : eventBus.snapshot(),
      snapshot,
      rates: config.rates ?? snapshot.rates ?? null,
      budgets,
      windowMs,
      now,
      filter: scope ? (event) => requestScopeFilter(scope)(event) : null,
    })
  }
  const exportOtlp = async ({ endpoint = null, headers = null } = {}) => {
    const otlp = snapshot.observability?.otlp ?? {}
    const view = observabilityView({})
    const exporter = createOtlpExporter({
      endpoint: endpoint ?? otlp.endpoint ?? null,
      headers: { ...(otlp.headers && typeof otlp.headers === 'object' ? otlp.headers : {}), ...(headers && typeof headers === 'object' ? headers : {}) },
      timeoutMs: otlp.timeoutMs ?? 5000,
      serviceName: otlp.serviceName ?? 'dsh-wings',
      version: config.pluginVersion ?? null,
      instance: instanceId,
      events: eventBus,
      logger: config.logger,
    })
    return exporter.exportNow({ metrics: eventBus.metrics(), forecast: view.forecast })
  }
  let otlpTimer = null
  function restartOtlpTimer() {
    if (otlpTimer) {
      clearInterval(otlpTimer)
      otlpTimer = null
    }
    const otlpSetting = snapshot.observability?.otlp
    if (root && config.observability !== false && otlpSetting?.enabled === true && otlpSetting.endpoint) {
      otlpTimer = setInterval(() => { exportOtlp({}).catch(() => {}) }, Math.max(25, Number(otlpSetting.intervalMs) || 60000))
      otlpTimer.unref?.()
    }
  }
  restartOtlpTimer()
  let workerRuntimes = []
  let workerStart = Promise.resolve()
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
    limits: limitManager,
    events: eventBus,
    eventBus,
    bus: eventBus,
    metrics: () => eventBus.metrics(),
    eventHistory: (options) => eventBus.history(options),
    limitsView,
    observability: observabilityView,
    exportOtlp,
    listRequests,
    auditLimit,
    setScope: (level, id, patch) => scopeStore.set(level, id, patch),
    clearScope: (level, id) => {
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
    beginSelfWrite(txId, entries = [], ttlMs = 5000) {
      if (!root) return
      selfWriteActive.add(String(txId))
      const expiresAt = Date.now() + Math.max(100, Number(ttlMs) || 5000)
      for (const entry of Array.isArray(entries) ? entries : []) {
        if (!entry || typeof entry.path !== 'string') continue
        const file = path.resolve(root, entry.path)
        selfWrites.set(file, {
          txId: String(txId),
          exists: entry.exists !== false,
          sha256: entry.sha256 ?? null,
          expiresAt,
        })
      }
    },
    endSelfWrite(txId, options = {}) {
      selfWriteActive.delete(String(txId))
      if (options?.invalidated === true) {
        for (const [key, entry] of selfWrites) if (entry.txId === String(txId)) selfWrites.delete(key)
      }
    },
    previewConfig,
    reload: (options) => applyReload(
      typeof options === 'string' ? options : options?.reason ?? 'manual',
    ),
    status: () => ({
      events: structuredClone(events),
      conflict: foreignAtAttach || target.fetch !== host.wrapper,
      foreignWrapper: foreignAtAttach,
      gate: gate.config.enforce && !gate.config.dryRun,
      armed: Boolean(arm.armed),
      strategy: arm.policy.strategy,
      instanceId,
      policyPack: `${snapshot.policyPack.id}@${snapshot.policyPack.version}`,
    }),
    dispose() {
      if (!active) return
      let auditFlush = null
      active = false
      if (otlpTimer) {
        clearInterval(otlpTimer)
        otlpTimer = null
      }
      if (watchTimer) {
        clearTimeout(watchTimer)
        watchTimer = null
      }
      if (stateHeartbeat) {
        clearInterval(stateHeartbeat)
        stateHeartbeat = null
      }
      if (root) {
        try { heartbeatInstance(root, instanceId, { active: false }) } catch { /* best effort */ }
        try { markRuntimeDetached(root, runtimeId) } catch { /* best effort */ }
      }
      for (const watcher of watchers) {
        try { watcher.close?.() } catch {}
      }
      watchers = []
      watchDirs = []
      unregister?.()
      unregister = null
      try {
        auditFlush = live.dispose()
      } catch {}
      events.length = 0
      requestRecords.length = 0
      // Durable counters must survive a graceful runtime restart; only memory managers reset.
      if (!limitManager.durable) limitManager.reset()
      const workerStops = workerRuntimes.map((runtime) => Promise.resolve().then(() => runtime.stop?.()).catch(() => {}))
      workerRuntimes = []
      eventBus.dispose()
      const pending = [...workerStops]
      if (auditFlush && typeof auditFlush.then === 'function') pending.push(auditFlush.catch(() => {}))
      if (workerStart) pending.push(workerStart.catch(() => {}))
      return pending.length ? Promise.all(pending).then(() => undefined) : undefined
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
  let workerSetting = null
  try {
    workerSetting = config.workers === false
      ? normalizeWorkersConfig({})
      : (config.workers !== undefined && config.workers !== null
        ? normalizeWorkersConfig(config.workers, null, 'runtime workers')
        : snapshot.workers)
  } catch { workerSetting = null }
  if (root && workerSetting?.enabled === true) {
    workerStart = (async () => {
      const { startWorker, startProxyWorker } = await import('./worker.js')
      if (!active) return
      const workerInstance = workerSetting.instance ?? instanceId
      if (Array.isArray(workerSetting.kinds) && workerSetting.kinds.length) {
        const jobWorker = await startWorker({
          root,
          instance: workerInstance,
          kind: 'job',
          concurrency: workerSetting.concurrency,
          leaseMs: workerSetting.leaseMs,
          pollMs: workerSetting.pollMs,
          ...(workerSetting.tokenTtlMs ? { tokenTtlMs: workerSetting.tokenTtlMs } : {}),
          kinds: workerSetting.kinds,
          runnerModule: workerSetting.runnerModule,
          limits: { manager: limitManager, resolve: (scope) => resolveScope(scope ?? {}) },
          logger: config.logger,
          events: eventBus,
        })
        if (!active) { await jobWorker.stop().catch(() => {}); return }
        workerRuntimes.push(jobWorker)
      }
      if (workerSetting.proxy?.enabled === true && workerSetting.proxy.upstream) {
        const proxyWorker = await startProxyWorker({
          root,
          instance: workerInstance,
          upstream: workerSetting.proxy.upstream,
          host: workerSetting.proxy.host,
          port: workerSetting.proxy.port,
          allowNetwork: workerSetting.proxy.allowNetwork,
          leaseMs: workerSetting.leaseMs,
          ...(workerSetting.tokenTtlMs ? { tokenTtlMs: workerSetting.tokenTtlMs } : {}),
          ...(workerSetting.proxy.id ? { id: workerSetting.proxy.id } : {}),
          ...(workerSetting.proxy.token ? { token: workerSetting.proxy.token } : {}),
          kernel: { attempts: workerSetting.proxy.attempts },
          events: eventBus,
          logger: config.logger,
        })
        if (!active) { await proxyWorker.stop().catch(() => {}); return }
        workerRuntimes.push(proxyWorker)
      }
    })().catch((error) => {
      try { config.logger?.warn?.(`[wings] worker start failed: ${error?.message ?? error}`) } catch { /* optional */ }
    })
  }
  handle.workersReady = workerStart
  handle.workers = () => workerRuntimes.map((runtime) => ({
    id: runtime.id,
    kind: runtime.kind,
    token: runtime.token,
    address: runtime.address ?? null,
    supportedKinds: runtime.supportedKinds ?? null,
    root: runtime.root,
  }))
  const processRequest = (input, init) => withExtensions(extensions, async () => {
    await extensionsReady
    return processInner(input, init)
  })
  unregister = host.register(instanceId, processRequest, { match: config.match ?? null })
  ensureWatchDirs()
  if (root && !settingsRecoveryStopped) {
    try { recordRuntimeSnapshot(root, { revision: snapshot.configRevision, hash: snapshot.configHash ?? null, runtimeId, baseline: protectionBaseline(snapshot) }) } catch { /* status metadata is best effort */ }
  }
  return handle
}

export const createRuntime = attach
