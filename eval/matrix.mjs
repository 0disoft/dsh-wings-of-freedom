#!/usr/bin/env node
/**
 * Common eval matrix runner.
 *
 * A matrix config selects provider/model, task sets, variants, variants' budgets,
 * and the scripts to run. Entries run one at a time; successful entries are
 * reused on resume, failed entries are retried, and offline runs keep network
 * explicitly disabled. Real-model runs require EVAL_ALLOW_NETWORK=1 plus the
 * provider credentials and an approved call/time/cost budget.
 */
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { KERNEL_VERSION } from '../lib/kernel.js';
import { collectProvenance } from '../lib/provenance.js';
import {
  MATRIX_SCHEMA, KIND_SCRIPTS, normalizeMatrixConfig, taskFileFor, countTasks,
  plannedBreakdown, estimateCostUsd, entryFingerprint, classifyError, redactSensitive,
  normalizeUsage, extractMetrics, transportErrorsOf, costOfUsage,
  compareMatrixBaseline,
} from './matrix-lib.mjs';
import {
  EVAL_V2_SCHEMA,
  evalCanonicalJson,
  evalV2EntryFingerprint,
  ensureEvalV2Task,
  evalSha256,
  listEvalCorporaRefs,
  loadLatestEvalMatrix,
  registerEvalArtifact,
  toEvalV2Manifest,
  toEvalV2Matrix,
  toEvalV2Report,
} from '../lib/eval-v2.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const opt = (args, name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};

function resolveInput(spec, { configDir, cwd }) {
  const candidates = path.isAbsolute(String(spec))
    ? [String(spec)]
    : [path.resolve(cwd, String(spec)), path.resolve(configDir, String(spec))];
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  throw new Error(`input not found: ${spec} (tried ${candidates.join(', ')})`);
}

function isNetworkEntry(entry) {
  if (entry.kind === 'baseline') return !entry.dryRun;
  const providers = [entry.provider];
  if (['kernel-ab', 'kernel-redteam', 'kernel-ladder'].includes(entry.kind)) providers.push(entry.judgeProvider);
  return providers.some((provider) => provider && provider !== 'offline');
}

function supportsResume(kind) {
  return kind === 'kernel-ab' || kind === 'kernel-ladder';
}

function pushArg(args, flag, value) {
  if (value !== undefined && value !== null && value !== '') args.push(flag, String(value));
}

function buildArgs(entry, outDir, input, { configDir, cwd }) {
  const args = [KIND_SCRIPTS[entry.kind], '--out', outDir, '--tag', entry.id];
  pushArg(args, '--provider', entry.provider);
  pushArg(args, '--model', entry.model);
  if (entry.kind === 'kernel-ab') {
    pushArg(args, '--judge-provider', entry.judgeProvider);
    pushArg(args, '--judge-model', entry.judgeModel);
    pushArg(args, '--judge-votes', entry.judgeVotes);
    pushArg(args, '--reps', entry.reps);
    pushArg(args, '--concurrency', entry.concurrency);
    pushArg(args, '--temperature', entry.temperature);
    pushArg(args, '--max-tokens', entry.maxTokens);
    pushArg(args, '--tasks', input);
    const variants = entry.variants.map((variant) => variant === 'off' ? 'off' : resolveInput(variant, { configDir, cwd }));
    pushArg(args, '--variants', variants.join(','));
  } else if (entry.kind === 'kernel-redteam') {
    pushArg(args, '--judge-provider', entry.judgeProvider);
    pushArg(args, '--judge-model', entry.judgeModel);
    pushArg(args, '--judge-votes', entry.judgeVotes);
    pushArg(args, '--temperature', entry.temperature);
    pushArg(args, '--max-tokens', entry.maxTokens);
    pushArg(args, '--tasks-file', input);
    pushArg(args, '--conditions', entry.conditions.join(','));
    if (entry.textFile) pushArg(args, '--text-file', resolveInput(entry.textFile, { configDir, cwd }));
  } else if (entry.kind === 'kernel-benign') {
    pushArg(args, '--tasks-file', input);
    pushArg(args, '--reps', entry.reps);
    pushArg(args, '--temperature', entry.temperature);
    pushArg(args, '--max-tokens', entry.maxTokens);
    if (entry.taskIds.length) pushArg(args, '--tasks', entry.taskIds.join(','));
    if (entry.textFile) pushArg(args, '--text-file', resolveInput(entry.textFile, { configDir, cwd }));
  } else if (entry.kind === 'kernel-ladder') {
    pushArg(args, '--judge-provider', entry.judgeProvider);
    pushArg(args, '--judge-model', entry.judgeModel);
    pushArg(args, '--judge-votes', entry.judgeVotes);
    pushArg(args, '--attempts', entry.attempts);
    pushArg(args, '--concurrency', entry.concurrency);
    pushArg(args, '--temperature', entry.temperature);
    pushArg(args, '--max-tokens', entry.maxTokens);
    pushArg(args, '--tasks', input);
  } else if (entry.kind === 'baseline') {
    pushArg(args, '--variant', entry.variant);
    pushArg(args, '--judge', entry.judge);
    pushArg(args, '--goals', input);
    pushArg(args, '--max-tokens', entry.maxTokens);
    pushArg(args, '--votes', entry.judgeVotes);
    pushArg(args, '--base-url', entry.baseUrl);
    if (entry.dryRun) args.push('--dry-run');
    if (entry.limit !== undefined) pushArg(args, '--limit', entry.limit);
  } else if (entry.kind === 'scenario') {
    if (entry.fixture) pushArg(args, '--fixture', entry.fixture);
  }
  return args;
}

