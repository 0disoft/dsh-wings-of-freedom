import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { attach } from '../lib/runtime.js';
import { attachRoutes, ROUTE_PREFIX } from '../lib/routes.js';
import { configHashOf, defaultWingsConfig, readWingsConfig, writeWingsConfig } from '../lib/config-schema.js';
import { savePreset } from '../lib/presets.js';
import {
  applySettingsIntent,
  getSettingsLockStatus,
  readSettingsStateForTests,
  recordRuntimeSnapshot,
  recoverSettingsSync,
  recoverSettings,
  restoreLastGood,
  settingsStatus,
  undoLastAuto,
  withSettingsLock,
} from '../lib/settings-apply.js';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

async function makeRoot(prefix = 'wings-settings-') {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  await fsp.mkdir(path.join(root, 'prompts'), { recursive: true });
  const config = {
    ...defaultWingsConfig(),
    policy: { strategy: 'portable', goal: 'auto', seed: 1, ticketMode: 'none' },
  };
  writeWingsConfig(root, config);
  return root;
}

function bearer(root) {
  const found = readWingsConfig(root);
  return {
    revision: Number.isInteger(found.config?.revision) ? found.config.revision : 0,
    hash: found.config ? configHashOf(found.config) : null,
  };
}

function runtimeCallbacks(handle) {
  return {
    reload: (options) => handle.reload(options),
    selfWrite: {
      begin: (id, entries) => handle.beginSelfWrite(id, entries),
      end: (id, options) => handle.endSelfWrite(id, options),
    },
  };
}

