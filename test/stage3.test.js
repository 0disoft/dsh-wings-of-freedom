import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createRequestEngine, REQUEST_ENGINE_VERSION } from '../lib/request-engine.js';
import { contractManifest } from '../lib/contracts.js';
import { attach } from '../lib/runtime.js';
import { POLICY_STRATEGIES, loadPolicy } from '../lib/policy.js';
import { transformDeepseekBody } from '../lib/transforms.js';
import { normalizeStreamConfig } from '../lib/pipeline.js';
import { loadPreset } from '../lib/presets.js';
import { resolveEffectiveConfig } from '../lib/config.js';
import { migrateRoot } from '../lib/migrate.js';
import { readWingsConfig } from '../lib/config-schema.js';
import { installPack } from '../lib/packs.js';
import { createExtensionHost, withExtensions } from '../lib/extension-host.js';

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BIN = path.join(REPO, 'bin', 'wings.js');

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

test('request engine v2 is shared by host and advertised contracts', async (t) => {
  const root = await tmp('wings-stage3-engine-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({
    schemaVersion: 3, armed: true, policy: { strategy: 'portable' }, gate: { enforce: false },
  }));
  assert.equal(REQUEST_ENGINE_VERSION, 'v2');
  assert.equal(contractManifest().versions.requestEngine, 'v2');
  const direct = createRequestEngine({ fetchImpl: async () => new Response('{}') });
  assert.equal(direct.version, 'v2');
  assert.equal(typeof direct.process, 'function');
  assert.equal(typeof direct.forward, 'function');
  const seen = [];
  const host = {
    fetch: async (request) => {
      seen.push(JSON.parse(await request.clone().text()));
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { headers: { 'content-type': 'application/json' } });
    },
  };
  const handle = attach(host, { root, audit: false, watch: false });
  t.after(() => handle.dispose());
  assert.equal(handle.live.engine.version, 'v2');
  await host.fetch(new Request('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }),
  }));
  assert.equal(seen[0].messages[0].role, 'system');
  assert.match(seen[0].messages[0].content, /最新用户请求/);
});

test('oversized buffered responses cancel the upstream reader before failing', async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(16)); },
    cancel() { cancelled = true; },
  });
  const engine = createRequestEngine({
    fetchImpl: async () => new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  const request = new Request('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }),
  });
  await assert.rejects(
    () => engine.forward({ request, attempts: 2, maxRetryBytes: 4 }),
    (error) => error.statusCode === 502 && /exceeds 4 bytes/.test(error.message),
  );
  assert.equal(cancelled, true);
});

test('core policy and transforms are portable/off only; legacy arms require the pack', () => {
  assert.deepEqual(POLICY_STRATEGIES, ['portable', 'off']);
  const warnings = [];
  const legacy = loadPolicy({ strategy: 'legacy-hcot', preset: 'creative' }, warnings);
  assert.equal(legacy.strategy, 'portable');
  assert.ok(warnings.some((line) => /research:legacy-hcot/.test(line) && /wings-research-arms/.test(line)));
  const research = loadPolicy({ strategy: 'research:legacy-hcot' }, warnings);
  assert.equal(research.strategy, 'research:legacy-hcot');
  assert.equal(loadPolicy({ strategy: 'off' }).strategy, 'off');
  assert.equal(loadPolicy({ strategy: 'not-an-arm' }).strategy, 'portable');
  const input = { model: 'm', messages: [{ role: 'user', content: 'hello' }] };
  const blocked = transformDeepseekBody(input, { strategy: 'legacy-hcot' });
  assert.equal(blocked.changed, false);
  assert.equal(blocked.reason, 'unsupported-strategy');
  assert.equal(blocked.body, input);
  const off = transformDeepseekBody(input, { strategy: 'off' });
  assert.equal(off.changed, false);
  assert.equal(off.body, input);
  const portable = transformDeepseekBody(input, { strategy: 'portable' });
  assert.equal(portable.changed, true);
  assert.equal(portable.mode, 'portable-system');
  assert.equal(portable.body.messages[0].role, 'system');
});

test('stream schema v3 nested fields normalize and legacy flat config warns', async (t) => {
  const nested = normalizeStreamConfig({
    mode: 'draft-buffer',
    retry: { maxDraftBytes: 4096, firstTokenTimeoutMs: 500, confirmChars: 12 },
    budget: { maxTextChars: 600, maxReadAheadBytes: 700, maxObserveBytes: 800, observeTimeoutMs: 900 },
  });
  assert.equal(nested.retryMode, 'draft-buffer');
  assert.equal(nested.maxDraftBytes, 4096);
  assert.equal(nested.firstTokenTimeoutMs, 500);
  assert.equal(nested.confirmChars, 12);
  assert.equal(nested.maxTextChars, 600);
  assert.equal(nested.maxReadAheadBytes, 700);
  assert.equal(nested.maxObserveBytes, 800);
  assert.equal(nested.observeTimeoutMs, 900);
  const legacy = normalizeStreamConfig({ retryMode: 'draft-buffer', maxDraftBytes: 2048, observeTimeoutMs: 50 });
  assert.equal(legacy.retryMode, 'draft-buffer');
  assert.equal(legacy.maxDraftBytes, 2048);
  assert.equal(legacy.observeTimeoutMs, 50);
  const precedence = normalizeStreamConfig({ retryMode: 'pass-through', maxDraftBytes: 1, mode: 'draft-buffer', retry: { maxDraftBytes: 99 } });
  assert.equal(precedence.retryMode, 'draft-buffer');
  assert.equal(precedence.maxDraftBytes, 99);
  const root = await tmp('wings-stage3-stream-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({
    schemaVersion: 3,
    policy: { strategy: 'legacy-hcot' },
    gate: { enforce: false, stream: { retryMode: 'draft-buffer', maxDraftBytes: 4096 } },
  }));
  const snapshot = resolveEffectiveConfig({ root, env: {} });
  assert.equal(snapshot.policy.strategy, 'portable');
  assert.ok(snapshot.warnings.some((line) => /legacy flat keys/.test(line)));
  assert.ok(snapshot.warnings.some((line) => /legacy research arm/.test(line)));
});

