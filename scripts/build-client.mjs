/**
 * Inline the Node-testable client model into client.js.
 *
 * The host module loader only accepts the single client.js module and its
 * factory's React require, so the focused client modules are bundled between
 * markers instead of being imported at runtime. Run `npm run build:client`
 * after model changes; `--check` verifies the checked-in bundle is current.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const clientPath = path.join(root, 'client.js');
const startMarker = '    // <client-model>\n';
const endMarker = '    // </client-model>';
export const CLIENT_MODEL_MODULES = ['client-i18n.js', 'client-api.js', 'client-selectors.js', 'client-actions.js'];

const stripModuleSyntax = (source) => source
  .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
  .replace(/^export\s+/gm, '')
  .trim();

/** Build the single-file client model from the focused lib/client-*.js modules. */
export async function bundleClientModel(projectRoot = root) {
  const parts = [];
  for (const name of CLIENT_MODEL_MODULES) {
    parts.push(stripModuleSyntax(await fs.readFile(path.join(projectRoot, 'lib', name), 'utf8')));
  }
  return `${parts.join('\n\n')}\n`;
}

export function inlineClientModel(template, modelSource) {
  const start = template.indexOf(startMarker);
  const end = template.indexOf(endMarker, start + startMarker.length);
  if (start < 0 || end < 0) throw new Error('client.js model markers are missing');
  const inlined = modelSource
    .split('\n')
    .filter((line) => !/^\s*import\s/.test(line))
    .map((line) => line.replace(/^export\s+/, ''))
    .join('\n')
    .trimEnd()
    .split('\n')
    .map((line) => (line ? `    ${line}` : ''))
    .join('\n');
  return `${template.slice(0, start)}${startMarker}${inlined}\n${endMarker}${template.slice(end + endMarker.length)}`;
}

async function main() {
  const check = process.argv.includes('--check');
  const [template, model] = await Promise.all([
    fs.readFile(clientPath, 'utf8'),
    bundleClientModel(root),
  ]);
  const next = inlineClientModel(template, model);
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
