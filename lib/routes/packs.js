import { ok, bad } from './http.js';
import { listPacks, PackError } from '../packs.js';

/** Ecosystem pack listing and inspection routes. */
export function packsRoutes({ root, env = process.env }) {
  return [
    {
      method: 'GET',
      path: '/packs',
      handler: async (req, res) => {
        const report = await listPacks({ root, env });
        ok(res, { ...report, packs: report.items });
      },
    },
    {
      method: 'GET',
      path: '/packs/:id',
      handler: async (req, res, url, params) => {
        const report = await listPacks({ root, env });
        const id = params?.id;
        const version = url.searchParams.get('version');
        const item = report.items.find((entry) => entry.id === id && (!version || entry.version === version));
        if (!item) {
          bad(res, 404, 'pack not found: ' + id, 'PACK_NOT_FOUND');
          return;
        }
        ok(res, item);
      },
    },
  ];
}

export { PackError };
