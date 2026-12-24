import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { inlineClientModel } from '../scripts/build-client.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('client.js embeds the current lib/client-model.js bundle', async () => {
  const [template, model] = await Promise.all([
    fs.readFile(path.join(root, 'client.js'), 'utf8'),
    fs.readFile(path.join(root, 'lib', 'client-model.js'), 'utf8'),
  ]);
  assert.equal(inlineClientModel(template, model), template, 'run npm run build:client');
  assert.match(template, /\/\/ <client-model>/);
  assert.match(template, /\/\/ <\/client-model>/);
  assert.doesNotMatch(template, /\bfrom\s+['"]/);
  assert.deepEqual([...new Set([...template.matchAll(/require\('([^']+)'\)/g)].map((match) => match[1]))], ['react']);
});

test('client.js retains accessible labels and toast alerts', async () => {
  const source = await fs.readFile(path.join(root, 'client.js'), 'utf8');
  assert.match(source, /aria-label/);
  assert.match(source, /aria-pressed/);
  assert.match(source, /role: 'alert'/);
  assert.match(source, /role: 'status'/);
});
