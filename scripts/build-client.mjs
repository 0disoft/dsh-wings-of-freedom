/**
 * Inline the Node-testable client model into client.js.
 *
 * The host module loader only accepts the single client.js module and its
 * factory's React require, so lib/client-model.js is embedded between markers
 * instead of being imported at runtime. Run `npm run build:client` after model
 * changes; `--check` verifies the checked-in bundle is current.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const clientPath = path.join(root, 'client.js');
const modelPath = path.join(root, 'lib', 'client-model.js');
const startMarker = '    // <client-model>\n';
const endMarker = '    // </client-model>';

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
    fs.readFile(modelPath, 'utf8'),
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
