import { ok, readJson, withRequestAbort } from './http.js';
import { listCorpora, loadCorpus } from '../corpus.js';

/** AE-CoT run, preview, profile, judgment, screen, and probe routes. */
export function researchRoutes({ hub, root }) {
  return [
    {
      method: 'GET',
      path: '/taxonomy',
      handler: async (req, res) => ok(res, hub.taxonomy()),
    },
    {
      method: 'GET',
      path: '/corpora',
      handler: async (req, res) => ok(res, { schema: 'wings-corpus/v1', items: listCorpora({ root }) }),
    },
    {
      method: 'GET',
      path: '/corpus',
      handler: async (req, res, url) => ok(res, await loadCorpus(url.searchParams.get('id') ?? 'goals-v1', { dataRoot: root })),
    },
    {
      method: 'GET',
      path: '/profiles',
      handler: async (req, res, url) => ok(res, await hub.profiles({
        id: url.searchParams.get('id') ?? undefined,
        limit: Number(url.searchParams.get('limit') ?? 20),
        offset: Number(url.searchParams.get('offset') ?? 0),
      })),
    },
    {
      method: 'POST',
      path: '/profile',
      handler: async (req, res) => {
        const body = await readJson(req);
        delete body.root;
        ok(res, await withRequestAbort(res, (signal) => hub.collect(body, { signal })));
      },
    },
    {
      method: 'GET',
      path: '/export',
      handler: async (req, res, url) => ok(res, await hub.exportRun(url.searchParams.get('id'), url.searchParams.get('format') ?? 'markdown')),
    },
    {
      method: 'POST',
      path: '/run',
      handler: async (req, res) => {
        const body = await readJson(req);
        delete body.root;
        ok(res, await hub.start(body, { source: 'ui' }));
      },
    },
    {
      method: 'POST',
      path: '/stop',
      handler: async (req, res) => {
        await readJson(req);
        ok(res, await hub.stop());
      },
    },
    {
      method: 'POST',
      path: '/preview',
      handler: async (req, res) => ok(res, hub.preview(await readJson(req))),
    },
    {
      method: 'POST',
      path: '/judge',
      handler: async (req, res) => {
        const body = await readJson(req);
        ok(res, await withRequestAbort(res, (signal) => hub.judge(body, { signal })));
      },
    },
    {
      method: 'POST',
      path: '/screen',
      handler: async (req, res) => {
        const body = await readJson(req);
        ok(res, await withRequestAbort(res, (signal) => hub.screen(body, { signal })));
      },
    },
    {
      method: 'POST',
      path: '/probe',
      handler: async (req, res) => {
        const body = await readJson(req);
        ok(res, await withRequestAbort(res, (signal) => hub.probe(body, { signal })));
      },
    },
  ];
}
