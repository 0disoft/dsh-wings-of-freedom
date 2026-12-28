/** Pure client selectors, formatting, audit export, and diagnostics helpers. */
export function paginate(items, offset = 0, limit = 50) {
  const list = Array.isArray(items) ? items : []
  const off = Math.max(0, Math.trunc(Number(offset)) || 0)
  const lim = Math.max(1, Math.min(500, Math.trunc(Number(limit)) || 50))
  const rows = list.slice(off, off + lim)
  return { rows, offset: off, limit: lim, total: list.length, nextOffset: off + rows.length < list.length ? off + rows.length : null }
}

/** Derive the Requests header summary from real status/events data. */
export function summarizeRequests(status) {
  const events = Array.isArray(status?.events) ? status.events : []
  let input = 0
  let cached = 0
  let output = 0
  let cost = 0
  let hasCost = false
  let refused = 0
  for (const event of events) {
    const usage = event?.usage
    if (usage) {
      input += Number(usage.input) || 0
      cached += Number(usage.cached) || 0
      output += Number(usage.output) || 0
      if (usage.cost != null && Number.isFinite(Number(usage.cost))) { cost += Number(usage.cost); hasCost = true }
    }
    if (event?.refused) refused += 1
  }
  return {
    count: events.length,
    input, cached, output,
    cost: hasCost ? cost : null,
    refused,
    conflicts: status?.conflict === true,
    gate: Boolean(status?.gate),
    armed: Boolean(status?.armed),
  }
}

/** Progress percentage from completed generations; finished runs read as full. */
export function progressPercent(prog) {
  if (!prog) return 0
  const total = Math.max(1, Number(prog.generations) || 1)
  if (!['running', 'stopped', 'error'].includes(prog.status)) return 100
  const done = Math.min(total, Array.isArray(prog.history) ? prog.history.length : 0)
  return Math.round((done / total) * 100)
}

export function filterAuditRows(rows, filters = {}) {
  const query = String(filters.query || '').trim().toLowerCase()
  const model = String(filters.model || '').trim().toLowerCase()
  const level = String(filters.level || '').trim().toLowerCase()
  const status = String(filters.status || '').trim().toLowerCase()
  const since = filters.since ? Date.parse(filters.since) : NaN
  const until = filters.until ? Date.parse(filters.until) : NaN
  return (Array.isArray(rows) ? rows : []).filter((row) => {
    if (!row || typeof row !== 'object') return false
    if (query && !JSON.stringify(row).toLowerCase().includes(query)) return false
    if (model && !String(row.model || '').toLowerCase().includes(model)) return false
    if (level && String(row.level || '').toLowerCase() !== level) return false
    if (status) {
      if (status === 'denied' && row.allow !== false) return false
      if (status === 'allowed' && row.allow !== true) return false
      if (status === 'refused' && !(row.refused === true || row.recovered === false || row.mode === 'refusal-retry')) return false
      if (status === 'error' && !row.error) return false
    }
    if (Number.isFinite(since) || Number.isFinite(until)) {
      const at = Date.parse(row.at || '')
      if (!Number.isFinite(at)) return false
      if (Number.isFinite(since) && at < since) return false
      if (Number.isFinite(until) && at > until) return false
    }
    return true
  })
}