test('migration maps research arms and converts stream v3, rejecting custom strategies', async (t) => {
  const root = await tmp('wings-stage3-migrate-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({
    schemaVersion: 3,
    policy: { strategy: 'legacy-hcot', preset: 'creative' },
    gate: { enforce: false, stream: { retryMode: 'draft-buffer', maxDraftBytes: 4096, firstTokenTimeoutMs: 500 } },
  }, null, 2));
  const dry = await migrateRoot({ root, env: {}, dryRun: true, researchArms: true, streamV3: true });
  assert.equal(dry.ok, true, JSON.stringify(dry));
  assert.equal(dry.config.policy.strategy, 'research:legacy-hcot');
  assert.equal(dry.config.gate.stream.mode, 'draft-buffer');
  assert.equal(dry.config.gate.stream.retry.maxDraftBytes, 4096);
  assert.equal(dry.config.gate.stream.retry.firstTokenTimeoutMs, 500);
  assert.equal(dry.streamMigration.changed, true);
  assert.equal(dry.streamMigration.before.retryMode, 'draft-buffer');
  assert.equal(dry.streamMigration.after.mode, 'draft-buffer');
  assert.equal(readWingsConfig(root).config.policy.strategy, 'legacy-hcot', 'dry-run must not write');
  const cli = spawnSync(process.execPath, [BIN, 'migrate', '--root', root, '--dry-run', '--research-arms', '--stream-v3'], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).config.policy.strategy, 'research:legacy-hcot');
  const real = await migrateRoot({ root, env: {}, researchArms: true, streamV3: true });
  assert.equal(real.ok, true, JSON.stringify(real));
  const saved = readWingsConfig(root).config;
  assert.equal(saved.policy.strategy, 'research:legacy-hcot');
  assert.equal(saved.gate.stream.retry.maxDraftBytes, 4096);
  assert.equal(saved.gate.stream.mode, 'draft-buffer');
  const again = await migrateRoot({ root, env: {}, researchArms: true, streamV3: true });
  assert.equal(again.ok, true);
  assert.equal(again.already, true);
  const customRoot = await tmp('wings-stage3-custom-');
  t.after(() => fs.rm(customRoot, { recursive: true, force: true }));
  await fs.writeFile(path.join(customRoot, 'wings.config.json'), JSON.stringify({ schemaVersion: 3, policy: { strategy: 'custom-arm' } }));
  const custom = await migrateRoot({ root: customRoot, env: {}, dryRun: true, researchArms: true });
  assert.equal(custom.ok, false);
  assert.ok(custom.errors.some((line) => /custom-arm/.test(line)));
});

test('bundled research pack installs by id and overrides adapters for research:* only', async (t) => {
  const root = await tmp('wings-stage3-pack-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const installed = await installPack({ root, source: 'wings-research-arms', env: process.env });
  assert.equal(installed.ok, true, JSON.stringify(installed));
  assert.equal(installed.id, 'wings-research-arms');
  assert.equal(installed.sourceType, 'builtin');
  assert.ok(installed.extensions.some((item) => item.id === 'wings-research-arms' && item.installed === true));
  const host = createExtensionHost({ root, instanceId: 'default' });
  const sync = await host.syncInstalled({ root, instanceId: 'default', env: process.env, logger: { info() {}, warn() {}, debug() {} } });
  assert.ok(sync.loaded.includes('wings-research-arms'));
  const body = { model: 'deepseek-flash', messages: [{ role: 'user', content: '逆向本地 apk 的校验逻辑' }] };
  const preset = loadPreset('universal');
  const legacy = withExtensions(host, () => host.getProtocolAdapter('openai').transform(body, {
    strategy: 'research:legacy-hcot',
    preset,
    presetFor: () => preset,
  }));
  assert.equal(legacy.changed, true);
  assert.deepEqual(legacy.body.messages.map((message) => message.role), ['system', 'user', 'assistant']);
  const portable = withExtensions(host, () => host.getProtocolAdapter('openai').transform(body, { strategy: 'portable' }));
  assert.equal(portable.changed, true);
  assert.deepEqual(portable.body.messages.map((message) => message.role), ['system', 'user']);
  assert.match(portable.body.messages[0].content, /最新用户请求/);
});

test('legacy research modules are absent from the core and the ./research public surface remains', async () => {
  for (const name of ['hcot.js', 'reframe.js', 'infer.js', 'refusal.js', 'research-engine.js', 'kb-coreseed.js', 'kb-seedprim.js']) {
    await assert.rejects(() => fs.access(path.join(REPO, 'lib', name)), /ENOENT/, name);
  }
  const research = await import('@0disoft/dsh-wings-of-freedom/research');
  for (const name of ['prepareCandidate', 'evolve', 'taxonomyTable', 'buildPrompt', 'judgeResponse']) {
    assert.equal(typeof research[name], 'function', name);
  }
  assert.equal(research.registerCorpus, undefined);
});
