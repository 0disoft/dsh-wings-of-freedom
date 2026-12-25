/**
 * Build a Request init that keeps the caller's transport fields while swapping
 * in a transformed body. Shared by the live and legacy transports so method,
 * headers, abort signal, and fetch modes stay in sync.
 */
export function requestInit(request, body, { json = false } = {}) {
  const headers = new Headers(request.headers)
  if (json) headers.set('content-type', 'application/json')
  headers.delete('content-length')
  const init = { method: request.method || 'POST', headers }
  if (body !== undefined) init.body = body
  if (request.signal) init.signal = request.signal
  if (request.redirect) init.redirect = request.redirect
  if (request.credentials) init.credentials = request.credentials
  if (request.mode) init.mode = request.mode
  if (request.cache) init.cache = request.cache
  return init
}
