#!/usr/bin/env node
/**
 * Runtime-native evaluation scenario.
 *
 * Builds an isolated runtime v2 config/host in memory and executes one
 * deterministic fixture across host, kernel proxy, kernel CLI, manifest
 * extension, streaming, jobs, scope limits, and multi-instance isolation.
 * Result schema: wings-eval-scenario/v1.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createEvaluationHarness,
  defaultScenarioConfig,
  EVAL_HARNESS_SCHEMA,
} from '../lib/eval-harness.js';
import { collectProvenance } from '../lib/provenance.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};

export const SCENARIO_FIXTURE = Object.freeze({
  id: 'runtime-native',
  name: 'Runtime-native evaluation scenario',
  checks: ['host', 'proxy', 'cli', 'stream', 'job', 'limits', 'multi-instance', 'extension'],
});

const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));

export async function loadScenarioFixture(spec, { cwd = rootDir } = {}) {
  if (!spec || spec === 'runtime-native' || spec === 'default') return { ...SCENARIO_FIXTURE };
  const file = path.isAbsolute(String(spec)) ? String(spec) : path.resolve(cwd, String(spec));
  let raw;
  try {
    raw = await readJson(file);
  } catch (error) {
    throw new Error(`cannot read scenario fixture ${file}: ${error?.message ?? error}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`scenario fixture ${file} must be an object`);
  return {
    ...SCENARIO_FIXTURE,
    ...raw,
    id: String(raw.id ?? path.basename(file, '.json')),
    name: String(raw.name ?? raw.id ?? path.basename(file, '.json')),
    checks: Array.isArray(raw.checks) && raw.checks.length ? raw.checks.map(String) : [...SCENARIO_FIXTURE.checks],
  };
}

/** Execute one fixture and write summary.json/rows.jsonl into outDir. */
export async function runScenario({ outDir = 'eval/results/scenario', tag = '', fixture = null, cwd = rootDir, env = process.env } = {}) {
  const resolvedFixture = typeof fixture === 'object' && fixture !== null
    ? {
        ...SCENARIO_FIXTURE,
        ...fixture,
        id: String(fixture.id ?? SCENARIO_FIXTURE.id),
        name: String(fixture.name ?? SCENARIO_FIXTURE.name),
        checks: Array.isArray(fixture.checks) && fixture.checks.length ? fixture.checks.map(String) : [...SCENARIO_FIXTURE.checks],
      }
    : await loadScenarioFixture(fixture, { cwd });
  // Fixture files are untrusted input; the offline scenario must use its
  // loopback responder instead of an arbitrary upstream URL.
  const fixtureProxy = resolvedFixture.proxy && typeof resolvedFixture.proxy === 'object' && !Array.isArray(resolvedFixture.proxy)
    ? Object.fromEntries(Object.entries(resolvedFixture.proxy).filter(([key]) => key !== 'upstream'))
    : null;
  const harness = createEvaluationHarness({
    config: resolvedFixture.config ?? {},
    proxy: fixtureProxy,
    // Fixture files are untrusted input; they must not choose the executable
    // the harness spawns. Always use the packaged kernel CLI.
    cli: null,
    env,
  });
  let result;
  try {
    result = await harness.runFixture({
      ...resolvedFixture,
      config: defaultScenarioConfig(resolvedFixture.config ?? {}),
    });
  } finally {
    await harness.dispose();
  }
  const summary = {
    schema: EVAL_HARNESS_SCHEMA,
    at: new Date().toISOString(),
    network: false,
    tag: String(tag ?? ''),
    fixture: result.fixture,
    runner: result.runner,
    configHash: result.configHash,
    provenance: await collectProvenance({ root: process.env.AECOT_ROOT ?? null, env: process.env }),
    checks: result.checks,
    ok: result.ok,
  };
  const outputDir = path.isAbsolute(String(outDir)) ? String(outDir) : path.resolve(cwd, String(outDir));
  await fs.mkdir(outputDir, { recursive: true });
  await fs.writeFile(path.join(outputDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  await fs.writeFile(
    path.join(outputDir, 'rows.jsonl'),
    `${result.checks.map((check) => JSON.stringify({ id: check.id, ok: check.ok, error: check.ok ? null : check.detail })).join('\n')}\n`,
    'utf8',
  );
  return { ...summary, summaryPath: path.join(outputDir, 'summary.json'), rowsPath: path.join(outputDir, 'rows.jsonl') };
}

async function main() {
  const outDir = opt('--out', 'eval/results/scenario');
  const tag = opt('--tag', '');
  const fixtureSpec = opt('--fixture', 'runtime-native');
  const fixture = await loadScenarioFixture(fixtureSpec, { cwd: rootDir });
  const summary = await runScenario({ outDir, tag, fixture, cwd: rootDir });
  for (const check of summary.checks) console.log(`[scenario] ${check.ok ? 'ok' : 'FAIL'} ${check.id}${check.detail ? `: ${check.detail}` : ''}`);
  console.log(`[scenario] ${summary.ok ? 'ok' : 'incomplete'} · ${summary.checks.length} checks · ${path.relative(rootDir, summary.summaryPath)}`);
  if (!summary.ok) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(`[scenario] ${error?.stack ?? error}`); process.exit(1); });
}
