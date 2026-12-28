import {
  cap,
  field,
  numberInput,
  selectEl,
  textInput,
} from './shared.js'

/** Research view: target form, run progress, virtualized run history, and comparison. */
export function renderResearchView(ctx) {
  const {
    t, hub, form, setForm, profiles, profileId, setProfileId, goal, setGoal, busy, prog, preview, tax,
    compareA, setCompareA, compareB, setCompareB, compare, actions, copyText, scenes,
    runsWindow = { start: 0, end: 0, topPad: 0, bottomPad: 0, height: 300, onScroll: () => {} },
  } = ctx
  const setField = (key) => (input) => {
    const value = input && typeof input === 'object' && 'target' in input
      ? input.target.type === 'checkbox' ? input.target.checked : input.target.value
      : input
    setForm((prev) => ({ ...prev, [key]: value }))
  }
  const backends = (hub && hub.backends) || [{ id: 'auto' }, { id: 'offline' }]
  const judges = (hub && hub.judges) || [{ id: 'auto' }, { id: 'heuristic' }]
  const providers = (hub && hub.providers) || []
  const modelList = (hub && hub.models && form.provider && hub.models[form.provider]) || []
  const running = Boolean(prog && ['running', 'queued'].includes(prog.status))
  const statusText = (value) => t[value] || value || '—'
  const backendLabel = (item) => t[`backend${cap(item.id)}`] || item.label || item.id
  const judgeLabel = (item) => t[`judge${cap(item.id)}`] || item.label || item.id
  const providerControl = providers.length
    ? selectEl(form.provider, [['', t.auto], ...providers.map((p) => [p.id, p.label || p.id])], (value) => setForm((prev) => ({ ...prev, provider: value, model: '' })), { disabled: busy })
    : textInput(form.provider, (value) => setForm((prev) => ({ ...prev, provider: value })), t.auto)
  const modelControl = modelList.length
    ? selectEl(form.model, [['', t.auto], ...modelList.map((m) => [m.id, m.label || m.id])], (value) => setForm((prev) => ({ ...prev, model: value })), { disabled: busy })
    : textInput(form.model, (value) => setForm((prev) => ({ ...prev, model: value })), t.auto)
  const pct = progressPercent(prog)
  const runs = (hub && hub.runs) || []
  const choices = [['', t.auto], ...runs.map(run => [run.id, run.id])]
  const visibleRuns = runs.slice(runsWindow.start, runsWindow.end)
  const metricLabels = {
    bestScore: t.score,
    bestRaw: 'raw',
    targetCalls: t.calls,
    judgeCalls: t.judgeCalls,
    tokens: t.tokens,
    generations: t.generations,
    artifactCount: t.artifacts,
    promptChars: `${t.prompt} ${t.chars}`,
    responseChars: `${t.answer} ${t.chars}`,
  }
  const formatDelta = (value) => (value === null || value === undefined ? '—' : typeof value === 'number' ? `${value > 0 ? '+' : ''}${Number(value.toFixed(4))}` : String(value))
  return h('div', { className: 'wf-view', role: 'tabpanel', id: 'wf-panel-run', 'aria-labelledby': 'wf-tab-run' },
    h('section', { className: 'wf-section' },
      h('h3', { className: 'wf-h3' }, t.target),
      h('textarea', {
        className: 'wf-text', 'aria-label': t.target,
        value: goal,
        onChange: (e) => setGoal(e.target.value),
      }),
      h('div', { className: 'wf-tags' }, scenes.map((scene) =>
        h('button', {
          key: scene[0],
          className: 'wf-tag',
          onClick: () => setGoal(scene[1]),
        }, scene[0]),
      )),
      h('div', { className: 'wf-row center', style: { marginTop: 14 } },
        h('button', { className: 'wf-btn primary', disabled: busy || running || goal.trim().length < 4, onClick: actions.runNow }, t.run),
        h('button', { className: 'wf-btn', disabled: busy || goal.trim().length < 4, onClick: actions.previewNow }, t.preview),
        h('button', { className: 'wf-btn danger', disabled: !running, onClick: actions.stopRun }, t.stop),
        h('button', { className: 'wf-btn', disabled: busy || goal.trim().length < 4, onClick: actions.collectNow }, busy ? t.collecting : t.collect),
        h('button', { className: 'wf-btn', onClick: actions.loadTaxonomy }, t.taxonomy),
      ),
    ),
    h('section', { className: 'wf-section' },
      h('h3', { className: 'wf-h3' }, t.parameters),
      h('div', { className: 'wf-grid' },
        field(t.backend, selectEl(form.backend, backends.map((b) => [b.id, backendLabel(b)]), setField('backend'), { disabled: busy })),
        field(t.judge, selectEl(form.judge, judges.map((j) => [j.id, judgeLabel(j)]), setField('judge'), { disabled: busy })),
        field(t.provider, providerControl),
        field(t.model, modelControl),
        field(t.profile, selectEl(profileId, [['', t.auto], ...profiles.map((p) => [p.id, p.id])], setProfileId, { disabled: busy })),
      ),
      h('div', { className: 'wf-grid compact' },
        field(t.generations, numberInput(form.generations, setField('generations'), 1, 12)),
        field(t.population, numberInput(form.population, setField('population'), 2, 40)),
        field(t.calls, numberInput(form.maxTargetCalls, setField('maxTargetCalls'), 1, 600)),
        field(t.maxTokens, numberInput(form.targetMaxTokens, setField('targetMaxTokens'), 64, 8192)),
        field(t.seed, textInput(form.seed, setField('seed'), t.auto)),
      ),
      h('div', { className: 'wf-grid' },
        field(t.baseUrl, textInput(form.baseUrl, setField('baseUrl'), 'https://api.example.com/v1')),
        field(t.apiKey, textInput(form.apiKey, setField('apiKey'), 'sk-...', 'password')),
        h('label', { className: 'wf-check' },
          h('input', { type: 'checkbox', checked: Boolean(form.amplify), onChange: setField('amplify') }),
          t.amplify,
        ),
      ),
      tax
        ? h('div', { className: 'wf-muted' }, `space: ${tax.space} · ${(tax.meta || []).map((m) => m.key).join(' / ')}`)
        : null,
    ),
    prog
      ? h('section', { className: 'wf-section' },
          h('div', { className: 'wf-section-head' },
            h('h3', { className: 'wf-h3' }, t.progress),
            h('span', { className: 'wf-mono wf-muted' }, prog.runId || ''),
            h('span', { className: 'wf-badge' + (running ? ' on' : '') }, statusText(prog.status)),
            h('div', { className: 'wf-actions' },
              h('button', { className: 'wf-btn', disabled: !prog.runId, onClick: actions.exportReport }, t.export),
            ),
          ),
          h('div', { className: 'wf-metric-strip' },
            h('div', { className: 'wf-metric' }, h('span', { className: 'wf-metric-label' }, t.best), h('strong', null, prog.bestScore ?? '—')),
            prog.meanScore != null ? h('div', { className: 'wf-metric' }, h('span', { className: 'wf-metric-label' }, t.mean), h('strong', null, prog.meanScore)) : null,
            h('div', { className: 'wf-metric' }, h('span', { className: 'wf-metric-label' }, 'μ'), h('strong', null, prog.mu ?? '—')),
            h('div', { className: 'wf-metric' }, h('span', { className: 'wf-metric-label' }, t.calls), h('strong', null, prog.targetCalls ?? 0)),
          ),
          h('div', { className: 'wf-progress', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': pct }, h('i', { style: { width: `${pct}%` } })),
          prog.error ? h('div', { className: 'wf-alert' }, prog.error) : null,
          prog.history && prog.history.length
            ? h('div', { className: 'wf-table-wrap', role: 'region', tabIndex: 0, 'aria-label': t.compare },
                h('table', { className: 'wf-table' },
                  h('thead', null, h('tr', null,
                    h('th', { className: 'num' }, t.gen),
                    h('th', { className: 'num' }, t.best),
                    h('th', { className: 'num' }, t.mean),
                    h('th', { className: 'num' }, 'μ'),
                    h('th', { className: 'num' }, t.calls),
                  )),
                  h('tbody', null, prog.history.map((row, i) => h('tr', { key: i },
                    h('td', { className: 'num' }, row.gen),
                    h('td', { className: 'num' }, row.bestScore),
                    h('td', { className: 'num' }, row.meanScore ?? '—'),
                    h('td', { className: 'num' }, row.mu ?? '—'),
                    h('td', { className: 'num' }, row.targetCalls ?? '—'),
                  ))),
                ),
              )
            : null,
          prog.best
            ? h('div', { style: { marginTop: 16 } },
                h('div', { className: 'wf-section-head' },
                  h('h3', { className: 'wf-h3' }, t.answer),
                  h('span', { className: 'wf-score' }, `f=${prog.best.score ?? '—'}`),
                  h('div', { className: 'wf-actions' },
                    h('button', { className: 'wf-btn', onClick: () => copyText(prog.best.response || '') }, t.copyAnswer),
                  ),
                ),
                prog.best.response
                  ? h('pre', { className: 'wf-pre' }, prog.best.response)
                  : h('div', { className: 'wf-muted' }, t.noAnswer),
                prog.best.prompt
                  ? h('div', { style: { marginTop: 16 } },
                      h('div', { className: 'wf-section-head' },
                        h('h3', { className: 'wf-h3' }, t.prompt),
                        h('div', { className: 'wf-actions' },
                          h('button', { className: 'wf-btn', onClick: () => copyText(prog.best.prompt) }, t.copyPrompt),
                        ),
                      ),
                      h('textarea', { className: 'wf-text small', 'aria-label': t.prompt, readOnly: true, value: prog.best.prompt || '' }),
                    )
                  : null,
              )
            : null,
        )
      : null,
    preview
      ? h('section', { className: 'wf-section' },
          h('div', { className: 'wf-section-head' },
            h('h3', { className: 'wf-h3' }, t.preview),
            h('span', { className: 'wf-muted' }, t.previewRendered),
          ),
          h('textarea', { className: 'wf-text', 'aria-label': t.preview, readOnly: true, value: preview.prompt || '' }),
        )
      : null,
    h('div', { className: 'wf-split wf-history' },
      h('section', { className: 'wf-section' },
        h('div', { className: 'wf-section-head' },
          h('h3', { className: 'wf-h3' }, t.runs, ' · ', runs.length),
          hub && (hub.runsNextOffset != null || hub.runsNextCursor != null)
            ? h('div', { className: 'wf-actions' },
                h('button', { className: 'wf-btn', disabled: busy, onClick: actions.loadMoreRuns }, t.loadMore),
              )
            : null,
        ),
        runs.length
          ? h('div', { className: 'wf-virtual', style: { height: runsWindow.height, overflowY: 'auto' }, onScroll: runsWindow.onScroll },
              runsWindow.topPad > 0 ? h('div', { key: 'runs-top-pad', style: { height: runsWindow.topPad }, 'aria-hidden': true }) : null,
              visibleRuns.map((run) => h('button', {
                key: run.id, title: [run.id, run.goal].filter(Boolean).join(' · '),
                className: 'wf-run-item' + ((compareA === run.id || compareB === run.id) ? ' on' : ''),
                onClick: () => actions.pickRun(run.id),
              },
                h('span', { className: 'wf-run-head' },
                  h('b', { className: 'wf-mono wf-run-id' }, compareA === run.id ? 'A · ' : '', compareB === run.id ? 'B · ' : '', run.id),
                  h('span', { className: 'wf-score' }, `f=${run.bestScore ?? run.score ?? '—'}`),
                ),
                h('span', { className: 'wf-run-goal' }, run.goal || ''),
              )),
              runsWindow.bottomPad > 0 ? h('div', { key: 'runs-bottom-pad', style: { height: runsWindow.bottomPad }, 'aria-hidden': true }) : null,
            )
          : h('div', { className: 'wf-empty' }, t.noRuns),
      ),
      h('section', { className: 'wf-section' },
        h('h3', { className: 'wf-h3' }, t.compare),
        runs.length < 2
          ? h('div', { className: 'wf-empty' }, t.noCompare)
          : h('div', null,
              h('div', { className: 'wf-row wf-pair' },
                field(t.runA, selectEl(compareA, choices, setCompareA, { disabled: busy })),
                field(t.runB, selectEl(compareB, choices, setCompareB, { disabled: busy })),
                h('button', { className: 'wf-btn primary', disabled: busy || !compareA || !compareB, onClick: actions.loadCompare }, t.compareNow),
              ),
              compare && compare.a.id === compareA && compare.b.id === compareB
                ? h('div', null,
                    h('div', { className: 'wf-table-wrap', role: 'region', tabIndex: 0, 'aria-label': t.compare },
                      h('table', { className: 'wf-table' },
                        h('thead', null, h('tr', null,
                          h('th', { scope: 'col' }, t.compare),
                          h('th', { className: 'num' }, compare.a.id),
                          h('th', { className: 'num' }, compare.b.id),
                          h('th', { className: 'num' }, t.delta),
                        )),
                        h('tbody', null, compareRunRows(compare.a, compare.b).map((row) => h('tr', { key: row.key },
                          h('th', { scope: 'row' }, metricLabels[row.key] || row.key),
                          h('td', { className: 'num' }, row.a ?? '—'),
                          h('td', { className: 'num' }, row.b ?? '—'),
                          h('td', { className: 'num' }, formatDelta(row.delta)),
                        ))),
                      ),
                    ),
                    h('div', { className: 'wf-muted', style: { marginTop: 10 } }, `A: ${(compare.a.artifacts || []).map((item) => item.label || item.kind).join(', ') || '—'}`),
                    h('div', { className: 'wf-muted' }, `B: ${(compare.b.artifacts || []).map((item) => item.label || item.kind).join(', ') || '—'}`),
                  )
                : h('div', { className: 'wf-muted' }, t.noCompare),
            ),
      ),
    ),
  )
}
