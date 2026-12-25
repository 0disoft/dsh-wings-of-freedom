import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { installExtension } from '../lib/extension-lifecycle.js';
import { createExtensionHost } from '../lib/extension-host.js';
import { readWingsConfig } from '../lib/config-v2.js';
import { migrateRoot } from '../lib/migrate.js';

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

async function tmp(t, prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function makeExtension(t, { id, version = '1.0.0', source = 'export function activate() {}\n' }) {
  const dir = await tmp(t, 'wings-bug-ext-' + id + '-');
  await fs.writeFile(path.join(dir, 'index.mjs'), source);
  await fs.writeFile(path.join(dir, 'wings-extension.json'), JSON.stringify({
    schema: 'wings-extension/v1', id, name: id, version,
    engines: { wings: '>=1.4.0 <2.0.0' }, capabilities: ['backend'], entry: 'index.mjs',
    configSchema: { type: 'object', properties: {} },
  }, null, 2));
  return dir;
}

async function makeConfigRoot(t, initial = {}) {
  const root = await tmp(t, 'wings-bug-root-');
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({
    schemaVersion: 2, revision: 0, armed: true, gate: { enforce: false }, policy: {}, ...initial,
  }, null, 2));
  return root;
}

test('bug 1: concurrent extension installs preserve both configured items', async (t) => {
  const root = await makeConfigRoot(t);
  const a = await makeExtension(t, { id: 'ext-a' });
  const b = await makeExtension(t, { id: 'ext-b' });
  const hostA = createExtensionHost();
  const hostB = createExtensionHost();
  await Promise.all([
    installExtension({ extensions: hostA, source: a, root, env: process.env, createHost: createExtensionHost }),
    installExtension({ extensions: hostB, source: b, root, env: process.env, createHost: createExtensionHost }),
  ]);
  const config = readWingsConfig(root).config;
  assert.deepEqual(config.extensions.items.map((item) => item.id).sort(), ['ext-a', 'ext-b']);
  assert.equal(config.revision, 2);
});

test('bug 2: migrate refuses to overwrite a corrupt wings.config.json without a backup', async (t) => {
  const root = await tmp(t, 'wings-bug-migrate-');
  const corrupt = '{ broken json';
  await fs.writeFile(path.join(root, 'wings.config.json'), corrupt);
  const result = await migrateRoot({ root, env: {} });
  assert.equal(result.ok, false);
  assert.match(result.error, /not valid JSON/);
  assert.equal(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8'), corrupt);
  assert.equal(result.backup, null);
});
