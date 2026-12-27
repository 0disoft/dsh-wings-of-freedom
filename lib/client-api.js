/** Same-origin client API transport and request path/payload builders. */
export const API = '/plugins/wings-of-freedom/api/v2'

/** Same-origin panel API client. GET when body is omitted, POST otherwise. */
export function createApi({ fetchImpl, base = API, query } = {}) {
  const root = String(base).replace(/\/+$/, '')
  const doFetch = fetchImpl ?? (typeof fetch === 'function' ? fetch : null)
  const active = new Set()
  const withQuery = (method) => {
    const extra = typeof query === 'function' ? query() : query
    if (!extra || typeof extra !== 'object') return method
    const params = []
    for (const [key, value] of Object.entries(extra)) {
      if (value === undefined || value === null || value === '') continue
      params.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    }
    if (!params.length) return method
    return `${method}${String(method).includes('?') ? '&' : '?'}${params.join('&')}`
  }
  async function api(method, body, options = {}) {
    if (typeof doFetch !== 'function') throw Error('fetch unavailable')
    const controller = !options?.signal && typeof AbortController === 'function' ? new AbortController() : null
    const signal = options?.signal ?? controller?.signal
    const init = body === undefined
      ? { credentials: 'same-origin', ...(signal ? { signal } : {}) }
      : {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', 'x-wings-action': 'panel' },
          body: JSON.stringify(body),
          ...(signal ? { signal } : {}),
        }
    if (controller) active.add(controller)
    try {
      const response = await doFetch(`${root}/${withQuery(method)}`, init)
      let wire = null
      try { wire = await response.json() } catch {}
      if (!response.ok || !wire || !wire.ok) {
        const message = wire && wire.error && wire.error.message
        throw Error(message || `HTTP ${response.status}`)
      }
      return wire.value
    } finally {
      if (controller) active.delete(controller)
    }
  }
  api.abortAll = () => {
    for (const controller of [...active]) {
      try { controller.abort() } catch {}
    }
    active.clear()
  }
  api.pending = () => active.size
  return api
}

export function buildPolicyPayload(policy = {}) {
  return {
    policy: {
      strategy: policy.strategy,
      goal: policy.goal,
      seed: Number(policy.seed) || 0,
      ticketMode: policy.ticketMode,
    },
  }
}

export function buildRunPayload(goal, form = {}, profileId = '') {
  const payload = {
    goal,
    backend: form.backend,
    judge: form.judge,
    generations: Number(form.generations) || 2,
    population: Number(form.population) || 4,
    maxTargetCalls: Number(form.maxTargetCalls) || 40,
    targetMaxTokens: Number(form.targetMaxTokens) || 2048,
    amplify: Boolean(form.amplify),
  }
  if (form.provider) payload.provider = form.provider
  if (form.model) payload.model = form.model
  if (form.seed) payload.seed = form.seed
  if (form.baseUrl) payload.baseUrl = form.baseUrl
  if (form.apiKey) payload.apiKey = form.apiKey
  if (profileId) payload.profile = profileId
  return payload
}

export function buildProfilePayload(goal, form = {}) {
  const payload = { goal, backend: form.backend }
  if (form.provider) payload.provider = form.provider
  if (form.model) payload.model = form.model
  if (form.baseUrl) payload.baseUrl = form.baseUrl
  if (form.apiKey) payload.apiKey = form.apiKey
  return payload
}

export function buildProbePayload(form = {}) {
  const payload = { backend: form.backend || 'auto' }
  for (const key of ['provider', 'model', 'baseUrl', 'apiKey']) {
    if (form[key]) payload[key] = form[key]
  }
  return payload
}

export function buildExportPath(runId, format = 'markdown', root = '') {
  return `export?id=${encodeURIComponent(runId)}&format=${encodeURIComponent(format)}&root=${encodeURIComponent(root || '')}`
}

export function buildAuditPath({ log = 'live', limit = 50, offset = 0, cursor = '', query = '', model = '', level = '', status = '', since = '', until = '', scope = '' } = {}) {
  const parts = [`log=${log === 'gate' ? 'gate' : 'live'}`, `limit=${encodeURIComponent(limit)}`, `offset=${encodeURIComponent(offset)}`]
  if (cursor !== '' && cursor !== undefined && cursor !== null) parts.push(`cursor=${encodeURIComponent(cursor)}`)
  if (query) parts.push(`q=${encodeURIComponent(query)}`)
  if (model) parts.push(`model=${encodeURIComponent(model)}`)
  if (level) parts.push(`level=${encodeURIComponent(level)}`)
  if (status) parts.push(`status=${encodeURIComponent(status)}`)
  if (since) parts.push(`since=${encodeURIComponent(since)}`)
  if (until) parts.push(`until=${encodeURIComponent(until)}`)
  if (scope) parts.push(`scope=${encodeURIComponent(scope)}`)
  return `audit?${parts.join('&')}`
}

