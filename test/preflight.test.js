import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { collectPreflight, findLegacyExtensionInstalls } from '../lib/preflight.js';
import { TESTED_NODE_MAJORS, SUPPORTED_DSH_VERSIONS } from '../lib/support.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(rootDir, 'bin', 'wings.js');

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

const levels = (report) => Object.fromEntries(report.checks.map((check) => [check.id, check.level]));

test('preflight passes a fresh, supported root and reports skipped profile checks', async (t) => {
  const root = await tmp('wings-preflight-fresh-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const report = await collectPreflight({ root, pluginRoot: rootDir, env: { DSH_VERSION: '0.4.0-alpha.1' } });
  assert.equal(report.schema, 'wings-preflight/v1');
  assert.equal(report.ok, true);
  assert.equal(report.failed, 0);
  const byId = levels(report);
  for (const id of ['node', 'host', 'host-fetch', 'config', 'root', 'data-runs', 'data-profiles']) assert.equal(byId[id], 'ok', id);
  assert.equal(byId.profile, 'skip');
  assert.equal(report.target.dshTarget, '0.4.0-alpha.1');
  assert.equal(report.target.hostVersion, '0.4.0-alpha.1');
  assert.deepEqual(report.target.testedNodeMajors, [...TESTED_NODE_MAJORS]);
  assert.deepEqual(report.target.supportedDsh, [...SUPPORTED_DSH_VERSIONS]);
  assert.ok(report.next.some((item) => item.includes('backup')));
});

test('preflight warns for untested host, config errors, and profile problems', async (t) => {
  const root = await tmp('wings-preflight-warn-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'live.json'), '{broken', 'utf8');
  const report = await collectPreflight({
    root, pluginRoot: rootDir, env: { DSH_VERSION: '0.3.0' },
    profile: path.join(root, 'missing-profile'),
  });
  assert.equal(report.ok, true);
  const byId = levels(report);
  assert.equal(byId.host, 'warn');
  assert.equal(byId.config, 'warn');
  assert.equal(byId.profile, 'warn');
  assert.ok(report.warnings >= 3);
  assert.ok(report.next.some((item) => /config warnings/i.test(item)));
  const noVersion = await collectPreflight({ root, pluginRoot: rootDir, env: {} });
  assert.equal(levels(noVersion).host, 'warn');
});

test('preflight warns on lazy data indexes and fails on newer data schemas', async (t) => {
  const root = await tmp('wings-preflight-data-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'runs', 'run-a'), { recursive: true });
  await fs.writeFile(path.join(root, 'runs', 'run-a', 'best.json'), JSON.stringify({ goal: 'old run', best: { score: 3 } }));
  const warn = await collectPreflight({ root, pluginRoot: rootDir, env: { DSH_VERSION: '0.4.0-alpha.1' } });
  assert.equal(levels(warn)['data-runs'], 'warn');
  assert.equal(warn.ok, true);
  await fs.writeFile(path.join(root, 'runs-index.json'), JSON.stringify({ version: 1, entries: { 'run-a': { schemaVersion: 99, finished: true } } }));
  const newerRun = await collectPreflight({ root, pluginRoot: rootDir, env: { DSH_VERSION: '0.4.0-alpha.1' } });
  assert.equal(levels(newerRun)['data-runs'], 'fail');
  assert.equal(newerRun.ok, false);
  await fs.writeFile(path.join(root, 'runs-index.json'), JSON.stringify({ version: 1, entries: {} }));
  await fs.writeFile(path.join(root, 'profiles-index.json'), JSON.stringify({ version: 99, entries: {} }));
  const newerProfile = await collectPreflight({ root, pluginRoot: rootDir, env: { DSH_VERSION: '0.4.0-alpha.1' } });
  assert.equal(levels(newerProfile)['data-profiles'], 'fail');
  assert.equal(newerProfile.ok, false);
});

test('preflight fails when the data root is a file or parent is not writable', async (t) => {
  const root = await tmp('wings-preflight-root-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'not-a-directory');
  await fs.writeFile(file, 'x', 'utf8');
  const report = await collectPreflight({ root: file, pluginRoot: rootDir, env: { DSH_VERSION: '0.4.0-alpha.1' } });
  assert.equal(levels(report).root, 'fail');
  assert.equal(report.ok, false);
  const missing = path.join(root, 'new-root');
  const created = await collectPreflight({ root: missing, pluginRoot: rootDir, env: { DSH_VERSION: '0.4.0-alpha.1' } });
  assert.equal(levels(created).root, 'ok');
  assert.match(created.checks.find((check) => check.id === 'root').detail, /parent is writable/);
  const deep = path.join(root, 'a', 'b', 'c');
  const deepReport = await collectPreflight({ root: deep, pluginRoot: rootDir, env: { DSH_VERSION: '0.4.0-alpha.1' } });
  assert.equal(levels(deepReport).root, 'ok');
  const blockedParent = path.join(root, 'blocked');
  await fs.writeFile(blockedParent, 'x', 'utf8');
  const blocked = await collectPreflight({ root: path.join(blockedParent, 'child'), pluginRoot: rootDir, env: { DSH_VERSION: '0.4.0-alpha.1' } });
  assert.equal(levels(blocked).root, 'fail');
});

test('upgrade CLI runs preflight dry-run as JSON', async (t) => {
  const root = await tmp('wings-preflight-cli-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [BIN, 'upgrade', '--root', root, '--dsh-version', '0.4.0-alpha.1', '--json'], {
    cwd: rootDir, encoding: 'utf8', env: { ...process.env },
  });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.schema, 'wings-preflight/v1');
  assert.equal(report.ok, true);
  const human = spawnSync(process.execPath, [BIN, 'preflight', '--root', root, '--dsh-version', '0.4.0-alpha.1'], {
    cwd: rootDir, encoding: 'utf8', env: { ...process.env },
  });
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /preflight \(dry-run, read-only\)/);
});

test('preflight fails legacy extension installs with v2 reinstall guidance', async (t) => {
  const root = await tmp('wings-preflight-extension-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const fresh = await collectPreflight({ root, pluginRoot: rootDir, env: { DSH_VERSION: '0.4.0-alpha.1' } });
  assert.equal(levels(fresh)['extension-contract'], 'ok');
  const v2Dir = path.join(root, 'extensions', 'v2-ext');
  await fs.mkdir(v2Dir, { recursive: true });
  await fs.writeFile(path.join(v2Dir, 'manifest.json'), JSON.stringify({
    schema: 'wings-extension/v2', id: 'v2-ext', version: '1.0.0', engines: { wings: '>=1.9.0 <3.0.0' },
    capabilities: [], entry: 'index.mjs',
  }));
  await fs.writeFile(path.join(v2Dir, 'install.json'), JSON.stringify({
    schema: 'wings-extension-install/v2', id: 'v2-ext', version: '1.0.0', configHash: 'abc',
  }));
  const v2Report = await collectPreflight({ root, pluginRoot: rootDir, env: { DSH_VERSION: '0.4.0-alpha.1' } });
  assert.equal(levels(v2Report)['extension-contract'], 'ok');
  assert.deepEqual(findLegacyExtensionInstalls(root), []);

  const legacyDir = path.join(root, 'extensions', 'legacy-ext');
  await fs.mkdir(legacyDir, { recursive: true });
  await fs.writeFile(path.join(legacyDir, 'manifest.json'), JSON.stringify({
    schema: 'wings-extension/v1', id: 'legacy-ext', version: '1.0.0', engines: { wings: '*' },
    capabilities: [], entry: 'index.mjs',
  }));
  await fs.writeFile(path.join(legacyDir, 'install.json'), JSON.stringify({
    schema: 'wings-extension-install/v1', id: 'legacy-ext', version: '1.0.0', configHash: 'abc',
  }));
  assert.deepEqual(findLegacyExtensionInstalls(root).map((item) => item.id), ['legacy-ext']);
  assert.deepEqual(findLegacyExtensionInstalls(root, { configuredOnly: true }), []);
  const legacyReport = await collectPreflight({ root, pluginRoot: rootDir, env: { DSH_VERSION: '0.4.0-alpha.1' } });
  assert.equal(levels(legacyReport)['extension-contract'], 'fail');
  assert.equal(legacyReport.ok, false);
  const detail = legacyReport.checks.find((check) => check.id === 'extension-contract').detail;
  assert.match(detail, /legacy-ext/);
  assert.match(detail, /wings-extension\/v2/);
  assert.ok(legacyReport.next.some((item) => /wings-extension\/v2/.test(item) && /reinstall/.test(item)));
});

test('upgrade CLI reports WINGS_ROOT provenance instead of explicit', async (t) => {
  const root = await tmp('wings-preflight-env-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [BIN, 'upgrade', '--dsh-version', '0.4.0-alpha.1', '--json'], {
    cwd: rootDir, encoding: 'utf8', env: { ...process.env, WINGS_ROOT: root },
  });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.config.root.path, root);
  assert.equal(report.config.root.source, 'env:WINGS_ROOT');
});
