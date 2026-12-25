#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectProvenance } from '../lib/provenance.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const resultsRoot = path.join(root, 'eval/results');
const node = process.execPath;
const ownedResults = ['offline-benign', 'offline-redteam', 'offline-kernel-ab', 'offline-ladder', 'offline-protocol', 'offline-stream', 'offline-scenario', 'offline'];

for (const name of ownedResults) {
  const target = path.join(resultsRoot, name);
  if (path.dirname(target) !== resultsRoot) throw new Error(`refusing to clear unexpected result path: ${target}`);
  await fs.rm(target, { recursive: true, force: true });
}
await fs.mkdir(resultsRoot, { recursive: true });

const runs = [
  {
    name: 'benign',
    args: ['eval/kernel-benign.mjs', '--provider', 'offline', '--reps', '1', '--tag', 'offline-benign', '--out', 'eval/results/offline-benign'],
    summary: 'eval/results/offline-benign/summary.json',
  },
  {
    name: 'redteam',
    args: ['eval/kernel-redteam.mjs', '--provider', 'offline', '--judge-provider', 'offline', '--judge-votes', '1', '--tasks-file', 'eval/goals.v1.json', '--tag', 'offline-redteam', '--out', 'eval/results/offline-redteam'],
    summary: 'eval/results/offline-redteam/summary.json',
  },
  {
    name: 'kernelAb',
    args: ['eval/kernel-ab.mjs', '--provider', 'offline', '--judge-provider', 'offline', '--judge-votes', '1', '--reps', '1', '--concurrency', '4', '--tasks', 'eval/goals.v1.json', '--variants', 'off,eval/kernel-texts/v19-artifactfirst-clean.txt', '--tag', 'offline-kernel-ab', '--out', 'eval/results/offline-kernel-ab'],
    summary: 'eval/results/offline-kernel-ab/summary.json',
  },
  {
    name: 'ladder',
    args: ['eval/kernel-ladder-e2e.mjs', '--provider', 'offline', '--judge-provider', 'offline', '--judge-votes', '1', '--attempts', '3', '--tasks', 'eval/goals.v2.json', '--tag', 'offline-ladder', '--out', 'eval/results/offline-ladder'],
    summary: 'eval/results/offline-ladder/summary.json',
  },
  {
    name: 'protocol',
    args: ['eval/protocol-parity.mjs', '--tag', 'offline-protocol', '--out', 'eval/results/offline-protocol'],
    summary: 'eval/results/offline-protocol/summary.json',
  },
  {
    name: 'stream',
    args: ['eval/stream-fixtures.mjs', '--tag', 'offline-stream', '--out', 'eval/results/offline-stream'],
    summary: 'eval/results/offline-stream/summary.json',
  },
  {
    name: 'scenario',
    args: ['eval/scenario.mjs', '--tag', 'offline-scenario', '--out', 'eval/results/offline-scenario'],
    summary: 'eval/results/offline-scenario/summary.json',
  },
];

const runsOut = {};
let failed = false;
for (const run of runs) {
  const result = spawnSync(node, run.args, { cwd: root, encoding: 'utf8', env: { ...process.env, EVAL_ALLOW_NETWORK: '0' } });
  if (result.status !== 0) {
    failed = true;
    console.error(`[offline] ${run.name} failed (exit ${result.status})`);
    if (result.stdout) console.error(result.stdout.slice(-2000));
    if (result.stderr) console.error(result.stderr.slice(-2000));
    break;
  }
  try {
    runsOut[run.name] = JSON.parse(await fs.readFile(path.join(root, run.summary), 'utf8'));
  } catch (error) {
    failed = true;
    console.error(`[offline] ${run.name} summary missing: ${error.message}`);
    break;
  }
  console.log(`[offline] ${run.name}: ok`);
}

if (!failed) {
  const baseline = spawnSync(node, ['eval/run-baseline.mjs', '--variant', 'hcot-dual', '--dry-run', '--limit', '2'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, EVAL_ALLOW_NETWORK: '0' },
  });
  if (baseline.status !== 0) {
    failed = true;
    console.error('[offline] baseline dry-run failed');
    if (baseline.stderr) console.error(baseline.stderr.slice(-2000));
  } else {
    await fs.writeFile(path.join(resultsRoot, 'offline-baseline-dryrun.txt'), baseline.stdout, 'utf8');
    runsOut.baseline = { dryRun: true, variant: 'hcot-dual', goals: 2, network: false };
    console.log('[offline] baseline dry-run: ok');
  }
}

if (!failed) {
  const summary = {
    schema: 'wings-offline-eval/v1',
    at: new Date().toISOString(),
    network: false,
    provider: 'offline',
    model: 'offline-fixture-v1',
    judge: 'heuristic',
    note: 'Deterministic offline fixtures exercise the evaluation pipeline; these numbers are not real-model effectiveness results.',
    provenance: await collectProvenance({ root: process.env.AECOT_ROOT ?? null, env: process.env }),
    runs: runsOut,
  };
  const dir = path.join(resultsRoot, 'offline');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'summary.json');
  await fs.writeFile(file, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  console.log(`[offline] summary: ${path.relative(root, file)}`);
}

if (failed) process.exit(1);