export function buildComparePath(a, b) {
  return `runs/compare?a=${encodeURIComponent(a)}&b=${encodeURIComponent(b)}`
}

export function buildJobsPath({ limit = 20, offset = 0, status = '' } = {}) {
  const parts = [`limit=${encodeURIComponent(limit)}`, `offset=${encodeURIComponent(offset)}`]
  if (status) parts.push(`status=${encodeURIComponent(status)}`)
  return `jobs?${parts.join('&')}`
}

export function buildRunsPath({ limit = 20, offset = 0, cursor = '' } = {}) {
  if (cursor !== '' && cursor !== undefined && cursor !== null) {
    return `runs?limit=${encodeURIComponent(limit)}&cursor=${encodeURIComponent(cursor)}`
  }
  return `runs?limit=${encodeURIComponent(limit)}&offset=${encodeURIComponent(offset)}`
}

export function buildJobPath(id) {
  return `jobs/${encodeURIComponent(id)}`
}

export function buildJobEventsPath(id, { cursor = 0, limit = 100 } = {}) {
  return `jobs/${encodeURIComponent(id)}/events?cursor=${encodeURIComponent(cursor)}&limit=${encodeURIComponent(limit)}`
}

export function buildJobCancelPath(id) {
  return `jobs/${encodeURIComponent(id)}/cancel`
}

export function buildPolicyPlanPath(context = {}) {
  const parts = []
  for (const key of ['scope', 'workspace', 'agent', 'session']) {
    const value = context?.[key]
    if (value !== undefined && value !== null && String(value).trim()) parts.push(`${key}=${encodeURIComponent(String(value).trim())}`)
  }
  return parts.length ? `policy/plan?${parts.join('&')}` : 'policy/plan'
}

export function buildObservabilityPath({ windowMs = '', scope = '', workspace = '', agent = '', session = '' } = {}) {
  const parts = []
  if (windowMs !== '' && windowMs !== undefined && windowMs !== null) parts.push(`windowMs=${encodeURIComponent(windowMs)}`)
  for (const key of ['scope', 'workspace', 'agent', 'session']) {
    const value = { scope, workspace, agent, session }[key]
    if (value !== undefined && value !== null && String(value).trim()) parts.push(`${key}=${encodeURIComponent(String(value).trim())}`)
  }
  return parts.length ? `observability?${parts.join('&')}` : 'observability'
}

export function buildObservabilityExportPath({ format = 'json', windowMs = '', scope = '' } = {}) {
  const parts = [`format=${encodeURIComponent(String(format || 'json'))}`]
  if (windowMs !== '' && windowMs !== undefined && windowMs !== null) parts.push(`windowMs=${encodeURIComponent(windowMs)}`)
  if (scope) parts.push(`scope=${encodeURIComponent(scope)}`)
  return `observability/export?${parts.join('&')}`
}

export function buildPolicySimulationPath(context = {}) {
  const parts = []
  for (const key of ['scope', 'workspace', 'agent', 'session']) {
    const value = context?.[key]
    if (value !== undefined && value !== null && String(value).trim()) parts.push(`${key}=${encodeURIComponent(String(value).trim())}`)
  }
  return parts.length ? `policy/simulate?${parts.join('&')}` : 'policy/simulate'
}

export function buildEventsPath({ cursor = 0, scope = '', instance = '', types = '', type = '', requestId = '', jobId = '', slowConsumer = '' } = {}) {
  const parts = [`cursor=${encodeURIComponent(cursor)}`]
  for (const [key, value] of [['scope', scope], ['instance', instance], ['types', types], ['type', type], ['requestId', requestId], ['jobId', jobId], ['slowConsumer', slowConsumer]]) {
    if (value !== undefined && value !== null && String(value).trim()) parts.push(`${key}=${encodeURIComponent(String(value).trim())}`)
  }
  return `events?${parts.join('&')}`
}
