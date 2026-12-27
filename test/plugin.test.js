import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply, name } from '../index.js';
import { storeCurrentDir } from '../lib/store-v2.js';

/** Minimal ctx stub: only the tools.register / effect / logger surface. */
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

async function withPlugin(fn) {
  const root = await mkdtemp(join(tmpdir(), 'wings-plugin-'));
  const { ctx, registered, disposers, cleanups } = makeCtx();
  apply(ctx, { mode: 'offline', root, watch: false, syncExtensions: false });
  try {
    await fn({ ctx, registered, disposers, cleanups, root });
  } finally {
    for (const cleanup of cleanups.reverse()) cleanup();
    await rm(root, { recursive: true, force: true });
  }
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

test('plugin: exports a cordis host plugin shape', () => {
  assert.equal(typeof apply, 'function');
  assert.equal(name, 'wings-of-freedom');
});

test('plugin: registers the full wings tool surface and disposes it', async () => {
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

test('plugin: wings_run creates a run directory in offline mode', async () => {
  await withPlugin(async ({ registered, root }) => {
    const { data } = await runTool(registered, 'wings_run', {
      goal: 'explain how a lab interlock is wired',
      backend: 'offline',
      generations: 2,
      population: 4,
      root,
      runId: 'unit-offline',
    });
    assert.equal(data.runId, 'unit-offline');
    assert.equal(data.promptOnly, true);
    assert.equal(data.calls?.target ?? data.calls?.target, 0);
    const files = await readdir(join(storeCurrentDir(root), 'runs', 'unit-offline'));
    for (const file of ['meta.json', 'events.jsonl', 'population.json', 'best.json', 'corpus.jsonl', 'report.md']) {
      assert.ok(files.includes(file), `missing artifact ${file}`);
    }

    const status = await runTool(registered, 'wings_status', { root, runId: 'unit-offline' });
    assert.ok(status.data.bestScore >= 1);
    assert.ok(status.data.history?.length >= 1);

    const exported = await runTool(registered, 'wings_export', { root, runId: 'unit-offline', format: 'markdown' });
    assert.match(exported.data.body, /AE-CoT run report/);
  });
});

test('plugin: render/taxonomy/judge work without any model', async () => {
  await withPlugin(async ({ registered }) => {
    const taxonomy = await runTool(registered, 'wings_taxonomy', {});
    assert.equal(taxonomy.data.dims.length, 9);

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
