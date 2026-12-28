/** Shared client view helpers, hooks, and live event bridges. */

export const cap = (value) => String(value || '').charAt(0).toUpperCase() + String(value || '').slice(1)
export const field = (label, control) =>
  h('label', { className: 'wf-field' }, h('span', null, label), control)
export const selectEl = (value, items, onChange, extra = {}) =>
  h(
    'select',
    { className: 'wf-select', value, onChange: (e) => onChange(e.target.value), ...extra },
    items.map(([v, l]) => h('option', { key: v, value: v }, l)),
  )
export const textInput = (value, onChange, placeholder, type = 'text', extra = {}) =>
  h('input', { className: 'wf-input', type, value, placeholder, onChange: (e) => onChange(e.target.value), ...extra })
export const numberInput = (value, onChange, min, max, extra = {}) =>
  h('input', { className: 'wf-input', type: 'number', min, max, value, onChange: (e) => onChange(e.target.value), ...extra })

/** Compact ISO timestamp for data rows; leaves already-short values untouched. */
export const formatCount = (value) => {
  const number = Number(value)
  return Number.isFinite(number) ? number.toLocaleString('en-US') : String(value ?? '—')
}

export const compactTime = (value) => {
  if (value === null || value === undefined || value === '') return '—'
  const text = String(value)
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(text)
  return match ? `${match[1]} ${match[2]}` : text
}

/** Fixed-height list window for large audit/run lists. */
export function useVirtualWindow(count, { rowHeight = 34, height = 300 } = {}) {
  const [firstRow, setFirstRow] = useState(0)
  const total = Math.max(0, Number(count) || 0)
  useEffect(() => { if (!total) setFirstRow(0) }, [total])
  const rowsPerPage = Math.max(1, Math.ceil(height / rowHeight))
  const visible = Math.min(total, rowsPerPage + 2)
  const maxStart = Math.max(0, total - visible)
  const start = Math.max(0, Math.min(maxStart, firstRow - 1))
  const end = Math.min(total, start + visible)
  const onScroll = useCallback((event) => {
    const next = event && event.target ? event.target.scrollTop : 0
    setFirstRow(Math.floor((Number(next) || 0) / rowHeight))
  }, [rowHeight])
  return {
    start,
    end,
    total,
    rowHeight,
    height,
    onScroll,
    topPad: start * rowHeight,
    bottomPad: Math.max(0, (total - end) * rowHeight),
    visible: end - start,
  }
}

function toastReducer(state, action) {
  if (!action || typeof action !== 'object') return state
  if (action.type === 'push') return [...state.slice(-3), action.toast]
  if (action.type === 'shift') return state.slice(1)
  if (action.type === 'clear') return []
  return state
}

/** Four-second toast stack shared by copy/save/action feedback. */
export function useToastStack(duration = 4000) {
  const [toasts, dispatch] = useReducer(toastReducer, [])
  const sequence = useRef(0)
  useEffect(() => {
    if (!toasts.length) return
    const timer = setTimeout(() => dispatch({ type: 'shift' }), duration)
    return () => clearTimeout(timer)
  }, [toasts, duration])
  const push = useCallback((text, tone = 'info') => {
    sequence.current += 1
    const toast = { id: `toast-${sequence.current}`, text: String(text ?? ''), tone }
    dispatch({ type: 'push', toast })
  }, [])
  return { toasts, push, clear: useCallback(() => dispatch({ type: 'clear' }), []) }
}

function decodeBytes(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof TextDecoder === 'function') return new TextDecoder().decode(value)
  if (typeof Buffer !== 'undefined') return Buffer.from(value).toString('utf8')
  try { return Array.from(value, (byte) => String.fromCharCode(byte)).join('') } catch { return String(value) }
}

/**
 * Subscribe to /api/v2/events (SSE) and fall back to the existing status
 * polling loop when the endpoint is unavailable or the stream closes.
 */
