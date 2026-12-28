/**
 * Web client contract checks.
 *
 * These cover the package-id registration, the three DSH slots, graceful
 * behaviour when the slots service is unavailable, and the main UI markers.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const source = path.join(root, 'client.js');

function reactStub() {
  return {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (init) => [init, () => {}],
    useEffect: () => {},
  };
}

test('client.js registers with the package id and only requires react in the factory', async () => {
  const text = await fs.readFile(source, 'utf8');
  assert.match(text, /id: '@0disoft\/dsh-wings-of-freedom'/);
  assert.doesNotMatch(text, /from '[^']+'/);
  const reqs = [...text.matchAll(/require\('([^']+)'\)/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(reqs)], ['react']);
});

test('three slots register, and a missing slots service exits quietly', async () => {
  const loader = { load(spec) { loader.spec = spec; } };
  const previousWindow = globalThis.window;
  globalThis.window = { __ModuleLoader__: loader };
  try {
    await import(`${pathToFileURL(source).href}?t=${Date.now()}-${Math.random()}`);
  } finally {
    globalThis.window = previousWindow;
  }
  assert.equal(loader.spec.id, '@0disoft/dsh-wings-of-freedom');
  const exported = loader.spec.factory((name) => {
    assert.equal(name, 'react');
    return reactStub();
  });
  assert.deepEqual(exported.inject, ['slots', 'locale']);
  assert.equal(typeof exported.apply, 'function');

  exported.apply({ get: () => null, effect: () => { throw new Error('must not schedule without slots'); } });

  const seats = [];
  const cleanups = [];
  const ctx = {
    get: () => ({
      inject: (slot, fn) => {
        seats.push(`inject:${slot}`);
        return fn();
      },
      register: (desc) => {
        seats.push(desc.name);
        return () => {};
      },
    }),
    effect: (fn, label) => {
      cleanups.push(label);
      fn();
    },
  };
  exported.apply(ctx);
  assert.deepEqual(seats.filter((name) => !name.startsWith('inject:')), ['settings.section', 'sidebar.panellist', 'main']);
  assert.equal(cleanups.length, 3);
});

test('main panel keeps the request, control, and research markers', async () => {
  const text = await fs.readFile(source, 'utf8');
  for (const needle of [
    '.wf-head',
    '.wf-tabs',
    '.wf-tab',
    '.wf-input',
    '.wf-pre',
    '.wf-run-item',
    '.wf-toast',
    'const SCENES = {',
    'settings.section',
    'sidebar.panellist',
  ]) {
    assert.ok(text.includes(needle), `client.js missing ${needle}`);
  }
  const scenes = text.slice(text.indexOf('const SCENES = {'), text.indexOf('const CSS = `'));
  assert.ok((scenes.match(/^\s*\['/gm) || []).length >= 18, 'at least six scene buttons per language');
  for (const gone of ['.jb-switch', '.jb-run', '.jb-answer']) {
    assert.ok(!text.includes(gone), `client.js still contains legacy marker ${gone}`);
  }
});