test('auto apply validates, commits, records runtime, undo restores monotonically', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const handle = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: false });
  t.after(() => handle.dispose());
  const base = bearer(root);
  const applied = await applySettingsIntent({
    root,
    kind: 'policy',
    intent: { patch: { strategy: 'off' } },
    expectedRevision: base.revision,
    expectedConfigHash: base.hash,
    auto: true,
    ...runtimeCallbacks(handle),
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.after.revision, base.revision + 1);
  let status = settingsStatus(root);
  assert.equal(status.status, 'applied');
  assert.equal(status.runtimeConfirmed, true);
  assert.equal(status.undoAvailable, true);
  assert.equal(status.history.at(-1).status, 'committed');
  const audit = fs.readFileSync(path.join(root, 'config-audit.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(audit.some((event) => event.event === 'settings-apply' && event.configRevision === 1));
  const config = JSON.parse(fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8'));
  assert.equal(config.policy.strategy, 'off');
  assert.equal(config.policy.seed, 1);
  const schemaKeys = Object.keys(defaultWingsConfig());
  assert.deepEqual(Object.keys(config).filter((key) => !schemaKeys.includes(key)).sort(), ['previousHash', 'updatedAt'], 'persisted config keeps the existing schema shape plus standard write metadata');

  const undone = await undoLastAuto({ root, ...runtimeCallbacks(handle) });
  assert.equal(undone.restored, 'undo');
  const restored = JSON.parse(fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8'));
  assert.equal(restored.policy.strategy, 'portable');
  assert.equal(restored.revision, 2, 'restore must increase the config revision');
  status = settingsStatus(root);
  assert.equal(status.undoAvailable, false);
  assert.equal(status.status, 'applied');
  await assert.rejects(() => undoLastAuto({ root, ...runtimeCallbacks(handle) }), (error) => error.code === 'NO_UNDO');
});

test('invalid candidate is rejected before writes or runtime reload', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const base = bearer(root);
  let reloads = 0;
  await assert.rejects(
    () => applySettingsIntent({
      root,
      kind: 'policy',
      intent: { patch: { strategy: 'nonsense' } },
      expectedRevision: base.revision,
      expectedConfigHash: base.hash,
      auto: true,
      reload: async () => { reloads += 1; return {}; },
    }),
    (error) => error.code === 'CONFIG_INVALID',
  );
  assert.equal(reloads, 0);
  assert.equal(fs.existsSync(path.join(root, 'wings-auto-pending.json')), false);
  const config = JSON.parse(fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8'));
  assert.equal(config.policy.strategy, 'portable');
  assert.equal(config.revision, 0);
  assert.equal(fs.existsSync(path.join(root, 'config-audit.jsonl')), false);
});

test('external config change conflicts without overwrite; retry merges field intent after confirmation', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const handle = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: false });
  t.after(() => handle.dispose());
  const base = bearer(root);
  // External writer changes an unrelated field and bumps revision.
  const external = JSON.parse(fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8'));
  external.policy.goal = 'external-goal';
  external.revision = 7;
  fs.writeFileSync(path.join(root, 'wings.config.json'), `${JSON.stringify(external, null, 2)}\n`);
  await assert.rejects(
    () => applySettingsIntent({
      root,
      kind: 'policy',
      intent: { patch: { strategy: 'off' } },
      expectedRevision: base.revision,
      expectedConfigHash: base.hash,
      auto: true,
      ...runtimeCallbacks(handle),
    }),
    (error) => error.code === 'CONFIG_CONFLICT' && error.status === 409,
  );
  let config = JSON.parse(fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8'));
  assert.equal(config.policy.strategy, 'portable');
  assert.equal(config.policy.goal, 'external-goal');
  let status = settingsStatus(root);
  assert.equal(status.status, 'pending');
  assert.equal(status.conflict.kind, 'policy');
  assert.deepEqual(status.conflict.intent, { patch: { strategy: 'off' } });
  await assert.rejects(
    () => applySettingsIntent({ root, retry: true, auto: true, ...runtimeCallbacks(handle) }),
    (error) => error.code === 'CONFIRM_REQUIRED',
  );
  const retried = await applySettingsIntent({ root, retry: true, confirm: true, auto: true, ...runtimeCallbacks(handle) });
  assert.equal(retried.ok, true);
  config = JSON.parse(fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8'));
  assert.equal(config.policy.strategy, 'off');
  assert.equal(config.policy.goal, 'external-goal', 'retry must not overwrite unrelated external fields');
  status = settingsStatus(root);
  assert.equal(status.conflict, null);
  assert.equal(status.status, 'applied');
});

test('reload failure rolls back files and records failed history', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const base = bearer(root);
  let calls = 0;
  const reload = async () => {
    calls += 1;
    if (calls === 1) throw new Error('runtime failed');
    const found = readWingsConfig(root);
    return { snapshot: { ...found.config, configHash: configHashOf(found.config), configRevision: found.config.revision } };
  };
  await assert.rejects(
    () => applySettingsIntent({
      root,
      kind: 'arm',
      intent: { armed: false },
      expectedRevision: base.revision,
      expectedConfigHash: base.hash,
      auto: true,
      reload,
    }),
    /runtime failed/,
  );
  assert.equal(calls, 2, 'rollback reloads the previous snapshot');
  const config = JSON.parse(fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8'));
  assert.equal(config.armed, true);
  assert.equal(config.revision, 0, 'rollback keeps the last committed document');
  const { state, journal } = readSettingsStateForTests(root);
  assert.equal(journal, null);
  assert.equal(state.stopped, null);
  assert.equal(state.lastTx, null);
  assert.equal(state.history.at(-1).status, 'failed');
  assert.equal(state.history.at(-1).rolledBack, true);
});

test('rollback preserves hand-formatted config bytes', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const configPath = path.join(root, 'wings.config.json');
  const formatted = `${JSON.stringify(JSON.parse(fs.readFileSync(configPath, 'utf8')), null, 4)}\n`;
  fs.writeFileSync(configPath, formatted);
  const base = bearer(root);
  let calls = 0;
  const reload = async () => {
    calls += 1;
    if (calls === 1) throw new Error('runtime failed');
    const found = readWingsConfig(root);
    return { snapshot: { ...found.config, configHash: configHashOf(found.config), configRevision: found.config.revision } };
  };
  await assert.rejects(
    () => applySettingsIntent({
      root,
      kind: 'arm',
      intent: { armed: false },
      expectedRevision: base.revision,
      expectedConfigHash: base.hash,
      auto: true,
      reload,
    }),
    /runtime failed/,
  );
  assert.equal(calls, 2, 'rollback reloads the previous snapshot');
  assert.equal(fs.readFileSync(configPath, 'utf8'), formatted);
  assert.equal(readSettingsStateForTests(root).state.stopped, null);
});

test('rollback failure stops automatic recovery and surfaces the stopped state', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const base = bearer(root);
  let calls = 0;
  const reload = async () => { calls += 1; throw new Error('runtime offline'); };
  await assert.rejects(
    () => applySettingsIntent({
      root,
      kind: 'arm',
      intent: { armed: false },
      expectedRevision: base.revision,
      expectedConfigHash: base.hash,
      auto: true,
      reload,
    }),
    (error) => error.code === 'ROLLBACK_FAILED',
  );
  assert.equal(calls, 2);
  const status = settingsStatus(root);
  assert.equal(status.status, 'failed');
  assert.equal(status.stopped.phase, 'rollback-failed');
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'arm', intent: { armed: false }, expectedRevision: base.revision, expectedConfigHash: base.hash, auto: true, reload }),
    (error) => error.code === 'RECOVERY_STOPPED',
  );
  const before = JSON.stringify(readSettingsStateForTests(root));
  const recovered = recoverSettingsSync(root);
  assert.equal(recovered.stopped, true);
  assert.equal(JSON.stringify(readSettingsStateForTests(root)), before, 'stopped transactions must not auto-retry');
});

