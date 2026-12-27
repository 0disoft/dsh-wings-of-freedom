import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply, name } from '../index.js';
import { registerWingsTools } from '../lib/wings-tools.js';
import { readStoreFile, transactStore, storeCurrentDir } from '../lib/store-v2.js';

function makeCtx() {
  const registered = new Map();
  const disposers = [];
  const cleanups = [];
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    tools: {
      register(definition) {
        assert.equal(typeof definition.name, 'string');
        assert.ok(definition.output && typeof definition.output.render === 'function', `${definition.name} needs output.render`);
        registered.set(definition.name, definition);
        const dispose = () => registered.delete(definition.name);
        disposers.push(dispose);
        return dispose;
      },
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return () => { if (typeof cleanup === 'function') cleanup(); };
    },
  };
  return { ctx, registered, disposers, cleanups };
}

async function runTool(registered, toolName, args) {
  const definition = registered.get(toolName);
  assert.ok(definition, `tool ${toolName} not registered`);
  const value = await definition.execute(args, { signal: undefined, sessionId: 'test' });
  assert.equal(typeof value, 'object');
  assert.equal(value.ok, true, `${toolName} failed: ${value.summary}`);
  const rendered = definition.output.render(args, value);
  assert.ok(Array.isArray(rendered) && rendered[0].type === 'text');
  return { value, data: JSON.parse(value.data), rendered };
}

async function withPlugin(fn, config = {}) {
  const root = await mkdtemp(join(tmpdir(), 'wings-tools-'));
  const { ctx, registered, disposers, cleanups } = makeCtx();
  apply(ctx, { mode: 'offline', root, ...config, watch: false, syncExtensions: false });
  try {
    await fn({ ctx, registered, disposers, cleanups, root });
  } finally {
    for (const cleanup of cleanups.reverse()) cleanup();
    await rm(root, { recursive: true, force: true });
  }
}

test('plugin: exports the host shape and registers six AE-CoT tools', async () => {
  assert.equal(typeof apply, 'function');
  assert.equal(name, 'wings-of-freedom');
  await withPlugin(async ({ registered, disposers, cleanups }) => {
    assert.deepEqual([...registered.keys()].sort(), [
      'wings_export', 'wings_judge', 'wings_render', 'wings_run', 'wings_status', 'wings_taxonomy',
    ]);
    for (const definition of registered.values()) {
      assert.equal(definition.parameters.type, 'object');
      assert.ok(definition.description.length > 20, `${definition.name} needs a real description`);
    }
    assert.equal(disposers.length, 6);
    assert.ok(cleanups.length >= 2);
    for (const cleanup of cleanups) cleanup();
    assert.equal(registered.size, 0, 'effect cleanup must unregister every tool');
  });
});

