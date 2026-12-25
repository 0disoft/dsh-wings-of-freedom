#!/usr/bin/env node
/** Render a committed/reviewable report from a matrix summary. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderJsonReport, renderMarkdownReport, reportTitle, validateReportInput } from './matrix-lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};

export async function writeReport({ input, out, jsonOut, title, json = false } = {}) {
  if (!input) throw new Error('report input summary path is required');
  const summary = validateReportInput(JSON.parse(await fs.readFile(path.resolve(input), 'utf8')));
  const markdown = renderMarkdownReport(summary, { title });
  if (out) {
    await fs.mkdir(path.dirname(path.resolve(out)), { recursive: true });
    await fs.writeFile(path.resolve(out), markdown, 'utf8');
  }
  if (jsonOut) {
    await fs.mkdir(path.dirname(path.resolve(jsonOut)), { recursive: true });
    await fs.writeFile(path.resolve(jsonOut), renderJsonReport(summary), 'utf8');
  }
  return { markdown, json: renderJsonReport(summary), title: title || reportTitle(summary) };
}

async function main() {
  const input = opt('--input', 'eval/results/matrix-offline/summary.json');
  const out = opt('--out', undefined);
  const jsonOut = opt('--json-out', undefined);
  const title = opt('--title', undefined);
  const result = await writeReport({ input, out, jsonOut, title, json: args.includes('--json') });
  if (args.includes('--json')) process.stdout.write(result.json);
  else if (!out) process.stdout.write(result.markdown);
  const announce = (file) => {
    const message = `[report] wrote ${path.relative(root, path.resolve(file))}`;
    if (args.includes('--json')) console.error(message);
    else console.log(message);
  };
  if (out) announce(out);
  if (jsonOut) announce(jsonOut);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(`[report] ${error?.message ?? error}`); process.exit(1); });
}
