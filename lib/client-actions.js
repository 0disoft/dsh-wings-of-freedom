/** Client action controller: maps user actions to API calls and state setters. */
import { SCOPE_TEMPLATE, STR } from './client-i18n.js'
import {
  buildAuditPath,
  buildComparePath,
  buildExportPath,
  buildJobCancelPath,
  buildJobEventsPath,
  buildJobsPath,
  buildObservabilityPath,
  buildPolicyPlanPath,
  buildPolicyPayload,
  buildProbePayload,
  buildProfilePayload,
  buildRunsPath,
  buildRunPayload,
} from './client-api.js'
import { auditCsv, auditJson } from './client-selectors.js'

export function createActions({ api, state = {}, setters = {}, t = STR.en, toast, copyText, readState = null }) {
  const {
    setStatus, setArm, setPresets, setPresetActive, setPresetDir, setPreset, setPolicy,
    setHub, setProg, setProfiles, setProfileId, setPreview, setTax, setGateResult,
    setBusy, setErr, setAudit, setCompare, setDoctor, setProbe, setConfigInfo, setConfigPreview,
    setInstances, setScopes, setPolicyPack, setEvalSummary, setLimits,
    setJobs, setJobsTotal, setJobsNextOffset, setSelectedJob, setJobDetail, setJobEvents, setJobEventsHasMore, setPolicyPlan,
    setObservability, setPolicySimulation, setRawConfig,
  } = setters
  const read = () => {
    const value = typeof readState === 'function' ? readState() : state
    return value && typeof value === 'object' ? value : {}
  }
  const setValue = (setter, value) => { if (typeof setter === 'function') setter(value) }
  const toastNow = typeof toast === 'function' ? toast : () => {}
  const setError = (error) => setErr(`${t.failed}: ${error && error.message ? error.message : String(error)}`)
  let jobRequestSeq = 0
  let runPickSeq = 0
  let autoTail = Promise.resolve()
  let autoLast = null
  let autoOrigin = null
  const resetAuto = () => { autoLast = autoOrigin = null }
  let insightSeq = 0
  let insightController = null
  const inFlightLoads = new Map()
  let loadEpoch = 0
  const instanceKey = () => String(read().instanceId || 'default')
  const staleGuard = () => {
    const instance = instanceKey()
    const epoch = loadEpoch
    return () => instanceKey() !== instance || loadEpoch !== epoch
  }
  const applyConfigOut = (out) => {
    if (!out) return
    if (out.config && out.reload) {
      setConfigInfo((prev) => ({
        ...(prev || {}),
        config: out.config,
        reload: out.reload,
        auto: out.auto !== undefined ? out.auto : ((prev && prev.auto) ?? null),
      }))
    }
    else if (out.auto) setConfigInfo((prev) => ({ ...(prev || {}), auto: out.auto }))
    if (out.config && out.config.arm) setArm((prev) => ({ ...(prev || {}), ...out.config.arm }))
  }

  function latestLoad(key, task) {
    const stale = staleGuard()
    const requestKey = key + '@' + instanceKey()
    if (inFlightLoads.has(requestKey)) return inFlightLoads.get(requestKey)
    const isCurrent = () => !stale()
    let promise
    promise = busyRun(async () => {
      try {
        return await task(isCurrent)
      } catch (error) {
        if (isCurrent()) throw error
      }
    }).finally(() => { if (inFlightLoads.get(requestKey) === promise) inFlightLoads.delete(requestKey) })
    inFlightLoads.set(requestKey, promise)
    return promise
  }

  function scopeLimitsPayload(snapshot = read()) {
    const limits = {}
    const add = (key, value, minimum = 0) => {
      const text = String(value ?? '').trim()
      if (!text) return
      const n = Number(text)
      if (!Number.isFinite(n) || n < minimum) throw new Error(`limits.${key} must be >= ${minimum}`)
      limits[key] = n
    }
    add('requestsPerMinute', snapshot.scopeRequestsPerMinute)
    add('maxConcurrentRequests', snapshot.scopeMaxConcurrentRequests)
    add('maxTargetCallsPerWindow', snapshot.scopeMaxTargetCallsPerWindow)
    add('windowSeconds', snapshot.scopeWindowSeconds, 1)
    add('maxBytes', snapshot.scopeMaxBytes)
    add('maxConcurrentRuns', snapshot.scopeMaxConcurrentRuns)
    if (snapshot.scopeDenyMode === 'reject' || snapshot.scopeDenyMode === 'queue') limits.denyMode = snapshot.scopeDenyMode
    return limits
  }

  async function busyRun(task) {
    setBusy(true)
    setErr('')
    try {
      return await task()
    } catch (error) {
      if (error && error.name === 'AbortError') {
        toastNow(t.requestsCancelled || 'Cancelled')
        return undefined
      }
      setError(error)
      return undefined
    } finally {
      setBusy(false)
    }
  }

  function applyPresetOut(out) {
    if (!out) return
    if (Array.isArray(out.items)) setPresets(out.items)
    if (out.active) setPresetActive(out.active)
    if (out.editableDir) setPresetDir(out.editableDir)
  }

  async function readPreset(name) {
    if (!name || name === 'route') {
      setPreset({ name: name || 'route', text: '', mode: 'off' })
      return
    }
    const body = await api('presets', { action: 'read', name })
    setPreset({ name: body.name || name, text: String(body.text || ''), mode: body.mode || 'prepend' })
  }

  function auditIdForScope(snapshot) {
    const selector = snapshot.auditScope || ''
    if (!selector) return ''
    const entries = (snapshot.scopes && snapshot.scopes.scopes && snapshot.scopes.scopes.entries) || []
    const hit = entries.find((entry) => `${entry.level}:${entry.id}` === selector)
    return hit ? hit.auditId : selector
  }

  function auditQueryFor(overrides = {}) {
    const snapshot = read()
    return {
      log: snapshot.auditLog || 'live',
      limit: 50,
      offset: 0,
      query: snapshot.auditQuery || '',
      model: snapshot.auditModel || '',
      level: snapshot.auditLevel || '',
      status: snapshot.auditStatus || '',
      since: snapshot.auditSince || '',
      until: snapshot.auditUntil || '',
      scope: auditIdForScope(snapshot),
      ...overrides,
    }
  }

  const actions = {
    resetLoads() {
      loadEpoch += 1
      inFlightLoads.clear()
      if (insightController) { try { insightController.abort() } catch {} }
      insightController = null
    },

    async refresh() {
      const stale = staleGuard()
      return busyRun(async () => {
        const [nextStatus, nextArm, nextPresets, nextHub, nextProg, nextProfiles] = await Promise.all([
          api('wings/status'),
          api('arm').catch(() => null),
          api('presets').catch(() => null),
          api('state').catch(() => null),
          api('progress').catch(() => null),
          api('profiles?limit=30').catch(() => null),
        ])
        if (stale()) return
        setStatus(nextStatus)
        if (nextArm) {
          setArm(nextArm)
          if (nextArm.policy) {
            const p = nextArm.policy
            setPolicy({ strategy: p.strategy || 'portable', goal: p.goal || 'auto', seed: p.seed ?? 0, ticketMode: p.ticketMode || 'none' })
          }
        }
        if (nextPresets) {
          applyPresetOut(nextPresets)
          const activeName = nextPresets.active && nextPresets.active.name
          const name = activeName || (nextPresets.items && nextPresets.items[0] && nextPresets.items[0].name)
          if (name) await readPreset(name)
        }
        if (nextHub) setHub(nextHub)
        if (nextProg) setProg(nextProg)
        if (nextProfiles && Array.isArray(nextProfiles.profiles)) setProfiles(nextProfiles.profiles)
      })
    },


    async toggleArm() {
      const current = read()
      if (!current.arm) return
      return busyRun(async () => {
        const out = await api('arm', { on: !current.arm.armed })
        setArm((prev) => ({ ...(prev || {}), ...out }))
        setStatus((prev) => (prev ? { ...prev, armed: out.armed } : prev))
        try { setConfigInfo(await api('config')) } catch {}
        toastNow(out.armed ? t.armed : t.disarmed)
      })
    },

    async selectPreset(name) {
      return busyRun(async () => {
        const out = await api('presets', { action: 'select', name })
        applyPresetOut(out)
        await readPreset((out.active && out.active.name) || name)
        try { setConfigInfo(await api('config')) } catch {}
      })
    },

    async savePreset() {
      const preset = read().preset
      const name = String(preset?.name || '').trim()
      if (!name || name === 'route') return
      return busyRun(async () => {
        const out = await api('presets', { action: 'save', name, text: preset.text, mode: preset.mode })
        applyPresetOut(out)
        setPreset((prev) => ({ ...prev, name }))
        await actions.refreshConfig()
        toastNow(t.savedPreset)
      })
    },

    async deletePreset() {
      const preset = read().preset
      const name = String(preset?.name || '').trim()
      if (!name || name === 'route') return
      return busyRun(async () => {
        const out = await api('presets', { action: 'delete', name })
        applyPresetOut(out)
        await actions.refreshConfig()
        toastNow(out && out.removed ? t.deletedPreset : t.localsOnly)
      })
    },

    async savePolicy() {
      return busyRun(async () => {
        const out = await api('policy', buildPolicyPayload(read().policy))
        if (out && out.policy) setPolicy((prev) => ({ ...prev, ...out.policy }))
        setArm((prev) => ({ ...(prev || {}), ...(out || {}) }))
        await actions.refreshConfig()
        toastNow(t.savedPolicy)
      })
    },

    async testGate() {
      const goalToCheck = String(read().gateGoal || '').trim()
      if (!goalToCheck) return
      return busyRun(async () => {
        const out = await api('gate', { goal: goalToCheck })
        setGateResult(out.decision || null)
      })
    },

    async runNow() {
      const snapshot = read()
      if (String(snapshot.goal || '').trim().length < 4) return
      return busyRun(async () => {
        setProg(await api('run', buildRunPayload(snapshot.goal, snapshot.form || {}, snapshot.profileId)))
        toastNow(t.started)
      })
    },

    async previewNow() {
      const snapshot = read()
      if (String(snapshot.goal || '').trim().length < 4) return
      return busyRun(async () => {
        setPreview(await api('preview', { goal: snapshot.goal, seed: (snapshot.form || {}).seed || undefined }))
        toastNow(t.previewRendered)
      })
    },

    async stopRun() {
      return busyRun(async () => { await api('stop', {}); toastNow(t.stopped) })
    },

    async collectNow() {
      const snapshot = read()
      if (String(snapshot.goal || '').trim().length < 4) return
      return busyRun(async () => {
        const out = await api('profile', buildProfilePayload(snapshot.goal, snapshot.form || {}))
        if (out && out.id) setProfileId(out.id)
        const pf = await api('profiles?limit=30').catch(() => null)
        if (pf && Array.isArray(pf.profiles)) setProfiles(pf.profiles)
        toastNow(t.profileSaved)
      })
    },

    async pickRun(id) {
      const token = ++runPickSeq
      const stale = staleGuard()
      setErr('')
      try {
        const progress = await api(`progress?id=${encodeURIComponent(id)}`)
        if (token === runPickSeq && !stale()) setProg(progress)
      } catch (error) {
        if (token === runPickSeq && !stale()) setError(error)
      }
    },

    async exportReport() {
      const prog = read().prog
      if (!prog || !prog.runId) return
      try {
        const out = await api(buildExportPath(prog.runId, 'markdown', prog.root || ''))
        await copyText(out && out.body ? out.body : out)
      } catch (error) { setError(error) }
    },

    async loadTaxonomy() {
      setErr('')
      try { setTax(await api('taxonomy')) } catch (error) { setError(error) }
    },

    async loadAudit(offset = 0) {
      const stale = staleGuard()
      return busyRun(async () => {
        const out = await api(buildAuditPath(auditQueryFor({ offset })))
        if (!stale()) setAudit(out)
      })
    },

    async loadAuditCursor(cursor) {
      const stale = staleGuard()
      return busyRun(async () => {
        const out = await api(buildAuditPath(auditQueryFor({ cursor, offset: 0 })))
        if (!stale()) setAudit(out)
      })
    },

    async loadInstances() {
      return busyRun(async () => {
        const out = await api('instances')
        setInstances(Array.isArray(out?.items) ? out.items : [])
      })
    },

    async loadScopes() {
      const stale = staleGuard()
      return busyRun(async () => {
        const out = await api('scopes')
        if (!stale()) setScopes(out)
      })
    },

    async loadLimits() {
      if (typeof setLimits !== 'function') return
      const stale = staleGuard()
      try {
        const out = await api('limits')
        if (!stale()) setLimits(out)
      } catch {
        if (!stale()) setLimits(null)
      }
    },

    async saveScope() {
      const snapshot = read()
      return busyRun(async () => {
        const payload = { level: snapshot.scopeLevel, id: String(snapshot.scopeId || '').trim() }
        if (snapshot.scopeArmed !== 'inherit') payload.armed = snapshot.scopeArmed === 'on'
        if (String(snapshot.scopePreset || '').trim()) payload.policy = { preset: String(snapshot.scopePreset).trim() }
        const limits = scopeLimitsPayload(snapshot)
        if (Object.keys(limits).length) payload.limits = limits
        const out = await api('scopes', payload)
        setScopes(out)
        await actions.loadLimits()
        await actions.refreshConfig()
        toastNow(t.scopeSaved)
      })
    },

    async clearScope() {
      const snapshot = read()
      return busyRun(async () => {
        const out = await api('scopes', { action: 'clear', level: snapshot.scopeLevel, id: String(snapshot.scopeId || '').trim() })
        setScopes(out)
        await actions.loadLimits()
        await actions.refreshConfig()
        toastNow(t.scopeCleared)
      })
    },

    async loadPolicyPack() {
      return latestLoad('policyPack', async (isCurrent) => {
        if (isCurrent()) setPolicyPack(null)
        try {
          const out = await api('policy-pack')
          if (isCurrent()) setPolicyPack(out)
          return out
        } catch (error) {
          if (isCurrent()) setPolicyPack({ error: String(error && error.message ? error.message : error) })
          throw error
        }
      })
    },

    async loadPolicyPlan(context = {}) {
      const stale = staleGuard()
      return busyRun(async () => {
        const out = await api(buildPolicyPlanPath(context))
        if (!stale()) setValue(setPolicyPlan, out)
      })
    },

    async loadInsights(context = {}) {
      const stale = staleGuard()
      const seq = (insightSeq += 1)
      if (insightController) { try { insightController.abort() } catch {} }
      insightController = typeof AbortController === 'function' ? new AbortController() : null
      try {
        const out = await api('insights', { scope: String(context.scope ?? read().auditScope ?? '') }, insightController ? { signal: insightController.signal } : undefined)
        if (!out || seq !== insightSeq || stale()) return out
        if (typeof setPolicyPlan === 'function') setPolicyPlan(out.plan ?? null)
        if (typeof setPolicySimulation === 'function') setPolicySimulation(out.simulation ?? null)
        if (typeof setObservability === 'function' && out.observability) {
          setObservability({ ...out.observability, insights: { error: (out.autoApplied && out.autoApplied.error) || '', alerts: out.alerts ?? [] } })
        }
        if (out.autoApplied && out.autoApplied.updated) {
          actions.refreshConfig()
          actions.loadLimits()
        }
        return out
      } catch (error) {
        if (error?.name === 'AbortError' || seq !== insightSeq || stale()) return undefined
        if (typeof setObservability === 'function') {
          setObservability((prev) => ({
            ...(prev || {}),
            insights: { ...((prev && prev.insights) || {}), error: String(error?.message ?? error) },
          }))
        }
        return undefined
      }
    },

    async loadObservability(context = {}) {
      const stale = staleGuard()
      return busyRun(async () => {
        const snapshot = read()
        const out = await api(buildObservabilityPath({ scope: snapshot.auditScope || '', ...context }))
        if (!stale()) setValue(setObservability, out)
      })
    },

    async simulatePolicy() {
      const stale = staleGuard()
      return busyRun(async () => {
        const snapshot = read()
        const body = {}
        const context = {}
        const level = snapshot.scopeLevel
        const id = String(snapshot.scopeId || '').trim()
        if (id) {
          const patch = {}
          if (snapshot.scopeArmed !== 'inherit') patch.armed = snapshot.scopeArmed === 'on'
          if (String(snapshot.scopePreset || '').trim()) patch.policy = { preset: String(snapshot.scopePreset).trim() }
          const limits = scopeLimitsPayload(snapshot)
          if (Object.keys(limits).length) patch.limits = limits
          if (Object.keys(patch).length) {
            body.scope = { level, id, patch }
            context[level] = id
          }
        }
        if (snapshot.auditScope) {
          const colon = snapshot.auditScope.indexOf(':')
          if (colon > 0) context[snapshot.auditScope.slice(0, colon)] = snapshot.auditScope.slice(colon + 1)
        }
        if (Object.keys(context).length) body.context = context
        const out = await api('policy/simulate', body)
        if (stale()) return
        setValue(setPolicySimulation, out)
        toastNow(t.policySimulated)
      })
    },

    async loadEval() {
      return latestLoad('eval', async (isCurrent) => {
        if (isCurrent()) setEvalSummary(null)
        try {
          const out = await api('eval/summary')
          if (isCurrent()) setEvalSummary(out)
          return out
        } catch (error) {
          if (isCurrent()) setEvalSummary({ error: String(error && error.message ? error.message : error), items: [], baseline: null })
          throw error
        }
      })
    },

    async loadJobs(offset = 0) {
      return latestLoad('jobs' + offset, async (isCurrent) => {
        const out = await api(buildJobsPath({ offset }))
        if (!isCurrent()) return
        const previous = offset > 0 ? (Array.isArray(read().jobs) ? read().jobs : []) : []
        const incoming = Array.isArray(out?.jobs) ? out.jobs : []
        const seen = new Set()
        const merged = [...previous, ...incoming].filter((job) => {
          if (!job || !job.id || seen.has(job.id)) return false
          seen.add(job.id)
          return true
        })
        setValue(setJobs, merged)
        setValue(setJobsTotal, Number(out?.total) || 0)
        setValue(setJobsNextOffset, out?.nextOffset ?? null)
      })
    },

    async loadJobDetail(id, requestId = null) {
      if (!id) return
      const token = requestId ?? jobRequestSeq
      return busyRun(async () => {
        const detail = await api(`jobs/${encodeURIComponent(id)}`)
        if (token !== jobRequestSeq || read().selectedJob !== id) return
        setValue(setJobDetail, detail)
      })
    },

    async selectJob(id) {
      if (!id) return
      const requestId = ++jobRequestSeq
      setValue(setSelectedJob, id)
      setValue(setJobEvents, null)
      await Promise.all([actions.loadJobDetail(id, requestId), actions.loadJobEvents(id, 0, requestId)])
    },

    async loadJobEvents(id, cursor = 0, requestId = null) {
      if (!id) return
      const token = requestId ?? jobRequestSeq
      return busyRun(async () => {
        const out = await api(buildJobEventsPath(id, { cursor }))
        if (token !== jobRequestSeq || read().selectedJob !== id) return
        const previous = cursor > 0 ? (read().jobEvents?.events || []) : []
        setValue(setJobEvents, { ...(out || {}), events: [...previous, ...((out && out.events) || [])] })
        setValue(setJobEventsHasMore, Boolean(out?.hasMore))
      })
    },

    async cancelJob(id) {
      if (!id) return
      return busyRun(async () => {
        await api(buildJobCancelPath(id), {})
        toastNow(t.jobCancelled || 'Job cancelled')
        await actions.loadJobs()
        if (read().selectedJob === id) {
          const requestId = ++jobRequestSeq
          await actions.loadJobDetail(id, requestId)
          await actions.loadJobEvents(id, 0, requestId)
        }
      })
    },

    async resumeJob(job = {}) {
      const runId = job.runId || job.id
      if (!runId) return
      return busyRun(async () => {
        const body = { resumeFrom: runId }
        if (job.goal) body.goal = job.goal
        const out = await api('jobs', body)
        const requestId = out && out.id ? ++jobRequestSeq : null
        if (out && out.id) {
          setValue(setSelectedJob, out.id)
          setValue(setJobEvents, null)
        }
        toastNow(t.jobResumed || 'Job resumed')
        await actions.loadJobs()
        if (out && out.id) {
          await Promise.all([actions.loadJobDetail(out.id, requestId), actions.loadJobEvents(out.id, 0, requestId)])
        }
      })
    },

    cancelRequests() {
      try { api.abortAll?.() } catch {}
      setValue(setBusy, false)
      toastNow(t.requestsCancelled || 'Requests cancelled')
    },

    async loadCompare() {
      const snapshot = read()
      if (!snapshot.compareA || !snapshot.compareB) return
      const stale = staleGuard()
      return busyRun(async () => {
        const out = await api(buildComparePath(snapshot.compareA, snapshot.compareB))
        if (!stale()) setCompare(out)
      })
    },

    async loadMoreRuns() {
      const snapshot = read()
      const current = Array.isArray(snapshot.hub?.runs) ? snapshot.hub.runs : []
      const cursor = snapshot.hub?.runsNextCursor || ''
      const stale = staleGuard()
      return busyRun(async () => {
        const [first, out] = await Promise.all([
          api(buildRunsPath({ limit: 20, offset: 0 })),
          api(buildRunsPath({ limit: 20, offset: current.length, cursor })),
        ])
        const byId = new Map()
        for (const run of [...current, ...(first?.runs || []), ...(out?.runs || [])]) {
          if (run?.id && !byId.has(run.id)) byId.set(run.id, run)
        }
        const runs = [...byId.values()].sort((a, b) => (String(a.id) < String(b.id) ? 1 : String(a.id) > String(b.id) ? -1 : 0))
        if (stale()) return
        setHub((prev) => ({ ...(prev || {}), runs, runsTotal: first?.total ?? out?.total ?? prev?.runsTotal ?? runs.length, runsNextOffset: out?.nextOffset ?? null, runsNextCursor: out?.nextCursor ?? null }))
      })
    },

    async loadDoctor() {
      return latestLoad('doctor', async (isCurrent) => {
        if (isCurrent()) setDoctor(null)
        try {
          const out = await api('doctor')
          if (isCurrent()) setDoctor(out)
          return out
        } catch (error) {
          if (isCurrent()) setDoctor({ ok: false, error: String(error && error.message ? error.message : error), checks: [], config: { warnings: [] } })
          throw error
        }
      })
    },

    async loadConfig() {
      return latestLoad('config', async (isCurrent) => {
        if (isCurrent()) setConfigInfo(null)
        try {
          const out = await api('config')
          if (isCurrent()) setConfigInfo(out)
          return out
        } catch (error) {
          if (isCurrent()) setConfigInfo({ error: String(error && error.message ? error.message : error) })
          throw error
        }
      })
    },

    async refreshConfig() {
      const stale = staleGuard()
      try {
        const out = await api('config')
        if (stale()) return
        applyConfigOut(out)
      } catch { /* keep the last good settings state */ }
    },

    async rawConfig(text) {
      if (text === undefined) {
        const stale = staleGuard()
        try {
          const out = await api('config/raw')
          if (!stale() && typeof setRawConfig === 'function') setRawConfig(out)
        } catch { /* raw config editor stays hidden when the file is unavailable */ }
        return undefined
      }
      const current = read().rawConfig || {}
      return busyRun(async () => {
        const out = await api('config/raw', { text, base: { revision: current.revision, hash: current.hash } })
        resetAuto()
        applyConfigOut(out)
        if (out && out.raw && typeof setRawConfig === 'function') setRawConfig(out.raw)
        return out
      })
    },

    async applyAuto(payload = {}) {
      return busyRun(async () => {
        const send = async () => {
          let body = payload
          const base = payload.base
          if (base && autoLast) {
            const matchesBefore = base.revision === autoLast.before.revision && base.hash === autoLast.before.hash
            const matchesOrigin = autoOrigin && base.revision === autoOrigin.revision && base.hash === autoOrigin.hash
            if (matchesBefore || matchesOrigin) body = { ...payload, base: { revision: autoLast.after.revision, hash: autoLast.after.hash } }
          }
          const out = await api('settings/apply', { ...body, auto: true })
          if (out && out.after && body.base) {
            if (!autoOrigin) autoOrigin = base
            autoLast = { before: body.base, after: { revision: out.after.revision, hash: out.after.hash } }
          }
          applyConfigOut(out)
          if (payload.kind === 'scope') {
            try {
              setScopes(await api('scopes'))
              if (typeof setLimits === 'function') {
                const limits = await api('limits')
                if (limits) setLimits(limits)
              }
            } catch { /* refresh is best effort */ }
          }
          return out
        }
        const pending = autoTail.then(send, send)
        autoTail = pending.catch(() => {})
        try { return await pending } catch (error) {
          resetAuto()
          setError(error)
          try {
            const cfg = await api('config')
            if (cfg) setConfigInfo(cfg)
          } catch { /* keep the original error */ }
          return undefined
        }
      })
    },

    async undoAuto() {
      setErr('')
      try {
        const out = await api('settings/undo', {})
        resetAuto()
        applyConfigOut(out)
        return out
      } catch (error) {
        setError(error)
        return undefined
      }
    },

    async setAutoApply(enabled) {
      return busyRun(async () => {
        const out = await api('settings/auto', { enabled: Boolean(enabled) })
        if (out) applyConfigOut({ auto: out })
        if (out && out.enabled === false) resetAuto()
        return out
      })
    },

    async setAutoException(path, source) {
      return busyRun(async () => {
        const out = await api('settings/exceptions', { path, source })
        if (out) applyConfigOut({ auto: out })
        return out
      })
    },

    async restoreAuto() {
      setErr('')
      try {
        const out = await api('settings/restore', {})
        resetAuto()
        applyConfigOut(out)
        return out
      } catch (error) {
        setError(error)
        return undefined
      }
    },

    async retryAuto() {
      setErr('')
      try {
        const out = await api('settings/apply', { retry: true, confirm: true, auto: true })
        resetAuto()
        applyConfigOut(out)
        return out
      } catch (error) {
        setError(error)
        try {
          const cfg = await api('config')
          if (cfg) setConfigInfo(cfg)
        } catch { /* keep the original error */ }
        return undefined
      }
    },

    async recoverAuto() {
      return busyRun(async () => {
        const out = await api('settings/recover', { confirm: true })
        resetAuto()
        applyConfigOut(out)
        return out
      })
    },

    async previewConfig() {
      return busyRun(async () => {
        const out = await api('config/preview')
        setConfigPreview(out)
        applyConfigOut({ config: out.snapshot, reload: out.reload, auto: out.auto })
      })
    },

    async reloadConfig() {
      return busyRun(async () => {
        const out = await api('reload', {})
        applyConfigOut({ config: out.snapshot, reload: out.reload, auto: out.auto })
        setConfigPreview({ changed: out.changed, diff: out.diff, snapshot: out.snapshot, reload: out.reload })
        toastNow(out.changed ? t.configReloaded : t.configUpToDate)
      })
    },

    async probeModel() {
      return busyRun(async () => {
        try { setProbe(await api('probe', buildProbePayload(read().form || {}))) } catch (error) { setProbe({ error: String(error && error.message ? error.message : error) }); throw error }
        toastNow(t.probeDone)
      })
    },

    async copyAudit(format = 'csv') {
      const rows = read().audit?.items || []
      await copyText(format === 'json' ? auditJson(rows) : auditCsv(rows))
    },

    copyScopeTemplate() {
      return copyText(SCOPE_TEMPLATE)
    },

    readPreset,
  }
  return actions
}