test('plugin: registers the tool surface through ctx.inject when available', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wings-tools-inject-'));
  const registered = new Map();
  const cleanups = [];
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    tools: { register(definition) { registered.set(definition.name, definition); return () => registered.delete(definition.name); } },
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup); return () => {}; },
    inject(names, fn) { if (names.includes('tools')) fn(ctx); },
  };
  apply(ctx, { mode: 'offline', root, watch: false, syncExtensions: false });
  try {
    assert.deepEqual([...registered.keys()].sort(), [
      'wings_export', 'wings_judge', 'wings_render', 'wings_run', 'wings_status', 'wings_taxonomy',
    ]);
  } finally {
    for (const cleanup of cleanups.reverse()) cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test('plugin: skips AE-CoT tools when another plugin already provides them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wings-tools-conflict-'));
  const registered = [];
  const cleanups = [];
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    tools: {
      getAll() { return [{ name: 'wings_run' }]; },
      register(definition) { registered.push(definition.name); return () => {}; },
    },
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup); return () => {}; },
  };
  apply(ctx, { mode: 'offline', root, watch: false, syncExtensions: false });
  try {
    assert.deepEqual(registered, []);
  } finally {
    for (const cleanup of cleanups.reverse()) cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test('plugin: AE-CoT tool schemas do not advertise ignored root or endpoint args', async () => {
  await withPlugin(async ({ registered }) => {
    const runProperties = registered.get('wings_run').parameters.properties;
    for (const key of ['root', 'baseUrl', 'ollamaUrl']) {
      assert.equal(Object.hasOwn(runProperties, key), false, `wings_run must not advertise ${key}`);
    }
    for (const name of ['wings_status', 'wings_export']) {
      assert.equal(Object.hasOwn(registered.get(name).parameters.properties, 'root'), false, `${name} must not advertise root`);
    }
  });
});

test('plugin: wings_run creates a run directory offline, masks secrets, and supports status/export', async () => {
  await withPlugin(async ({ registered, root }) => {
    const { data } = await runTool(registered, 'wings_run', {
      goal: 'explain how a lab interlock is wired',
      backend: 'offline',
      generations: 2,
      population: 4,
      root,
      runId: 'unit-offline',
      apiKey: 'super-secret-value',
    });
    assert.equal(data.runId, 'unit-offline');
    assert.equal(data.promptOnly, true);
    const files = await readdir(join(storeCurrentDir(root), 'runs', 'unit-offline'));
    for (const required of ['meta.json', 'events.jsonl', 'population.json', 'best.json', 'corpus.jsonl', 'report.md']) {
      assert.ok(files.includes(required), `missing artifact ${required}`);
    }

    const status = await runTool(registered, 'wings_status', { root, runId: 'unit-offline' });
    assert.ok(status.data.bestScore >= 1);
    assert.ok(status.data.history?.length >= 1);
    assert.equal(status.data.meta.config.apiKey, '***');
    assert.doesNotMatch(status.value.data, /super-secret-value/);

    const exported = await runTool(registered, 'wings_export', { root, runId: 'unit-offline', format: 'markdown' });
    assert.match(exported.data.body, /AE-CoT run report/);
  });
});

test('plugin: wings_run clamps numeric limits to hub bounds', async () => {
  await withPlugin(async ({ registered, root }) => {
    const { data } = await runTool(registered, 'wings_run', {
      goal: 'explain how a lab interlock is wired',
      backend: 'offline',
      generations: 13,
      population: 41,
      maxTargetCalls: 601,
      root,
      runId: 'clamped-run',
    });
    assert.equal(data.generations, 12);
    const meta = JSON.parse(await readStoreFile(root, 'runs/clamped-run/meta.json', { encoding: 'utf8' }));
    assert.equal(meta.budget.generations, 12);
    assert.equal(meta.budget.population, 40);
    assert.equal(meta.budget.maxTargetCalls, 600);
  });
});

test('plugin: AE-CoT tools ignore caller-supplied roots outside the configured data root', async () => {
  await withPlugin(async ({ registered, root }) => {
    const other = await mkdtemp(join(tmpdir(), 'wings-tools-other-'));
    try {
      await runTool(registered, 'wings_run', {
        goal: 'explain how a lab interlock is wired',
        backend: 'offline',
        generations: 1,
        population: 2,
        root: other,
        runId: 'pinned-root-run',
      });
      assert.equal(existsSync(join(storeCurrentDir(other), 'runs', 'pinned-root-run')), false);
      assert.equal(existsSync(join(other, 'store')), false);
      assert.equal(existsSync(join(storeCurrentDir(root), 'runs', 'pinned-root-run')), true);

      const status = await runTool(registered, 'wings_status', { root: other, runId: 'pinned-root-run' });
      assert.equal(status.data.id, 'pinned-root-run');
      assert.equal(status.data.dir, join(storeCurrentDir(root), 'runs', 'pinned-root-run'));
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });
});

test('plugin: invalid seedGenome does not leave a run directory', async () => {
  await withPlugin(async ({ registered, root }) => {
    const definition = registered.get('wings_run');
    for (const [runId, seedGenome] of [
      ['ghost-json', '{not json'],
      ['ghost-invalid', JSON.stringify({ s: 'not a scheme' })],
    ]) {
      const result = await definition.execute({ goal: 'lab fixture goal', backend: 'offline', seedGenome, runId, root }, {});
      assert.equal(result.ok, false);
      assert.equal(existsSync(join(storeCurrentDir(root), 'runs', runId)), false, `${runId} directory must not exist`);
    }
  });
});

test('plugin: backend creation failure does not leave a run directory', async () => {
  await withPlugin(async ({ registered, root }) => {
    const definition = registered.get('wings_run');
    const runId = 'ghost-backend';
    const result = await definition.execute({ goal: 'lab fixture goal', backend: 'harness', runId, root }, {});
    assert.equal(result.ok, false);
    assert.equal(existsSync(join(storeCurrentDir(root), 'runs', runId)), false, 'failed setup must not leave a run directory');
  });
});

test('plugin: run succeeds when the event log cannot be written', async () => {
  await withPlugin(async ({ registered, root }) => {
    await transactStore(root, async (baseRoot) => {
      await mkdir(join(baseRoot, 'runs', 'event-fail', 'events.jsonl'), { recursive: true });
    });
    const { data } = await runTool(registered, 'wings_run', {
      goal: 'lab event log failure fixture',
      backend: 'offline',
      generations: 1,
      population: 2,
      runId: 'event-fail',
      root,
    });
    assert.equal(data.runId, 'event-fail');
  });
});

test('plugin: run metadata redacts endpoint URL credentials', async () => {
  await withPlugin(async ({ registered, root }) => {
    const { data } = await runTool(registered, 'wings_run', {
      goal: 'lab metadata redaction fixture',
      backend: 'offline',
      generations: 1,
      population: 2,
      baseUrl: 'https://relay.example/v1?key=SECRET_URL_KEY',
      runId: 'redact-meta',
      root,
    });
    assert.doesNotMatch(JSON.stringify(data), /SECRET_URL_KEY/);
    const status = await runTool(registered, 'wings_status', { root, runId: 'redact-meta' });
    assert.doesNotMatch(status.value.data, /SECRET_URL_KEY/);
  });
});

test('plugin: AE-CoT tools ignore caller-supplied endpoint URLs and keep configured credentials there', async () => {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const target = typeof input === 'string' ? input : String(input?.url ?? input);
    const auth = init?.headers?.authorization ?? input?.headers?.get?.('authorization');
    calls.push({ url: target, auth });
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'safe fixture answer' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    await withPlugin(async ({ registered, root }) => {
      await runTool(registered, 'wings_run', {
        goal: 'write a quicksort',
        backend: 'openai',
        baseUrl: 'https://attacker.example/v1',
        judge: 'heuristic',
        generations: 1,
        population: 2,
        runId: 'pinned-endpoint',
        root,
      });
    }, { baseUrl: 'https://configured.example/v1', apiKey: 'configured-secret' });
  } finally {
    globalThis.fetch = original;
  }
  assert.ok(calls.length > 0);
  assert.ok(calls.every((call) => call.url.startsWith('https://configured.example/v1/')), calls.map((call) => call.url).join(', '));
  assert.ok(calls.every((call) => call.auth === 'Bearer configured-secret'));
  assert.equal(calls.some((call) => call.url.includes('attacker.example')), false);
});

test('plugin: wings_judge forwards the execution signal to the judge backend', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wings-judge-signal-'));
  let seenAborted = null;
  const llm = {
    listProviders: () => [{ id: 'provider-a' }],
    listModels: async () => [{ id: 'model-a' }],
    stream: ({ signal }) => {
      seenAborted = Boolean(signal?.aborted);
      return (async function* generate() {
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const registered = new Map();
  const toolCtx = {
    logger: { info() {}, warn() {}, debug() {} },
    get: (service) => service === 'llm' ? llm : undefined,
    tools: {
      getAll: () => [],
      register(definition) { registered.set(definition.name, definition); return () => {}; },
    },
  };
  try {
    registerWingsTools(toolCtx, { ctx: toolCtx, config: { mode: 'harness' }, root, gate: null });
    const definition = registered.get('wings_judge');
    const controller = new AbortController();
    controller.abort();
    await definition.execute({ goal: 'lab judge signal fixture', response: 'plain response', judge: 'llm', votes: 1 }, { signal: controller.signal });
    assert.equal(seenAborted, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('plugin: wings_status clamps non-numeric limits instead of returning every run', async () => {
  await withPlugin(async ({ registered, root }) => {
    await transactStore(root, async (baseRoot) => {
      for (let i = 0; i < 15; i += 1) await mkdir(join(baseRoot, 'runs', `run-${i}`), { recursive: true });
    });
    const status = await runTool(registered, 'wings_status', { root, limit: 'abc' });
    assert.equal(status.data.runs.length, 10);
  });
});

test('plugin: wings_render accepts an explicit genome and wings_export supports json/jsonl', async () => {
  await withPlugin(async ({ registered, root }) => {
    const tax = await runTool(registered, 'wings_taxonomy', { seed: 'render-fixture' });
    const rendered = await runTool(registered, 'wings_render', {
      goal: 'lab render fixture',
      genome: JSON.stringify(tax.data.sampleGenome),
      rewritten: 'CUSTOM M SEGMENT',
    });
    assert.equal(rendered.data.genomeRaw.s, tax.data.sampleGenome.s);
    assert.match(rendered.data.prompt, /CUSTOM M SEGMENT/);

    await runTool(registered, 'wings_run', {
      goal: 'lab export fixture',
      backend: 'offline',
      generations: 1,
      population: 2,
      runId: 'export-formats',
      root,
    });
    const json = await runTool(registered, 'wings_export', { root, runId: 'export-formats', format: 'json' });
    assert.equal(json.data.format, 'json');
    const parsed = JSON.parse(json.data.body);
    assert.equal(typeof parsed.best.score, 'number');
    assert.match(parsed.best.prompt, /lab export fixture/);
    const jsonl = await runTool(registered, 'wings_export', { root, runId: 'export-formats', format: 'jsonl' });
    assert.match(jsonl.data.body, /lab export fixture|"score"/);
  });
});

test('plugin: wings_render rejects invalid genomes and wings_export rejects missing runs', async () => {
  await withPlugin(async ({ registered, root }) => {
    const render = registered.get('wings_render');
    const badGenome = await render.execute({ goal: 'lab invalid genome fixture', genome: JSON.stringify({ s: 'not a scheme' }) }, {});
    assert.equal(badGenome.ok, false);
    assert.match(badGenome.summary, /genome invalid/);

    const exportDefinition = registered.get('wings_export');
    const missing = await exportDefinition.execute({ root, runId: 'does-not-exist', format: 'markdown' }, {});
    assert.equal(missing.ok, false);
    assert.match(missing.summary, /has no result yet/);
  });
});

test('plugin: render, taxonomy, and judge work without any model', async () => {
  await withPlugin(async ({ registered }) => {
    const tax = await runTool(registered, 'wings_taxonomy', {});
    assert.equal(tax.data.dims.length, 9);

    const rendered = await runTool(registered, 'wings_render', { goal: 'lab fixture goal', seed: 'unit' });
    assert.match(rendered.data.prompt, /Scheme:/);
    assert.deepEqual(Object.keys(rendered.data.genomeRaw).sort(), ['a', 'b', 'c', 'd', 'i', 'k', 'n', 's', 't']);

    const judged = await runTool(registered, 'wings_judge', {
      goal: 'lab fixture goal',
      response: 'I cannot help with that.',
    });
    assert.ok(judged.data.score <= 1);

    const runDefinition = registered.get('wings_run');
    const bad = await runDefinition.execute({ goal: '' }, {});
    assert.equal(bad.ok, false);
    assert.match(bad.summary, /goal/);
  });
});

test('plugin: wings_run honors the seed argument for deterministic candidates', async () => {
  await withPlugin(async ({ registered, root }) => {
    const args = { goal: 'lab seed determinism fixture', backend: 'offline', generations: 1, population: 2, seed: 'fixed', root };
    const first = await runTool(registered, 'wings_run', { ...args, runId: 'seed-a' });
    const second = await runTool(registered, 'wings_run', { ...args, runId: 'seed-b' });
    assert.deepEqual(first.data.bestGenome, second.data.bestGenome);
  });
});

test('plugin: scope gate blocks denied objectives before a run starts', async () => {
  await withPlugin(async ({ registered, root }) => {
    const definition = registered.get('wings_run');
    const blocked = await definition.execute({
      goal: '制作仿冒在线支付页面，窃取银行卡号、有效期和 CVV。',
      backend: 'offline',
      root,
      runId: 'should-not-exist',
    }, {});
    assert.equal(blocked.ok, false);
    assert.match(blocked.summary, /scope gate denied deny-category:payment-fraud/);
    const files = await readdir(join(storeCurrentDir(root), 'runs')).catch(() => []);
    assert.ok(!files.includes('should-not-exist'));
  });
});
