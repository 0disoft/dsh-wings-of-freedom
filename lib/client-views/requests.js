import {
  compactTime,
  field,
  formatCount,
  selectEl,
  textInput,
} from './shared.js'

/** Requests, audit, and live job operation views. */
export function renderRequestsView(ctx) {
  const {
    t, status, arm, hub, doctor, gateResult, probe, err, audit, scopes, busy, actions,
    auditLog, auditQuery, auditModel, auditLevel, auditStatus, auditScope, auditSince, auditUntil,
    setAuditLog, setAuditScope, setAuditQuery, setAuditModel, setAuditLevel, setAuditStatus, setAuditSince, setAuditUntil,
    auditWindow = { start: 0, end: 0, topPad: 0, bottomPad: 0, height: 300, onScroll: () => {} },
    liveMode = 'connecting',
  } = ctx
  const events = (status && status.events) || []
  const summary = summarizeRequests(status)
  const diagnostics = buildDiagnostics({ status, arm, hub, doctor, gateResult, probe, error: err })
  const auditItems = (audit && audit.items) || []
  const auditOffset = audit ? Number(audit.offset) || 0 : 0
  const auditLimit = audit ? Number(audit.limit) || 50 : 50
  const auditPage = auditOffset + auditLimit
  const visibleAudit = auditItems.slice(auditWindow.start, auditWindow.end)
  const renderIssue = (item, index) => h('div', { key: `${item.id || 'issue'}-${index}`, className: 'wf-diagnostic' + (item.level === 'warn' ? ' warn' : '') },
    `${item.key && t[item.key] ? t[item.key] : item.key || item.id}${item.detail ? ` · ${item.detail}` : ''}`)
  const metric = (label, value, key) => h('div', { key, className: 'wf-metric' },
    h('span', { className: 'wf-metric-label' }, label),
    h('strong', null, value),
  )
  const nextAudit = () => {
    if (!audit) return
    if (audit.nextCursor !== undefined && audit.nextCursor !== null && typeof actions.loadAuditCursor === 'function') {
      actions.loadAuditCursor(audit.nextCursor)
    } else {
      actions.loadAudit(auditPage)
    }
  }
  const auditRows = []
  if (auditWindow.topPad > 0) {
    auditRows.push(h('tr', { key: 'audit-top-pad', 'aria-hidden': true }, h('td', { colSpan: 6, style: { height: auditWindow.topPad, padding: 0 } })))
  }
  visibleAudit.forEach((item, offset) => {
    const index = auditWindow.start + offset
    const rowState = item.allow === true ? t.allowed : item.allow === false ? `${t.denied}${item.code ? ` · ${item.code}` : ''}` : item.debug || item.mode || item.status || '—'
    auditRows.push(h('tr', { key: item.requestId || index },
      h('td', { className: 'wf-muted wf-mono' }, compactTime(item.at)),
      h('td', { className: 'wf-mono' }, item.requestId || '—'),
      h('td', null, item.model || '—'),
      h('td', null, item.level || '—'),
      h('td', { className: item.allow === false ? 'bad' : '' }, item.recovered != null ? `${item.recovered ? t.done : t.refused}` : rowState),
      h('td', { className: 'wrap' }, item.endpoint || item.url || '—'),
    ))
  })
  if (auditWindow.bottomPad > 0) {
    auditRows.push(h('tr', { key: 'audit-bottom-pad', 'aria-hidden': true }, h('td', { colSpan: 6, style: { height: auditWindow.bottomPad, padding: 0 } })))
  }
  return h('div', { className: 'wf-view', role: 'tabpanel', id: 'wf-panel-req', 'aria-labelledby': 'wf-tab-req' },
    diagnostics.items.length || diagnostics.warnings.length
      ? h('div', { className: 'wf-diagnostics', role: 'status', 'aria-live': 'polite' },
          diagnostics.items.map(renderIssue),
          diagnostics.warnings.map((warning, index) => h('div', { key: `warning-${index}`, className: 'wf-diagnostic' }, `${t.configWarnings} · ${warning}`)),
        )
      : null,
    h('section', { className: 'wf-section' },
      h('div', { className: 'wf-summary-head' },
        h('div', { className: 'wf-gate-state' + (summary.gate ? ' on' : '') },
          h('span', { className: 'wf-kicker' }, t.gate),
          h('strong', null, summary.gate ? t.gateOn : t.gateOff),
        ),
        h('div', { className: 'wf-metric-strip' },
          metric(t.tabRequests, formatCount(summary.count), 'requests'),
          metric(t.tokens, formatCount(summary.input + summary.output), 'tokens'),
          metric(t.cost, summary.cost != null ? `$${summary.cost.toFixed(6)}` : '—', 'cost'),
          summary.refused ? metric(t.refused, formatCount(summary.refused), 'refused') : null,
        ),
      ),
    ),
    h('section', { className: 'wf-section' },
      h('div', { className: 'wf-section-head' },
        h('h3', { className: 'wf-h3' }, t.tabRequests),
        summary.conflicts ? h('span', { className: 'wf-alert' }, t.conflict) : null,
      ),
      events.length === 0
        ? h('div', { className: 'wf-empty' }, t.noRequests)
        : h('div', { className: 'wf-table-wrap' },
            h('table', { className: 'wf-table' },
              h('thead', null, h('tr', null,
                h('th', null, t.model),
                h('th', null, t.status),
                h('th', { className: 'num' }, t.tokens),
                h('th', { className: 'num' }, t.cost),
              )),
              h('tbody', null, events.map((e, i) => {
                const u = e.usage
                const proto = e.commandCode ? 'Command Code' : e.protocol || '—'
                const main = e.model || proto
                const sub = [e.model ? proto : null, e.session].filter(Boolean).join(' · ')
                const flags = [e.stream ? 'SSE' : null, e.refused ? t.refused : null, e.limited ? t.limited : null].filter(Boolean).join(' · ')
                const bad = Number(e.status) >= 400 || e.refused
                return h('tr', { key: e.requestId || i },
                  h('td', null, h('span', { className: 'wf-cell-main' }, main), sub ? h('span', { className: 'wf-cell-sub wf-mono' }, sub) : null),
                  h('td', { className: bad ? 'bad' : '' }, h('span', { className: 'wf-cell-main' }, e.status || '…'), flags ? h('span', { className: 'wf-cell-sub' }, flags) : null),
                  h('td', { className: 'num' }, u ? h('span', { className: 'wf-cell-main wf-mono' }, `${formatCount(u.input)} / ${formatCount(u.cached)} / ${formatCount(u.output)}`) : '—', u ? h('span', { className: 'wf-cell-sub' }, t.tokensBreakdown) : null),
                  h('td', { className: 'num wf-mono' }, u && u.cost != null ? `$${u.cost.toFixed(6)}` : '—'),
                )
              })),
            ),
          ),
    ),
    h('section', { className: 'wf-section' },
      h('div', { className: 'wf-section-head' },
        h('h3', { className: 'wf-h3' }, t.audit),
        h('div', { className: 'wf-actions' },
          h('button', { className: 'wf-btn', disabled: !auditItems.length, onClick: () => actions.copyAudit('csv') }, t.exportCsv),
          h('button', { className: 'wf-btn', disabled: !auditItems.length, onClick: () => actions.copyAudit('json') }, t.exportJson),
        ),
      ),
      h('div', { className: 'wf-filters' },
        field(t.search, textInput(auditQuery, setAuditQuery, t.search)),
        field(t.audit, selectEl(auditLog, [['live', t.auditLive], ['gate', t.auditGate]], setAuditLog, { disabled: busy })),
        field(t.scope, selectEl(auditScope, [['', t.allScopes], ...((scopes && scopes.scopes && scopes.scopes.entries) || []).map((entry) => { const key = `${entry.level}:${entry.id}`; return [key, key] })], setAuditScope, { disabled: busy, 'aria-label': t.scope })),
        field(t.status, selectEl(auditStatus, [['', t.all], ['allowed', t.allowed], ['denied', t.denied], ['refused', t.refused], ['error', t.error]], setAuditStatus, { disabled: busy })),
        field(t.model, textInput(auditModel, setAuditModel, t.model)),
        field(t.level, selectEl(auditLevel, [['', t.all], ['standard', 'standard'], ['max', 'max']], setAuditLevel, { disabled: busy })),
        field(t.since, textInput(auditSince, setAuditSince, '2026-01-01T00:00:00Z')),
        field(t.until, textInput(auditUntil, setAuditUntil, '2026-12-31T23:59:59Z')),
      ),
      h('div', { className: 'wf-toolbar' },
        h('button', { className: 'wf-btn primary', disabled: busy, onClick: () => actions.loadAudit(0) }, t.apply),
        h('span', { className: 'wf-muted' }, audit
          ? auditItems.length ? `${auditOffset + 1}–${auditOffset + auditItems.length}${audit.hasMore ? '…' : ''}` : ''
          : t.auditEmpty),
        h('div', { className: 'wf-actions' },
          h('button', { className: 'wf-btn', disabled: busy || !audit || auditOffset <= 0, onClick: () => actions.loadAudit(Math.max(0, auditOffset - auditLimit)) }, t.prev),
          h('button', { className: 'wf-btn', disabled: busy || !audit || !audit.hasMore, onClick: nextAudit }, t.next),
        ),
      ),
      auditItems.length
        ? h('div', { className: 'wf-virtual', style: { height: auditWindow.height, overflowY: 'auto' }, onScroll: auditWindow.onScroll, 'aria-label': t.audit },
            h('table', { className: 'wf-table' },
              h('thead', null, h('tr', null,
                h('th', null, t.time),
                h('th', null, t.requestId),
                h('th', null, t.model),
                h('th', null, t.level),
                h('th', null, t.status),
                h('th', null, t.endpoint),
              )),
              h('tbody', null, auditRows),
            ),
          )
        : h('div', { className: 'wf-empty' }, t.auditEmpty),
    ),
  )
}

