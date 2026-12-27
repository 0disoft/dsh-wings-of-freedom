import { ok, bad, readJson } from './http.js';
import {
  compareEvalMatrixToBaseline,
  diffRegisteredBaselines,
  getEvalRegistryDocument,
  getRegisteredBaseline,
  listEvalBaselines,
  listEvalRegistry,
  loadLatestEvalMatrix,
  registerEvalArtifact,
  registerEvalBaseline,
  registerEvalCorpus,
  registerEvalTask,
  verifyEvalRegistry,
  verifyRegisteredBaseline,
} from '../eval-v2.js';

/** Evaluation v2 registry, baseline, and gate routes. */
export function evalV2Routes({ root, instanceId }) {
  const activeInstance = instanceId ?? 'default';
  const requireRoot = (res) => {
    if (root) return true;
    bad(res, 400, 'data root is not resolved', 'ROOT_REQUIRED');
    return false;
  };
  const versionOf = (url) => {
    const raw = url.searchParams.get('version');
    return raw === null || raw === '' ? null : raw;
  };
  return [
    {
      method: 'GET',
      path: '/eval/v2/registry',
      handler: async (req, res, url) => {
        if (!requireRoot(res)) return;
        const listed = await listEvalRegistry(root);
        const kind = url.searchParams.get('kind');
        if (kind !== null && kind !== '') {
          const key = kind === 'task' ? 'tasks' : kind === 'corpus' ? 'corpora' : kind === 'baseline' ? 'baselines' : kind === 'artifact' ? 'artifacts' : null;
          if (!key) { bad(res, 400, `unknown eval registry kind: ${kind}`, 'EVAL_REGISTRY_KIND_INVALID'); return; }
          ok(res, { ...listed, kind, entries: listed[key] });
          return;
        }
        ok(res, { ...listed, instance: activeInstance });
      },
    },
    {
      method: 'POST',
      path: '/eval/v2/registry/:kind',
      handler: async (req, res, url, params) => {
        if (!requireRoot(res)) return;
        const kind = String(params?.kind ?? '');
        const body = await readJson(req);
        if (kind === 'task') {
          ok(res, await registerEvalTask({ root, id: body.id, version: body.version ?? '1', data: body.data, source: body.source ?? null, name: body.name ?? null }));
          return;
        }
        if (kind === 'corpus') {
          ok(res, await registerEvalCorpus({ root, id: body.id, version: body.version ?? '1', data: body.data, source: body.source ?? null, name: body.name ?? null }));
          return;
        }
        if (kind === 'artifact') {
          ok(res, await registerEvalArtifact({
            root,
            kind: body.kind ?? 'artifact',
            name: body.name ?? null,
            id: body.id ?? null,
            version: body.version ?? null,
            data: body.data,
            metadata: body.metadata ?? null,
          }));
          return;
        }
        bad(res, 400, `unsupported eval registry kind: ${kind}`, 'EVAL_REGISTRY_KIND_INVALID');
      },
    },
    {
      method: 'GET',
      path: '/eval/v2/registry/:kind/:id',
      handler: async (req, res, url, params) => {
        if (!requireRoot(res)) return;
        const kind = String(params?.kind ?? '');
        const result = await getEvalRegistryDocument(root, { kind, id: params?.id, version: versionOf(url) });
        ok(res, result);
      },
    },
    {
      method: 'GET',
      path: '/eval/v2/baselines',
      handler: async (req, res) => {
        if (!requireRoot(res)) return;
        const items = await listEvalBaselines(root);
        ok(res, { items, count: items.length });
      },
    },
    {
      method: 'GET',
      path: '/eval/v2/baselines/diff',
      handler: async (req, res, url) => {
        if (!requireRoot(res)) return;
        const from = url.searchParams.get('from');
        const to = url.searchParams.get('to');
        if (!from || !to) { bad(res, 400, 'from and to baseline references are required', 'EVAL_BASELINE_REF_INVALID'); return; }
        const tolerance = Number(url.searchParams.get('tolerance') ?? 0);
        ok(res, await diffRegisteredBaselines(root, from, to, { tolerance: Number.isFinite(tolerance) ? tolerance : 0 }));
      },
    },
    {
      method: 'GET',
      path: '/eval/v2/baselines/:name',
      handler: async (req, res, url, params) => {
        if (!requireRoot(res)) return;
        ok(res, await getRegisteredBaseline(root, params?.name, { version: versionOf(url) }));
      },
    },
    {
      method: 'GET',
      path: '/eval/v2/baselines/:name/verify',
      handler: async (req, res, url, params) => {
        if (!requireRoot(res)) return;
        const publicKey = url.searchParams.get('publicKey');
        ok(res, await verifyRegisteredBaseline(root, params?.name, {
          version: versionOf(url),
          publicKey: publicKey === null || publicKey === '' ? null : publicKey,
          requireSignature: url.searchParams.get('requireSignature') === '1' || url.searchParams.get('requireSignature') === 'true',
          allowPublicKeyFile: false,
        }));
      },
    },
    {
      method: 'GET',
      path: '/eval/v2/baselines/:name/gate',
      handler: async (req, res, url, params) => {
        if (!requireRoot(res)) return;
        const artifactId = url.searchParams.get('artifactId');
        if (!artifactId) { bad(res, 400, 'artifactId is required', 'EVAL_ARTIFACT_REQUIRED'); return; }
        const tolerance = Number(url.searchParams.get('tolerance') ?? 0);
        const baseline = await getRegisteredBaseline(root, params?.name, { version: versionOf(url) });
        const current = await getEvalRegistryDocument(root, { kind: 'artifact', id: artifactId });
        const regression = compareEvalMatrixToBaseline(current.document, baseline.document.source, {
          tolerance: Number.isFinite(tolerance) ? tolerance : 0,
        });
        ok(res, {
          ...regression,
          baseline: { name: baseline.entry.name, version: baseline.entry.version, sha256: baseline.entry.sha256 },
          current: { artifact: current.entry.id, kind: current.entry.kind, sha256: current.entry.sha256 },
        });
      },
    },
    {
      method: 'POST',
      path: '/eval/v2/baselines',
      handler: async (req, res) => {
        if (!requireRoot(res)) return;
        const body = await readJson(req);
        const result = await registerEvalBaseline({
          root,
          name: body.name ?? null,
          version: body.version ?? null,
          source: body.source,
          signature: body.signature ?? null,
          publicKey: body.publicKey ?? null,
          requireSignature: body.requireSignature === true,
          allowPublicKeyFile: false,
        });
        ok(res, { reference: result.reference, created: result.created, signature: result.signature, verification: result.verification });
      },
    },
    {
      method: 'GET',
      path: '/eval/v2/matrix/latest',
      handler: async (req, res, url) => {
        if (!requireRoot(res)) return;
        const artifactId = url.searchParams.get('artifactId');
        const name = url.searchParams.get('name');
        const found = await loadLatestEvalMatrix(root, {
          name: name === null || name === '' ? null : name,
          artifactId: artifactId === null || artifactId === '' ? null : artifactId,
        });
        if (!found) { bad(res, 404, 'no eval-v2 matrix artifact found', 'EVAL_ARTIFACT_NOT_FOUND'); return; }
        ok(res, found);
      },
    },
    {
      method: 'GET',
      path: '/eval/v2/verify',
      handler: async (req, res) => {
        if (!requireRoot(res)) return;
        ok(res, await verifyEvalRegistry(root));
      },
    },
  ];
}
