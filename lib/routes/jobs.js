import { ok, readJson } from './http.js';

/** Persistent multi-run job routes (create, list, inspect, event cursor, cancel). */
export function jobRoutes({ hub }) {
  if (typeof hub?.submitJob !== 'function') return [];
  return [
    {
      method: 'POST',
      path: '/jobs',
      handler: async (req, res) => {
        const body = await readJson(req);
        delete body.root;
        ok(res, await hub.submitJob(body, { source: 'job' }));
      },
    },
    {
      method: 'GET',
      path: '/jobs',
      handler: async (req, res, url) => {
        const limit = Number(url.searchParams.get('limit') ?? 20);
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const status = url.searchParams.get('status') || null;
        ok(res, await hub.listJobs({ limit, offset, status }));
      },
    },
    {
      method: 'GET',
      path: '/jobs/:id',
      handler: async (req, res, url, params) => ok(res, await hub.getJob(params.id)),
    },
    {
      method: 'GET',
      path: '/jobs/:id/events',
      handler: async (req, res, url, params) => ok(res, await hub.jobEvents(params.id, {
        cursor: url.searchParams.get('cursor') ?? 0,
        limit: url.searchParams.get('limit') ?? 100,
      })),
    },
    {
      method: 'POST',
      path: '/jobs/:id/cancel',
      handler: async (req, res, url, params) => {
        await readJson(req);
        ok(res, await hub.cancelJob(params.id));
      },
    },
  ];
}