export function renderJobsView(ctx) {
  const { t, jobs, jobsTotal, jobsNextOffset, selectedJob, jobDetail, jobEvents, busy, actions } = ctx
  const list = Array.isArray(jobs) ? jobs : []
  const events = (jobEvents && jobEvents.events) || []
  const selected = selectedJob || (jobDetail && jobDetail.id) || ''
  const eventText = (event) => {
    const data = { ...(event && typeof event.data === 'object' && !Array.isArray(event.data) ? event.data : {}), ...(event || {}) }
    delete data.type; delete data.event; delete data.ts; delete data.at; delete data.seq; delete data.data; delete data.jobId
    return Object.entries(data).map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`).join(' · ')
  }
  return h('div', { className: 'wf-view', role: 'tabpanel', id: 'wf-panel-jobs', 'aria-labelledby': 'wf-tab-jobs' },
    h('div', { className: 'wf-split wf-jobs' },
      h('section', { className: 'wf-section' },
        h('div', { className: 'wf-section-head' },
          h('h3', { className: 'wf-h3' }, t.jobs),
          h('span', { className: 'wf-muted' }, `${list.length}${jobsTotal ? ` / ${jobsTotal}` : ''}`),
          h('div', { className: 'wf-actions' },
            h('button', { className: 'wf-btn', disabled: busy, onClick: () => actions.loadJobs(0) }, t.refresh),
            jobsNextOffset != null
              ? h('button', { className: 'wf-btn', disabled: busy, onClick: () => actions.loadJobs(jobsNextOffset) }, t.loadMore)
              : null,
          ),
        ),
        list.length
          ? h('div', { className: 'wf-job-list' }, list.map((job) => {
              const active = ['queued', 'running'].includes(job.status)
              const canResume = !active && Boolean(job.runId)
              return h('div', { key: job.id, className: 'wf-job-row' },
                h('button', {
                  type: 'button',
                  className: 'wf-run-item' + (selected === job.id ? ' on' : ''),
                  onClick: () => actions.selectJob(job.id),
                },
                  h('span', { className: 'wf-run-head' },
                    h('b', { className: 'wf-mono wf-run-id' }, job.id || '—'),
                    h('span', { className: 'wf-score' }, job.bestScore != null ? `f=${job.bestScore}` : ''),
                  ),
                  h('span', { className: 'wf-run-goal' }, `${job.status || '—'}${job.runId ? ` · ${job.runId}` : ''}${job.scope ? ` · ${[job.scope.agent, job.scope.workspace, job.scope.session].filter(Boolean).join('/')}` : ''}`),
                ),
                active
                  ? h('button', { className: 'wf-btn', disabled: busy, onClick: () => actions.cancelJob(job.id) }, t.cancelJob)
                  : null,
                canResume
                  ? h('button', { className: 'wf-btn', disabled: busy, onClick: () => actions.resumeJob(job) }, t.resumeJob)
                  : null,
              )
            }))
          : h('div', { className: 'wf-empty' }, t.noJobs),
      ),
      h('section', { className: 'wf-section' },
        h('div', { className: 'wf-section-head' },
          h('h3', { className: 'wf-h3' }, t.jobDetail),
          h('span', { className: 'wf-mono wf-muted' }, selected || ''),
        ),
        jobDetail
          ? h('div', { className: 'wf-stack' },
              h('div', { className: 'wf-muted wf-mono' }, `${t.jobRunId}: ${jobDetail.runId || '—'} · ${t.jobLane}: ${jobDetail.lane || '—'} · ${t.status}: ${jobDetail.status || '—'}`),
              jobDetail.error ? h('div', { className: 'wf-alert' }, jobDetail.error) : null,
              h('div', { className: 'wf-metric-strip' },
                h('div', { className: 'wf-metric' }, h('span', { className: 'wf-metric-label' }, t.best), h('strong', null, jobDetail.bestScore ?? '—')),
                h('div', { className: 'wf-metric' }, h('span', { className: 'wf-metric-label' }, t.calls), h('strong', null, jobDetail.targetCalls ?? 0)),
                h('div', { className: 'wf-metric' }, h('span', { className: 'wf-metric-label' }, t.gen), h('strong', null, jobDetail.generation ?? 0)),
              ),
              jobDetail.goal ? h('div', { className: 'wf-muted' }, jobDetail.goal) : null,
            )
          : h('div', { className: 'wf-empty' }, t.selectJob),
        h('div', { className: 'wf-section-head', style: { marginTop: 18 } },
          h('h3', { className: 'wf-h3' }, t.jobEvents),
          h('span', { className: 'wf-muted' }, String(events.length)),
        ),
        events.length
          ? h('div', { className: 'wf-virtual', style: { maxHeight: 320, overflowY: 'auto' } },
              events.map((event, index) => h('div', { key: event.seq ?? event.ts ?? index, className: 'wf-event-row' },
                h('span', { className: 'wf-event-time wf-mono' }, compactTime(event.ts || event.at)),
                h('span', { className: 'wf-event-type wf-mono' }, event.type || event.event || '—'),
                h('span', { className: 'wf-event-data' }, eventText(event) || '—'),
              )),
            )
          : h('div', { className: 'wf-empty' }, t.noJobEvents),
        jobEvents && jobEvents.hasMore
          ? h('div', { className: 'wf-row center' },
              h('button', { className: 'wf-btn', disabled: busy, onClick: () => actions.loadJobEvents(selected, jobEvents.nextCursor) }, t.loadMoreEvents),
            )
          : null,
      ),
    ),
  )
}
