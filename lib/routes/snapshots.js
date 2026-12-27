import { ok, bad, readJson } from './http.js';
import {
  createSnapshot,
  diffSnapshots,
  getSnapshot,
  listSnapshots,
  pruneSnapshots,
  restoreSnapshot,
  verifySnapshotStore,
} from '../snapshots.js';

/** Snapshot listing, creation, diff, verification, prune, and restore routes. */
export function snapshotRoutes({ root, instances, instanceId }) {
  const activeInstance = instanceId ?? 'default';
  const requireRoot = (res) => {
    if (root) return true;
    bad(res, 400, 'data root is not resolved', 'ROOT_REQUIRED');
    return false;
  };
  return [
    {
      method: 'GET',
      path: '/snapshots',
      handler: async (req, res, url) => {
        if (!requireRoot(res)) return;
        const limitParam = url.searchParams.get('limit');
        const limit = limitParam === null ? null : Number(limitParam);
        const result = await listSnapshots(root, { limit });
        ok(res, { instance: activeInstance, ...result });
      },
    },
    {
      method: 'POST',
      path: '/snapshots',
      handler: async (req, res) => {
        if (!requireRoot(res)) return;
        const body = await readJson(req);
        const result = await createSnapshot({
          root,
          instance: activeInstance,
          label: body.label,
          reason: body.reason ?? 'api',
          includeState: body.includeState !== false,
        });
        ok(res, result);
      },
    },
    {
      method: 'GET',
      path: '/snapshots/diff',
      handler: async (req, res, url) => {
        if (!requireRoot(res)) return;
        const result = await diffSnapshots(root, url.searchParams.get('from') || null, url.searchParams.get('to') || 'latest');
        ok(res, result);
      },
    },
    {
      method: 'GET',
      path: '/snapshots/verify',
      handler: async (req, res, url) => {
        if (!requireRoot(res)) return;
        const deep = url.searchParams.get('deep') !== '0' && url.searchParams.get('shallow') !== '1';
        ok(res, await verifySnapshotStore(root, { deep }));
      },
    },
    {
      method: 'POST',
      path: '/snapshots/prune',
      handler: async (req, res) => {
        if (!requireRoot(res)) return;
        const body = await readJson(req);
        const result = await pruneSnapshots(root, {
          keep: body.keep,
          maxAgeDays: body.maxAgeDays !== undefined ? body.maxAgeDays : body.days,
          maxBytes: body.maxBytes,
          dryRun: body.dryRun === true,
        });
        ok(res, result);
      },
    },
    {
      method: 'GET',
      path: '/snapshots/:id',
      handler: async (req, res, url, params) => {
        if (!requireRoot(res)) return;
        ok(res, await getSnapshot(root, params?.id));
      },
    },
    {
      method: 'POST',
      path: '/snapshots/:id/restore',
      handler: async (req, res, url, params) => {
        if (!requireRoot(res)) return;
        const body = await readJson(req);
        let toInstance = null;
        let targetRoot = null;
        if (body.toInstance !== undefined && body.toInstance !== null && body.toInstance !== '') {
          toInstance = String(body.toInstance);
          if (toInstance === activeInstance) targetRoot = root;
          else {
            const entry = instances?.get?.(toInstance);
            targetRoot = entry?.root ?? null;
            if (!targetRoot) {
              bad(res, 404, `unknown instance ${toInstance}`, 'UNKNOWN_INSTANCE');
              return;
            }
          }
        }
        const result = await restoreSnapshot({
          root,
          id: params?.id,
          dryRun: body.dryRun === true,
          overwrite: body.overwrite === true,
          toInstance,
          targetRoot,
        });
        ok(res, result);
      },
    },
  ];
}
