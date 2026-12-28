import {
  compactTime,
  metric,
  field,
  formatCount,
  selectEl,
  textInput,
} from './shared.js'

function requestInspector({ t, requestKey, pickRequest }, events) {
  const key = (e, i) => e.requestId || [e.session, e.at, i].join('/')
  const index = Math.max(0, events.findIndex((e, i) => key(e, i) === requestKey))
  const current = events[index]
  const usage = current.usage
  const protocol = e => e.commandCode ? 'Command Code' : e.protocol || '—'
  const move = e => {
    const row = e.target.closest('button')
    if (!row) return
    const next = e.key === 'ArrowDown' ? row.nextElementSibling : e.key === 'ArrowUp' ? row.previousElementSibling : null
    if (next) {
      e.preventDefault()
      next.focus()
      next.click()
    }
  }
  return h('div', { className: 'wf-inspector' },
    h('div', { className: 'wf-requests', role: 'group', 'aria-label': t.tabRequests, onKeyDown: move },
      events.map((e, i) => h('button', {
        key: key(e, i), type: 'button', className: 'wf-run-item' + (index === i ? ' on' : ''),
        'aria-pressed': index === i, tabIndex: index === i ? 0 : -1, onClick: () => pickRequest(key(e, i)),
      },
        h('span', { className: 'wf-run-head' }, h('b', null, e.model || protocol(e)),
          h('span', { className: Number(e.status) >= 400 || e.refused ? 'wf-alert' : 'wf-score' }, e.status || '…')),
        h('span', { className: 'wf-muted' }, [e.session || e.requestId, e.stream ? 'SSE' : '', e.refused ? t.refused : '', e.limited ? t.limited : ''].filter(Boolean).join(' · ')),
      )),
    ),
    h('dl', { className: 'wf-facts', 'aria-live': 'polite' },
      [
        [t.requestId, current.requestId],
        [t.session, current.session],
        [t.model, [current.model, protocol(current)].filter(Boolean).join(' · ')],
        [t.status, current.status || '…'],
        [t.tokensBreakdown, usage && [usage.input, usage.cached, usage.output].map(formatCount).join(' / ')],
        [t.cost, usage && usage.cost != null ? '$' + usage.cost.toFixed(6) : '—'],
      ].map(([label, value]) => h('div', { key: label }, h('dt', null, label), h('dd', null, value || '—'))),
    ),
  )
}