export function useLiveBridge({ api, instanceId = 'default', onEvent, onStatus }) {
  const latest = useRef({ api, onEvent, onStatus })
  latest.current = { api, onEvent, onStatus }
  const [mode, setMode] = useState('connecting')
  useEffect(() => {
    let stopped = false
    let timer = null
    let controller = null
    let reader = null
    let failures = 0
    let lastEventId = 0
    let sseConnected = false
    let buffer = ''
    let polling = false
    const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'
    const schedule = (delay) => {
      if (stopped) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(poll, delay)
    }
    async function poll() {
      if (stopped || polling) return
      timer = null
      if (hidden()) { schedule(15000); return }
      polling = true
      try {
        const next = await latest.current.api('wings/status')
        if (stopped) return
        failures = 0
        latest.current.onStatus?.(next)
        schedule(4000)
      } catch {
        failures = Math.min(failures + 1, 4)
        schedule(Math.min(30000, 4000 * 2 ** failures))
      } finally {
        polling = false
      }
    }
    const parseFrame = (block) => {
      const frame = { id: null, event: null, data: null }
      const dataLines = []
      for (const line of block.split(/\r?\n/)) {
        if (!line || line.startsWith(':')) continue
        const colon = line.indexOf(':')
        const fieldName = colon >= 0 ? line.slice(0, colon) : line
        let value = colon >= 0 ? line.slice(colon + 1) : ''
        if (value.startsWith(' ')) value = value.slice(1)
        if (fieldName === 'id') frame.id = value
        else if (fieldName === 'event') frame.event = value
        else if (fieldName === 'data') dataLines.push(value)
      }
      if (!dataLines.length) return frame.event ? frame : null
      const rawData = dataLines.join('\n')
      try { frame.data = JSON.parse(rawData) } catch { frame.data = rawData }
      return frame
    }
    async function connectSse() {
      const base = typeof API === 'string' ? API : '/plugins/wings-of-freedom/api/v2'
      const path = typeof buildEventsPath === 'function'
        ? buildEventsPath({ cursor: lastEventId, instance: instanceId && instanceId !== 'default' ? instanceId : '' })
        : `events?cursor=${encodeURIComponent(lastEventId)}`
      const activeController = typeof AbortController === 'function' ? new AbortController() : null
      controller = activeController
      const headers = { accept: 'text/event-stream' }
      if (lastEventId > 0) headers['Last-Event-ID'] = String(lastEventId)
      const response = await fetch(`${base}/${path}`, {
        credentials: 'same-origin',
        headers,
        ...(activeController ? { signal: activeController.signal } : {}),
      })
      if (!response || response.ok === false) throw new Error('SSE unavailable')
      const type = String(response.headers?.get?.('content-type') || '')
      if (!/text\/event-stream/i.test(type)) throw new Error('SSE unavailable')
      if (!response.body || typeof response.body.getReader !== 'function') throw new Error('SSE unavailable')
      reader = response.body.getReader()
      sseConnected = true
      if (!stopped) setMode('sse')
      const streamDecoder = typeof TextDecoder === 'function' ? new TextDecoder() : null
      while (!stopped) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += streamDecoder ? streamDecoder.decode(value, { stream: true }) : decodeBytes(value)
        buffer = buffer.replace(/\r\n/g, '\n')
        let index
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, index)
          buffer = buffer.slice(index + 2)
          const frame = parseFrame(block)
          if (!frame) continue
          if (frame.id !== null && frame.id !== '') {
            const numeric = Number(frame.id)
            if (Number.isFinite(numeric) && numeric > lastEventId) lastEventId = numeric
          }
          latest.current.onEvent?.(frame)
        }
      }
      throw new Error('SSE closed')
    }
    async function run() {
      try {
        await connectSse()
      } catch (error) {
        sseConnected = false
        if (stopped || (error && error.name === 'AbortError')) return
        if (!stopped) setMode('polling')
        await poll()
      }
    }
    const onVisibility = () => {
      if (stopped || hidden() || sseConnected) return
      if (timer) clearTimeout(timer)
      failures = 0
      schedule(0)
    }
    run()
    if (typeof document !== 'undefined') document.addEventListener?.('visibilitychange', onVisibility)
    return () => {
      stopped = true
      try { controller?.abort?.() } catch {}
      try { reader?.cancel?.().catch?.(() => {}) } catch {}
      if (timer) clearTimeout(timer)
      if (typeof document !== 'undefined') document.removeEventListener?.('visibilitychange', onVisibility)
    }
  }, [instanceId])
  return mode
}

/** Convert an SSE request event envelope into a status event row. */
export function statusRowFromBusEvent(frame) {
  const type = frame?.event || frame?.data?.type || ''
  if (type !== 'request.matched' && type !== 'response.completed') return null
  const envelope = frame?.data && typeof frame.data === 'object' ? frame.data : {}
  const data = envelope.data && typeof envelope.data === 'object' ? envelope.data : {}
  const requestId = envelope.requestId || data.requestId || null
  if (!requestId) return null
  return {
    requestId,
    session: data.session ?? null,
    protocol: data.protocol || null,
    model: data.model || null,
    status: type === 'request.matched' ? (data.status ?? 0) : (data.status ?? null),
    stream: Boolean(data.stream),
    changed: data.changed,
    usage: data.usage ?? null,
    refused: Boolean(data.refused),
    limited: Boolean(data.limited),
    scope: envelope.scope || null,
    scopeLevel: envelope.scopeLevel || null,
    context: envelope.context || null,
    bytes: data.bytes ?? null,
    elapsedMs: data.elapsedMs ?? null,
    requestTime: envelope.at || null,
  }
}

/** Convert an SSE job event envelope into a list patch for the Jobs view. */
export function jobPatchFromBusEvent(frame) {
  const type = frame?.event || frame?.data?.type || ''
  if (!String(type).startsWith('job.')) return null
  const envelope = frame?.data && typeof frame.data === 'object' ? frame.data : {}
  const data = envelope.data && typeof envelope.data === 'object' ? envelope.data : {}
  const jobId = envelope.jobId || data.jobId
  if (!jobId) return null
  const statusMap = { 'job.queued': 'queued', 'job.running': 'running', 'job.done': 'done', 'job.error': 'error', 'job.cancelled': 'cancelled' }
  const status = data.status || statusMap[type] || null
  const patch = { id: jobId, updatedAt: envelope.at || null }
  const runId = data.runId ?? envelope.runId
  if (runId) patch.runId = runId
  if (status) patch.status = status
  if (data.bestScore !== undefined) patch.bestScore = data.bestScore
  if (data.targetCalls !== undefined) patch.targetCalls = data.targetCalls
  if (data.error) patch.error = data.error
  if (data.lane) patch.lane = data.lane
  if (envelope.context) patch.scope = envelope.context
  if (data.phase) patch.progressPhase = data.phase
  return { type, jobId, status, patch, envelope }
}

export const metric = (label, value, key = label) => h('div', { key, className: 'wf-metric' },
  h('span', { className: 'wf-metric-label' }, label),
  h('strong', null, value),
)
