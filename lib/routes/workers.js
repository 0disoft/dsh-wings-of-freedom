import { ok, bad, readJson } from './http.js';
import {
  registerWorker,
  readWorker,
  listWorkers,
  heartbeatWorker,
  rotateWorkerToken,
  stopWorker,
  removeWorker,
  verifyWorkerToken,
} from '../state/workers.js';

/** Owner API for the durable worker registry and pairing tokens. */
export function workerRoutes({ root, instanceId }) {
  const activeInstance = instanceId ?? 'default';
  const requireRoot = (res) => {
    if (root) return true;
    bad(res, 400, 'data root is not resolved', 'ROOT_REQUIRED');
    return false;
  };
  const register = async (req, res) => {
    if (!requireRoot(res)) return;
    const body = await readJson(req);
    const registered = registerWorker(root, {
      id: body.id ?? null,
      kind: body.kind ?? 'job',
      instance: body.instance ?? activeInstance,
      host: body.host ?? undefined,
      ttlMs: body.ttlMs ?? undefined,
      tokenTtlMs: body.tokenTtlMs ?? undefined,
      tokenMaxAgeMs: body.tokenMaxAgeMs ?? undefined,
      capabilities: body.capabilities ?? [],
      endpoint: body.endpoint ?? null,
      meta: body.meta ?? null,
      pairedBy: body.pairedBy ?? 'api',
    });
    ok(res, { ...registered, worker: { ...registered.worker, instance: registered.worker.instance ?? activeInstance } });
  };
  return [
    {
      method: 'GET',
      path: '/workers',
      handler: async (req, res, url) => {
        if (!requireRoot(res)) return;
        const includeStopped = url.searchParams.get('includeStopped') !== '0' && url.searchParams.get('includeStopped') !== 'false';
        const includeExpired = url.searchParams.get('includeExpired') !== '0' && url.searchParams.get('includeExpired') !== 'false';
        const workers = listWorkers(root, { includeStopped, includeExpired })
          .filter((worker) => !url.searchParams.get('kind') || worker.kind === url.searchParams.get('kind'))
          .filter((worker) => url.searchParams.get('online') !== '1' || worker.online);
        ok(res, { workers, count: workers.length, instance: activeInstance });
      },
    },
    { method: 'POST', path: '/workers', handler: register },
    { method: 'POST', path: '/workers/pair', handler: register },
    { method: 'POST', path: '/workers/register', handler: register },
    {
      method: 'GET',
      path: '/workers/:id',
      handler: async (req, res, url, params) => {
        if (!requireRoot(res)) return;
        const worker = readWorker(root, params?.id);
        if (!worker) { bad(res, 404, `worker not found: ${params?.id}`, 'WORKER_NOT_FOUND'); return; }
        ok(res, worker);
      },
    },
    {
      method: 'POST',
      path: '/workers/:id/heartbeat',
      handler: async (req, res, url, params) => {
        if (!requireRoot(res)) return;
        const body = await readJson(req);
        const worker = heartbeatWorker(root, params?.id, {
          host: body.host,
          pid: body.pid,
          endpoint: body.endpoint,
          capabilities: body.capabilities,
          stats: body.stats,
        }, { extendToken: body.extendToken === true, ttlMs: body.ttlMs ?? null });
        if (!worker) { bad(res, 404, `worker not found or stopped: ${params?.id}`, 'WORKER_NOT_FOUND'); return; }
        ok(res, worker);
      },
    },
    {
      method: 'POST',
      path: '/workers/:id/rotate',
      handler: async (req, res, url, params) => {
        if (!requireRoot(res)) return;
        const body = await readJson(req);
        ok(res, rotateWorkerToken(root, params?.id, { tokenTtlMs: body.tokenTtlMs ?? null, tokenMaxAgeMs: body.tokenMaxAgeMs ?? null }));
      },
    },
    {
      method: 'POST',
      path: '/workers/:id/token',
      handler: async (req, res, url, params) => {
        if (!requireRoot(res)) return;
        const body = await readJson(req);
        ok(res, rotateWorkerToken(root, params?.id, { tokenTtlMs: body.tokenTtlMs ?? null, tokenMaxAgeMs: body.tokenMaxAgeMs ?? null }));
      },
    },
    {
      method: 'POST',
      path: '/workers/:id/stop',
      handler: async (req, res, url, params) => {
        if (!requireRoot(res)) return;
        const body = await readJson(req);
        ok(res, stopWorker(root, params?.id, { reason: typeof body.reason === 'string' ? body.reason : 'api' }));
      },
    },
    {
      method: 'DELETE',
      path: '/workers/:id',
      handler: async (req, res, url, params) => {
        if (!requireRoot(res)) return;
        ok(res, { removed: removeWorker(root, params?.id), id: params?.id });
      },
    },
    {
      method: 'POST',
      path: '/workers/:id/verify',
      handler: async (req, res, url, params) => {
        if (!requireRoot(res)) return;
        const body = await readJson(req);
        const verified = verifyWorkerToken(root, body.token, { id: params?.id, allowExpired: body.allowExpired === true });
        ok(res, { ...verified, worker: verified.worker ? { id: verified.worker.id, kind: verified.worker.kind, online: verified.worker.online, expired: verified.worker.expired } : undefined });
      },
    },
  ];
}
