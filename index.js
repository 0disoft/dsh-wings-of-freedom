import { attach } from './lib/transport.js'
import { createArm } from './lib/arm.js'
import { resolveDataRoot } from './lib/paths.js'
import { attachRoutes, ROUTE_PREFIX } from './lib/routes.js'
import { registerAecotTools } from './lib/aecot-tools.js'
import { registerAbCommand } from './lib/command.js'

export { parseAbArgs, runAb } from './lib/command.js'

export const name = 'wings-of-freedom'
export const path = ROUTE_PREFIX

const json = (res, status, payload) =>
  res
    .writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    .end(JSON.stringify(payload))

const wrap = (value) => ({ ok: true, value: value === undefined ? null : value })
const fail = (res, status, message, code) =>
  json(res, status, {
    ok: false,
    error: { message: String(message), code: code ?? (status === 400 ? 'BAD_REQUEST' : 'ERROR') },
  })

async function readBody(req, limit = 16 * 1024) {
  let data = ''
  for await (const part of req) {
    data += part
    if (data.length > limit) {
      const error = new Error('request body too large')
      error.status = 413
      throw error
    }
  }
  return data
}

export function route(handle, routes) {
  return {
    kind: 'prefix',
    path,
    auth: 'required',
    async handler(req, res, peer) {
      if (peer?.principal?.kind !== 'owner') return json(res, 403, {})
      if (req.method === 'POST') {
        const site = req.headers['sec-fetch-site']
        if ((site && site !== 'same-origin') || !req.headers['x-wings-action'])
          return json(res, 403, {})
      }
      let url
      try {
        url = new URL(req.url ?? '/', 'http://wings.local')
      } catch {
        return fail(res, 400, 'invalid URL')
      }
      if (url.pathname === path || url.pathname === `${path}/`) {
        if (req.method === 'GET') return json(res, 200, handle.status())
        if (req.method === 'POST') {
          if (req.headers['x-wings-action'] !== 'set') return json(res, 403, {})
          try {
            const { session, preset } = JSON.parse(await readBody(req, 512))
            if (!handle.set(session, preset)) return json(res, 400, {})
            return json(res, 200, handle.status())
          } catch (error) {
            return fail(res, Number(error?.status) || 400, error?.message ?? 'bad body')
          }
        }
        return fail(res, 405, 'method not allowed', 'METHOD_NOT_ALLOWED')
      }
      if (url.pathname === `${path}/wings/status` && req.method === 'GET')
        return json(res, 200, wrap(handle.status()))
      if (url.pathname === `${path}/wings/session` && req.method === 'POST') {
        let body
        try {
          body = JSON.parse(await readBody(req))
        } catch (error) {
          return fail(res, Number(error?.status) || 400, error?.message ?? 'bad JSON')
        }
        if (!handle.set(body?.session, body?.preset))
          return fail(res, 400, 'invalid session or preset')
        return json(res, 200, wrap(handle.status()))
      }
      if (routes && typeof routes.handle === 'function') return routes.handle(req, res)
      return fail(res, 404, `unknown endpoint ${url.pathname}`, 'NOT_FOUND')
    },
  }
}

export function apply(ctx, config = {}) {
  const root = resolveDataRoot(null, config)
  const arm = createArm({ root, defaultArmed: config.armed !== false })
  const handle = attach(globalThis, { ...config, root, arm })
  let routes = null
  try {
    routes = attachRoutes(ctx, {
      base: { ...config, root },
      resolveRoot: (input, base) => resolveDataRoot(input, base ?? config),
      logger: ctx.logger,
      arm: handle.arm,
      liveTransport: handle.live,
      gate: handle.gate,
    })
  } catch (error) {
    ctx.logger?.warn?.(`[wings] console routes unavailable: ${error?.message ?? error}`)
  }
  try {
    registerAbCommand(ctx, routes?.hub)
  } catch (error) {
    ctx.logger?.warn?.(`[wings] /ab command unavailable: ${error?.message ?? error}`)
  }
  ctx.effect(() => handle.dispose)
  const registerTools = (host) => {
    if (!host?.tools || typeof host.tools.register !== 'function') return
    registerAecotTools(host, { ctx, config, root, gate: handle.gate })
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (sub) => registerTools(sub))
  } else {
    registerTools(ctx)
  }
  const registerWeb = (host) => {
    if (!host?.webServer || typeof host.webServer.register !== 'function') return
    host.effect(() => host.webServer.register(route(handle, routes)))
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (sub) => registerWeb(sub))
  } else {
    registerWeb(ctx)
  }
}
