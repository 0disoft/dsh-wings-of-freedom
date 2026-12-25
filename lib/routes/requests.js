import { readAuditLog } from '../audit.js';
import { compareRuns } from '../store.js';
import { ok, bad, readJson } from './http.js';

/** Request, run, and audit inspection routes. */
export function requestRoutes({ transport, hub, root, base }) {
  const routes = [];
  if (typeof transport?.status === 'function') {
    routes.push({
      method: 'GET',
      path: '/wings/status',
      handler: async (req, res) => ok(res, transport.status()),
    });
  }
  if (typeof transport?.set === 'function') {
    routes.push({
      method: 'POST',
      path: '/wings/session',
      handler: async (req, res) => {
        const body = await readJson(req, 16 * 1024);
        if (!transport.set(body?.session, body?.preset)) {
          bad(res, 400, 'invalid session or preset');
          return;
        }
        ok(res, transport.status());
      },
    });
  }
  routes.push(
    ...(typeof transport?.listRequests === 'function' ? [{
      method: 'GET',
      path: '/requests',
      handler: async (req, res, url) => ok(res, transport.listRequests({
        scope: url.searchParams.get('scope') ?? '',
        cursor: url.searchParams.get('cursor') ?? 0,
        limit: url.searchParams.get('limit') ?? 50,
      })),
    }] : []),
    {
      method: 'GET',
      path: '/state',
      handler: async (req, res) => ok(res, await hub.state()),
    },
    {
      method: 'GET',
      path: '/progress',
      handler: async (req, res, url) => ok(res, await hub.progress(url.searchParams.get('id') ?? undefined)),
    },
    {
      method: 'GET',
      path: '/runs',
      handler: async (req, res, url) => ok(res, await hub.runs(
        Math.max(1, Math.min(100, Number(url.searchParams.get('limit') ?? 12))),
        null,
        Math.max(0, Math.min(1_000_000, Number(url.searchParams.get('offset') ?? 0))),
        url.searchParams.get('cursor') ?? null,
      )),
    },
    {
      method: 'GET',
      path: '/runs/compare',
      handler: async (req, res, url) => {
        if (!root) throw new Error('数据目录未解析，无法比较运行');
        const first = url.searchParams.get('a');
        const second = url.searchParams.get('b');
        if (!first || !second) {
          bad(res, 400, 'compare requires a and b run ids');
          return;
        }
        ok(res, await compareRuns(root, first, second));
      },
    },
    {
      method: 'GET',
      path: '/audit',
      handler: async (req, res, url) => {
        if (!root) throw new Error('数据目录未解析，无法读取审计日志');
        const cursor = url.searchParams.get('cursor');
        ok(res, await readAuditLog(root, {
          log: url.searchParams.get('log') ?? 'live',
          limit: Number(url.searchParams.get('limit') ?? 100),
          offset: Number(url.searchParams.get('offset') ?? 0),
          ...(cursor !== null && cursor !== '' ? { cursor } : {}),
          query: url.searchParams.get('q') ?? '',
          model: url.searchParams.get('model') ?? '',
          level: url.searchParams.get('level') ?? '',
          status: url.searchParams.get('status') ?? '',
          since: url.searchParams.get('since') ?? '',
          until: url.searchParams.get('until') ?? '',
          scope: url.searchParams.get('scope') ?? '',
          audit: base?.audit,
        }));
      },
    },
  );
  return routes;
}
