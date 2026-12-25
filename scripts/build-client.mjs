/**
 * Inline the Node-testable client model and view modules into client.js.
 *
 * The host module loader only accepts the single client.js module and its
 * factory's React require, so focused model modules and relative-import view
 * sources are bundled between markers instead of being imported at runtime.
 * Run `npm run build:client` after client source changes; `--check` verifies
 * the checked-in bundle is current.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const clientPath = path.join(root, 'client.js');
const startMarker = '    // <client-model>\n';
const endMarker = '    // </client-model>';
const viewStartMarker = '    // <client-views>\n';
const viewEndMarker = '    // </client-views>';
export const CLIENT_MODEL_MODULES = ['client-i18n.js', 'client-api.js', 'client-selectors.js', 'client-actions.js'];
export const CLIENT_VIEW_MODULES = ['client-views/shared.js', 'client-views/requests.js', 'client-views/control.js', 'client-views/research.js'];

const stripModuleSyntax = (source) => source
  .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
  .replace(/^\s*export\s+\{[^}]*\}\s*(?:from\s+['"][^'"]+['"])?;?\s*$/gm, '')
  .replace(/^export\s+(?=(?:async\s+)?function|const|let|var|class)/gm, '')
  .trim();

/** Build the single-file client model from the focused lib/client-*.js modules. */
export async function bundleClientModel(projectRoot = root) {
  const parts = [];
  for (const name of CLIENT_MODEL_MODULES) {
    parts.push(stripModuleSyntax(await fs.readFile(path.join(projectRoot, 'lib', name), 'utf8')));
  }
  return `${parts.join('\n\n')}\n`;
}

/** Statically resolve relative imports between lib/client-views modules. */
export async function bundleClientViews(projectRoot = root) {
  const libRoot = path.join(projectRoot, 'lib');
  const ordered = [];
  const state = new Map();
  const visit = async (relativePath) => {
    const absolute = path.resolve(libRoot, relativePath);
    const status = state.get(absolute);
    if (status === 'done') return;
    if (status === 'visiting') throw new Error(`circular client view import: ${relativePath}`);
    state.set(absolute, 'visiting');
    const source = await fs.readFile(absolute, 'utf8');
    const imports = [...source.matchAll(/^\s*import\s+[\s\S]*?from\s+['"](\.[^'"]+)['"];?/gm)].map((match) => match[1]);
    for (const specifier of imports) {
      const dependency = path.relative(libRoot, path.resolve(path.dirname(absolute), specifier));
      if (!dependency || dependency.startsWith('..') || !dependency.startsWith('client-views/')) {
        throw new Error(`client view import must stay inside lib/client-views: ${specifier}`);
      }
      await visit(dependency);
    }
    state.set(absolute, 'done');
    ordered.push(stripModuleSyntax(source));
  };
  for (const entry of CLIENT_VIEW_MODULES) await visit(entry);
  return `${ordered.join('\n\n')}\n`;
}

function indentModule(modelSource) {
  return modelSource
    .split('\n')
    .filter((line) => !/^\s*import\s/.test(line))
    .map((line) => line.replace(/^export\s+/, ''))
    .join('\n')
    .trimEnd()
    .split('\n')
    .map((line) => (line ? `    ${line}` : ''))
    .join('\n');
}

function inlineBetween(template, start, end, source, label) {
  const startIndex = template.indexOf(start);
  const endIndex = template.indexOf(end, startIndex + start.length);
  if (startIndex < 0 || endIndex < 0) throw new Error(`client.js ${label} markers are missing`);
  return `${template.slice(0, startIndex)}${start}${indentModule(source)}\n${end}${template.slice(endIndex + end.length)}`;
}

export function inlineClientModel(template, modelSource) {
  return inlineBetween(template, startMarker, endMarker, modelSource, 'model');
}

export function inlineClientViews(template, viewsSource) {
  return inlineBetween(template, viewStartMarker, viewEndMarker, viewsSource, 'view');
}

async function main() {
  const check = process.argv.includes('--check');
  const [template, model, views] = await Promise.all([
    fs.readFile(clientPath, 'utf8'),
    bundleClientModel(root),
    bundleClientViews(root),
  ]);
  const next = inlineClientViews(inlineClientModel(template, model), views);
  if (check) {
    if (next !== template) {
      console.error('client.js is out of date; run npm run build:client');
      process.exit(1);
    }
    console.log('client bundle is current');
    return;
  }
  await fs.writeFile(clientPath, next, 'utf8');
  console.log(`updated client.js (${Buffer.byteLength(next)} bytes)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