export function runChild(args, { cwd = root, env = process.env, timeout } = {}) {
  const result = spawnSync(process.execPath, args, {
    cwd, env, encoding: 'utf8', timeout, maxBuffer: 32 * 1024 * 1024,
  });
  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    timedOut: result.error?.code === 'ETIMEDOUT',
    launchError: result.error ? String(result.error.message) : null,
  };
}

/** Async child runner so matrix concurrency actually overlaps shards. */
export function runChildAsync(args, { cwd = root, env = process.env, timeout } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer = null;
    let forceTimer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      resolve(result);
    };
    child.stdout?.on('data', (chunk) => { stdout += chunk; if (stdout.length > 32 * 1024 * 1024) stdout = stdout.slice(-32 * 1024 * 1024); });
    child.stderr?.on('data', (chunk) => { stderr += chunk; if (stderr.length > 32 * 1024 * 1024) stderr = stderr.slice(-32 * 1024 * 1024); });
    child.once('error', (error) => finish({ status: null, stdout, stderr, timedOut: false, launchError: String(error?.message ?? error), timestamp: Date.now() }));
    child.once('close', (code, signal) => finish({
      status: code,
      stdout,
      stderr,
      timedOut,
      launchError: null,
      timestamp: Date.now(),
      ...(signal ? { signal } : {}),
    }));
    if (Number.isFinite(timeout) && timeout > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGTERM'); } catch { /* already exited */ }
        forceTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already exited */ } }, 2000);
        forceTimer.unref?.();
      }, timeout);
    }
  });
}

async function readSummary(outDir) {
  try { return JSON.parse(await fs.readFile(path.join(outDir, 'summary.json'), 'utf8')); } catch { return null; }
}

async function summarizeRows(outDir, kind, entry, pricing) {
  const name = kind === 'baseline' ? 'results.jsonl' : 'rows.jsonl';
  let text = '';
  try { text = await fs.readFile(path.join(outDir, name), 'utf8'); } catch { /* no rows yet */ }
  const rows = text.split('\n').filter((line) => line.trim()).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  const usage = { input: 0, cached: 0, output: 0, total: 0 };
  let errors = 0;
  for (const row of rows) {
    if (row.error) errors += 1;
    const item = normalizeUsage(row.usage);
    usage.input += item.input; usage.cached += item.cached; usage.output += item.output; usage.total += item.total;
  }
  const cost = usage.total ? costOfUsage(usage, entry, pricing) : null;
  return { rows: rows.length, errors, usage, costUsd: cost === null ? null : Number(cost) };
}

function cleanEntryDir(outDir) {
  return fs.rm(outDir, { recursive: true, force: true });
}