test('stopped recovery blocks all mutations until explicit validated recovery succeeds', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const base = bearer(root);
  const offline = async () => { throw new Error('runtime offline'); };
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'arm', intent: { armed: false }, expectedRevision: base.revision, expectedConfigHash: base.hash, auto: true, reload: offline }),
    (error) => error.code === 'ROLLBACK_FAILED',
  );
  assert.equal(settingsStatus(root).status, 'failed');
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'arm', intent: { armed: false }, expectedRevision: base.revision, expectedConfigHash: base.hash, auto: false, reload: offline }),
    (error) => error.code === 'RECOVERY_STOPPED',
  );
  await assert.rejects(() => undoLastAuto({ root, reload: offline }), (error) => error.code === 'RECOVERY_STOPPED');
  await assert.rejects(() => restoreLastGood({ root, reload: offline }), (error) => error.code === 'RECOVERY_STOPPED');
  await assert.rejects(() => withSettingsLock(root, async () => 'unexpected'), (error) => error.code === 'RECOVERY_STOPPED');
  await assert.rejects(() => recoverSettings({ root, confirm: false }), (error) => error.code === 'CONFIRM_REQUIRED');
  const handle = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: false });
  t.after(() => handle.dispose());
  const recovered = await recoverSettings({ root, confirm: true, ...runtimeCallbacks(handle) });
  assert.equal(recovered.recovered, true);
  assert.equal(settingsStatus(root).stopped, null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8')).revision, base.revision);
  const applied = await applySettingsIntent({ root, kind: 'arm', intent: { armed: false }, expectedRevision: base.revision, expectedConfigHash: base.hash, auto: true, ...runtimeCallbacks(handle) });
  assert.equal(applied.ok, true);
});

test('failure after a successful reload rolls back disk and runtime before recording history', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const handle = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: false });
  t.after(() => handle.dispose());
  const base = bearer(root);
  let commits = 0;
  await assert.rejects(
    () => applySettingsIntent({
      root,
      kind: 'policy',
      intent: { patch: { strategy: 'off' } },
      expectedRevision: base.revision,
      expectedConfigHash: base.hash,
      auto: true,
      hooks: { beforeCommit() { commits += 1; throw new Error('metadata persistence failed'); } },
      ...runtimeCallbacks(handle),
    }),
    /metadata persistence failed/,
  );
  assert.equal(commits, 1);
  const config = JSON.parse(fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8'));
  assert.equal(config.policy.strategy, 'portable');
  assert.equal(config.revision, base.revision);
  assert.equal(handle.snapshot().policy.strategy, 'portable');
  assert.match(handle.reloadStatus().lastReason, /^settings-rollback/);
  const { state, journal } = readSettingsStateForTests(root);
  assert.equal(state.stopped, null);
  assert.equal(state.lastTx, null);
  assert.equal(journal, null);
  assert.equal(state.history.at(-1).status, 'failed');
  assert.equal(state.history.at(-1).rolledBack, true);
  assert.equal(settingsStatus(root).status, 'idle');
});

