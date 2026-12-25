import { listExtensions } from '../extension-lifecycle.js';
import { ok } from './http.js';

/** Installed extension inventory for the active runtime instance/root. */
export function extensionRoutes({ root, transport, instanceId }) {
  return [
    {
      method: 'GET',
      path: '/extensions',
      handler: async (req, res) => {
        if (transport?.extensionsReady) {
          try { await transport.extensionsReady; } catch { /* sync failures are recorded per extension */ }
        }
        const result = await listExtensions({
          extensions: transport?.extensions ?? null,
          root: root ?? null,
          env: process.env,
          instanceId: instanceId ?? transport?.instanceId ?? 'default',
        });
        ok(res, result);
      },
    },
  ];
}
