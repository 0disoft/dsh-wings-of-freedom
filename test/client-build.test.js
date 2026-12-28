import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CLIENT_MODEL_MODULES,
  CLIENT_VIEW_MODULES,
  bundleClientModel,
  bundleClientViews,
  compactClientSource,
  inlineClientModel,
  inlineClientViews,
} from '../scripts/build-client.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('client.js embeds the current lib/client-model.js bundle', async () => {
  const [template, model] = await Promise.all([
    fs.readFile(path.join(root, 'client.js'), 'utf8'),
    bundleClientModel(root),
  ]);
  assert.equal(compactClientSource(inlineClientModel(template, model)), template, 'run npm run build:client');
  assert.match(template, /\/\/ <client-model>/);
  assert.match(template, /\/\/ <\/client-model>/);
  assert.doesNotMatch(template, /\bfrom\s+['"]/);
  assert.deepEqual([...new Set([...template.matchAll(/require\('([^']+)'\)/g)].map((match) => match[1]))], ['react']);
});

test('client.js embeds the statically resolved lib/client-views bundle', async () => {
  const [template, views] = await Promise.all([
    fs.readFile(path.join(root, 'client.js'), 'utf8'),
    bundleClientViews(root),
  ]);
  assert.equal(compactClientSource(inlineClientViews(template, views)), template, 'run npm run build:client');
  assert.deepEqual(CLIENT_MODEL_MODULES, ['client-i18n.js', 'client-api.js', 'client-selectors.js', 'client-actions.js']);
  assert.deepEqual(CLIENT_VIEW_MODULES, ['client-views/shared.js', 'client-views/requests.js', 'client-views/control.js', 'client-views/research.js']);
  assert.match(template, /\/\/ <client-views>/);
  assert.match(template, /\/\/ <\/client-views>/);
  assert.doesNotMatch(views, /\bfrom\s+['"]/);
  for (const name of ['renderRequestsView', 'renderControlView', 'renderResearchView', 'renderJobsView', 'useLiveBridge', 'useVirtualWindow', 'useToastStack']) {
    assert.ok(template.includes(name), 'client.js missing bundled view symbol ' + name);
  }
  for (const name of ['shared.js', 'requests.js', 'control.js', 'research.js']) {
    const source = await fs.readFile(path.join(root, 'lib', 'client-views', name), 'utf8');
    assert.ok(source.length > 0, name);
  }
});

test('package exports six localized metadata files', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json');
  assert.ok(pkg.files.includes('locale/*.json'));
  for (const lang of ['en', 'ko', 'zh', 'hi', 'es', 'fr']) {
    const doc = JSON.parse(await fs.readFile(path.join(root, 'locale', lang + '.json'), 'utf8'));
    assert.equal(doc.meta.title, 'Wings of Freedom');
    assert.ok(doc.meta.description.length > 10, lang + ' description is missing');
  }
});

test('client.js retains accessible labels and toast alerts', async () => {
  const source = await fs.readFile(path.join(root, 'client.js'), 'utf8');
  assert.match(source, /aria-label/);
  assert.match(source, /aria-pressed/);
  assert.match(source, /role: 'alert'/);
  assert.match(source, /role: 'status'/);
  assert.ok(Buffer.byteLength(source) <= 120_000, `client bundle is ${Buffer.byteLength(source)} bytes (target <= 120,000)`);
});