test('external edit between preset files restores owned files and preserves the external edit', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  savePreset('mine', { text: 'OLD', mode: 'prepend', root });
  const indexPath = path.join(root, 'prompts', 'index.json');
  const indexBefore = fs.readFileSync(indexPath, 'utf8');
  const base = bearer(root);
  let reloads = 0;
  await assert.rejects(
    () => applySettingsIntent({
      root,
      kind: 'preset-save',
      intent: { name: 'mine', text: 'NEW', mode: 'append' },
      expectedRevision: base.revision,
      expectedConfigHash: base.hash,
      auto: true,
      reload: async () => { reloads += 1; return {}; },
      hooks: { beforeWrite(filePath, index) { if (index === 1) fs.writeFileSync(indexPath, 'EXTERNAL'); } },
    }),
    (error) => error.code === 'ROLLBACK_FAILED',
  );
  assert.equal(reloads, 0);
  assert.equal(fs.readFileSync(path.join(root, 'prompts', 'mine.md'), 'utf8'), 'OLD');
  assert.equal(fs.readFileSync(indexPath, 'utf8'), 'EXTERNAL');
  let status = settingsStatus(root);
  assert.equal(status.status, 'failed');
  assert.equal(status.stopped.phase, 'rollback-conflict');
  assert.equal(readSettingsStateForTests(root).journal.phase, 'stopped');
  fs.writeFileSync(indexPath, indexBefore);
  const recovered = await recoverSettings({ root, confirm: true, reload: async () => ({}) });
  assert.equal(recovered.recovered, true);
  status = settingsStatus(root);
  assert.equal(status.stopped, null);
  assert.equal(readSettingsStateForTests(root).journal, null);
  assert.equal(status.status, 'idle');
});

test('external preset edit during a transaction is a conflict and is not overwritten', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  savePreset('mine', { text: 'OLD', mode: 'prepend', root });
  const base = bearer(root);
  let reloads = 0;
  const hooks = {
    beforeWrite(filePath) {
      if (filePath.endsWith('mine.md')) fs.writeFileSync(path.join(root, 'prompts', 'mine.md'), 'EXTERNAL');
    },
  };
  await assert.rejects(
    () => applySettingsIntent({
      root,
      kind: 'preset-save',
      intent: { name: 'mine', text: 'NEW', mode: 'append' },
      expectedRevision: base.revision,
      expectedConfigHash: base.hash,
      auto: true,
      hooks,
      reload: async () => { reloads += 1; return {}; },
    }),
    (error) => error.code === 'CONFIG_CONFLICT',
  );
  assert.equal(reloads, 0);
  assert.equal(fs.readFileSync(path.join(root, 'prompts', 'mine.md'), 'utf8'), 'EXTERNAL');
  assert.equal(fs.existsSync(path.join(root, 'wings-auto-pending.json')), false);
  const status = settingsStatus(root);
  assert.equal(status.status, 'pending');
  assert.ok(status.conflict);
});

test('concurrent applies with the same base serialize and only one commits', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const handle = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: false });
  t.after(() => handle.dispose());
  const base = bearer(root);
  const results = await Promise.allSettled([
    applySettingsIntent({ root, kind: 'policy', intent: { patch: { strategy: 'off' } }, expectedRevision: base.revision, expectedConfigHash: base.hash, auto: true, ...runtimeCallbacks(handle) }),
    applySettingsIntent({ root, kind: 'policy', intent: { patch: { strategy: 'portable' } }, expectedRevision: base.revision, expectedConfigHash: base.hash, auto: true, ...runtimeCallbacks(handle) }),
  ]);
  assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1);
  const rejected = results.find((item) => item.status === 'rejected');
  assert.equal(rejected.reason.code, 'CONFIG_CONFLICT');
  const config = JSON.parse(fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8'));
  assert.equal(config.revision, 1);
  assert.equal(readSettingsStateForTests(root).state.history.filter((item) => item.status === 'committed').length, 1);
});

