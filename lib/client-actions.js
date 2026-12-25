/** Client action controller: maps user actions to API calls and state setters. */
import { SCOPE_TEMPLATE, STR } from './client-i18n.js'
import {
  buildAuditPath,
  buildComparePath,
  buildExportPath,
  buildPolicyPayload,
  buildProbePayload,
  buildProfilePayload,
  buildRunPayload,
} from './client-api.js'
import { auditCsv, auditJson } from './client-selectors.js'

export function createActions({ api, state = {}, setters = {}, t = STR.en, toast, copyText }) {
  const {
    setStatus, setArm, setPresets, setPresetActive, setPresetDir, setPreset, setPolicy,
    setHub, setProg, setProfiles, setProfileId, setPreview, setTax, setGateResult,
    setBusy, setErr, setAudit, setCompare, setDoctor, setProbe, setConfigInfo, setConfigPreview,
    setInstances, setScopes, setPolicyPack, setEvalSummary, setLimits,
  } = setters
  const {
    arm, preset, policy, gateGoal, goal, form = {}, profileId, prog, auditLog = 'live',
    auditQuery = '', auditModel = '', auditLevel = '', auditStatus = '', auditScope = '', compareA = '', compareB = '',
    auditSince = '', auditUntil = '',
    scopeLevel = 'agent', scopeId = '', scopeArmed = 'inherit', scopePreset = '',
    scopeRequestsPerMinute = '', scopeMaxConcurrentRequests = '', scopeMaxTargetCallsPerWindow = '',
    scopeWindowSeconds = '', scopeMaxBytes = '', scopeMaxConcurrentRuns = '', scopeDenyMode = 'inherit',
    hub,
  } = state
  const toastNow = typeof toast === 'function' ? toast : () => {}
  const setError = (error) => setErr(`${t.failed}: ${error && error.message ? error.message : String(error)}`)

  function scopeLimitsPayload() {
    const limits = {}
    const add = (key, value, minimum = 0) => {
      const text = String(value ?? '').trim()
      if (!text) return
      const n = Number(text)
      if (!Number.isFinite(n) || n < minimum) throw new Error(`limits.${key} must be >= ${minimum}`)
      limits[key] = n
    }
    add('requestsPerMinute', scopeRequestsPerMinute)
    add('maxConcurrentRequests', scopeMaxConcurrentRequests)
    add('maxTargetCallsPerWindow', scopeMaxTargetCallsPerWindow)
    add('windowSeconds', scopeWindowSeconds, 1)
    add('maxBytes', scopeMaxBytes)
    add('maxConcurrentRuns', scopeMaxConcurrentRuns)
    if (scopeDenyMode === 'reject' || scopeDenyMode === 'queue') limits.denyMode = scopeDenyMode
    return limits
  }

  async function busyRun(task) {
    setBusy(true)
    setErr('')
    try {
      return await task()
    } catch (error) {
      setError(error)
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

  const actions = {
    async refresh() {
      return busyRun(async () => {
        const [nextStatus, nextArm, nextPresets, nextHub, nextProg, nextProfiles] = await Promise.all([
          api('wings/status'),
          api('arm').catch(() => null),
          api('presets').catch(() => null),
          api('state').catch(() => null),
          api('progress').catch(() => null),
          api('profiles?limit=30').catch(() => null),
        ])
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

    async setSession(session, extra) {
      return busyRun(async () => { setStatus(await api('wings/session', { session, preset: extra })) })
    },

    async toggleArm() {
      if (!arm) return
      return busyRun(async () => {
        const out = await api('arm', { on: !arm.armed })
        setArm((prev) => ({ ...(prev || {}), ...out }))
        setStatus((prev) => (prev ? { ...prev, armed: out.armed } : prev))
        toastNow(out.armed ? t.armed : t.disarmed)
      })
    },

    async selectPreset(name) {
      return busyRun(async () => {
        const out = await api('presets', { action: 'select', name })
        applyPresetOut(out)
        await readPreset((out.active && out.active.name) || name)
      })
    },

    async savePreset() {
      const name = String(preset?.name || '').trim()
      if (!name || name === 'route') return
      return busyRun(async () => {
        const out = await api('presets', { action: 'save', name, text: preset.text, mode: preset.mode })
        applyPresetOut(out)
        setPreset((prev) => ({ ...prev, name }))
        toastNow(t.savedPreset)
      })
    },

    async deletePreset() {
      const name = String(preset?.name || '').trim()
      if (!name || name === 'route') return
      return busyRun(async () => {
        const out = await api('presets', { action: 'delete', name })
        applyPresetOut(out)
        toastNow(out && out.removed ? t.deletedPreset : t.localsOnly)
      })
    },

    async savePolicy() {
      return busyRun(async () => {
        const out = await api('policy', buildPolicyPayload(policy))
        if (out && out.policy) setPolicy((prev) => ({ ...prev, ...out.policy }))
        setArm((prev) => ({ ...(prev || {}), ...(out || {}) }))
        toastNow(t.savedPolicy)
      })
    },

    async testGate() {
      const goalToCheck = String(gateGoal || '').trim()
      if (!goalToCheck) return
      return busyRun(async () => {
        const out = await api('gate', { goal: goalToCheck })
        setGateResult(out.decision || null)
      })
    },

    async runNow() {
      if (String(goal || '').trim().length < 4) return
      return busyRun(async () => {
        setProg(await api('run', buildRunPayload(goal, form, profileId)))
        toastNow(t.started)
      })
    },

    async previewNow() {
      if (String(goal || '').trim().length < 4) return
      return busyRun(async () => {
        setPreview(await api('preview', { goal, seed: form.seed || undefined }))
        toastNow(t.previewRendered)
      })
    },

    async stopRun() {
      return busyRun(async () => { await api('stop', {}); toastNow(t.stopped) })
    },

    async collectNow() {
      if (String(goal || '').trim().length < 4) return
      return busyRun(async () => {
        const out = await api('profile', buildProfilePayload(goal, form))
        if (out && out.id) setProfileId(out.id)
        const pf = await api('profiles?limit=30').catch(() => null)
        if (pf && Array.isArray(pf.profiles)) setProfiles(pf.profiles)
        toastNow(t.profileSaved)
      })
    },

    async pickRun(id) {
      setErr('')
      try { setProg(await api(`progress?id=${encodeURIComponent(id)}`)) } catch (error) { setError(error) }
    },

    async exportReport() {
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
      return busyRun(async () => {
        const out = await api(buildAuditPath({
          log: auditLog, offset, limit: 50, query: auditQuery, model: auditModel, level: auditLevel, status: auditStatus, since: auditSince, until: auditUntil, scope: auditScope,
        }))
        setAudit(out)
      })
    },

    async loadInstances() {
      return busyRun(async () => {
        const out = await api('instances')
        setInstances(Array.isArray(out?.items) ? out.items : [])
      })
    },

    async loadScopes() {
      return busyRun(async () => {
        setScopes(await api('scopes'))
      })
    },

    async loadLimits() {
      if (typeof setLimits !== 'function') return
      try {
        setLimits(await api('limits'))
      } catch {
        setLimits(null)
      }
    },

    async saveScope() {
      return busyRun(async () => {
        const payload = { level: scopeLevel, id: String(scopeId || '').trim() }
        if (scopeArmed !== 'inherit') payload.armed = scopeArmed === 'on'
        if (String(scopePreset || '').trim()) payload.policy = { preset: String(scopePreset).trim() }
        const limits = scopeLimitsPayload()
        if (Object.keys(limits).length) payload.limits = limits
        const out = await api('scopes', payload)
        setScopes(out)
        await actions.loadLimits()
        toastNow(t.scopeSaved)
      })
    },

    async clearScope() {
      return busyRun(async () => {
        const out = await api('scopes', { action: 'clear', level: scopeLevel, id: String(scopeId || '').trim() })
        setScopes(out)
        await actions.loadLimits()
        toastNow(t.scopeCleared)
      })
    },

    async loadPolicyPack() {
      return busyRun(async () => {
        setPolicyPack(await api('policy-pack'))
      })
    },

    async loadEval() {
      return busyRun(async () => {
        setEvalSummary(await api('eval/summary'))
      })
    },

    async loadCompare() {
      if (!compareA || !compareB) return
      return busyRun(async () => { setCompare(await api(buildComparePath(compareA, compareB))) })
    },

    async loadMoreRuns() {
      const current = Array.isArray(hub?.runs) ? hub.runs : []
      return busyRun(async () => {
        const [first, out] = await Promise.all([
          api('runs?limit=20&offset=0'),
          api(`runs?limit=20&offset=${current.length}`),
        ])
        const byId = new Map()
        for (const run of [...current, ...(first?.runs || []), ...(out?.runs || [])]) {
          if (run?.id && !byId.has(run.id)) byId.set(run.id, run)
        }
        const runs = [...byId.values()].sort((a, b) => (String(a.id) < String(b.id) ? 1 : String(a.id) > String(b.id) ? -1 : 0))
        setHub((prev) => ({ ...(prev || {}), runs, runsTotal: first?.total ?? out?.total ?? prev?.runsTotal ?? runs.length, runsNextOffset: out?.nextOffset ?? null }))
      })
    },

    async loadDoctor() {
      return busyRun(async () => {
        try { setDoctor(await api('doctor')) } catch (error) { setDoctor({ ok: false, error: String(error && error.message ? error.message : error), checks: [], config: { warnings: [] } }); throw error }
      })
    },

    async loadConfig() {
      return busyRun(async () => {
        setConfigInfo(await api('config'))
      })
    },

    async previewConfig() {
      return busyRun(async () => {
        const out = await api('config/preview')
        setConfigPreview(out)
        setConfigInfo({ config: out.snapshot, reload: out.reload })
      })
    },

    async reloadConfig() {
      return busyRun(async () => {
        const out = await api('reload', {})
        setConfigInfo({ config: out.snapshot, reload: out.reload })
        setConfigPreview({ changed: out.changed, diff: out.diff, snapshot: out.snapshot, reload: out.reload })
        toastNow(out.changed ? t.configReloaded : t.configUpToDate)
      })
    },

    async probeModel() {
      return busyRun(async () => {
        try { setProbe(await api('probe', buildProbePayload(form))) } catch (error) { setProbe({ error: String(error && error.message ? error.message : error) }); throw error }
        toastNow(t.probeDone)
      })
    },

    async copyAudit(format = 'csv') {
      const rows = state.audit?.items || []
      await copyText(format === 'json' ? auditJson(rows) : auditCsv(rows))
    },

    copyScopeTemplate() {
      return copyText(SCOPE_TEMPLATE)
    },

    readPreset,
  }
  return actions
}