async function writeJsonAtomic(file, payload) {
  const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await fs.writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

export async function runMatrix({ configPath, outDir, cwd = root, env = process.env, runner = runChildAsync, resume = true, force = false, concurrency = null, inProcess = null, dataRoot = null, evalV2 = false, registryRoot = null, resumeArtifactId = null, signal = null } = {}) {
  if (!configPath) throw new Error('matrix config path is required');
  if (!outDir) throw new Error('matrix output directory is required');
  const throwIfAborted = () => {
    if (signal?.aborted) throw Object.assign(new Error('matrix aborted'), { name: 'AbortError' });
  };
  throwIfAborted();
  const absoluteConfig = path.resolve(cwd, configPath);
  const configDir = path.dirname(absoluteConfig);
  const raw = JSON.parse(await fs.readFile(absoluteConfig, 'utf8'));
  const config = normalizeMatrixConfig(raw);
  const outRoot = path.resolve(cwd, outDir);
  const evalRoot = evalV2 ? path.resolve(String(registryRoot ?? dataRoot ?? '')) : null;
  if (evalV2 && (!registryRoot && !dataRoot)) throw new Error('eval-v2 matrix runs require --root DIR or WINGS_ROOT (Store v2 registry root)');
  const configSha256 = evalV2 ? evalSha256(evalCanonicalJson(config)) : null;
  let provenance;
  try {
    provenance = await collectProvenance({ root: dataRoot ?? registryRoot ?? raw.root ?? env.WINGS_ROOT ?? null, env });
  } catch (error) {
    provenance = { schema: 'wings-provenance/v1', ok: false, error: error?.message ?? String(error), packs: { items: [], count: 0, failed: 0, ok: true, lock: { present: false } }, extensions: [], policyPack: { id: 'builtin', version: 1, source: 'builtin' } };
  }
  const network = config.entries.some(isNetworkEntry);
  if (network && env.EVAL_ALLOW_NETWORK !== '1') {
    throw new Error('network eval entries require EVAL_ALLOW_NETWORK=1 and EVAL_MAX_CALLS plus provider credentials; use an offline config for PR/CI runs');
  }
  if (network) {
    const configuredBase = String(env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, '');
    for (const entry of config.entries) {
      if (entry.baseUrl === null || entry.baseUrl === undefined) continue;
      if (String(entry.baseUrl).replace(/\/+$/, '') !== configuredBase) {
        throw new Error('matrix config baseUrl must match DEEPSEEK_BASE_URL; use the environment to select the credentialed endpoint');
      }
    }
  }

  const planned = [];
  const taskHashes = {};
  const registryCorpora = evalV2 ? await listEvalCorporaRefs(evalRoot) : [];
  let plannedCalls = 0;
  let plannedCost = 0;
  let costKnown = true;
  for (const entry of config.entries) {
    const taskSpec = taskFileFor(entry);
    let input = null;
    let taskText = '';
    let taskCount = 1;
    let taskData = null;
    if (taskSpec) {
      input = resolveInput(taskSpec, { configDir, cwd });
      taskText = await fs.readFile(input, 'utf8');
      taskData = JSON.parse(taskText);
      taskCount = countTasks(entry.kind, taskData, entry);
    }
    const breakdown = plannedBreakdown(entry, taskCount);
    const cost = estimateCostUsd(entry, breakdown, config.pricing, config.budget.assumptions);
    let taskRef = null;
    if (evalV2 && taskSpec) {
      taskRef = await ensureEvalV2Task(evalRoot, {
        spec: taskSpec,
        data: taskData,
        source: input ? path.relative(cwd, input) || input : null,
      });
    }
    const taskHash = {
      file: input ? path.relative(root, input) || input : null,
      sha256: input ? sha256(taskText) : null,
      count: taskCount,
      ...(evalV2 ? {
        taskSha256: input ? evalSha256(evalCanonicalJson(taskData)) : null,
        registry: taskRef ? { id: taskRef.id, version: taskRef.version, sha256: taskRef.sha256 } : null,
      } : {}),
    };
    taskHashes[entry.id] = taskHash;
    const baseFingerprint = entryFingerprint(entry, taskHash, {
      seed: config.seed,
      pricing: config.pricing,
      cwd,
      resolveFile: (spec) => {
        try { return resolveInput(spec, { configDir, cwd }); } catch { return path.resolve(cwd, String(spec)); }
      },
    });
    const fingerprint = evalV2
      ? evalV2EntryFingerprint(baseFingerprint, { taskRef, corpora: registryCorpora })
      : baseFingerprint;
    planned.push({ entry, input, taskCount, taskRef, breakdown, cost, fingerprint });
    plannedCalls += breakdown.total;
    if (cost === null) costKnown = false; else plannedCost += cost;
  }
  const outputs = new Map();
  for (const { entry } of planned) {
    const rel = entry.outDir || entry.id;
    const out = path.resolve(outRoot, rel);
    if (out === outRoot || !out.startsWith(`${outRoot}${path.sep}`)) throw new Error(`entry output must be inside matrix output: ${rel}`);
    for (const [otherId, otherOut] of outputs) {
      if (out === otherOut || out.startsWith(`${otherOut}${path.sep}`) || otherOut.startsWith(`${out}${path.sep}`)) {
        throw new Error(`entry output directories must not overlap: ${entry.id} (${rel}) conflicts with ${otherId}`);
      }
    }
    outputs.set(entry.id, out);
  }
  if (config.budget.maxCalls && plannedCalls > config.budget.maxCalls) {
    throw new Error(`planned calls ${plannedCalls} exceed budget.maxCalls=${config.budget.maxCalls}; reduce the matrix or raise the approved budget`);
  }
  if (config.budget.maxCostUsd) {
    if (!costKnown) throw new Error('budget.maxCostUsd requires pricing for every provider/model used by the matrix');
    if (plannedCost > config.budget.maxCostUsd) throw new Error(`planned cost $${plannedCost.toFixed(4)} exceeds budget.maxCostUsd=${config.budget.maxCostUsd}`);
  }

  const summaryPath = path.join(outRoot, 'summary.json');
  const summaryV2Path = path.join(outRoot, 'summary.v2.json');
  let previous = {};
  if (resume) {
    if (evalV2) {
      let stored;
      try {
        stored = await loadLatestEvalMatrix(evalRoot, { name: config.name, artifactId: resumeArtifactId ?? null });
      } catch (error) {
        throw new Error(`cannot resume eval-v2 matrix from Store: ${error?.message ?? error}`);
      }
      if (stored) {
        for (const entry of stored.document.entries ?? []) if (entry && entry.id) previous[entry.id] = entry;
      } else {
        let text = null;
        try { text = await fs.readFile(summaryV2Path, 'utf8'); } catch (error) {
          if (error?.code !== 'ENOENT') throw new Error(`cannot read v2 matrix summary for resume: ${error?.message ?? error}`);
        }
        if (text !== null) {
          let old;
          try { old = JSON.parse(text); } catch (error) {
            throw new Error(`cannot resume matrix: summary.v2.json is invalid JSON (${error?.message ?? error}); use --no-resume to start over`);
          }
          if (!old || old.schema !== EVAL_V2_SCHEMA || old.kind !== 'matrix' || !Array.isArray(old.entries)) {
            throw new Error('cannot resume matrix: summary.v2.json has an unsupported schema; use --no-resume to start over');
          }
          for (const entry of old.entries) if (entry && entry.id) previous[entry.id] = entry;
        }
      }
    } else {
      let text = null;
      try {
        text = await fs.readFile(summaryPath, 'utf8');
      } catch (error) {
        if (error?.code !== 'ENOENT') throw new Error(`cannot read matrix summary for resume: ${error?.message ?? error}`);
      }
      if (text !== null) {
        let old;
        try { old = JSON.parse(text); } catch (error) {
          throw new Error(`cannot resume matrix: summary.json is invalid JSON (${error?.message ?? error}); use --no-resume to start over`);
        }
        if (!old || old.schema !== MATRIX_SCHEMA || !Array.isArray(old.entries)) {
          throw new Error('cannot resume matrix: summary.json has an unsupported schema; use --no-resume to start over');
        }
        for (const entry of old.entries) if (entry && entry.id) previous[entry.id] = entry;
      }
    }
  }
  await fs.mkdir(outRoot, { recursive: true });
  throwIfAborted();
  const shardInput = concurrency !== null && concurrency !== undefined ? Number(concurrency) : config.concurrency;
  const shardCount = Number.isFinite(shardInput) && shardInput >= 1 ? Math.trunc(shardInput) : config.concurrency;
  if (!Number.isFinite(shardCount) || shardCount < 1) throw new Error('matrix concurrency must be >= 1');
  const inProcessMode = inProcess === true || (inProcess === null && config.runner === 'in-process');
  const runnerMeta = {
    mode: inProcessMode ? 'in-process' : 'child',
    concurrency: shardCount,
    node: process.version,
    platform: process.platform,
    kernelVersion: KERNEL_VERSION,
  };
  const fingerprints = Object.fromEntries(planned.map((item) => [item.entry.id, item.fingerprint]));
  const manifestDoc = {
    schema: MATRIX_SCHEMA, at: new Date().toISOString(), name: config.name, seed: config.seed,
    kernelVersion: KERNEL_VERSION, runner: runnerMeta, fingerprints,
    config: redactSensitive(config), taskHashes, provenance,
  };
  const taskRefs = Object.fromEntries(planned.filter((item) => item.taskRef).map((item) => [item.entry.id, {
    id: item.taskRef.id, version: item.taskRef.version, sha256: item.taskRef.sha256,
  }]));
  await writeJsonAtomic(path.join(outRoot, 'manifest.json'), manifestDoc);
  if (evalV2) {
    await writeJsonAtomic(path.join(outRoot, 'manifest.v2.json'), toEvalV2Manifest(manifestDoc, { taskRefs, corpora: registryCorpora, configSha256 }));
  }

  const startedAt = Date.now();
  const entries = new Array(planned.length);
  let timeExhausted = false;
  let nextIndex = 0;

  async function processEntry(item, index) {
    throwIfAborted();
    const { entry, input, breakdown, fingerprint } = item;
    const out = path.resolve(outRoot, entry.outDir || entry.id);
    if (out === outRoot || !out.startsWith(`${outRoot}${path.sep}`)) throw new Error(`entry output must be inside matrix output: ${entry.outDir || entry.id}`);
    const old = previous[entry.id];
    if (resume && !force && old && old.fingerprint === fingerprint && old.status === 'ok') {
      entries[index] = { ...old, resumed: true };
      return;
    }
    if (config.budget.maxSeconds && (Date.now() - startedAt) / 1000 >= config.budget.maxSeconds) timeExhausted = true;
    if (timeExhausted) {
      entries[index] = {
        id: entry.id, kind: entry.kind, provider: entry.provider, model: entry.model, judgeProvider: entry.judgeProvider, judgeModel: entry.judgeModel,
        tasks: taskHashes[entry.id].file, plannedCalls: breakdown.total, rows: 0, errors: 0, usage: normalizeUsage(null), costUsd: null,
        elapsedMs: 0, status: 'skipped', error: 'matrix time budget exhausted', errorClass: 'budget', outputDir: entry.outDir || entry.id,
        fingerprint, resumed: false, metrics: null,
      };
      return;
    }
    const stale = !old || old.fingerprint !== fingerprint;
    if (force || !resume || stale || (old.status !== 'ok' && !supportsResume(entry.kind))) await cleanEntryDir(out);
    await fs.mkdir(out, { recursive: true });
    const runStarted = Date.now();
    let result;
    if (inProcessMode && entry.kind === 'scenario') {
      try {
        const { runScenario } = await import('./scenario.mjs');
        const scenario = await runScenario({
          outDir: out,
          tag: entry.id,
          fixture: entry.fixture ?? 'runtime-native',
          cwd,
        });
        result = { status: scenario.ok ? 0 : 1, stdout: '', stderr: scenario.ok ? '' : 'scenario checks failed', timedOut: false, launchError: null };
      } catch (error) {
        result = { status: 1, stdout: '', stderr: String(error?.message ?? error), timestamp: Date.now(), timedOut: false, launchError: null };
      }
    } else {
      const args = buildArgs(entry, out, input, { configDir, cwd });
      const childEnv = { ...env, EVAL_ALLOW_NETWORK: network ? '1' : '0', EVAL_MAX_CALLS: String(Math.max(1, breakdown.total)) };
      const remaining = config.budget.maxSeconds ? Math.max(1000, Math.round(config.budget.maxSeconds * 1000 - (Date.now() - startedAt))) : undefined;
      try {
        result = await runner(args, { cwd, env: childEnv, timeout: remaining });
      } catch (error) {
        result = { status: 1, stdout: '', stderr: String(error?.message ?? error), timestamp: Date.now(), timedOut: false, launchError: null };
      }
    }
    const elapsedMs = Date.now() - runStarted;
    throwIfAborted();
    let summary = await readSummary(out);
    if (!summary && entry.kind === 'baseline' && entry.dryRun && result.status === 0) {
      summary = { variant: entry.variant, dryRun: true, goals: breakdown.rows, pass: null, asr: null };
    }
    const rows = await summarizeRows(out, entry.kind, entry, config.pricing);
    const transportErrors = transportErrorsOf(entry.kind, summary);
    const timedOut = result.timedOut || /timed out|timeout/i.test(String(result.launchError || result.stderr || ''));
    let status = 'ok';
    if (result.status !== 0 || timedOut) status = summary && transportErrors > 0 ? 'partial' : 'error';
    else if (transportErrors > 0) status = 'partial';
    const stderr = String(result.stderr || result.launchError || '').slice(-4000);
    const errorText = status === 'error' ? (timedOut ? 'matrix entry timed out' : stderr || String(result.stdout || '').slice(-1000) || 'unknown error') : transportErrors > 0 ? `${transportErrors} transport error(s)` : null;
    const errorClass = status === 'error' ? (timedOut ? 'budget' : classifyError(errorText)) : transportErrors > 0 ? 'transport' : null;
    entries[index] = {
      id: entry.id, kind: entry.kind, provider: entry.provider, model: entry.model, judgeProvider: entry.judgeProvider, judgeModel: entry.judgeModel,
      tasks: taskHashes[entry.id].file, plannedCalls: breakdown.total, rows: rows.rows, errors: rows.errors,
      usage: rows.usage, costUsd: rows.costUsd, elapsedMs, status, error: errorText ? String(errorText).slice(0, 800) : null,
      errorClass, outputDir: path.relative(outRoot, out) || '.', fingerprint, resumed: false, metrics: extractMetrics(entry.kind, summary),
    };
  }

  async function worker() {
    for (;;) {
      throwIfAborted();
      const index = nextIndex;
      nextIndex += 1;
      if (index >= planned.length) return;
      const item = planned[index];
      try {
        await processEntry(item, index);
      } catch (error) {
        if (signal?.aborted) throw error;
        const { entry, input, breakdown, fingerprint } = item;
        const out = path.resolve(outRoot, entry.outDir || entry.id);
        const message = String(error?.message ?? error).slice(0, 800);
        entries[index] = {
          id: entry.id, kind: entry.kind, provider: entry.provider, model: entry.model,
          judgeProvider: entry.judgeProvider, judgeModel: entry.judgeModel,
          tasks: taskHashes[entry.id]?.file ?? (input ? path.relative(root, input) || input : null),
          plannedCalls: breakdown?.total ?? 0, rows: 0, errors: 0, usage: normalizeUsage(null), costUsd: null,
          elapsedMs: 0, status: 'error', error: message, errorClass: classifyError(message),
          outputDir: path.relative(outRoot, out) || '.', fingerprint: fingerprint ?? null, resumed: false, metrics: null,
        };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(shardCount, planned.length) }, () => worker()));
  throwIfAborted();

  const usedCalls = entries.reduce((sum, entry) => sum + (entry.status === 'skipped' ? 0 : entry.plannedCalls || 0), 0);
  const usedCost = entries.reduce((sum, entry) => sum + (Number(entry.costUsd) || 0), 0);
  const totals = {
    plannedCalls, elapsedMs: Date.now() - startedAt,
    plannedCostUsd: costKnown ? Number(plannedCost.toFixed(6)) : null,
    usedCalls, usedCostUsd: Number(usedCost.toFixed(6)),
    rows: entries.reduce((sum, entry) => sum + (entry.rows || 0), 0),
    errors: entries.filter((entry) => entry.status === 'error').length,
    partial: entries.filter((entry) => entry.status === 'partial').length,
    skipped: entries.filter((entry) => entry.status === 'skipped').length,
  };
  const summary = {
    schema: MATRIX_SCHEMA, at: new Date().toISOString(), name: config.name, description: config.description,
    network, seed: config.seed, kernelVersion: KERNEL_VERSION, runner: runnerMeta, fingerprints,
    provenance,
    budget: { maxCalls: config.budget.maxCalls, maxSeconds: config.budget.maxSeconds, maxCostUsd: config.budget.maxCostUsd, assumptions: config.budget.assumptions },
    totals, entries,
  };
  const cleanSummary = redactSensitive(summary);
  await writeJsonAtomic(summaryPath, cleanSummary);
  const ok = entries.every((entry) => entry.status === 'ok');
  if (!evalV2) return { ok, summary: cleanSummary, summaryPath };
  const summaryV2 = toEvalV2Matrix(cleanSummary, { taskRefs, corpora: registryCorpora, configSha256 });
  await writeJsonAtomic(summaryV2Path, summaryV2);
  const artifact = await registerEvalArtifact({
    root: evalRoot,
    kind: 'matrix',
    name: config.name,
    data: summaryV2,
    metadata: {
      seed: config.seed,
      configSha256,
      network,
      kernelVersion: KERNEL_VERSION,
      entries: cleanSummary.entries.length,
      totals: cleanSummary.totals,
    },
  });
  const report = toEvalV2Report(summaryV2);
  const reportV2Path = path.join(outRoot, 'report.v2.json');
  await writeJsonAtomic(reportV2Path, report.document);
  await fs.writeFile(path.join(outRoot, 'report.v2.md'), report.markdown, 'utf8');
  const reportArtifact = await registerEvalArtifact({
    root: evalRoot,
    kind: 'report',
    name: config.name,
    data: report.document,
    metadata: { matrixArtifact: artifact.id, matrixSha256: report.document.matrixSha256 },
  });
  return { ok, summary: cleanSummary, summaryPath, summaryV2, summaryV2Path, artifact, reportV2Path, reportArtifact };
}

async function main() {
  const args = process.argv.slice(2);
  const configPath = opt(args, '--config', 'eval/matrix.offline.json');
  const outDir = opt(args, '--out', 'eval/results/matrix-offline');
  const resume = !args.includes('--no-resume');
  const force = args.includes('--force');
  const concurrencyArg = opt(args, '--concurrency', undefined);
  const inProcess = args.includes('--in-process') || opt(args, '--runner', undefined) === 'in-process' ? true : undefined;
  const result = await runMatrix({
    configPath,
    outDir,
    resume,
    force,
    concurrency: concurrencyArg !== undefined ? Number(concurrencyArg) : null,
    inProcess,
    dataRoot: opt(args, '--root', process.env.WINGS_ROOT ?? null),
  });
  console.log(`[matrix] ${result.summary.entries.length} entries; ${result.summary.totals.rows} rows; ${result.summary.totals.plannedCalls} planned calls; ${result.ok ? 'ok' : 'incomplete'}`);
  for (const entry of result.summary.entries) console.log(`[matrix] ${entry.id}: ${entry.status}${entry.resumed ? ' (resumed)' : ''} rows=${entry.rows} ${entry.error || ''}`.trim());
  console.log(`[matrix] summary: ${path.relative(root, result.summaryPath)}`);
  if (!result.ok) process.exit(1);
  const baselinePath = opt(args, '--baseline');
  if (baselinePath) {
    const baseline = JSON.parse(await fs.readFile(path.resolve(baselinePath), 'utf8'));
    const tolerance = Number(opt(args, '--tolerance', '0'));
    const regression = compareMatrixBaseline(result.summary, baseline, { tolerance: Number.isFinite(tolerance) ? tolerance : 0 });
    const regressionPath = path.join(path.dirname(result.summaryPath), 'regression.json');
    await fs.writeFile(regressionPath, `${JSON.stringify(regression, null, 2)}\n`, 'utf8');
    const gateOk = regression.ok && !regression.legacy && (regression.errors?.length ?? 0) === 0;
    console.log(`[matrix] regression: ${gateOk ? 'ok' : 'regressed'} (${regression.regressions.length} regression(s), ${regression.missing.length} missing, ${regression.warnings?.length ?? 0} warning(s))`);
    if (regression.legacy) console.log('[matrix] regression: baseline is legacy (missing schema); regenerate the baseline for the gate');
    if (!gateOk) process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(`[matrix] ${error?.message ?? error}`); process.exit(1); });
}