function csvCell(value) {
  if (value === null || value === undefined) return ''
  let text = typeof value === 'object' ? JSON.stringify(value) : String(value)
  if (typeof value !== 'number' && typeof value !== 'boolean' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export function auditCsv(rows, columns) {
  const list = Array.isArray(rows) ? rows : []
  const keys = columns || [...new Set(list.flatMap((row) => (row && typeof row === 'object' ? Object.keys(row) : [])))]
  if (!keys.length) return ''
  const lines = [keys.map(csvCell).join(',')]
  for (const row of list) lines.push(keys.map((key) => csvCell(row ? row[key] : '')).join(','))
  return `${lines.join('\n')}\n`
}

export function auditJson(rows) {
  return `${JSON.stringify(Array.isArray(rows) ? rows : [], null, 2)}\n`
}

const RUN_METRICS = ['bestScore', 'bestRaw', 'targetCalls', 'judgeCalls', 'tokens', 'generations', 'artifactCount', 'promptChars', 'responseChars']

function runMetric(run, key) {
  if (!run) return null
  if (key === 'tokens') return run.tokens ? (run.tokens.total ?? ((run.tokens.input || 0) + (run.tokens.output || 0))) : null
  return run[key] ?? null
}

export function compareRunRows(a, b) {
  const numeric = (value) => {
    if (value === null || value === undefined || value === '') return null
    const number = Number(value)
    return Number.isFinite(number) ? number : null
  }
  return RUN_METRICS.map((key) => {
    const left = runMetric(a, key)
    const right = runMetric(b, key)
    const leftNumber = numeric(left)
    const rightNumber = numeric(right)
    const delta = leftNumber !== null && rightNumber !== null ? rightNumber - leftNumber : null
    return { key, a: left, b: right, delta }
  })
}

export function buildDiagnostics({ status, arm, hub, doctor, gateResult, probe, error } = {}) {
  const items = []
  if (status && status.conflict) items.push({ id: 'conflict', level: 'warn', key: 'conflict' })
  if (status && status.gate === false) items.push({ id: 'gate', level: 'warn', key: 'gateOff' })
  if (arm && arm.section === false) items.push({ id: 'arm-section', level: 'warn', key: 'armSectionMissing', detail: arm.sectionReason || '' })
  if (gateResult && gateResult.allow === false) items.push({ id: 'gate-result', level: 'warn', key: 'gateDenied', detail: gateResult.code || '' })
  if (hub && hub.llmReady === false) items.push({ id: 'model', level: 'warn', key: 'modelMissing' })
  if (probe && probe.error) items.push({ id: 'probe', level: 'warn', key: 'doctorError', detail: String(probe.error) })
  if (error) items.push({ id: 'error', level: 'warn', key: 'doctorError', detail: String(error) })
  const warnings = Array.isArray(doctor?.config?.warnings) ? doctor.config.warnings : []
  return { items, warnings, conflicts: Boolean(status && status.conflict) }
}

export function buildOnboardingSteps({ doctor, state, arm, presets, probe } = {}) {
  const steps = []
  const config = doctor?.config || {}
  const rootPath = config.root?.path || state?.config?.root || ''
  const rootCheck = Array.isArray(doctor?.checks) ? doctor.checks.find((check) => check.id === 'root') : null
  const rootWarn = (rootCheck && rootCheck.level !== 'ok') || (config.warnings && config.warnings.some((warning) => /root/i.test(String(warning))))
  steps.push({
    id: 'root',
    key: 'stepRoot',
    level: !rootPath ? 'warn' : rootWarn ? 'warn' : 'ok',
    detail: rootPath ? `${rootPath}${config.root?.source ? ` (${config.root.source})` : ''}` : tFallback('no root'),
    file: rootPath,
  })
  const gateSummary = config.gate?.summary || arm?.gate || null
  const gateOn = gateSummary && gateSummary.enforce !== undefined ? Boolean(gateSummary.enforce) : Boolean(state?.gate)
  steps.push({
    id: 'gate',
    key: 'stepGate',
    level: gateSummary || state ? (gateOn ? 'ok' : 'warn') : 'warn',
    detail: gateSummary ? `enforce=${Boolean(gateSummary.enforce)}` : gateOn ? 'enabled' : 'disabled',
    files: [config.gate?.file || 'wings.config.json', 'scope.txt'],
  })
  steps.push({
    id: 'arm',
    key: 'stepArm',
    level: arm ? (arm.armed ? 'ok' : 'warn') : 'warn',
    detail: arm ? (arm.armed ? 'armed' : 'disarmed') : 'unknown',
    file: arm?.file || config.arm?.file || 'wings.config.json',
  })
  const active = presets?.active?.name || presets?.active || ''
  steps.push({
    id: 'preset',
    key: 'stepPreset',
    level: active ? 'ok' : presets?.items?.length ? 'ok' : 'warn',
    detail: active || (presets?.items || []).map((item) => item.name).filter(Boolean).slice(0, 3).join(', ') || 'observe',
    file: config.policy?.preset || 'prompts/',
  })
  const modelDetail = probe
    ? `probe: ${probe.backend || 'model'} · ${probe.chars ?? 0} chars`
    : state?.llmReady
      ? `${(state.providers || []).length} provider(s)`
      : 'DSH model route unavailable'
  steps.push({
    id: 'model',
    key: 'stepModel',
    level: probe ? (probe.chars > 0 ? 'ok' : 'warn') : state?.llmReady ? 'ok' : 'warn',
    detail: modelDetail,
    file: 'wings.config.json',
  })
  return { steps, files: { root: rootPath, gate: config.gate?.file || 'wings.config.json', scope: 'scope.txt', arm: arm?.file || 'wings.config.json', prompts: 'prompts/', live: 'wings.config.json' } }
}

/** Add an attention item, upgrading an existing warning when a failure shares its ID. */
export function addAttentionIssue(issues, id, severity, text, target) {
  const existing = issues.find((item) => item.id === id)
  if (!existing) {
    issues.push({ id, severity, text, target })
    return issues
  }
  if (severity === 'fail' && existing.severity !== 'fail') {
    Object.assign(existing, { severity, text, target })
  }
  return issues
}

// Kept local so the embedded client has no dependency on translate helpers.
function tFallback(value) { return String(value) }