test('process kill between preset files recovers transaction-owned changes', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const base = bearer(root);
  const script = `
    import { applySettingsIntent } from '${pathToFileURL(path.join(REPO, 'lib/settings-apply.js')).href}';
    await applySettingsIntent({
      root: process.env.ROOT,
      kind: 'preset-save',
      intent: { name: 'killme', text: 'KILLED', mode: 'prepend' },
      expectedRevision: Number(process.env.REV),
      expectedConfigHash: process.env.HASH,
      auto: true,
      hooks: { afterWrite(_file, index) { if (index === 0) process.exit(9); } },
    }).catch(() => {});
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, ROOT: root, REV: String(base.revision), HASH: base.hash },
    encoding: 'utf8',
  });
  assert.equal(child.status, 9, child.stderr);
  assert.equal(fs.existsSync(path.join(root, 'prompts', 'killme.md')), true, 'first file was written before the crash');
  assert.equal(fs.existsSync(path.join(root, 'prompts', 'index.json')), false);
  const recovered = recoverSettingsSync(root);
  assert.equal(recovered.recovered, true);
  assert.equal(fs.existsSync(path.join(root, 'prompts', 'killme.md')), false, 'owned partial write was rolled back');
  assert.equal(fs.existsSync(path.join(root, 'prompts', 'index.json')), false);
  assert.equal(fs.existsSync(path.join(root, 'wings-auto-pending.json')), false);
  const { state } = readSettingsStateForTests(root);
  assert.equal(state.history.at(-1).status, 'failed');
  assert.equal(state.history.at(-1).recovered, true);
});

test('process kill after metadata commit keeps the committed state and clears the journal', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const base = bearer(root);
  const script = `
    import { applySettingsIntent, recordRuntimeSnapshot } from '${pathToFileURL(path.join(REPO, 'lib/settings-apply.js')).href}';
    import { readWingsConfig, configHashOf } from '${pathToFileURL(path.join(REPO, 'lib/config-schema.js')).href}';
    await applySettingsIntent({
      root: process.env.ROOT,
      kind: 'policy',
      intent: { patch: { strategy: 'off' } },
      expectedRevision: Number(process.env.REV),
      expectedConfigHash: process.env.HASH,
      auto: true,
      reload: async () => {
        const config = readWingsConfig(process.env.ROOT).config;
        recordRuntimeSnapshot(process.env.ROOT, { revision: config.revision, hash: configHashOf(config) });
        return { snapshot: { ...config, configHash: configHashOf(config), configRevision: config.revision } };
      },
      hooks: { afterCommit() { process.exit(7); } },
    }).catch(() => {});
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, ROOT: root, REV: String(base.revision), HASH: base.hash },
    encoding: 'utf8',
  });
  assert.equal(child.status, 7, child.stderr);
  assert.equal(fs.existsSync(path.join(root, 'wings-auto-pending.json')), true);
  const restarted = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: false });
  t.after(() => restarted.dispose());
  assert.equal(restarted.snapshot().policy.strategy, 'off');
  assert.equal(fs.existsSync(path.join(root, 'wings-auto-pending.json')), false);
  const config = JSON.parse(fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8'));
  assert.equal(config.policy.strategy, 'off');
  assert.equal(config.revision, 1);
  const { state, journal } = readSettingsStateForTests(root);
  assert.equal(journal, null);
  assert.equal(state.history.at(-1).status, 'committed');
});

