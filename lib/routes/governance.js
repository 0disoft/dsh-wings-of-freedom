import { collectDoctor } from '../doctor.js';
import { createBackup, restoreBackup } from '../backup.js';
import { ok, bad, readJson, MAX_RESTORE_BYTES } from './http.js';

/** Diagnostics, backup, and restore routes. */
export function governanceRoutes({ root, base, instances }) {
  return [
    {
      method: 'GET',
      path: '/doctor',
      handler: async (req, res) => {
        if (!root) throw new Error('data root is not resolved; cannot run diagnostics');
        const instanceList = typeof instances?.list === 'function' ? instances.list() : undefined;
        ok(res, await collectDoctor({ root, env: process.env, rootSource: base?.rootSource, instances: instanceList }));
      },
    },
    {
      method: 'GET',
      path: '/backup',
      handler: async (req, res, url) => {
        if (!root) throw new Error('data root is not resolved; cannot create backup');
        const boolParam = (key, fallback) => {
          const value = url.searchParams.get(key);
          return value === null ? fallback : value === 'true' || value === '1';
        };
        ok(res, await createBackup({
          root,
          includeRuns: boolParam('runs', true),
          includeProfiles: boolParam('profiles', true),
          includeSensitive: boolParam('sensitive', false),
        }));
      },
    },
    {
      method: 'POST',
      path: '/restore',
      handler: async (req, res) => {
        if (!root) throw new Error('data root is not resolved; cannot restore backup');
        const body = await readJson(req, MAX_RESTORE_BYTES);
        const bundle = body?.bundle;
        if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
          bad(res, 400, 'backup bundle is required');
          return;
        }
        ok(res, await restoreBackup({
          root,
          bundle,
          overwrite: body?.overwrite === true,
          dryRun: body?.dryRun === true,
          includeSensitive: body?.includeSensitive === true,
        }));
      },
    },
  ];
}
