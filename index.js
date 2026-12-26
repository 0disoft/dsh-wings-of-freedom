import { attach } from './lib/runtime.js'
import { resolveDataRoot } from './lib/paths.js'
import { attachRoutes, isAuthorizedRequest, ROUTE_PREFIX } from './lib/routes.js'
import { beginApiRequest, ok, bad } from './lib/routes/http.js'
import { registerWingsTools } from './lib/wings-tools.js'
import { registerWingsCommand } from './lib/command.js'
import { registerInstance, runtimeRegistry } from './lib/instances.js'
import { createExtensionHost } from './lib/extension-host.js'

export { parseWingsArgs, runWings } from './lib/command.js'
export { createInstance, registerInstance, runtimeRegistry } from './lib/instances.js'
export { createScopeStore, SCOPE_LEVELS } from './lib/scopes.js'

export const name = 'wings-of-freedom'
export const path = ROUTE_PREFIX

export function route(handle, routes) {
  return {
    kind: 'prefix',
    path,
    auth: 'required',
    async handler(req, res, peer) {
      beginApiRequest(req, res)
      if (!isAuthorizedRequest(req, peer)) return bad(res, 403, '需要 owner 会话', 'FORBIDDEN')
      let url
      try {
        url = new URL(req.url ?? '/', 'http://wings.local')
      } catch {
        return bad(res, 400, 'invalid URL')
      }
      if (url.pathname === path || url.pathname === `${path}/`) {
        if (req.method === 'GET') return ok(res, handle.status())
        return bad(res, 405, 'method not allowed', 'METHOD_NOT_ALLOWED')
      }
      if (routes && typeof routes.handle === 'function') return routes.handle(req, res)
      return bad(res, 404, `unknown endpoint ${url.pathname}`, 'NOT_FOUND')
    },
  }
}

export function apply(ctx, config = {}) {
  const root = resolveDataRoot(null, config)
  const instanceId = String(config.instanceId ?? config.instance ?? 'default')
  const extensions = config.extensions ?? createExtensionHost()
  const handle = attach(globalThis, { ...config, root, instanceId, extensions, scopedAudit: config.scopedAudit === true, watch: config.watch !== false })
  registerInstance(instanceId, {
    handle,
    root,
    arm: handle.arm,
    gate: handle.gate,
    transport: handle,
    liveTransport: handle.live,
    scopeStore: handle.scopeStore,
  })
  let routes = null
  try {
    routes = attachRoutes(ctx, {
      base: { ...config, root, rootSource: config.root ? 'explicit' : process.env.WINGS_ROOT ? 'env:WINGS_ROOT' : 'default' },
      resolveRoot: (input, base) => resolveDataRoot(input, base ?? config),
      logger: ctx.logger,
      arm: handle.arm,
      liveTransport: handle.live,
      gate: handle.gate,
      transport: handle,
      instances: runtimeRegistry,
      instanceId,
    })
    runtimeRegistry.update(instanceId, {
      hub: routes.hub,
      armSection: routes.armSection,
      arm: handle.arm,
      gate: handle.gate,
      transport: handle,
      liveTransport: handle.live,
      scopeStore: handle.scopeStore,
    })
  } catch (error) {
    ctx.logger?.warn?.(`[wings] console routes unavailable: ${error?.message ?? error}`)
  }
  try {
    registerWingsCommand(ctx, routes?.hub)
  } catch (error) {
    ctx.logger?.warn?.(`[wings] /wings command unavailable: ${error?.message ?? error}`)
  }
  ctx.effect(() => () => {
    runtimeRegistry.remove(instanceId, handle)
    handle.dispose()
  })
  const registerTools = (host) => {
    if (!host?.tools || typeof host.tools.register !== 'function') return
    registerWingsTools(host, { ctx, config, root, gate: handle.gate, extensions })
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
