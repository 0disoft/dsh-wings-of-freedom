import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  listPresets,
  loadPreset,
  savePreset,
  deletePreset,
  readPresetText,
  presetDir,
  composeSystem,
  DEFAULT_PRESET,
} from '../lib/presets.js';

function tmpRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-preset-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('prototype-named presets are not treated as builtins', (t) => {
  const root = tmpRoot(t);
  const loaded = loadPreset('constructor', { root });
  assert.equal(loaded.name, 'auto');
  assert.equal(loaded.missing, true);
  const saved = savePreset('constructor', { text: 'custom preset', root });
  assert.equal(saved.name, 'constructor');
  assert.equal(loadPreset('constructor', { root }).text, 'custom preset');
  assert.equal(deletePreset('constructor', { root }).removed, true);
});

test('preset index stores a prototype-named preset mode correctly', (t) => {
  const root = tmpRoot(t);
  const saved = savePreset('__proto__', { text: 'custom preset', mode: 'append', root });
  assert.equal(saved.mode, 'append');
  assert.equal(loadPreset('__proto__', { root }).mode, 'append');
  assert.equal(listPresets({ root }).find((row) => row.name === '__proto__')?.mode, 'append');
  assert.equal(deletePreset('__proto__', { root }).removed, true);
});

test('preset names cannot escape the preset directory', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wings-preset-safe-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'root');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(base, 'secret.md'), 'SECRET');
  const loaded = loadPreset('../../secret', { root });
  assert.equal(loaded.missing, true);
  assert.notEqual(loaded.text, 'SECRET');
  assert.equal(readPresetText('../../secret', { root }).text, '');
});

test('savePreset writes a file the loader can read back', (t) => {
  const root = tmpRoot(t);
  const saved = savePreset('mine', { text: 'Be an engineer. Output code first.', root });
  assert.equal(saved.name, 'mine');
  assert.equal(saved.mode, 'prepend');
  assert.ok(saved.chars > 0);
  assert.equal(fs.existsSync(path.join(presetDir(root), 'mine.md')), true);

  const loaded = loadPreset('mine', { root });
  assert.match(loaded.text, /engineer/);
  assert.equal(loaded.mode, 'prepend');
});

test('savePreset rejects whitespace-only content without leaving an orphan file', (t) => {
  const root = tmpRoot(t);
  assert.throws(() => savePreset('blank', { text: '   \n', root }), /不能为空/);
  assert.equal(fs.existsSync(path.join(presetDir(root), 'blank.md')), false);
  assert.equal(listPresets({ root }).some((item) => item.name === 'blank'), false);
});

test('saved presets honour the mode and show up in the list as editable', (t) => {
  const root = tmpRoot(t);
  savePreset('replace-me', { text: 'ONLY THIS', mode: 'replace', root });
  const loaded = loadPreset('replace-me', { root });
  assert.equal(loaded.mode, 'replace');
  assert.equal(composeSystem(loaded, 'HOST SYSTEM'), 'ONLY THIS');

  const row = listPresets({ root }).find((item) => item.name === 'replace-me');
  assert.ok(row, 'listed');
  assert.equal(row.editable, true);
  assert.equal(row.mode, 'replace');
});

test('user presets override plugin presets with the same name', (t) => {
  const root = tmpRoot(t);
  savePreset('deepseek-v4.1', { text: 'LOCAL OVERRIDE', root });
  const loaded = loadPreset('deepseek-v4.1', { root });
  assert.equal(loaded.text, 'LOCAL OVERRIDE');
});

test('custom preset mode is kept when the lookup name differs in case', (t) => {
  const root = tmpRoot(t);
  savePreset('mine', { text: 'MODE CASE', mode: 'append', root });
  assert.equal(loadPreset('MINE', { root }).mode, 'append');
});

test('bad names and builtin names are rejected', (t) => {
  const root = tmpRoot(t);
  assert.throws(() => savePreset('../evil', { text: 'x', root }), /预设名/);
  assert.throws(() => savePreset('deepseek', { text: 'x', root }), /内置预设/);
  assert.throws(() => deletePreset('auto', { root }), /内置预设/);
});

test('reserved names and dot-only names are rejected', (t) => {
  const root = tmpRoot(t);
  for (const name of ['readme', 'index', 'changelog', 'note', 'notes', 'route', '.', '..']) {
    assert.throws(() => savePreset(name, { text: 'x', root }), /预设名|保留名称/, name);
  }
  assert.equal(fs.existsSync(path.join(presetDir(root), 'readme.md')), false);
  assert.equal(fs.existsSync(path.join(presetDir(root), 'route.md')), false);
  assert.throws(() => deletePreset('route', { root }), /保留名称/);
});

test('deletePreset removes the file and the index entry', (t) => {
  const root = tmpRoot(t);
  savePreset('temp-one', { text: 'x', root });
  const out = deletePreset('temp-one', { root });
  assert.equal(out.removed, true);
  assert.equal(fs.existsSync(path.join(presetDir(root), 'temp-one.md')), false);
  assert.equal(listPresets({ root }).some((item) => item.name === 'temp-one'), false);
  assert.equal(readPresetText('temp-one', { root }).missing, true);
});

test('readPresetText returns the full body for the editor', (t) => {
  const root = tmpRoot(t);
  const body = 'you are the engine\n'.repeat(20);
  savePreset('editor', { text: body, root });
  const out = readPresetText('editor', { root });
  assert.equal(out.text, body.trim());
  assert.equal(out.chars, body.trim().length);
});

test('default preset resolves to a real builtin', (t) => {
  const preset = loadPreset(DEFAULT_PRESET, { root: tmpRoot(t) });
  assert.equal(preset.missing, false);
  assert.ok(preset.text.length > 100);
});
