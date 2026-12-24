import { attach } from './lib/transport.js'
import { createArm } from './lib/arm.js'
import { resolveDataRoot } from './lib/paths.js'
export const name = 'wings-of-freedom'
export const path = '/plugins/wings-of-freedom/api'
export function route(handle) {
  return {
    kind: 'prefix',
    path,
    auth: 'required',
    async handler(req, res, peer) {
      const reply = (status, data = {}) =>
        res
          .writeHead(status, {
            'content-type': 'application/json',
            'cache-control': 'no-store',
          })
          .end(JSON.stringify(data))
      if (peer?.principal?.kind !== 'owner') return reply(403)
      if (req.url !== path) return reply(404)
      if (req.method === 'GET') return reply(200, handle.status())
      if (req.method !== 'POST') return reply(405)
      if (
        req.headers['x-wings-action'] !== 'set' ||
        req.headers['sec-fetch-site'] !== 'same-origin'
      )
        return reply(403)
      try {
        let data = ''
        for await (const part of req) {
          data += part
          if (data.length > 256) return reply(413)
        }
        const { session, preset } = JSON.parse(data)
        if (!handle.set(session, preset)) return reply(400)
        return reply(200, handle.status())
      } catch {
        return reply(400)
      }
    },
  }
}
export function apply(ctx, config = {}) {
  const root = resolveDataRoot(null, config)
  const arm = createArm({ root, defaultArmed: config.armed !== false })
  const handle = attach(globalThis, { ...config, root, arm })
  ctx.effect(() => handle.dispose)
  ctx.inject(['webServer'], (sub) => {
    sub.effect(() => sub.webServer.register(route(handle)))
  })
}