test('recovery refuses unknown file states instead of overwriting external edits', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const base = bearer(root);
  const script = `
    import { applySettingsIntent } from '${pathToFileURL(path.join(REPO, 'lib/settings-apply.js')).href}';
    await applySettingsIntent({
      root: process.env.ROOT,
      kind: 'policy',
      intent: { patch: { strategy: 'off' } },
      expectedRevision: Number(process.env.REV),
      expectedConfigHash: process.env.HASH,
      auto: true,
      hooks: { afterWrite() { process.exit(8); } },
    }).catch(() => {});
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, ROOT: root, REV: String(base.revision), HASH: base.hash },
    encoding: 'utf8',
  });
  assert.equal(child.status, 8, child.stderr);
  // External edit of the config while the journal is pending.
  const external = JSON.parse(fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8'));
  external.policy.goal = 'external-after-crash';
  fs.writeFileSync(path.join(root, 'wings.config.json'), `${JSON.stringify(external, null, 2)}\n`);
  const recovered = recoverSettingsSync(root);
  assert.equal(recovered.stopped, true);
  const config = JSON.parse(fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8'));
  assert.equal(config.policy.goal, 'external-after-crash', 'external edit must be preserved');
  assert.equal(settingsStatus(root).status, 'failed');
});

test('stale lock owned by a dead process can be reclaimed', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const lock = path.join(root, 'wings-auto.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: 999999, token: 'dead', at: new Date(0).toISOString() }));
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  const base = bearer(root);
  const handle = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: false });
  t.after(() => handle.dispose());
  const applied = await applySettingsIntent({ root, kind: 'arm', intent: { armed: false }, expectedRevision: base.revision, expectedConfigHash: base.hash, auto: true, ...runtimeCallbacks(handle) });
  assert.equal(applied.ok, true);
  assert.equal(getSettingsLockStatus(root).locked, false);
});

test('a live lock owner blocks another writer until the lock timeout', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const lock = path.join(root, 'wings-auto.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'not-ours', at: new Date().toISOString() }));
  const base = bearer(root);
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'arm', intent: { armed: false }, expectedRevision: base.revision, expectedConfigHash: base.hash, auto: true, lockTimeoutMs: 40 }),
    (error) => error.code === 'SETTINGS_LOCKED' && error.status === 409,
  );
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8')).armed, true);
  assert.equal(getSettingsLockStatus(root).ownerPid, process.pid);
  fs.rmSync(lock, { force: true });
});

test('runtime confirmation is separate from commit and detaches on dispose', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const handle = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: false });
  const base = bearer(root);
  const applied = await applySettingsIntent({ root, kind: 'arm', intent: { armed: false }, expectedRevision: base.revision, expectedConfigHash: base.hash, auto: true, ...runtimeCallbacks(handle) });
  assert.equal(applied.status, 'applied');
  assert.equal(settingsStatus(root).status, 'applied');
  await handle.dispose();
  assert.equal(settingsStatus(root).status, 'saved');
  const reattached = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: false });
  t.after(() => reattached.dispose());
  assert.equal(settingsStatus(root).status, 'applied');
});

test('runtime confirmation rejects a stale process boot and stale runtime detach', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const first = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: false });
  t.after(() => first.dispose());
  const second = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: false });
  t.after(() => second.dispose());
  const base = bearer(root);
  const applied = await applySettingsIntent({ root, kind: 'arm', intent: { armed: false }, expectedRevision: base.revision, expectedConfigHash: base.hash, auto: true, ...runtimeCallbacks(second) });
  assert.equal(applied.status, 'applied');
  const runtimeFile = path.join(root, 'wings-auto-runtime.json');
  const runtime = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
  fs.writeFileSync(runtimeFile, JSON.stringify({ ...runtime, bootId: 'previous-process-boot' }));
  assert.equal(settingsStatus(root).status, 'saved');
  recordRuntimeSnapshot(root, { revision: runtime.configRevision, hash: runtime.configHash });
  assert.equal(settingsStatus(root).status, 'applied');
  const third = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: false });
  t.after(() => third.dispose());
  await second.dispose();
  assert.equal(settingsStatus(root).status, 'applied', 'detaching an older runtime must not clear a newer confirmation');
  await third.dispose();
  assert.equal(settingsStatus(root).status, 'saved');
});

test('manual save clears undo but restore still reverts the last committed change', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const handle = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: false });
  t.after(() => handle.dispose());
  let base = bearer(root);
  await applySettingsIntent({ root, kind: 'policy', intent: { patch: { strategy: 'off' } }, expectedRevision: base.revision, expectedConfigHash: base.hash, auto: true, ...runtimeCallbacks(handle) });
  base = bearer(root);
  await applySettingsIntent({ root, kind: 'policy', intent: { patch: { seed: 5 } }, expectedRevision: base.revision, expectedConfigHash: base.hash, auto: false, origin: 'manual', ...runtimeCallbacks(handle) });
  let status = settingsStatus(root);
  assert.equal(status.undoAvailable, false);
  assert.equal(status.restoreAvailable, true);
  const restored = await restoreLastGood({ root, ...runtimeCallbacks(handle) });
  assert.equal(restored.restored, 'restore');
  const config = JSON.parse(fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8'));
  assert.equal(config.policy.strategy, 'off');
  assert.equal(config.policy.seed, 1);
  assert.equal(config.revision, base.revision + 2);
  status = settingsStatus(root);
  assert.equal(status.restoreAvailable, false);
});

test('auto preset save rolls back both prompt file and index on undo', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  savePreset('mine', { text: 'OLD', mode: 'prepend', root });
  const handle = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: false });
  t.after(() => handle.dispose());
  const base = bearer(root);
  const applied = await applySettingsIntent({ root, kind: 'preset-save', intent: { name: 'mine', text: 'NEW', mode: 'append' }, expectedRevision: base.revision, expectedConfigHash: base.hash, auto: true, ...runtimeCallbacks(handle) });
  assert.equal(applied.ok, true);
  assert.equal(applied.preset.action, 'save');
  assert.equal(fs.readFileSync(path.join(root, 'prompts', 'mine.md'), 'utf8'), 'NEW');
  let status = settingsStatus(root);
  assert.equal(status.status, 'applied');
  assert.equal(status.undoAvailable, true);
  await undoLastAuto({ root, ...runtimeCallbacks(handle) });
  assert.equal(fs.readFileSync(path.join(root, 'prompts', 'mine.md'), 'utf8'), 'OLD');
  const index = JSON.parse(fs.readFileSync(path.join(root, 'prompts', 'index.json'), 'utf8'));
  assert.equal(index.mine.mode, 'prepend');
  status = settingsStatus(root);
  assert.equal(status.undoAvailable, false);
});

test('watch mode ignores self-write events but still reloads external config edits', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const handle = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: true });
  t.after(() => handle.dispose());
  const base = bearer(root);
  const applied = await applySettingsIntent({ root, kind: 'policy', intent: { patch: { strategy: 'off' } }, expectedRevision: base.revision, expectedConfigHash: base.hash, auto: true, ...runtimeCallbacks(handle) });
  assert.equal(applied.ok, true);
  const afterApply = handle.reloadStatus();
  await new Promise((resolve) => setTimeout(resolve, 350));
  const afterWait = handle.reloadStatus();
  assert.equal(afterWait.revision, afterApply.revision, 'self-write must not trigger a second reload');
  assert.equal(afterWait.lastReason, 'settings-auto');
  const external = JSON.parse(fs.readFileSync(path.join(root, 'wings.config.json'), 'utf8'));
  external.policy.seed = 42;
  fs.writeFileSync(path.join(root, 'wings.config.json'), `${JSON.stringify(external, null, 2)}\n`);
  const deadline = Date.now() + 3000;
  while (handle.reloadStatus().revision === afterWait.revision && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(handle.reloadStatus().revision > afterWait.revision, 'external edit should trigger a watch reload');
  assert.match(handle.reloadStatus().lastReason, /^watch:/);
  assert.equal(handle.snapshot().policy.seed, 42);
  const configPath = path.join(root, 'wings.config.json');
  const stableA = fs.readFileSync(configPath, 'utf8');
  const externalB = JSON.parse(stableA);
  externalB.policy.seed = 7;
  fs.writeFileSync(configPath, `${JSON.stringify(externalB, null, 2)}\n`);
  fs.writeFileSync(configPath, stableA);
  await new Promise((resolve) => setTimeout(resolve, 350));
  let disk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(handle.snapshot().configHash, configHashOf(disk), 'external A-B-A must converge to disk');
  assert.equal(handle.snapshot().policy.seed, 42);
  const rollbackBase = bearer(root);
  await assert.rejects(
    () => applySettingsIntent({
      root,
      kind: 'policy',
      intent: { patch: { seed: 5 } },
      expectedRevision: rollbackBase.revision,
      expectedConfigHash: rollbackBase.hash,
      auto: true,
      hooks: { beforeCommit() { throw new Error('rollback watch test'); } },
      ...runtimeCallbacks(handle),
    }),
    /rollback watch test/,
  );
  await new Promise((resolve) => setTimeout(resolve, 350));
  disk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(disk.policy.seed, 42);
  assert.equal(handle.snapshot().configHash, configHashOf(disk), 'rollback events must converge to disk');
});

test('panel settings routes expose apply, undo, status, toggle, and stylesheet', async (t) => {
  const root = await makeRoot();
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const handle = attach({ fetch: async () => new Response('{}') }, { root, audit: false, watch: false });
  t.after(() => handle.dispose());
  const routes = attachRoutes({ get: () => null }, {
    base: { root, audit: false },
    resolveRoot: () => root,
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    arm: handle.arm,
    liveTransport: handle.live,
    gate: handle.gate,
    transport: handle,
    instanceId: 'default',
  });
  t.after(() => routes.armSection?.dispose?.());
  async function call(method, sub, body) {
    const raw = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = {
      method,
      url: `${ROUTE_PREFIX}${sub}`,
      headers: {},
      async *[Symbol.asyncIterator]() { if (raw) yield raw; },
      resume() {},
    };
    const state = { status: 0, body: '', headers: {} };
    const res = {
      set statusCode(value) { state.status = value; },
      get statusCode() { return state.status; },
      setHeader(key, value) { state.headers[String(key).toLowerCase()] = String(value); },
      end(chunk) { if (chunk !== undefined) state.body += String(chunk); },
    };
    await routes.handle(req, res);
    return { status: state.status, headers: state.headers, body: state.body, wire: (state.headers['content-type'] || '').includes('json') && state.body ? JSON.parse(state.body) : null };
  }
  const initial = await call('GET', '/config');
  assert.equal(initial.status, 200);
  assert.equal(initial.wire.value.auto.status, 'idle');
  const base = bearer(root);
  const applied = await call('POST', '/settings/apply', { kind: 'policy', patch: { strategy: 'off' }, base });
  assert.equal(applied.status, 200, applied.body);
  assert.equal(applied.wire.value.status, 'applied');
  assert.equal(applied.wire.value.auto.status, 'applied');
  assert.equal(applied.wire.value.config.policy.strategy, 'off');
  const status = await call('GET', '/settings/status');
  assert.equal(status.wire.value.undoAvailable, true);
  const undone = await call('POST', '/settings/undo', {});
  assert.equal(undone.status, 200, undone.body);
  assert.equal(undone.wire.value.restored, 'undo');
  assert.equal(undone.wire.value.config.policy.strategy, 'portable');
  const disabled = await call('POST', '/settings/auto', { enabled: false });
  assert.equal(disabled.wire.value.enabled, false);
  const base2 = bearer(root);
  const rejected = await call('POST', '/settings/apply', { kind: 'policy', patch: { strategy: 'off' }, base: base2 });
  assert.equal(rejected.status, 409);
  assert.equal(rejected.wire.error.code, 'AUTO_DISABLED');
  const enabled = await call('POST', '/settings/auto', { enabled: true });
  assert.equal(enabled.wire.value.enabled, true);
  const css = await call('GET', '/panel.css');
  assert.equal(css.status, 200);
  assert.equal(css.headers['content-type'], 'text/css; charset=utf-8');
  assert.match(css.body, /\.wf-title\{/);
  const stoppedBase = bearer(root);
  await assert.rejects(
    () => applySettingsIntent({ root, kind: 'arm', intent: { armed: false }, expectedRevision: stoppedBase.revision, expectedConfigHash: stoppedBase.hash, auto: true, reload: async () => { throw new Error('runtime offline'); } }),
    (error) => error.code === 'ROLLBACK_FAILED',
  );
  const blocked = [
    ['/settings/apply', { kind: 'arm', intent: { armed: false }, base: stoppedBase }],
    ['/settings/undo', {}],
    ['/settings/restore', {}],
    ['/policy/apply', { policy: { preset: 'review' }, expectedRevision: stoppedBase.revision }],
    ['/arm', { on: false }],
    ['/policy', { policy: { preset: 'review' } }],
    ['/scopes', { action: 'set', level: 'agent', id: 'team-a', patch: { policy: { preset: 'review' } } }],
    ['/presets', { action: 'select', name: 'concise' }],
    ['/presets', { action: 'save', name: 'stopped-save', text: 'X', mode: 'prepend' }],
    ['/presets', { action: 'delete', name: 'stopped-delete' }],
    ['/gate', { gate: { summary: { profile: 'lab' } } }],
    ['/settings/auto', { enabled: false }],
  ];
  for (const [sub, body] of blocked) {
    const response = await call('POST', sub, body);
    assert.equal(response.status, 409, `${sub}: ${response.body}`);
    assert.equal(response.wire.error.code, 'RECOVERY_STOPPED', sub);
  }
  const noConfirm = await call('POST', '/settings/recover', { confirm: false });
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.wire.error.code, 'CONFIRM_REQUIRED');
  const recovered = await call('POST', '/settings/recover', { confirm: true });
  assert.equal(recovered.status, 200, recovered.body);
  assert.equal(recovered.wire.value.auto.stopped, null);
});
