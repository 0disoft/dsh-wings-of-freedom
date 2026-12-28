import {
  compactTime,
  metric,
  field,
  formatCount,
  numberInput,
  selectEl,
  textInput,
} from './shared.js'

/** Control dashboard: onboarding, gate/policy, presets, scopes, reload, plan, observability, and eval. */
export function renderControlView(ctx) {
  const {
    t, status, arm, presets, presetActive, doctor, probe, configInfo, configPreview, scopes, limitsInfo,
    scopeLevel, scopeId, scopeArmed, scopePreset, scopeRequestsPerMinute, scopeMaxConcurrentRequests,
    scopeMaxTargetCallsPerWindow, scopeWindowSeconds, scopeMaxBytes, scopeMaxConcurrentRuns, scopeDenyMode,
    setScopeLevel, setScopeId, setScopeArmed, setScopePreset, setScopeRequestsPerMinute, setScopeMaxConcurrentRequests,
    setScopeMaxTargetCallsPerWindow, setScopeWindowSeconds, setScopeMaxBytes, setScopeMaxConcurrentRuns, setScopeDenyMode,
    policyPack, evalSummary, policyPlan, observability, policySimulation, busy, actions, gateGoal, gateResult, policy, setPolicy, preset, setPreset,
    setGateGoal, presetDir, auditScope = '', settingsAdvanced = false, openSettings, closeSettings, rawConfig, setRawConfig,
  } = ctx
  const gateSummary = (arm && arm.gate) || {}
  const gateOn = gateSummary.enforce != null ? Boolean(gateSummary.enforce) : Boolean(status && status.gate)
  const modes = ['prepend', 'append', 'replace', 'strip', 'off'].map((m) => [m, t[m] || m])
  const setup = buildOnboardingSteps({ doctor, state: ctx.hub, arm, presets: { active: presetActive, items: presets }, probe })
  const reloadInfo = (configInfo && configInfo.reload) || null
  const autoState = configInfo && configInfo.auto ? configInfo.auto : null
  const autoEnabled = !autoState || autoState.enabled !== false
  const insights = observability && observability.insights ? observability.insights : null
  const autoLabel = autoState ? ({ applied: t.autoApplied, saved: t.autoSaved, pending: t.autoPending, failed: t.autoFailed }[autoState.status] || t.none) : ''
  const autoBadge = autoState ? `${autoEnabled ? autoLabel : t.off}${autoState.lastTx ? ` · ${autoState.lastTx.kind}` : ''}${autoState.lastTx && autoState.lastTx.at ? ` · ${compactTime(autoState.lastTx.at)}` : ''}` : ''
  const autoBase = { revision: (reloadInfo && reloadInfo.configRevision) ?? 0, hash: (reloadInfo && reloadInfo.configHash) ?? null }
  const autoApply = (kind, intent) => { if (actions.applyAuto && autoEnabled) actions.applyAuto({ kind, intent, base: autoBase }) }
  const reloadLabel = reloadInfo ? `${reloadInfo.watching ? t.configWatching : t.configManual}${reloadInfo.lastReloadAt ? ` · ${compactTime(reloadInfo.lastReloadAt)}` : ''}` : '—'
  const configMetricValue = reloadLabel
  const scopeAuto = (overrides = {}) => {
    const id = String(overrides.id ?? scopeId).trim()
    if (!id) return
    const patch = {}
    if (overrides.armed !== undefined && overrides.armed !== 'inherit') patch.armed = overrides.armed === 'on'
    if (overrides.preset !== undefined) {
      const presetName = String(overrides.preset ?? '').trim()
      if (presetName) patch.policy = { preset: presetName }
    }
    const limits = {}
    const addLimit = (key, value) => {
      if (value === undefined) return
      const text = String(value ?? '').trim()
      if (!text) return
      const number = Number(text)
      if (Number.isFinite(number)) limits[key] = number
    }
    addLimit('requestsPerMinute', overrides.requestsPerMinute)
    addLimit('maxConcurrentRequests', overrides.maxConcurrentRequests)
    addLimit('maxTargetCallsPerWindow', overrides.maxTargetCallsPerWindow)
    addLimit('windowSeconds', overrides.windowSeconds)
    addLimit('maxBytes', overrides.maxBytes)
    addLimit('maxConcurrentRuns', overrides.maxConcurrentRuns)
    if (overrides.denyMode !== undefined && overrides.denyMode !== 'inherit') limits.denyMode = overrides.denyMode
    if (Object.keys(limits).length) patch.limits = limits
    if (!Object.keys(patch).length) return
    autoApply('scope', { action: 'set', level: overrides.level ?? scopeLevel, id, patch })
  }
  const configChanges = (configPreview && configPreview.diff) || []
  const scopeEntries = (scopes && scopes.scopes && scopes.scopes.entries) || []
  const limitEntries = (limitsInfo && limitsInfo.configured) || []
  const limitTracked = (limitsInfo && limitsInfo.tracked) || []
  const limitsStorageLabel = limitsInfo && limitsInfo.durable ? t.limitsDurable : t.limitsMemory
  const limitDraft = [scopeRequestsPerMinute, scopeMaxConcurrentRequests, scopeMaxTargetCallsPerWindow, scopeWindowSeconds, scopeMaxBytes, scopeMaxConcurrentRuns].some((value) => String(value || '').trim())
    || (scopeDenyMode && scopeDenyMode !== 'inherit')
  const limitSummary = (entry) => {
    const limits = (entry && entry.limits) || {}
    const parts = []
    const add = (key, label) => { if (limits[key] !== null && limits[key] !== undefined) parts.push(`${label}=${limits[key]}`) }
    add('requestsPerMinute', t.limitRequestsPerMinute)
    add('maxConcurrentRequests', t.limitMaxConcurrentRequests)
    add('maxTargetCallsPerWindow', t.limitMaxTargetCallsPerWindow)
    add('windowSeconds', t.limitWindowSeconds)
    add('maxBytes', t.limitMaxBytes)
    add('maxConcurrentRuns', t.limitMaxConcurrentRuns)
    if (limits.maxCostUsdPerWindow !== null && limits.maxCostUsdPerWindow !== undefined) parts.push(`${t.budgetForecast}=$${limits.maxCostUsdPerWindow}`)
    if (limits.denyMode && limits.denyMode !== 'reject') parts.push(`${t.limitDenyMode}=${limits.denyMode === 'queue' ? t.denyQueue : t.denyReject}`)
    return parts.join(' · ')
  }
  const usageSummary = (entry) => {
    const usage = entry && entry.usage
    if (!usage) return ''
    const parts = []
    if (usage.requests) parts.push(`${t.limitRequestsPerMinute} ${usage.requests.remaining}/${usage.requests.limit}`)
    if (usage.concurrent) parts.push(`${t.limitMaxConcurrentRequests} ${usage.concurrent.active}/${usage.concurrent.limit}`)
    if (usage.targetCalls) parts.push(`${t.limitMaxTargetCallsPerWindow} ${usage.targetCalls.used}/${usage.targetCalls.limit}`)
    if (usage.bytes) parts.push(`${t.limitMaxBytes} ${usage.bytes.used}/${usage.bytes.limit}`)
    if (usage.cost) parts.push(`${t.forecastSpend} $${usage.cost.used}/$${usage.cost.limit}`)
    if (usage.runs) parts.push(`${t.limitMaxConcurrentRuns} ${usage.runs.active}/${usage.runs.limit}`)
    return parts.join(' · ')
  }
  const trackedSummary = (row) => {
    const parts = []
    if (row.requests) parts.push(`${t.limitRequestsPerMinute} ${row.requests.remaining}/${row.requests.limit}`)
    if (row.activeRequests !== undefined) parts.push(`${t.limitMaxConcurrentRequests} ${row.activeRequests}`)
    if (row.window) parts.push(`${t.limitMaxTargetCallsPerWindow} ${row.window.calls}`, `${t.limitMaxBytes} ${row.window.bytes}`)
    if (row.runs !== undefined) parts.push(`${t.limitMaxConcurrentRuns} ${row.runs}`)
    return parts.join(' · ')
  }
  const packInfo = policyPack && policyPack.policyPack
  const evalItems = (evalSummary && evalSummary.items) || []
  const baseline = evalSummary && evalSummary.baseline ? evalSummary.baseline : null
  const plan = policyPlan || null
  const pending = !doctor || !evalSummary || !configInfo || !policyPack
  const doctorOk = Boolean(doctor && doctor.ok !== false)
  const doctorFail = Boolean(doctor && doctor.ok === false)
  const evalFail = Boolean(evalSummary && evalSummary.error)
  const evalEmpty = Boolean(evalSummary && !evalFail && !evalItems.length && !baseline)
  const configFail = Boolean(configInfo && configInfo.error)
  const policyFail = Boolean(policyPack && policyPack.error)
  const issues = []
  const addIssue = (id, severity, text, target) => addAttentionIssue(issues, id, severity, text, target)
  const doctorGate = doctor && doctor.config && doctor.config.gate && doctor.config.gate.summary
  const gateKnown = Boolean((arm && arm.gate) || doctorGate || (status && status.gate != null))
  if (doctorFail) {
    addIssue('doctor', 'fail', `${t.doctorError}${doctor && doctor.error ? ` · ${doctor.error}` : ''}`, 'setup')
  }
  if (evalFail) addIssue('evalLoad', 'fail', `${t.evalSummary} · ${t.failed}`, 'eval')
  else if (evalEmpty) addIssue('evalEmpty', 'warn', `${t.evalSummary} · ${t.evalUnavailable}`, 'eval')
  if (configFail) addIssue('configLoad', 'fail', `${t.configReload} · ${t.failed}`, 'configReload')
  if (policyFail) addIssue('policyLoad', 'fail', `${t.policyPack} · ${t.failed}`, 'setup')
  if (doctor && doctorOk) setup.steps.forEach((step) => {
    if (step.level === 'ok' || (step.id === 'arm' && arm) || (step.id === 'gate' && gateKnown)) return
    addIssue('step-' + step.id, 'warn', `${t[step.key] || step.key}: ${t[step.level] || step.level}${step.detail ? ` · ${step.detail}` : ''}`, step.id === 'preset' ? 'presets' : 'setup')
  })
  const warnings = doctor && doctor.config && Array.isArray(doctor.config.warnings) ? doctor.config.warnings : []
  if (warnings.length) addIssue('configWarnings', 'warn', `${t.configWarnings} · ${warnings.join('; ')}`, 'setup')
  if (arm && arm.section === false) addIssue('armSection', 'fail', `${t.armSectionMissing}${arm.sectionReason ? ` · ${arm.sectionReason}` : ''}`, 'gate')
  if (reloadInfo && reloadInfo.lastError) addIssue('reloadError', 'fail', `${t.configError} · ${reloadInfo.lastError}`, 'configReload')
  const failedEval = evalItems.filter((item) => item.ok !== true || Number(item.failed) > 0)
  if (failedEval.length) addIssue('evalFailed', 'fail', `${t.evalSummary} · ${failedEval.map((item) => item.id).join(', ')}`, 'eval')
  const evalTimes = [baseline && baseline.at, ...evalItems.map((item) => item.at)]
    .filter(Boolean).map((value) => Date.parse(value)).filter(Number.isFinite)
  const reloadedAt = reloadInfo && reloadInfo.lastReloadAt ? Date.parse(reloadInfo.lastReloadAt) : NaN
  if (evalTimes.length && Number.isFinite(reloadedAt) && Math.max(...evalTimes) < reloadedAt) {
    addIssue('evalStale', 'warn', `${t.evalSummary} · ${t.evalStale}`, 'eval')
  }
  if (autoState && autoState.conflict) addIssue('autoConflict', 'warn', `${t.autoConflict} · ${t.autoPending}`, 'configReload')
  if (autoState && autoState.status === 'failed') {
    addIssue('autoFailed', 'fail', `${t.autoFailed}${autoState.stopped && autoState.stopped.error ? ` · ${autoState.stopped.error}` : ''}`, 'configReload')
  } else if (autoState && autoState.status === 'pending' && !autoState.conflict) {
    addIssue('autoPending', 'warn', t.autoPending, 'configReload')
  }
  if (insights && insights.error) addIssue('insightsError', 'warn', `${t.observability} · ${insights.error}`, 'observability')
  for (const alert of (insights && insights.alerts) || []) {
    addIssue('insight-' + alert.id, alert.level === 'fail' ? 'fail' : 'warn', `${t[alert.key] || t.observability}${alert.value ? ` · ${alert.value}` : ''}`, alert.target || 'observability')
  }
  issues.sort((a, b) => (a.severity === 'fail' ? 0 : 1) - (b.severity === 'fail' ? 0 : 1))
  const allGood = !pending && doctorOk && !evalFail && !evalEmpty && !issues.length
  const setupSection = h('section', { className: 'wf-section' },
    h('div', { className: 'wf-section-head' },
      h('h3', { className: 'wf-h3', tabIndex: -1, 'data-jump': 'setup' }, t.setup),
      h('div', { className: 'wf-actions' },
        h('button', { className: 'wf-btn', disabled: busy, onClick: actions.loadDoctor }, t.doctorRefresh),
        h('button', { className: 'wf-btn', disabled: busy, onClick: actions.probeModel }, t.testModel),
        h('button', { className: 'wf-btn', disabled: busy, onClick: actions.copyScopeTemplate }, t.copyScopeTemplate),
      ),
    ),
    h('div', { className: 'wf-setup-list' },
      setup.steps.map((step) => h('div', { key: step.id, className: 'wf-setup-step' },
        h('span', { className: 'wf-badge' + (step.level === 'ok' ? ' on' : step.level === 'warn' ? ' warn' : '') }, `${t[step.key] || step.key} · ${t[step.level] || step.level}`),
        step.detail ? h('span', { className: 'wf-muted' }, step.detail) : null,
      )),
    ),
    probe
      ? h('div', { className: probe.error ? 'wf-alert' : 'wf-muted' }, probe.error || `${t.probeDone}: ${probe.backend || ''} · ${probe.chars ?? 0} ${t.chars}${probe.elapsedMs != null ? ` · ${probe.elapsedMs}ms` : ''}`)
      : null,
    setup.files ? h('div', { className: 'wf-muted wf-adv' }, `${t.advanced}: ${[...new Set(Object.values(setup.files).filter(Boolean))].join(' · ')}`) : null,
    doctor && doctor.config && Array.isArray(doctor.config.warnings) && doctor.config.warnings.length
      ? h('div', { className: 'wf-alert' }, `${t.configWarnings} · ${doctor.config.warnings.join('; ')}`)
      : null,
    doctor && doctor.error ? h('div', { className: 'wf-alert' }, `${t.doctorError} · ${doctor.error}`) : null,
  )
  const packSection = packInfo
    ? h('section', { className: 'wf-section' },
        h('div', { className: 'wf-section-head' },
          h('h3', { className: 'wf-h3', tabIndex: -1, 'data-jump': 'pack' }, t.policyPack),
          h('span', { className: 'wf-badge on' }, `${packInfo.id}@${packInfo.version}`),
          h('span', { className: 'wf-muted' }, packInfo.source || ''),
        ),
        h('div', { className: 'wf-muted' }, `${t.strategy}: ${packInfo.rules?.enforce ? t.gateOn : t.gateOff} · ${t.retries}: ${packInfo.rules?.retryAttempts ?? '—'} · ${t.scope}: ${packInfo.scope?.targets?.mode ?? '—'} · ${t.categories}: ${(packInfo.categories?.hardDeny || []).length}/${(packInfo.categories?.alwaysAllow || []).length}`),
      )
    : null
  const gateSection = h('section', { className: 'wf-section' },
    h('div', { className: 'wf-section-head' },
      h('h3', { className: 'wf-h3', tabIndex: -1, 'data-jump': 'gate' }, t.gate),
      h('span', { className: 'wf-badge' + (gateOn ? ' on' : '') }, `${t.gate} · ${gateOn ? t.gateOn : t.gateOff}`),
      gateSummary.mode ? h('span', { className: 'wf-muted' }, `${t.mode}: ${gateSummary.mode}`) : null,
      arm && arm.section === false
        ? h('span', { className: 'wf-alert' }, `${t.armSectionMissing} ${arm.sectionReason || ''}`)
        : null,
    ),
    h('div', { className: 'wf-row center' },
      h('input', {
        className: 'wf-input wf-grow', 'aria-label': t.gatePlaceholder,
        value: gateGoal,
        placeholder: t.gatePlaceholder,
        onChange: (e) => setGateGoal(e.target.value),
      }),
      h('button', { className: 'wf-btn primary', disabled: busy || !gateGoal.trim(), onClick: actions.testGate }, t.test),
    ),
    gateResult ? h('div', { className: gateResult.allow ? 'wf-muted' : 'wf-alert' }, `${gateResult.allow ? t.allowed : t.denied} · ${gateResult.code || ''}`) : null,
  )
  const policySection = h('section', { className: 'wf-section' },
    h('div', { className: 'wf-section-head' },
      h('h3', { className: 'wf-h3', tabIndex: -1, 'data-jump': 'policy' }, t.policy),
      h('div', { className: 'wf-actions' },
        h('button', { className: 'wf-btn primary', disabled: busy, onClick: actions.savePolicy }, t.save),
      ),
    ),
    h('div', { className: 'wf-grid compact' },
      (() => {
        const current = String((policy && policy.strategy) || 'portable')
        const strategies = [['portable', 'portable'], ['off', 'off']]
        if (current.startsWith('research:') && !strategies.some(([value]) => value === current)) strategies.push([current, current])
        return field(t.strategy, selectEl(current, strategies, (value) => {
          setPolicy((prev) => ({ ...prev, strategy: value }))
          autoApply('policy', { patch: { strategy: value } })
        }, { disabled: busy }))
      })(),
      ...(String((policy && policy.strategy) || '').startsWith('research:') ? [
        field(t.goal, textInput(policy.goal, (value) => setPolicy((prev) => ({ ...prev, goal: value })), 'auto', 'text', { onBlur: () => autoApply('policy', { patch: { goal: policy.goal } }) })),
        field(t.seed, numberInput(policy.seed, (value) => setPolicy((prev) => ({ ...prev, seed: value })), 0, 100000000, { onBlur: () => autoApply('policy', { patch: { seed: Number(policy.seed) || 0 } }) })),
        field(t.ticketMode, selectEl(policy.ticketMode, [
          ['none', 'none'],
          ['label', 'label'],
          ['neutral', 'neutral'],
          ['numeric', 'numeric'],
        ], (value) => {
          setPolicy((prev) => ({ ...prev, ticketMode: value }))
          autoApply('policy', { patch: { ticketMode: value } })
        }, { disabled: busy })),
      ] : []),
    ),
  )
  const presetsSection = h('section', { className: 'wf-section' },
    h('div', { className: 'wf-section-head' },
      h('h3', { className: 'wf-h3', tabIndex: -1, 'data-jump': 'presets' }, t.presets),
      h('div', { className: 'wf-actions' },
        h('button', {
          className: 'wf-btn',
          disabled: busy || !preset.name.trim() || preset.name === 'route',
          onClick: actions.savePreset,
        }, t.save),
        h('button', {
          className: 'wf-btn danger',
          disabled: busy || !preset.name.trim() || preset.name === 'route',
          onClick: actions.deletePreset,
        }, t.delete),
      ),
    ),
    h('div', { className: 'wf-grid compact' },
      field(t.preset, selectEl(presetActive && presetActive.name ? presetActive.name : preset.name, presets.map((p) => [
        p.name,
        `${p.name}${p.editable ? ` · ${t.local}` : ''}`,
      ]), (value) => actions.selectPreset(value), { disabled: busy })),
      field(t.mode, selectEl(preset.mode, modes, (value) => {
        setPreset((prev) => ({ ...prev, mode: value }))
        if (preset.name && preset.name !== 'route' && String(preset.text).trim()) {
          autoApply('preset-save', { name: preset.name, text: preset.text, mode: value })
        }
      }, { disabled: busy })),
      field(t.name, textInput(preset.name, (value) => setPreset((prev) => ({ ...prev, name: value })), 'name')),
    ),
    h('textarea', {
      className: 'wf-text', 'aria-label': t.presets,
      value: preset.text,
      onChange: (e) => setPreset((prev) => ({ ...prev, text: e.target.value })),
      onBlur: () => {
        if (preset.name && preset.name !== 'route' && String(preset.text).trim()) {
          autoApply('preset-save', { name: preset.name, text: preset.text, mode: preset.mode })
        }
      },
    }),
    h('div', { className: 'wf-muted' }, `${preset.text.length} ${t.chars}${presetDir ? ` · ${presetDir}` : ''}`),
  )
  const scopesSection = h('section', { className: 'wf-section' },
    h('div', { className: 'wf-section-head' },
      h('h3', { className: 'wf-h3', tabIndex: -1, 'data-jump': 'scopes' }, t.scopes),
    ),
    h('div', { className: 'wf-row' },
      field(t.scopeLevel, selectEl(scopeLevel, [['instance', 'instance'], ['workspace', 'workspace'], ['agent', 'agent'], ['session', 'session']], setScopeLevel, { disabled: busy, 'aria-label': t.scopeLevel })),
      field(t.scopeId, textInput(scopeId, setScopeId, 'agent-id')),
      field(t.scopeArmed, selectEl(scopeArmed, [['inherit', t.inherit], ['on', t.armed], ['off', t.disarmed]], (value) => {
        setScopeArmed(value)
        scopeAuto({ armed: value })
      }, { disabled: busy, 'aria-label': t.scopeArmed })),
      field(t.scopePreset, textInput(scopePreset, setScopePreset, 'route', 'text', { onBlur: () => scopeAuto({ preset: scopePreset }) })),
    ),
    h('div', { className: 'wf-row' },
      field(t.limitRequestsPerMinute, numberInput(scopeRequestsPerMinute, setScopeRequestsPerMinute, 0, undefined, { onBlur: () => scopeAuto({ requestsPerMinute: scopeRequestsPerMinute }) })),
      field(t.limitMaxConcurrentRequests, numberInput(scopeMaxConcurrentRequests, setScopeMaxConcurrentRequests, 0, undefined, { onBlur: () => scopeAuto({ maxConcurrentRequests: scopeMaxConcurrentRequests }) })),
      field(t.limitMaxTargetCallsPerWindow, numberInput(scopeMaxTargetCallsPerWindow, setScopeMaxTargetCallsPerWindow, 0, undefined, { onBlur: () => scopeAuto({ maxTargetCallsPerWindow: scopeMaxTargetCallsPerWindow }) })),
      field(t.limitWindowSeconds, numberInput(scopeWindowSeconds, setScopeWindowSeconds, 1, undefined, { onBlur: () => scopeAuto({ windowSeconds: scopeWindowSeconds }) })),
    ),
    h('div', { className: 'wf-row' },
      field(t.limitMaxBytes, numberInput(scopeMaxBytes, setScopeMaxBytes, 0, undefined, { onBlur: () => scopeAuto({ maxBytes: scopeMaxBytes }) })),
      field(t.limitMaxConcurrentRuns, numberInput(scopeMaxConcurrentRuns, setScopeMaxConcurrentRuns, 0, undefined, { onBlur: () => scopeAuto({ maxConcurrentRuns: scopeMaxConcurrentRuns }) })),
      field(t.limitDenyMode, selectEl(scopeDenyMode, [['inherit', t.inherit], ['reject', t.denyReject], ['queue', t.denyQueue]], (value) => {
        setScopeDenyMode(value)
        scopeAuto({ denyMode: value })
      }, { disabled: busy, 'aria-label': t.limitDenyMode })),
    ),
    h('div', { className: 'wf-row center' },
      h('button', { className: 'wf-btn primary', disabled: busy || !String(scopeId).trim() || (scopeArmed === 'inherit' && !String(scopePreset).trim() && !limitDraft), onClick: actions.saveScope }, t.saveScope),
      h('button', { className: 'wf-btn danger', disabled: busy || !String(scopeId).trim(), onClick: actions.clearScope }, t.clearScope),
    ),
    scopeEntries.length
      ? h('div', { className: 'wf-list' },
          scopeEntries.map((entry) => h('div', { key: entry.auditId, className: 'wf-list-row wf-muted' },
            `${entry.level}:${entry.id}${entry.patch && entry.patch.armed !== undefined ? ` · ${t.armed}=${entry.patch.armed}` : ''}${entry.patch && entry.patch.policy && entry.patch.policy.preset ? ` · ${t.presetActive}=${entry.patch.policy.preset}` : ''}${entry.patch && entry.patch.limits ? ` · ${t.scopeLimits}` : ''}`,
          )),
        )
      : h('div', { className: 'wf-empty' }, t.noScopes),
    h('div', { className: 'wf-section-head' },
      h('h3', { className: 'wf-h3' }, t.limitsUsage),
      h('span', { className: 'wf-muted' }, limitsStorageLabel),
    ),
    limitEntries.length
      ? h('div', { className: 'wf-list' },
          limitEntries.map((entry) => h('div', { key: entry.auditId, className: 'wf-list-row wf-muted' },
            `${entry.level}:${entry.id} · ${limitSummary(entry)}${usageSummary(entry) ? ` · ${usageSummary(entry)}` : ''}`,
          )),
        )
      : null,
    limitTracked.length
      ? h('div', { className: 'wf-list' },
          limitTracked.map((row) => h('div', { key: row.key, className: 'wf-list-row wf-muted wf-mono' },
            `${row.key}${trackedSummary(row) ? ` · ${trackedSummary(row)}` : ''}`,
          )),
        )
      : h('div', { className: 'wf-empty' }, t.noLimits),
  )
  const configSection = h('section', { className: 'wf-section' },
    h('div', { className: 'wf-section-head' },
      h('h3', { className: 'wf-h3', tabIndex: -1, 'data-jump': 'configReload' }, t.configReload),
      h('span', { className: 'wf-badge' + (reloadInfo && reloadInfo.watching ? ' on' : '') }, reloadInfo && reloadInfo.watching ? t.configWatching : t.configManual),
      autoLabel ? h('span', { className: 'wf-badge' + (autoState.status === 'applied' ? ' on' : autoState.status === 'failed' ? ' warn' : '') }, autoLabel) : null,
      h('span', { className: 'wf-muted' }, `${t.configRevision} ${reloadInfo ? reloadInfo.revision : 0}`),
      h('div', { className: 'wf-actions' },
        h('button', { className: 'wf-btn', disabled: busy || !(autoState && autoState.undoAvailable), onClick: actions.undoAuto }, t.undoAuto),
        h('button', { className: 'wf-btn', disabled: busy || !(autoState && autoState.restoreAvailable), onClick: actions.restoreAuto }, t.restoreLastGood),
        autoState && autoState.conflict ? h('button', { className: 'wf-btn primary', disabled: busy, onClick: actions.retryAuto }, t.retryApply) : null,
        h('button', { className: 'wf-btn', disabled: busy, onClick: actions.previewConfig }, t.configPreview),
        h('button', { className: 'wf-btn primary', disabled: busy, onClick: actions.reloadConfig }, t.configApply),
      ),
    ),
    autoState && autoState.conflict ? h('div', { className: 'wf-alert' }, `${t.autoConflict} · ${autoState.conflict.reason || ''}`) : null,
    autoState && (autoState.status === 'failed' || autoState.stopped) ? h('div', { className: 'wf-alert' }, `${t.autoFailed}${autoState.stopped && autoState.stopped.error ? ` · ${autoState.stopped.error}` : ''}`, autoState.stopped ? h('button', { type: 'button', className: 'wf-btn', disabled: busy, onClick: actions.recoverAuto }, t.recoverSettings) : null) : null,
    reloadInfo && reloadInfo.lastError ? h('div', { className: 'wf-alert' }, `${t.configError} · ${reloadInfo.lastError}`) : null,
    reloadInfo && reloadInfo.lastReloadAt ? h('div', { className: 'wf-muted' }, `${t.configLastReload}: ${reloadInfo.lastReloadAt}${reloadInfo.lastReason ? ` (${reloadInfo.lastReason})` : ''}`) : null,
    autoState && autoState.history && autoState.history.length ? h('div', { className: 'wf-muted' }, `${t.configChanges}: ${autoState.history.slice(-5).reverse().map((item) => `${compactTime(item.at)} ${item.kind}${item.authority ? ` (${item.authority})` : ''}`).join(' · ')}`) : null,
    rawConfig
      ? h('div', { className: 'wf-stack' },
          field(t.rawConfig, h('textarea', {
            className: 'wf-text wf-mono', value: rawConfig.text || '',
            'aria-label': t.rawConfig,
            onChange: (e) => setRawConfig && setRawConfig((prev) => ({ ...(prev || {}), text: e.target.value })),
          })),
          h('button', { type: 'button', className: 'wf-btn primary', disabled: busy || !String(rawConfig.text || '').trim(), onClick: () => actions.rawConfig && actions.rawConfig(rawConfig.text) }, t.save),
        )
      : null,
    h('div', { className: 'wf-section-head' },
      h('h3', { className: 'wf-h3' }, t.autoExceptions),
      autoState ? h('span', { className: 'wf-badge' + (autoEnabled ? ' on' : '') }, autoEnabled ? t.autoApply : t.off) : null,
    ),
    (autoState && autoState.exceptions || []).length
      ? h('div', { className: 'wf-list' },
          autoState.exceptions.map((entry) => h('button', {
            key: entry.path, type: 'button', className: 'wf-run-item', disabled: busy,
            onClick: () => actions.setAutoException && actions.setAutoException(entry.path, 'auto'),
          }, `${entry.path}${entry.exists === false ? ` · ${t.none}` : ''} · ${t.allowAuto}`)),
        )
      : h('div', { className: 'wf-muted' }, t.none),
    configPreview
      ? (configChanges.length
          ? h('div', { className: 'wf-list' },
              h('div', { className: 'wf-list-row wf-muted' }, `${t.configChanges} (${configChanges.length})`),
              configChanges.map((entry) => h('div', { key: entry.path, className: 'wf-list-row wf-muted wf-mono' }, `${entry.path}: ${JSON.stringify(entry.before)} -> ${JSON.stringify(entry.after)}`)),
            )
          : h('div', { className: 'wf-muted' }, t.configNoChanges))
      : null,
  )
  const planSection = h('section', { className: 'wf-section' },
    h('div', { className: 'wf-section-head' },
      h('h3', { className: 'wf-h3', tabIndex: -1, 'data-jump': 'plan' }, t.policyPlan),
      h('span', { className: 'wf-muted' }, t.policyPlanApplied),
      h('div', { className: 'wf-actions' },
        h('button', { className: 'wf-btn', disabled: busy, onClick: () => actions.loadPolicyPlan({ scope: auditScope || '' }) }, t.loadPolicyPlan),
        h('button', { className: 'wf-btn', disabled: busy, onClick: actions.simulatePolicy }, t.simulatePolicy),
      ),
    ),
    plan
      ? h('div', { className: 'wf-list' },
          h('div', { className: 'wf-list-row wf-muted' }, `${t.armed}: ${plan.armed ? t.armed : t.disarmed} · ${t.policy}: ${plan.policy?.strategy || '—'} · ${t.presetActive}: ${plan.policy?.preset || '—'} · ${t.instance}: ${plan.context?.instance || '—'}`),
          plan.policyPack ? h('div', { className: 'wf-list-row wf-muted' }, `${t.policyPack}: ${plan.policyPack.id || '—'}@${plan.policyPack.version ?? '—'}`) : null,
          plan.applied && Object.keys(plan.applied).length
            ? h('div', { className: 'wf-list-row wf-muted wf-mono' }, `${t.policyPlanApplied}: ${JSON.stringify(plan.applied)}`)
            : h('div', { className: 'wf-list-row wf-muted' }, t.configNoChanges),
          plan.warnings && plan.warnings.length ? h('div', { className: 'wf-list-row wf-alert' }, plan.warnings.join('; ')) : null,
        )
      : h('div', { className: 'wf-empty' }, t.policyPlanEmpty),
  )
  const observabilitySection = h('section', { className: 'wf-section' },
    h('div', { className: 'wf-section-head' },
      h('h3', { className: 'wf-h3', tabIndex: -1, 'data-jump': 'observability' }, t.observability),
      h('div', { className: 'wf-actions' },
        h('button', { className: 'wf-btn', disabled: busy, onClick: () => actions.loadObservability() }, t.loadObservability),
      ),
    ),
    observability
      ? h('div', { className: 'wf-stack' },
          h('div', { className: 'wf-metric-strip' },
            metric(t.forecastSpend, `$${observability.forecast?.costUsd ?? 0}`, 'spend'),
            metric(t.forecastTokens, formatCount(observability.forecast?.tokens?.total ?? 0), 'tokens'),
            metric(t.forecastBurn, `$${observability.forecast?.burnRateUsdPerHour ?? 0}/h`, 'burn'),
            metric(t.sloStatus, observability.slo?.status || '—', 'slo'),
          ),
          h('div', { className: 'wf-obs-grid' },
            h('div', null,
              h('div', { className: 'wf-kicker', style: { marginBottom: 4 } }, t.budgetForecast),
              (observability.budgets || []).length
                ? h('div', { className: 'wf-list' },
                    observability.budgets.map((budget) => h('div', { key: budget.scope || 'host', className: 'wf-list-row wf-muted wf-mono' },
                      `${budget.scope || 'host'}: ${t.budgetUsed} $${budget.usedUsd}/${budget.limitUsd} · ${t.budgetRemaining} $${budget.remainingUsd} · ${t.budgetExhaustAt} ${budget.projectedExhaustAt || '—'} · ${budget.risk}`,
                    )),
                  )
                : h('div', { className: 'wf-muted' }, t.noBudget),
            ),
            h('div', null,
              h('div', { className: 'wf-kicker', style: { marginBottom: 4 } }, t.topScopes),
              (observability.topScopes || []).length
                ? h('div', { className: 'wf-list' },
                    observability.topScopes.slice(0, 5).map((scope) => h('div', { key: scope.scope, className: 'wf-list-row wf-muted wf-mono' },
                      `${scope.scope}: ${scope.requests} req · ${scope.tokens?.total ?? 0} tokens · $${scope.costUsd}`,
                    )),
                  )
                : null,
            ),
          ),
        )
      : h('div', { className: 'wf-empty' }, t.observabilityEmpty),
    policySimulation
      ? h('div', { className: 'wf-list', style: { marginTop: 18 } },
          h('div', { className: 'wf-list-row wf-muted' }, `${t.policySimulation}: ${t.policyImpactAffected} ${policySimulation.impact?.affectedRequests ?? 0} · ${t.forecastSpend} $${policySimulation.forecast?.costUsd ?? 0}`),
          (policySimulation.impact?.limitChanges || []).map((change) => h('div', { key: change.scope, className: 'wf-list-row wf-muted wf-mono' },
            `${change.scope}: ${change.fields.join(', ')}`,
          )),
          (policySimulation.warnings || []).length ? h('div', { className: 'wf-list-row wf-alert' }, policySimulation.warnings.join('; ')) : null,
        )
      : null,
  )
  const evalSection = evalItems.length || baseline
    ? h('section', { className: 'wf-section' },
        h('div', { className: 'wf-section-head' },
          h('h3', { className: 'wf-h3', tabIndex: -1, 'data-jump': 'eval' }, t.evalSummary),
        ),
        baseline
          ? h('div', { className: 'wf-muted wf-mono' }, `${t.evalBaseline}: ${baseline.schema || '—'} · ${baseline.entries ?? '—'} ${t.entries} · ${baseline.rows ?? '—'} ${t.baselineRows} · ${t.baselineKernel} ${baseline.kernelVersion || '—'}${baseline.at ? ` · ${compactTime(baseline.at)}` : ''}`)
          : h('div', { className: 'wf-empty' }, t.evalNoBaseline),
        h('div', { className: 'wf-list' },
          evalItems.map((item) => h('div', { key: item.id, className: 'wf-list-row wf-muted' },
            `${item.id}: ${item.ok === true ? t.ok : item.ok === false ? t.fail : '—'}${item.entries != null ? ` · ${item.entries} ${t.entries}` : ''}${item.runs != null ? ` · ${item.runs} ${t.runs}` : ''}${item.fixture ? ` · ${t.evalScenario} ${item.fixture}` : ''}${item.checks != null ? ` · ${t.scenarioChecks} ${item.checks}` : ''}${item.failed != null ? ` · ${t.scenarioFailed} ${item.failed}` : ''}${item.at ? ` · ${compactTime(item.at)}` : ''}`,
          )),
        ),
      )
    : null
  const panelProps = { className: 'wf-view', role: 'tabpanel', id: 'wf-panel-ctl', 'aria-labelledby': 'wf-tab-ctl' }
  if (!settingsAdvanced) return h('div', panelProps,
    h('section', { className: 'wf-section' },
      h('div', { className: 'wf-section-head' },
        h('h3', { className: 'wf-h3', tabIndex: -1 }, t.status),
        h('button', { type: 'button', className: 'wf-btn', 'data-focus': 'open-advanced', onClick: () => openSettings('', 'open-advanced') }, t.advancedSettings),
      ),
      h('div', { className: 'wf-metric-strip' },
        metric(t.gate, gateOn ? t.gateOn : t.gateOff, 'gate'),
        metric(t.stepArm, arm ? (arm.armed ? t.armed : t.disarmed) : '—', 'arm'),
        metric(t.presetActive, (presetActive && presetActive.name) || (arm && arm.policy && arm.policy.preset) || '—', 'preset'),
        metric(t.policy, (arm && arm.policy && arm.policy.strategy) || '—', 'policy'),
        metric(t.configReload, configMetricValue, 'reload'),
      ),
      h('div', { className: 'wf-row center wf-auto-line' },
        h('label', { className: 'wf-switch' },
          h('input', {
            type: 'checkbox', role: 'switch', checked: autoEnabled, 'aria-checked': autoEnabled,
            disabled: busy || !autoState,
            onChange: (e) => actions.setAutoApply && actions.setAutoApply(e.target.checked),
          }),
          h('span', null, t.autoApply),
        ),
        autoBadge ? h('span', { className: 'wf-badge' + (autoEnabled && autoState.status === 'applied' ? ' on' : autoEnabled && autoState.status === 'failed' ? ' warn' : ''), role: 'status', 'aria-live': 'polite' }, autoBadge) : null,
        h('button', { type: 'button', className: 'wf-btn', disabled: busy || !(autoState && autoState.undoAvailable), onClick: actions.undoAuto }, t.undoAuto),
      ),
    ),
    h('section', { className: 'wf-section' },
      h('h3', { className: 'wf-h3' }, t.attention),
      pending ? h('div', { className: 'wf-muted', role: 'status' }, t.loading)
        : allGood ? h('div', { className: 'wf-muted' }, t.allGood)
        : h('div', { className: 'wf-list' }, issues.map((issue) => h('button', { key: issue.id, type: 'button', className: 'wf-run-item', 'data-severity': issue.severity, 'data-focus': 'issue-' + issue.id, onClick: () => openSettings(issue.target, 'issue-' + issue.id) }, `${t[issue.severity] || issue.severity} · ${issue.text}`))),
    ),
    observability && observability.forecast
      ? h('div', { className: 'wf-muted' }, `${t.forecastSpend} $${observability.forecast.costUsd ?? 0} · ${t.forecastBurn} $${observability.forecast.burnRateUsdPerHour ?? 0}/h`)
      : null,
  )
  return h('div', panelProps,
    h('div', { className: 'wf-section-head' },
      h('h3', { className: 'wf-h3', tabIndex: -1 }, t.advancedSettings),
      h('button', { type: 'button', className: 'wf-btn', onClick: closeSettings }, t.simpleView),
    ),
    h('nav', { className: 'wf-index', 'aria-label': t.tabControl },
      ['setup', ...(packInfo ? ['pack'] : []), 'gate', 'policy', 'presets', 'scopes', 'configReload', 'plan', 'observability', ...(evalSection ? ['eval'] : [])].map(key =>
        h('button', { type: 'button', key, onClick: e => {
          const nav = e.currentTarget.parentElement
          const title = nav.parentElement.querySelector('[data-jump="' + key + '"]')
          title.style.scrollMarginTop = nav.offsetHeight + 14 + 'px'
          title.focus({ preventScroll: true })
          title.scrollIntoView({ block: 'start' })
        } }, ({ pack: t.policyPack, plan: t.policyPlan, eval: t.evalSummary }[key] || t[key])),
      ),
    ),
    setupSection,
    packSection,
    h('div', { className: 'wf-split' },
      h('div', { className: 'wf-stack' }, gateSection, policySection),
      presetsSection,
    ),
    scopesSection,
    h('div', { className: 'wf-split' }, configSection, planSection),
    observabilitySection,
    evalSection,
  )
}