/** Requests, audit, and live job operation views. */
export function renderRequestsView(ctx) {
  const {
    t, status, arm, hub, doctor, gateResult, probe, err, audit, scopes, busy, actions,
    auditLog, auditQuery, auditModel, auditLevel, auditStatus, auditScope, auditSince, auditUntil,
    setAuditLog, setAuditScope, setAuditQuery, setAuditModel, setAuditLevel, setAuditStatus, setAuditSince, setAuditUntil,
    auditWindow = { start: 0, end: 0, topPad: 0, bottomPad: 0, height: 300, onScroll: () => {} },
    query = '', setQuery, errorsOnly, setErrorsOnly,
  } = ctx
  const events = (status && status.events) || []
  const needle = query.trim().toLowerCase()
  const failed = e => Number(e.status) >= 400
  const matching = needle ? events.filter(e =>
    [e.requestId, e.session, e.model, e.protocol, e.status].some(x => String(x ?? '').toLowerCase().includes(needle))) : events
  const errors = matching.filter(failed)
  const visible = errorsOnly ? errors : matching
  const summary = summarizeRequests({ ...status, events: visible })
  const diagnostics = buildDiagnostics({ status, arm, hub, doctor, gateResult, probe, error: err })
  const auditItems = (audit && audit.items) || []
  const auditOffset = audit ? Number(audit.offset) || 0 : 0
  const auditLimit = audit ? Number(audit.limit) || 50 : 50
  const auditPage = auditOffset + auditLimit
  const visibleAudit = auditItems.slice(auditWindow.start, auditWindow.end)
  const renderIssue = (item, index) => h('div', { key: `${item.id || 'issue'}-${index}`, className: 'wf-diagnostic' + (item.level === 'warn' ? ' warn' : '') },
    `${item.key && t[item.key] ? t[item.key] : item.key || item.id}${item.detail ? ` · ${item.detail}` : ''}`)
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
      h('td', { className: 'wf-mono' }, item.endpoint || item.url || '—'),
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
      h('div', { className: 'wf-metric-strip' },
        metric(t.gate, !status ? '—' : summary.gate ? t.gateOn : t.gateOff),
        events.length ? metric(t.tabRequests, formatCount(summary.count)) : null,
        events.length ? metric(t.tokens, formatCount(summary.input + summary.output)) : null,
        events.length ? metric(t.cost, summary.cost != null ? '$' + summary.cost.toFixed(6) : '—') : null,
        summary.refused ? metric(t.refused, formatCount(summary.refused)) : null,
      ),
      events.length || query || errorsOnly ? h('div', { className: 'wf-find' },
        h('input', { type: 'search', className: 'wf-input', value: query,
          'aria-label': t.tabRequests + ' · ' + t.search,
          placeholder: [t.model, t.requestId, t.session].join(' · '),
          onChange: e => setQuery(e.target.value) }),
        h('button', { type: 'button', className: 'wf-btn' + (errorsOnly ? ' primary' : ''),
          'aria-pressed': Boolean(errorsOnly), onClick: () => setErrorsOnly(!errorsOnly) },
          t.error, ' · ', errors.length),
      ) : null,
      visible.length ? requestInspector(ctx, visible) : h('div', { className: 'wf-empty' },
        !events.length ? (!status && busy ? t.loading : t.noRequests) : h('button', { type: 'button', onClick: () => {
          setQuery('')
          setErrorsOnly(false)
        } }, t.all, ' · ', events.length)),
    ),
    h('section', { className: 'wf-section' },
      h('div', { className: 'wf-section-head' },
        h('h3', { className: 'wf-h3' }, t.audit),
        auditItems.length ? h('div', { className: 'wf-actions' },
          h('button', { className: 'wf-btn', onClick: () => actions.copyAudit('csv') }, t.exportCsv),
          h('button', { className: 'wf-btn', onClick: () => actions.copyAudit('json') }, t.exportJson),
        ) : null,
      ),
      h('div', { className: 'wf-filters', onKeyDown: e => {
        if (!busy && e.key === 'Enter' && !e.nativeEvent?.isComposing && e.target.tagName === 'INPUT') actions.loadAudit(0)
      } },
        field(t.search, textInput(auditQuery, setAuditQuery, t.search)),
        field(t.audit, selectEl(auditLog, [['live', t.auditLive], ['gate', t.auditGate]], setAuditLog, { disabled: busy })),
        field(t.scope, selectEl(auditScope, [['', t.allScopes], ...((scopes && scopes.scopes && scopes.scopes.entries) || []).map((entry) => { const key = `${entry.level}:${entry.id}`; return [key, key] })], setAuditScope, { disabled: busy, 'aria-label': t.scope })),
        field(t.status, selectEl(auditStatus, [['', t.all], ['allowed', t.allowed], ['denied', t.denied], ['refused', t.refused], ['error', t.error]], setAuditStatus, { disabled: busy })),
      ),
      h('details', { className: 'wf-adv' },
        h('summary', null, [t.model, t.level, t.since, t.until].join(' · '), ' (', [auditModel, auditLevel, auditSince, auditUntil].filter(Boolean).length, ')'),
        h('div', { className: 'wf-filters' },
          field(t.model, textInput(auditModel, setAuditModel, t.model)),
          field(t.level, selectEl(auditLevel, [['', t.all], ['standard', 'standard'], ['max', 'max']], setAuditLevel, { disabled: busy })),
          field(t.since, textInput(auditSince, setAuditSince, '2026-01-01T00:00:00Z')),
          field(t.until, textInput(auditUntil, setAuditUntil, '2026-12-31T23:59:59Z')),
        ),
      ),
      h('div', { className: 'wf-toolbar' },
        h('button', { className: 'wf-btn primary', disabled: busy, onClick: () => actions.loadAudit(0) }, t.apply),
        h('span', { className: 'wf-muted' }, audit
          ? auditItems.length ? `${auditOffset + 1}–${auditOffset + auditItems.length}${audit.hasMore ? '…' : ''}` : ''
          : null),
        audit && (auditItems.length || auditOffset > 0 || audit.hasMore) ? h('div', { className: 'wf-actions' },
          h('button', { className: 'wf-btn', disabled: busy || !audit || auditOffset <= 0, onClick: () => actions.loadAudit(Math.max(0, auditOffset - auditLimit)) }, t.prev),
          h('button', { className: 'wf-btn', disabled: busy || !audit || !audit.hasMore, onClick: nextAudit }, t.next),
        ) : null,
      ),
      auditItems.length
        ? h('div', { className: 'wf-virtual', role: 'region', tabIndex: 0, style: { height: auditWindow.height, overflowY: 'auto' }, onScroll: auditWindow.onScroll, 'aria-label': t.audit },
            h('table', { className: 'wf-table', 'aria-label': t.audit },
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
        : audit ? h('div', { className: 'wf-empty' }, t.auditEmpty) : null,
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
                  'aria-pressed': selected === job.id,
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
      selected ? h('section', { className: 'wf-section', key: selected },
        h('div', { className: 'wf-section-head' },
          h('h3', { className: 'wf-h3' }, t.jobDetail),
          h('span', { className: 'wf-mono wf-muted' }, selected || ''),
        ),
        jobDetail && jobDetail.id === selected
          ? h('div', { className: 'wf-stack' },
              h('div', { className: 'wf-muted wf-mono' }, `${t.jobRunId}: ${jobDetail.runId || '—'} · ${t.jobLane}: ${jobDetail.lane || '—'} · ${t.status}: ${jobDetail.status || '—'}`),
              jobDetail.error ? h('div', { className: 'wf-alert' }, jobDetail.error) : null,
              h('div', { className: 'wf-metric-strip' },
                metric(t.best, jobDetail.bestScore ?? '—'),
                metric(t.calls, jobDetail.targetCalls ?? 0),
                metric(t.gen, jobDetail.generation ?? 0),
              ),
              jobDetail.goal ? h('div', { className: 'wf-muted' }, jobDetail.goal) : null,
            )
          : h('div', { className: 'wf-empty' }, busy ? t.loading : '—'),
        h('div', { className: 'wf-section-head', style: { marginTop: 18 } },
          h('h3', { className: 'wf-h3' }, t.jobEvents),
          h('span', { className: 'wf-muted' }, String(events.length)),
        ),
        events.length
          ? h('div', { className: 'wf-virtual', role: 'region', tabIndex: 0, 'aria-label': t.jobEvents, style: { maxHeight: 320, overflowY: 'auto' } },
              events.map((event, index) => h('div', { key: event.seq ?? event.ts ?? index, className: 'wf-event-row' },
                h('span', { className: 'wf-event-time wf-mono' }, compactTime(event.ts || event.at)),
                h('span', { className: 'wf-event-type wf-mono' }, event.type || event.event || '—'),
                h('span', { className: 'wf-event-data' }, eventText(event) || '—'),
              )),
            )
          : h('div', { className: 'wf-empty' }, busy && !jobEvents ? t.loading : t.noJobEvents),
        jobEvents && jobEvents.hasMore
          ? h('div', { className: 'wf-row center' },
              h('button', { className: 'wf-btn', disabled: busy, onClick: () => actions.loadJobEvents(selected, jobEvents.nextCursor) }, t.loadMoreEvents),
            )
          : null,
      ) : list.length ? h('div', { className: 'wf-empty' }, t.selectJob) : null,
    ),
  )
}
