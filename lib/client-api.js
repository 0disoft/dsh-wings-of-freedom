/** Same-origin client API transport and request path/payload builders. */
export const API = '/plugins/wings-of-freedom/api/v1'

/** Same-origin panel API client. GET when body is omitted, POST otherwise. */
export function createApi({ fetchImpl, base = API, query } = {}) {
  const root = String(base).replace(/\/+$/, '')
  const doFetch = fetchImpl ?? (typeof fetch === 'function' ? fetch : null)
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
  return async function api(method, body) {
    if (typeof doFetch !== 'function') throw Error('fetch unavailable')
    const options = body === undefined
      ? { credentials: 'same-origin' }
      : {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', 'x-wings-action': 'panel' },
          body: JSON.stringify(body),
        }
    const response = await doFetch(`${root}/${withQuery(method)}`, options)
    let wire = null
    try { wire = await response.json() } catch {}
    if (!response.ok || !wire || !wire.ok) {
      const message = wire && wire.error && wire.error.message
      throw Error(message || `HTTP ${response.status}`)
    }
    return wire.value
  }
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

export function buildAuditPath({ log = 'live', limit = 50, offset = 0, query = '', model = '', level = '', status = '', since = '', until = '', scope = '' } = {}) {
  const parts = [`log=${log === 'gate' ? 'gate' : 'live'}`, `limit=${encodeURIComponent(limit)}`, `offset=${encodeURIComponent(offset)}`]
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
