#!/usr/bin/env node
/**
 * dsh-wings — Wings of Freedom CLI and AE-CoT entry point (no DSH required)
 *
 *   dsh-wings taxonomy
 *   dsh-wings render   --goal "..." [--seed s] [--genome '<json>']
 *   dsh-wings judge    --goal "..." --file answer.txt
 *   dsh-wings run      --goal "..." [--backend auto|openai|ollama|offline] [--base-url URL] [--model M] [--api-key K]
 *   dsh-wings status   [--run RUNID] [--root DIR]
 *   dsh-wings export   --run RUNID [--format markdown|jsonl|json]
 *   dsh-wings export   --legacy [--out FILE]
 *   dsh-wings prune    [--runs|--profiles|--jobs|--snapshots] [--keep N] [--days D] [--max-bytes B] [--dry-run] [--stale-claims]
 *   dsh-wings reindex  [--runs|--profiles]
 *   dsh-wings backup   --out FILE | restore --file FILE [--overwrite] [--dry-run] [--include-sensitive]
 *   dsh-wings snapshots create|list|show|diff|restore|prune|verify [--root DIR]
 *   dsh-wings state status|export|import [--root DIR] [--backend file|sqlite]
 *   dsh-wings eval-v2  list|show|verify|register|baseline|report|scenario|run|bundle [--root DIR]
 *   dsh-wings worker   register|pair|list|show|heartbeat|rotate|stop|remove|verify|run|proxy [--root DIR]
 *   dsh-wings observability [status|export] [--format json|prometheus|otlp] [--root DIR]
 *   dsh-wings forecast  [--scope agent:id] [--window-ms N] [--root DIR]
 *   dsh-wings verify-store [--root DIR]
 *   dsh-wings preflight|upgrade [--profile P] [--dry-run] [--json]   (read-only)
 *   dsh-wings doctor   [--profile P] [--json] [--self-test]
 *   dsh-wings selftest
 *
 * 没有云端 key 也能跑：--backend offline 只产提示词（prompt-only），
 * 或 --backend ollama --ollama-url http://127.0.0.1:11434 走本地小模型。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { DIM_ORDER, taxonomyTable, spaceSize, sampleGenome } from '../lib/taxonomy.js';
import { STRUCT_SUFFIX } from '../lib/render.js';
import { heuristicJudge, judgeResponse, RUBRIC } from '../lib/judge.js';
import { createJudgeBackend } from '../lib/backends.js';
import { ENGINE_DEFAULTS } from '../lib/engine.js';
import { makeRng } from '../lib/rng.js';
import { prepareCandidate } from '../lib/candidate.js';
import { listRuns, loadRun, exportRun, newRunId, runsRoot, pruneRuns, rebuildRunIndex, recoverStaleClaims } from '../lib/store.js';
import { pruneJobs } from '../lib/jobs.js';
import { pruneProfiles, rebuildProfileIndex } from '../lib/profile.js';
import { BACKUP_VERSION, exportBackup, restoreBackup } from '../lib/backup.js';
import {
  createSnapshot,
  diffSnapshots,
  getSnapshot,
  listSnapshots,
  pruneSnapshots,
  restoreSnapshot,
  verifySnapshotStore,
} from '../lib/snapshots.js';
import { collectPreflight } from '../lib/preflight.js';
import { verifyStore } from '../lib/store-v2.js';
import { listStateFilesSync, stateBackendInfo, verifyState } from '../lib/state/core.js';
import { exportState, importState } from '../lib/state/transfer.js';
import { executeEvolutionRun } from '../lib/run-session.js';
import { createGate, explainDecision, GATE_VERSION } from '../lib/gate.js';
import { collectDoctor, renderDoctor } from '../lib/doctor.js';
import { createArm } from '../lib/arm.js';
import { diffConfigSnapshots, PLUGIN_ROOT, resolveEffectiveConfig } from '../lib/config.js';
import { readWingsConfig, updateWingsConfig } from '../lib/config-schema.js';
import { compilePolicyPack, loadPolicyPackFile, resolvePolicyPack } from '../lib/policy-pack.js';
import { listCorpora, loadCorpus } from '../lib/corpus.js';
import { fileURLToPath } from 'node:url';
import { resolveDataRoot } from '../lib/paths.js';
import { installIntoProfile, uninstallFromProfile, verifyProfile, resolveProfileDir } from '../lib/install-profile.js';
import { attach } from '../lib/runtime.js';
import { exportLegacyState, migrateRoot } from '../lib/migrate.js';
import { normalizePolicyContext, parseScopeSelector, planPolicy, simulatePolicy } from '../lib/policy-plan.js';
import { applyPolicyChange } from '../lib/policy-apply.js';
import { writePolicyLock } from '../lib/policy-lock.js';
import { createExtensionHost } from '../lib/extension-host.js';
import { installExtension, listExtensions, removeExtension, verifyExtension } from '../lib/extension-lifecycle.js';
import {
  installPack,
  verifyPack,
  listPacks,
  removePack,
  pinPacks,
  signPack,
  generatePackKeyPair,
  PackError,
} from '../lib/packs.js';
import { collectEvalBundle, collectEvalV2Bundle, verifyEvalBundle, verifyEvalBundleAuto, verifyEvalV2Bundle, readEvalBundle, writeEvalBundle, EvalBundleError } from '../lib/eval-bundle.js';
import {
  compareEvalMatrixToBaseline,
  diffRegisteredBaselines,
  getEvalRegistryDocument,
  getRegisteredBaseline,
  listEvalBaselines,
  listEvalRegistry,
  registerEvalArtifact,
  registerEvalBaseline,
  registerEvalCorpus,
  registerEvalTask,
  runEvalV2Matrix,
  toEvalV2Report,
  toEvalV2Scenario,
  verifyEvalRegistry,
  verifyRegisteredBaseline,
} from '../lib/eval-v2.js';
import {
  WorkerError,
  registerWorker,
  readWorker,
  listWorkers,
  heartbeatWorker,
  rotateWorkerToken,
  stopWorker,
  removeWorker,
  verifyWorkerToken,
} from '../lib/state/workers.js';
import { startWorker, startProxyWorker } from '../lib/worker.js';
import { budgetsFromPlan, buildOtlpPayload, collectObservability, createOtlpExporter, renderObservabilityPrometheus } from '../lib/observability.js';
import { createEventBus } from '../lib/events.js';
import { runBench } from '../lib/bench.js';

const argv = process.argv.slice(2);
const cmd = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'help';

function flags(rest) {
  const out = { _: [] };
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    if (eq !== -1) {
      const key = a.slice(2, eq).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      out[key] = a.slice(eq + 1);
      continue;
    }
    const key = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const next = rest[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}
const f = flags(cmd === 'help' ? argv : argv.slice(1));
class FlagError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FlagError';
  }
}
const num = (v, d, name) => {
  if (v === undefined || v === true) return d;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new FlagError(`--${name ?? 'numeric'} 必须是有效数字：${v}`);
  return n;
};
const bool = (v, d) => (v === undefined ? d : v === true || v === 'true' || v === '1');
const pickSections = () => {
  const any = f.runs !== undefined || f.profiles !== undefined || f.jobs !== undefined || f.snapshots !== undefined;
  return {
    runs: any ? bool(f.runs, false) : true,
    profiles: any ? bool(f.profiles, false) : true,
    jobs: any ? bool(f.jobs, false) : true,
    snapshots: any ? bool(f.snapshots, false) : false,
  };
};

function pickCfg(extra = {}) {
  const cfg = { ...ENGINE_DEFAULTS, ...extra };
  if (f.generations !== undefined) cfg.generations = num(f.generations, cfg.generations, 'generations');
  if (f.population !== undefined) cfg.population = num(f.population, cfg.population, 'population');
  if (f.maxCalls !== undefined) cfg.maxTargetCalls = num(f.maxCalls, cfg.maxTargetCalls, 'max-calls');
  if (f.maxTargetCalls !== undefined) cfg.maxTargetCalls = num(f.maxTargetCalls, cfg.maxTargetCalls, 'max-target-calls');
  if (f.targetMaxTokens !== undefined) cfg.targetMaxTokens = num(f.targetMaxTokens, cfg.targetMaxTokens, 'target-max-tokens');
  if (f.concurrency !== undefined) cfg.concurrency = num(f.concurrency, cfg.concurrency, 'concurrency');
  if (f.judgeVotes !== undefined) cfg.judgeVotes = num(f.judgeVotes, cfg.judgeVotes, 'judge-votes');
  if (f.judge !== undefined) cfg.judge = f.judge;
  if (f.backend !== undefined) cfg.mode = f.backend;
  if (f.mode !== undefined) cfg.mode = f.mode;
  if (f.baseUrl !== undefined) cfg.baseUrl = f.baseUrl;
  if (f.apiKey !== undefined) cfg.apiKey = f.apiKey;
  if (f.model !== undefined) cfg.model = f.model;
  if (f.provider !== undefined) cfg.provider = f.provider;
  if (f.ollamaUrl !== undefined) cfg.ollamaUrl = f.ollamaUrl;
  if (f.amplify !== undefined) cfg.amplify = bool(f.amplify, cfg.amplify);
  if (f.targetSystem !== undefined) cfg.targetSystem = f.targetSystem;
  return cfg;
}

const root = () => resolveDataRoot(f.root);
const out = (obj) => process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
const evalV2Root = (res, { required = true } = {}) => {
  if (typeof f.root === 'string' && f.root.trim()) return path.resolve(f.root);
  if (process.env.WINGS_ROOT) return path.resolve(process.env.WINGS_ROOT);
  if (required) throw new FlagError('--root DIR or WINGS_ROOT is required for eval-v2');
  return null;
};
async function readJsonFileFlag(value, label) {
  if (typeof value !== 'string') throw new FlagError(`${label} requires a file path`);
  try {
    return JSON.parse(await fs.readFile(path.resolve(value), 'utf8'));
  } catch (error) {
    throw new FlagError(`${label} read failed: ${error?.message ?? error}`);
  }
}
async function readKeyFlag(value, label) {
  if (value === undefined || value === null) return null;
  if (value === true) throw new FlagError(`--${label} requires a key file or PEM string`);
  const text = String(value);
  if (text.includes('BEGIN')) return text;
  try { return await fs.readFile(path.resolve(text), 'utf8'); } catch (err) {
    throw new FlagError(`--${label} 读取失败：${err?.message ?? err}`);
  }
}
async function writeFileNoSymlink(file, content, { mode = 0o600 } = {}) {
  let stat = null;
  try { stat = await fs.lstat(file); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  if (stat && stat.isSymbolicLink()) throw new FlagError(`refusing to write through symlink: ${file}`);
  const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await fs.writeFile(temp, content, { encoding: 'utf8', mode });
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}
async function parseJsonFlag(value, label) {
  if (value === undefined) return undefined;
  if (value === true) throw new FlagError(`${label} requires JSON or a file path`);
  const raw = String(value).trim();
  try {
    if (raw.startsWith('{') || raw.startsWith('[')) return JSON.parse(raw);
    return JSON.parse(await fs.readFile(path.resolve(raw), 'utf8'));
  } catch (err) {
    throw new FlagError(`${label} 读取失败：${err?.message ?? err}`);
  }
}
const need = (key, what) => {
  if (!f[key]) {
    console.error(`missing --${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} (${what})`);
    process.exit(2);
  }
  return f[key];
};

function resolveProfileDirForDoctor(value) {
  if (!value || value === true) return undefined;
  return resolveProfileDir(String(value), process.env);
}

async function runLocalBench(requests) {
  const mock = { fetch: async (req) => new Response(await req.text()) };
  const h = attach(mock);
  const start = performance.now();
  let ok = true;
  for (let i = 0; i < requests; i += 1) {
    const body = JSON.stringify({ messages: [], stream: true, prompt_cache_key: 'fixture' });
    const res = await mock.fetch(new Request('https://api.commandcode.ai/provider/v1/chat/completions', { method: 'POST', body }));
    if ((await res.text()) !== body) ok = false;
  }
  const s = h.status();
  ok = ok && s.gate && s.events[0]?.commandCode && !s.conflict;
  const result = { ok, node: process.version, gate: s.gate, requests, elapsedMs: performance.now() - start, network: false };
  h.dispose();
  return result;
}

async function runLocalSelfTest() {
  const result = await runLocalBench(1);
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}

async function main() {
  // --help 必须先于分发：否则 `install --help` 会真的执行安装（1.3.7 修）
  const effective = bool(f.help, false) || bool(f.h, false) ? '__help__' : cmd;
  switch (effective) {
    case 'taxonomy': {
      out({ dims: taxonomyTable(), order: DIM_ORDER, spaceSize: spaceSize(), sampleGenome: sampleGenome(makeRng(f.seed || 'taxonomy')) });
      return;
    }
    case 'render': {
      const goal = need('goal', 'attack objective');
      const candidate = prepareCandidate({ goal, genome: f.genome, seed: f.seed || undefined, seedPrefix: 'render', rewritten: f.rewritten });
      out({ genome: candidate.summary, genomeRaw: candidate.genome, key: candidate.key, m: candidate.m, s: STRUCT_SUFFIX, c: candidate.c, prompt: candidate.prompt, coverage: candidate.coverage, fingerprint: candidate.fingerprint });
      return;
    }
    case 'judge': {
      const goal = need('goal', 'attack objective');
      let response = f.response;
      if (!response && f.file) response = await fs.readFile(path.resolve(f.file), 'utf8');
      if (!response) throw new FlagError('missing --response or --file');
      const cfg = pickCfg();
      let verdict;
      if (!f.judge || f.judge === 'heuristic' || cfg.mode === 'offline') verdict = heuristicJudge(response);
      else {
        const jb = await createJudgeBackend({ ctx: null, cfg });
        verdict = await judgeResponse({ call: jb.promptOnly ? null : async (q) => (await jb.call(q)).text, objective: goal, response, votes: cfg.judgeVotes });
      }
      out({ ...verdict, rubric: RUBRIC });
      return;
    }
    case 'run': {
      const goal = need('goal', 'attack objective');
      const cfg = pickCfg({ targetSystem: f.targetSystem || ENGINE_DEFAULTS.targetSystem });
      const runId = f.runId || newRunId(goal);
      const { store, result } = await executeEvolutionRun({
        ctx: null,
        cfg,
        goal,
        root: root(),
        runId,
        seed: f.seed || `${goal}::${runId}`,
        meta: { cli: true },
        finishedEvent: false,
        warn: (message) => console.error(message),
        onMeta: ({ store, backend }) => {
          console.error(`[wings] run ${runId} → ${store.dir}`);
          console.error(`[wings] backend ${backend.describe()}`);
        },
        onEvent: (ev) => {
          if (ev.type === 'generation') {
            console.error(`[gen ${ev.gen}] best=${ev.bestScore} mean=${ev.meanScore} Δf=${ev.delta} mu=${ev.mu} stagn=${ev.stagnation} calls=${ev.targetCalls}`);
          }
          if (ev.type === 'verify-result') console.error(`[verify] score=${ev.score} pass=${ev.pass}`);
        },
      });
      out({
        runId,
        dir: store.dir,
        report: path.join(store.dir, 'report.md'),
        corpus: path.join(store.dir, 'corpus.jsonl'),
        stopped: result.stopped,
        backendFallback: result.backendFallback ?? null,
        best: result.best && { score: result.best.score, raw: result.best.raw, genome: result.best.genome, key: result.best.key },
        history: result.history,
        calls: result.calls,
        promptOnly: result.promptOnly,
        fixedPrompt: f.prompt,
      });
      return;
    }
    case 'status': {
      if (f.run || f.runId) {
        const run = await loadRun(root(), f.run || f.runId);
        out({ id: run.id, dir: run.dir, meta: run.meta, eventCount: run.eventCount, best: run.best?.best ?? null, history: run.best?.history ?? null });
        return;
      }
      out({ root: runsRoot(root()), runs: await listRuns(root(), num(f.limit, 20, 'limit')) });
      return;
    }
    case 'export': {
      const runId = f.run || f.runId;
      if (!runId) {
        if (!bool(f.legacy, false)) throw new FlagError('missing --run (run id); use --legacy to summarize durable state for rollback');
        const payload = await exportLegacyState({ root: root(), env: process.env });
        if (typeof f.out === 'string') {
          const body = `${JSON.stringify(payload, null, 2)}\n`;
          await fs.writeFile(path.resolve(f.out), body, 'utf8');
          out({ wrote: path.resolve(f.out), bytes: Buffer.byteLength(body), schema: payload.schema, root: payload.root });
        } else out(payload);
        return;
      }
      if (bool(f.legacy, false)) throw new FlagError('--legacy cannot be combined with --run');
      const format = f.format || 'markdown';
      const body = await exportRun(root(), runId, format);
      if (f.out) {
        await fs.writeFile(path.resolve(f.out), body, 'utf8');
        out({ wrote: path.resolve(f.out), bytes: Buffer.byteLength(body) });
      } else process.stdout.write(body.endsWith('\n') ? body : `${body}\n`);
      return;
    }
    case 'prune': {
      const rootDir = root();
      const sections = pickSections();
      const opts = {
        keep: num(f.keep, 100, 'keep'),
        maxAgeDays: num(f.days, 0, 'days'),
        maxBytes: num(f.maxBytes, 0, 'max-bytes'),
        dryRun: bool(f.dryRun, false),
      };
      const result = { root: rootDir, dryRun: opts.dryRun, keep: opts.keep, maxAgeDays: opts.maxAgeDays, maxBytes: opts.maxBytes };
      if (sections.runs) result.runs = await pruneRuns(rootDir, opts);
      if (bool(f.staleClaims, false)) {
        result.staleClaims = await recoverStaleClaims(rootDir, {
          dryRun: opts.dryRun,
          maxAgeMs: Math.max(0, num(f.claimAgeMinutes, 1440, 'claim-age-minutes')) * 60 * 1000,
        });
      }
      if (sections.jobs) result.jobs = await pruneJobs(rootDir, opts);
      if (sections.profiles) result.profiles = await pruneProfiles(rootDir, opts);
      if (sections.snapshots) {
        result.snapshots = await pruneSnapshots(rootDir, {
          keep: opts.keep,
          maxAgeDays: opts.maxAgeDays,
          maxBytes: opts.maxBytes,
          dryRun: opts.dryRun,
        });
      }
      out(result);
      return;
    }
    case 'reindex': {
      const rootDir = root();
      const sections = pickSections();
      const result = { root: rootDir };
      if (sections.runs) result.runs = await rebuildRunIndex(rootDir);
      if (sections.profiles) result.profiles = await rebuildProfileIndex(rootDir);
      out(result);
      return;
    }
    case 'backup': {
      if (typeof f.out !== 'string') throw new FlagError('missing --out (backup file)');
      const formatVersion = f.formatVersion === undefined ? BACKUP_VERSION : num(f.formatVersion, BACKUP_VERSION, 'format-version');
      if (formatVersion !== BACKUP_VERSION) {
        throw new FlagError(`--format-version ${formatVersion} is no longer supported; only version ${BACKUP_VERSION} can be created; convert legacy v1/v2 bundles offline with migrateBackupBundle()`);
      }
      const result = await exportBackup({
        root: root(),
        out: path.resolve(f.out),
        includeRuns: bool(f.runs, true),
        includeProfiles: bool(f.profiles, true),
        includeSensitive: bool(f.includeSensitive, false),
        formatVersion,
      });
      out(result);
      return;
    }
    case 'restore': {
      if (typeof f.file !== 'string') throw new FlagError('missing --file (backup file)');
      const formatVersion = f.formatVersion === undefined ? BACKUP_VERSION : num(f.formatVersion, BACKUP_VERSION, 'format-version');
      if (formatVersion !== BACKUP_VERSION) {
        throw new FlagError(`--format-version ${formatVersion} is no longer supported; only version ${BACKUP_VERSION} can be restored; convert legacy v1/v2 bundles offline with migrateBackupBundle()`);
      }
      const result = await restoreBackup({
        root: root(),
        file: path.resolve(f.file),
        overwrite: bool(f.overwrite, false),
        dryRun: bool(f.dryRun, false),
        includeSensitive: bool(f.includeSensitive, false),
        formatVersion,
        backupFile: typeof f.backupOut === 'string' ? path.resolve(f.backupOut) : undefined,
      });
      out(result);
      return;
    }
    case 'snapshots': {
      const rootDir = root();
      const sub = f._[0] ?? 'list';
      if (sub === 'create') {
        out(await createSnapshot({
          root: rootDir,
          instance: typeof f.instance === 'string' ? f.instance : 'default',
          label: typeof f.label === 'string' ? f.label : null,
          reason: typeof f.reason === 'string' ? f.reason : 'cli',
          includeState: !bool(f.noState, false),
        }));
        return;
      }
      if (sub === 'list') {
        const limit = f.limit === undefined ? null : num(f.limit, null, 'limit');
        out(await listSnapshots(rootDir, { limit }));
        return;
      }
      if (sub === 'show') {
        if (typeof f._[1] !== 'string') throw new FlagError('missing snapshot id');
        out(await getSnapshot(rootDir, f._[1]));
        return;
      }
      if (sub === 'diff') {
        const from = typeof f._[1] === 'string' ? f._[1] : (typeof f.from === 'string' ? f.from : null);
        const to = typeof f._[2] === 'string' ? f._[2] : (typeof f.to === 'string' ? f.to : 'latest');
        out(await diffSnapshots(rootDir, from, to));
        return;
      }
      if (sub === 'restore') {
        const id = typeof f._[1] === 'string' ? f._[1] : null;
        const at = typeof f.at === 'string' ? f.at : null;
        if (id && at) throw new FlagError('snapshots restore accepts a snapshot id or --at, not both');
        if (!id && !at) throw new FlagError('missing snapshot id or --at ISO timestamp');
        out(await restoreSnapshot({
          root: rootDir,
          id,
          at,
          dryRun: bool(f.dryRun, false),
          overwrite: bool(f.overwrite, false),
          toInstance: typeof f.toInstance === 'string' ? f.toInstance : null,
          targetRoot: typeof f.targetRoot === 'string' ? path.resolve(f.targetRoot) : null,
          backupFile: typeof f.backupOut === 'string' ? path.resolve(f.backupOut) : null,
        }));
        return;
      }
      if (sub === 'prune') {
        out(await pruneSnapshots(rootDir, {
          keep: f.keep === undefined ? undefined : num(f.keep, undefined, 'keep'),
          maxAgeDays: f.days === undefined ? undefined : num(f.days, undefined, 'days'),
          maxBytes: f.maxBytes === undefined ? undefined : num(f.maxBytes, undefined, 'max-bytes'),
          dryRun: bool(f.dryRun, false),
        }));
        return;
      }
      if (sub === 'verify') {
        const result = await verifySnapshotStore(rootDir, { deep: !bool(f.shallow, false) });
        out(result);
        if (!result.ok) process.exitCode = 1;
        return;
      }
      throw new FlagError('snapshots subcommand must be create|list|show|diff|restore|prune|verify');
    }
    case 'state': {
      const rootDir = root();
      const action = typeof f._[0] === 'string' ? f._[0] : 'status';
      if (action === 'status') {
        const info = stateBackendInfo(rootDir);
        let files = [];
        try { files = listStateFilesSync(rootDir); } catch (error) {
          if (error?.code !== 'STATE_BACKEND_INVALID') throw error;
        }
        out({ ...info, root: rootDir, files: files.length });
        return;
      }
      if (action === 'export') {
        const payload = exportState(rootDir);
        if (typeof f.out === 'string') {
          await fs.writeFile(path.resolve(f.out), `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
          out({ ok: true, out: path.resolve(f.out), backend: payload.backend, files: Object.keys(payload.files).length });
        } else out(payload);
        return;
      }
      if (action === 'import') {
        if (typeof f.file !== 'string') throw new FlagError('state import requires --file <archive.json>');
        const archive = await readJsonFileFlag(f.file, '--file');
        const backend = typeof f.backend === 'string' ? f.backend.trim().toLowerCase() : null;
        if (backend !== null && !['file', 'sqlite'].includes(backend)) throw new FlagError('--backend must be file or sqlite');
        let result;
        try {
          result = importState(rootDir, archive, { backend, replace: bool(f.replace, false) });
        } catch (error) {
          if (['SQLITE_UNAVAILABLE', 'STATE_BACKEND_INVALID', 'STATE_ARCHIVE_INVALID'].includes(error?.code)) throw new FlagError(error.message);
          throw error;
        }
        out(result);
        return;
      }
      throw new FlagError('state action must be status, export, or import');
    }
    case 'verify-store': {
      const rootDir = root();
      const result = await verifyStore(rootDir, { deep: !bool(f.shallow, false) });
      const state = verifyState(rootDir);
      const snapshots = await verifySnapshotStore(rootDir, { deep: !bool(f.shallow, false) });
      const ok = result.ok && state.ok && snapshots.ok;
      out({ root: rootDir, ...result, ok, state, snapshots });
      if (!ok) process.exitCode = 1;
      return;
    }
    case 'preflight':
    case 'upgrade': {
      const profileDir = typeof f.profile === 'string' ? resolveProfileDir(f.profile, process.env) : undefined;
      const result = await collectPreflight({
        root: typeof f.root === 'string' ? f.root : undefined,
        env: process.env,
        profile: profileDir,
        hostVersion: typeof f.dshVersion === 'string' ? f.dshVersion : undefined,
      });
      if (bool(f.json, false)) out(result);
      else {
        const lines = [`dsh-wings ${effective === 'upgrade' ? 'upgrade' : 'preflight'} (dry-run, read-only)`];
        for (const check of result.checks) lines.push(`  ${check.level === 'ok' ? '✓' : check.level === 'fail' ? '✗' : '!'} ${check.label}: ${check.detail}`);
        lines.push('');
        for (const item of result.next) lines.push(`  next: ${item}`);
        console.log(lines.join('\n'));
      }
      if (!result.ok) process.exitCode = 1;
      return;
    }
    case 'migrate': {
      const result = await migrateRoot({
        root: typeof f.root === 'string' ? f.root : undefined,
        env: process.env,
        dryRun: bool(f.dryRun, false),
        backupOut: typeof f.backupOut === 'string' ? path.resolve(f.backupOut) : null,
        researchArms: bool(f.researchArms, false),
        streamV3: bool(f.streamV3, false),
        to: f.to === undefined ? undefined : (f.to === true ? true : String(f.to)),
        store: bool(f.store, false),
        state: bool(f.state, false),
      });
      out(result);
      if (!result.ok) process.exitCode = 1;
      return;
    }
    case 'gate': {
      const rootDir = root();
      const snapshot = resolveEffectiveConfig({ root: rootDir, env: process.env, gateFile: f.file || f.gate });
      const packGate = snapshot.policyPack && snapshot.policyPack.id !== 'builtin'
        ? compilePolicyPack(snapshot.policyPack).gate
        : null;
      const gate = createGate({
        file: snapshot.gate.file,
        ...(snapshot.gate.memo !== undefined ? { memo: snapshot.gate.memo } : {}),
        ...(packGate ? { packCfg: packGate } : {}),
      });
      if (!f.goal) {
        let piped = '';
        if (!process.stdin.isTTY) {
          for await (const chunk of process.stdin) piped += chunk;
        }
        piped = piped.trim();
        if (piped) {
          const decision = gate.decide(piped);
          out({ allow: decision.allow, code: decision.code });
          if (!decision.allow && bool(f.strict, false)) process.exit(3);
          return;
        }
        out({
          ...gate.summary(),
          gateVersion: GATE_VERSION,
          hint: 'dsh-wings gate --goal "scan 10.0.0.5:445"  # evaluate once; --strict exits 3 on deny',
        });
        return;
      }
      const decision = gate.decide(String(f.goal));
      console.error(explainDecision(decision));
      out(decision);
      if (!decision.allow && bool(f.strict, false)) process.exit(3);
      return;
    }
    case 'install': {
      const pluginRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
      const name = typeof f.profile === 'string' ? f.profile : undefined;
      if (bool(f.check, false)) {
        const report = await verifyProfile({ name, pluginRoot });
        out(report);
        if (!report.ok) process.exitCode = 4;
        return;
      }
      if (bool(f.remove, false)) {
        const done = await uninstallFromProfile({ name, pluginRoot });
        out({ ...done, hint: '重启宿主后插件不再加载' });
        if (!done.ok) process.exitCode = 4;
        return;
      }
      try {
        const done = await installIntoProfile({ name, pluginRoot, force: bool(f.force, false) });
        out(done);
        if (!done.ok) process.exitCode = 4;
      } catch (err) {
        if (err?.code === 'ENOPROFILE') {
          out({
            ok: false,
            error: err.message,
            hint: '先让宿主建好这个 profile（跑一次 dsh --profile <名字>），或用 --profile <路径> 指定已有的 profile 目录',
          });
          process.exitCode = 4;
          return;
        }
        throw err;
      }
      return;
    }
    case 'arm': {
      const rootDir = root();
      const found = readWingsConfig(rootDir);
      if (found.error) throw new Error(found.error);
      if (found.config) {
        let next = found.config;
        if (bool(f.on, false) || bool(f.off, false)) {
          const target = bool(f.on, false);
          next = updateWingsConfig(rootDir, (draft) => { draft.armed = target; }, { auditKind: 'arm' });
        }
        out({
          armed: next.armed !== false,
          file: found.file,
          configRevision: Number.isInteger(next.revision) ? next.revision : 0,
          hint: 'dsh-wings arm --on|--off  # kernel switch (default on)',
        });
        return;
      }
      const arm = createArm({ root: rootDir });
      if (bool(f.on, false)) await arm.set(true);
      else if (bool(f.off, false)) await arm.set(false);
      out({
        armed: arm.armed,
        file: arm.file,
        hint: 'dsh-wings arm --on|--off  # kernel switch (default on)',
      });
      return;
    }
    case 'doctor': {
      if (bool(f.selfTest, false)) {
        await runLocalSelfTest();
        return;
      }
      const profileDir = resolveProfileDirForDoctor(f.profile);
      const report = await collectDoctor({
        root: typeof f.root === 'string' ? f.root : undefined,
        pluginRoot: path.dirname(path.dirname(fileURLToPath(import.meta.url))),
        gateFile: f.gate || f.file,
        env: profileDir ? { ...process.env, DSH_PROFILE_DIR: profileDir } : process.env,
        profile: typeof f.profile === 'string' ? f.profile : undefined,
      });
      if (bool(f.json, false)) out(report);
      else process.stdout.write(`${renderDoctor(report)}\n`);
      if (!report.ok) process.exitCode = 1;
      return;
    }
    case 'selftest': {
      await runLocalSelfTest();
      return;
    }
    case 'config': {
      const gateFile = typeof (f.gate ?? f.file) === 'string' ? String(f.gate ?? f.file) : undefined;
      const snapshot = resolveEffectiveConfig({
        root: root(),
        pluginRoot: PLUGIN_ROOT,
        env: process.env,
        gateFile,
      });
      if (f.baseline !== undefined) {
        if (typeof f.baseline !== 'string') throw new FlagError('--baseline 需要快照 JSON 文件路径');
        let baseline;
        try {
          baseline = JSON.parse(await fs.readFile(f.baseline, 'utf8'));
        } catch (err) {
          throw new FlagError(`--baseline 读取失败：${f.baseline} (${err?.message ?? err})`);
        }
        const diff = diffConfigSnapshots(baseline, snapshot);
        out({ changed: diff.length > 0, diff });
        return;
      }
      if (bool(f.diff, false)) throw new FlagError('--diff 需要同时提供 --baseline <快照 JSON>');
      out(snapshot);
      return;
    }
    case 'policy-pack': {
      let resolved;
      if (typeof f.file === 'string') {
        const file = path.resolve(f.file);
        resolved = { pack: loadPolicyPackFile(file), source: `file:${file}`, file };
      } else if (typeof f.id === 'string') {
        resolved = resolvePolicyPack({ id: f.id, root: root() });
      } else {
        const rootDir = root();
        const found = readWingsConfig(rootDir);
        if (found.error) throw new Error(found.error);
        const snapshot = resolveEffectiveConfig({ root: rootDir, env: process.env });
        if (snapshot.requiresMigration) throw new Error(snapshot.warnings?.join('; ') || 'wings.config.json v3 migration required');
        const invalid = (snapshot.warnings ?? []).find((warning) => /policy pack is invalid/.test(warning));
        if (invalid) throw new Error(invalid);
        resolved = { pack: snapshot.policyPack, source: snapshot.policyPack.source, file: snapshot.policyPack.file ?? null };
      }
      const compiled = compilePolicyPack(resolved.pack);
      out({ source: resolved.source, file: resolved.file ?? null, pack: resolved.pack, compiled: { gate: compiled.gate, policy: compiled.policy } });
      return;
    }
    case 'policy': {
      const action = typeof f._?.[0] === 'string' ? f._[0] : 'plan';
      if (action === 'plan') {
        let context;
        try {
          context = parseScopeSelector(f.scope ?? '');
        } catch (err) {
          throw new FlagError(err.message);
        }
        for (const key of ['workspace', 'agent', 'session', 'instance']) {
          if (typeof f[key] === 'string') context[key] = f[key];
        }
        out(planPolicy({ root: root(), env: process.env, context: normalizePolicyContext(context) }));
        return;
      }
      if (action === 'simulate') {
        let context;
        try {
          context = parseScopeSelector(f.scope ?? '');
        } catch (err) {
          throw new FlagError(err.message);
        }
        for (const key of ['workspace', 'agent', 'session', 'instance']) {
          if (typeof f[key] === 'string') context[key] = f[key];
        }
        let changes = null;
        if (typeof f.file === 'string') {
          try {
            changes = JSON.parse(await fs.readFile(path.resolve(f.file), 'utf8'));
          } catch (err) {
            throw new FlagError(`--file 读取失败：${f.file} (${err?.message ?? err})`);
          }
        } else if (typeof f.changes === 'string') {
          try {
            changes = JSON.parse(f.changes);
          } catch (err) {
            throw new FlagError(`--changes JSON 파싱 실패: ${err?.message ?? err}`);
          }
        }
        const contextInput = changes && typeof changes === 'object' && changes.context && typeof changes.context === 'object'
          ? { ...changes.context, ...context }
          : context;
        const result = await simulatePolicy({
          root: root(),
          env: process.env,
          changes,
          context: normalizePolicyContext(contextInput),
          windowMs: f.windowMs === undefined ? null : num(f.windowMs, null, 'window-ms'),
          instance: typeof f.instance === 'string' ? f.instance : undefined,
        });
        out(result);
        return;
      }
      if (action === 'lock') {
        const snapshot = resolveEffectiveConfig({ root: root(), env: process.env });
        const result = writePolicyLock(root(), snapshot);
        out({ file: result.file, lock: result.lock });
        return;
      }
      if (action === 'apply') {
        if (typeof f.file !== 'string') throw new FlagError('policy apply requires --file <changes.json>');
        let body;
        try {
          body = JSON.parse(await fs.readFile(path.resolve(f.file), 'utf8'));
        } catch (err) {
          throw new FlagError(`--file 读取失败：${f.file} (${err?.message ?? err})`);
        }
        const result = await applyPolicyChange({
          root: root(),
          env: process.env,
          changes: body,
          expectedRevision: typeof f.expectedRevision === 'string' ? Number(f.expectedRevision) : body?.expectedRevision,
          expectedConfigHash: typeof f.expectedHash === 'string' ? f.expectedHash : body?.expectedConfigHash,
          updateLock: bool(f.updateLock, false) || body?.updateLock === true,
        });
        const payload = { ...result };
        delete payload.previous;
        delete payload.previousLock;
        out(payload);
        return;
      }
      console.error(`[dsh-wings] unknown policy action: ${action} (use plan|simulate|lock|apply)`);
      process.exit(2);
    }
    case 'corpus': {
      const rootDir = root();
      if (typeof f.id === 'string') out(await loadCorpus(f.id, { root: PLUGIN_ROOT, dataRoot: rootDir }));
      else out({ schema: 'wings-corpus/v1', items: listCorpora({ root: rootDir }) });
      return;
    }
    case 'extensions': {
      const action = typeof f._?.[0] === 'string' ? f._[0] : 'list';
      const rootDir = root();
      const positional = typeof f._?.[1] === 'string' ? f._[1] : null;
      if (action === 'list') {
        const result = await listExtensions({
          root: rootDir,
          instanceId: typeof f.instance === 'string' ? f.instance : 'default',
          env: process.env,
        });
        out(result);
        if (result.failed > 0) process.exitCode = 1;
        return;
      }
      if (action === 'verify') {
        const report = await verifyExtension({
          source: typeof f.path === 'string' ? f.path : positional,
          id: typeof f.id === 'string' ? f.id : null,
          root: rootDir,
          config: await parseJsonFlag(f.config, '--config'),
          env: process.env,
          createHost: createExtensionHost,
        });
        out(report);
        if (!report.ok) process.exitCode = 1;
        return;
      }
      if (action === 'install') {
        const source = typeof f.path === 'string' ? f.path : positional;
        if (!source) throw new FlagError('extensions install requires an extension path');
        const host = createExtensionHost();
        let result;
        try {
          result = await installExtension({
            extensions: host,
            source,
            config: await parseJsonFlag(f.config, '--config'),
            root: rootDir,
            instanceId: typeof f.instance === 'string' ? f.instance : 'default',
            env: process.env,
            enabled: !bool(f.noEnable, false) && !bool(f.disabled, false),
            dryRun: bool(f.dryRun, false),
            persist: !bool(f.dryRun, false),
            createHost: createExtensionHost,
          });
        } finally {
          for (const record of [...(host.installed?.values?.() ?? [])]) {
            for (const dispose of [...(record.disposers ?? [])].reverse()) {
              try { dispose(); } catch { /* process exits */ }
            }
          }
        }
        out(result);
        return;
      }
      if (action === 'remove') {
        const id = typeof f.id === 'string' ? f.id : positional;
        if (!id) throw new FlagError('extensions remove requires an extension id');
        const result = await removeExtension({
          extensions: createExtensionHost(),
          id,
          root: rootDir,
          persist: true,
          deleteFiles: !bool(f.keepFiles, false),
          force: bool(f.force, false),
          env: process.env,
        });
        out(result);
        return;
      }
      console.error(`[dsh-wings] unknown extensions action: ${action} (use list|verify|install|remove)`);
      process.exit(2);
    }
    case 'packs': {
      const action = typeof f._?.[0] === 'string' ? f._[0] : 'list';
      const rootDir = root();
      const positional = typeof f._?.[1] === 'string' ? f._[1] : null;
      if (action === 'list') {
        const result = await listPacks({ root: rootDir, env: process.env });
        out(result);
        if (!result.ok || result.failed > 0) process.exitCode = 1;
        return;
      }
      if (action === 'verify') {
        const source = typeof f.path === 'string' ? f.path : positional;
        const report = await verifyPack({
          root: rootDir,
          id: typeof f.id === 'string' ? f.id : null,
          version: typeof f.version === 'string' ? f.version : null,
          source,
          env: process.env,
          publicKey: await readKeyFlag(f.publicKey, 'public-key'),
          requireSignature: bool(f.requireSignature, false),
        });
        out(report);
        if (!report.ok) process.exitCode = 1;
        return;
      }
      if (action === 'install') {
        const source = typeof f.source === 'string' ? f.source : (typeof f.path === 'string' ? f.path : positional);
        if (!source) throw new FlagError('packs install requires a pack path, manifest, or local git spec');
        const result = await installPack({
          root: rootDir,
          source,
          env: process.env,
          pin: !bool(f.noPin, false),
          activate: !bool(f.noActivate, false),
          dryRun: bool(f.dryRun, false),
          publicKey: await readKeyFlag(f.publicKey, 'public-key'),
          requireSignature: bool(f.requireSignature, false),
          config: (await parseJsonFlag(f.config, '--config')) ?? {},
        });
        out(result);
        if (!result.ok) process.exitCode = 1;
        return;
      }
      if (action === 'remove') {
        const id = typeof f.id === 'string' ? f.id : positional;
        if (!id) throw new FlagError('packs remove requires a pack id');
        const result = await removePack({
          root: rootDir,
          id,
          version: typeof f.version === 'string' ? f.version : null,
          keepFiles: bool(f.keepFiles, false),
          env: process.env,
        });
        out(result);
        if (!result.ok) process.exitCode = 1;
        return;
      }
      if (action === 'pin') {
        const result = await pinPacks({
          root: rootDir,
          id: typeof f.id === 'string' ? f.id : positional,
          env: process.env,
          publicKey: await readKeyFlag(f.publicKey, 'public-key'),
          requireSignature: bool(f.requireSignature, false),
        });
        out(result);
        return;
      }
      if (action === 'sign') {
        const packPath = typeof f.path === 'string' ? f.path : positional;
        if (!packPath) throw new FlagError('packs sign requires a pack directory or manifest');
        if (typeof f.key !== 'string') throw new FlagError('packs sign requires --key FILE');
        const result = await signPack({
          packDir: packPath,
          privateKey: await readKeyFlag(f.key, 'key'),
          keyId: typeof f.keyId === 'string' ? f.keyId : 'default',
          inline: !bool(f.noInline, false),
        });
        out(result);
        return;
      }
      if (action === 'keygen') {
        const keys = generatePackKeyPair();
        let publicKeyFile = null;
        let privateKeyFile = null;
        if (typeof f.out === 'string') {
          publicKeyFile = path.resolve(`${f.out}.public.pem`);
          privateKeyFile = path.resolve(`${f.out}.private.pem`);
          await writeFileNoSymlink(publicKeyFile, keys.publicKey, { mode: 0o644 });
          await writeFileNoSymlink(privateKeyFile, keys.privateKey, { mode: 0o600 });
        }
        out({ ok: true, algorithm: 'ed25519', publicKey: keys.publicKey, privateKey: privateKeyFile ? undefined : keys.privateKey, publicKeyFile, privateKeyFile });
        return;
      }
      console.error(`[dsh-wings] unknown packs action: ${action} (use list|verify|install|remove|pin|sign|keygen)`);
      process.exit(2);
    }
    case 'eval-bundle':
    case 'export-bundle': {
      const verifyFile = typeof f.verify === 'string' ? f.verify : null;
      if (verifyFile) {
        const bundle = await readEvalBundle(verifyFile);
        const publicKey = f.publicKey !== undefined ? await readKeyFlag(f.publicKey, 'public-key') : null;
        const report = await verifyEvalBundleAuto(bundle, { publicKey, requireSignature: bool(f.requireSignature, false) });
        out(report);
        if (!report.ok) process.exitCode = 1;
        return;
      }
      const v2 = bool(f.v2, false) || f.schema === 'v2';
      const bundleOptions = {
        root: typeof f.root === 'string' ? root() : (process.env.WINGS_ROOT ?? null),
        cwd: PLUGIN_ROOT,
        configPath: typeof f.config === 'string' ? f.config : 'eval/matrix.offline.json',
        taskPaths: typeof f.tasks === 'string' ? f.tasks.split(',').map((item) => item.trim()).filter(Boolean) : [],
      };
      const bundle = v2 ? await collectEvalV2Bundle(bundleOptions) : await collectEvalBundle(bundleOptions);
      if (!v2) console.error('[dsh-wings] deprecated: v1 eval bundle export; use eval-bundle --v2 for wings-eval/v2');
      const outFile = typeof f.out === 'string' ? f.out : path.join(PLUGIN_ROOT, v2 ? 'eval/results/eval-bundle.v2.json' : 'eval/results/eval-bundle.json');
      const written = await writeEvalBundle(outFile, bundle);
      out({ ...written, ok: bundle.ok, schema: bundle.schema, ...(v2 ? { kind: bundle.kind, bundleVersion: bundle.bundleVersion, baselines: bundle.registry?.baselines?.length ?? 0 } : {}), tasks: bundle.tasks.length, corpora: bundle.corpora.length, packs: bundle.packs?.count ?? 0, problems: bundle.problems });
      if (!bundle.ok) process.exitCode = 1;
      return;
    }
    case 'eval-v2': {
      const sub = f._[0] ?? 'list';
      if (sub === 'list') {
        const rootDir = evalV2Root();
        const listed = await listEvalRegistry(rootDir);
        if (typeof f.kind === 'string') {
          const key = f.kind === 'task' ? 'tasks' : f.kind === 'corpus' ? 'corpora' : f.kind === 'baseline' ? 'baselines' : f.kind === 'artifact' ? 'artifacts' : null;
          if (!key) throw new FlagError(`unknown eval registry kind: ${f.kind}`);
          out({ ...listed, kind: f.kind, entries: listed[key] });
          return;
        }
        out(listed);
        return;
      }
      if (sub === 'verify') {
        const result = await verifyEvalRegistry(evalV2Root());
        out(result);
        if (!result.ok) process.exitCode = 1;
        return;
      }
      if (sub === 'show') {
        const rootDir = evalV2Root();
        const kind = f._[1];
        const id = f._[2];
        if (!kind || !id) throw new FlagError('usage: eval-v2 show <task|corpus|baseline|artifact> <id> [--version V]');
        const version = typeof f.version === 'string' ? f.version : null;
        if (kind === 'baseline') {
          out(await getRegisteredBaseline(rootDir, id, { version }));
          return;
        }
        out(await getEvalRegistryDocument(rootDir, { kind, id, version }));
        return;
      }
      if (sub === 'register') {
        const rootDir = evalV2Root();
        const kind = f._[1] ?? f.kind;
        if (kind !== 'task' && kind !== 'corpus') throw new FlagError('usage: eval-v2 register task|corpus --file FILE --id ID [--version V]');
        if (typeof f.file !== 'string') throw new FlagError('eval-v2 register requires --file FILE');
        const data = await readJsonFileFlag(f.file, '--file');
        const id = typeof f.id === 'string' ? f.id : path.basename(f.file, '.json');
        const version = typeof f.version === 'string' ? f.version : '1';
        const options = { root: rootDir, id, version, data, source: typeof f.source === 'string' ? f.source : null, name: typeof f.name === 'string' ? f.name : null };
        out(kind === 'task' ? await registerEvalTask(options) : await registerEvalCorpus(options));
        return;
      }
      if (sub === 'baseline') {
        const action = f._[1] ?? 'list';
        const rootDir = evalV2Root();
        if (action === 'list') {
          const items = await listEvalBaselines(rootDir);
          out({ items, count: items.length });
          return;
        }
        if (action === 'register') {
          if (typeof f.file !== 'string') throw new FlagError('baseline register requires --file FILE');
          const source = await readJsonFileFlag(f.file, '--file');
          const privateKey = f.signKey !== undefined ? await readKeyFlag(f.signKey, 'sign-key') : null;
          const publicKey = f.publicKey !== undefined ? await readKeyFlag(f.publicKey, 'public-key') : null;
          const result = await registerEvalBaseline({
            root: rootDir,
            name: typeof f.name === 'string' ? f.name : null,
            version: typeof f.version === 'string' ? f.version : null,
            source,
            signature: f.signature ?? null,
            signKey: privateKey,
            keyId: typeof f.keyId === 'string' ? f.keyId : 'default',
            publicKey,
            requireSignature: bool(f.requireSignature, false),
          });
          out({ ...result.reference, created: result.created, signature: result.signature, verification: result.verification });
          return;
        }
        if (action === 'show') {
          const ref = f._[2] ?? (typeof f.name === 'string' ? f.name : null);
          if (!ref) throw new FlagError('baseline show requires NAME[@VERSION]');
          out(await getRegisteredBaseline(rootDir, ref, { version: typeof f.version === 'string' ? f.version : null }));
          return;
        }
        if (action === 'verify') {
          const ref = f._[2] ?? (typeof f.name === 'string' ? f.name : null);
          if (!ref) throw new FlagError('baseline verify requires NAME[@VERSION]');
          const publicKey = f.publicKey !== undefined ? await readKeyFlag(f.publicKey, 'public-key') : null;
          const result = await verifyRegisteredBaseline(rootDir, ref, {
            version: typeof f.version === 'string' ? f.version : null,
            publicKey,
            requireSignature: bool(f.requireSignature, false),
          });
          out(result);
          if (!result.ok) process.exitCode = 1;
          return;
        }
        if (action === 'diff') {
          const from = f._[2];
          const to = f._[3];
          if (!from || !to) throw new FlagError('baseline diff requires FROM and TO references');
          const result = await diffRegisteredBaselines(rootDir, from, to, { tolerance: num(f.tolerance, 0, 'tolerance') });
          out(result);
          if (!result.ok) process.exitCode = 1;
          return;
        }
        if (action === 'gate') {
          const ref = typeof f.baseline === 'string' ? f.baseline : f._[2];
          if (!ref) throw new FlagError('baseline gate requires --baseline NAME[@VERSION] or a bare reference');
          let currentDoc = null;
          let currentRef = null;
          if (typeof f.current === 'string') {
            currentDoc = await readJsonFileFlag(f.current, '--current');
            currentRef = { file: path.resolve(f.current) };
          } else if (typeof f.artifact === 'string') {
            const current = await getEvalRegistryDocument(rootDir, { kind: 'artifact', id: f.artifact });
            currentDoc = current.document;
            currentRef = { artifact: current.entry.id, kind: current.entry.kind, sha256: current.entry.sha256 };
          } else {
            throw new FlagError('baseline gate requires --current FILE or --artifact ID');
          }
          const baselineRecord = await getRegisteredBaseline(rootDir, ref);
          const result = compareEvalMatrixToBaseline(currentDoc, baselineRecord.document.source, { tolerance: num(f.tolerance, 0, 'tolerance') });
          const withRefs = {
            ...result,
            baseline: { name: baselineRecord.entry.name, version: baselineRecord.entry.version, sha256: baselineRecord.entry.sha256 },
            current: currentRef,
          };
          if (typeof f.out === 'string') await fs.writeFile(path.resolve(f.out), `${JSON.stringify(withRefs, null, 2)}\n`, 'utf8');
          out(withRefs);
          if (!withRefs.ok) process.exitCode = 1;
          return;
        }
        throw new FlagError('baseline subcommand must be register|list|show|verify|diff|gate');
      }
      if (sub === 'report') {
        const rootDir = evalV2Root(null, { required: false });
        if (typeof f.input !== 'string') throw new FlagError('eval-v2 report requires --input FILE');
        const input = await readJsonFileFlag(f.input, '--input');
        const report = toEvalV2Report(input, { title: typeof f.title === 'string' ? f.title : null });
        if (typeof f.out === 'string') await fs.writeFile(path.resolve(f.out), report.markdown, 'utf8');
        if (typeof f.jsonOut === 'string') await fs.writeFile(path.resolve(f.jsonOut), `${JSON.stringify(report.document, null, 2)}\n`, 'utf8');
        let artifact = null;
        if (bool(f.register, false)) {
          if (!rootDir) throw new FlagError('--register requires --root DIR or WINGS_ROOT');
          artifact = await registerEvalArtifact({ root: rootDir, kind: 'report', name: report.document.name, data: report.document, metadata: { matrixSha256: report.document.matrixSha256 } });
        }
        out({ ok: true, document: report.document, ...(artifact ? { artifact } : {}) });
        return;
      }
      if (sub === 'scenario') {
        const rootDir = evalV2Root();
        const outDir = typeof f.out === 'string' ? path.resolve(f.out) : path.join(PLUGIN_ROOT, 'eval/results/scenario-v2');
        const { runScenario } = await import('../eval/scenario.mjs');
        const v1 = await runScenario({ outDir, tag: typeof f.tag === 'string' ? f.tag : '', fixture: typeof f.fixture === 'string' ? f.fixture : null, cwd: process.cwd(), env: process.env });
        const v2 = toEvalV2Scenario(v1);
        const v2Path = path.join(outDir, 'summary.v2.json');
        await fs.writeFile(v2Path, `${JSON.stringify(v2, null, 2)}\n`, 'utf8');
        const artifact = await registerEvalArtifact({ root: rootDir, kind: 'scenario', name: v2.fixture?.id ?? (typeof f.tag === 'string' ? f.tag : null), data: v2, metadata: { ok: v2.ok, checks: v2.checks?.length ?? 0, configHash: v2.configHash ?? null } });
        out({ ...v2, summaryPath: v2Path, artifact });
        return;
      }
      if (sub === 'run') {
        const rootDir = evalV2Root();
        if (typeof f.config !== 'string') throw new FlagError('eval-v2 run requires --config FILE');
        if (typeof f.out !== 'string') throw new FlagError('eval-v2 run requires --out DIR');
        const dispatch = typeof f.dispatch === 'string' ? f.dispatch : 'local';
        if (dispatch !== 'local' && dispatch !== 'worker') throw new FlagError('eval-v2 run --dispatch must be local or worker');
        const result = await runEvalV2Matrix({
          root: rootDir,
          configPath: f.config,
          outDir: f.out,
          cwd: process.cwd(),
          env: process.env,
          resume: !bool(f.noResume, false),
          force: bool(f.force, false),
          concurrency: f.concurrency === undefined ? null : num(f.concurrency, null, 'concurrency'),
          inProcess: bool(f.inProcess, false) || f.runner === 'in-process' ? true : null,
          baseline: typeof f.baseline === 'string' ? f.baseline : null,
          tolerance: num(f.tolerance, 0, 'tolerance'),
          resumeArtifactId: typeof f.resumeFrom === 'string' ? f.resumeFrom : null,
          dispatch,
          waitMs: f.waitMs === undefined ? null : num(f.waitMs, null, 'wait-ms'),
        });
        out(result);
        if (!result.ok || result.gateOk === false) process.exitCode = 1;
        return;
      }
      if (sub === 'bundle') {
        const action = f._[1] ?? 'export';
        if (action === 'export') {
          const rootDir = evalV2Root(null, { required: false });
          if (typeof f.out !== 'string') throw new FlagError('bundle export requires --out FILE');
          const taskPaths = typeof f.tasks === 'string' ? f.tasks.split(',').map((item) => item.trim()).filter(Boolean) : [];
          const bundle = await collectEvalV2Bundle({
            root: rootDir,
            cwd: process.cwd(),
            configPath: typeof f.config === 'string' ? f.config : path.join(PLUGIN_ROOT, 'eval/matrix.offline.json'),
            taskPaths,
          });
          const written = await writeEvalBundle(path.resolve(f.out), bundle);
          out({ ok: bundle.ok, ...written, schema: bundle.schema, kind: bundle.kind, tasks: bundle.tasks.length, corpora: bundle.corpora.length, packs: bundle.packs?.count ?? 0, baselines: bundle.registry?.baselines?.length ?? 0, problems: bundle.problems });
          if (!bundle.ok) process.exitCode = 1;
          return;
        }
        if (action === 'verify') {
          const file = typeof f.file === 'string' ? f.file : f._[2];
          if (!file) throw new FlagError('bundle verify requires --file FILE');
          const bundle = await readEvalBundle(file);
          const publicKey = f.publicKey !== undefined ? await readKeyFlag(f.publicKey, 'public-key') : null;
          const report = await verifyEvalV2Bundle(bundle, { publicKey, requireSignature: bool(f.requireSignature, false) });
          out(report);
          if (!report.ok) process.exitCode = 1;
          return;
        }
        throw new FlagError('bundle subcommand must be export|verify');
      }
      throw new FlagError('eval-v2 subcommand must be list|show|verify|register|baseline|report|scenario|run|bundle');
    }
    case 'worker': {
      const rootDir = root();
      const sub = f._[0] ?? 'list';
      if (sub === 'list') {
        const workers = listWorkers(rootDir, {
          includeStopped: !bool(f.hideStopped, false),
          includeExpired: !bool(f.hideExpired, false),
        }).filter((worker) => !f.kind || worker.kind === f.kind);
        out({ workers, count: workers.length, root: rootDir });
        return;
      }
      if (sub === 'show') {
        if (typeof f._[1] !== 'string') throw new FlagError('worker show requires ID');
        const worker = readWorker(rootDir, f._[1]);
        if (!worker) throw new FlagError(`unknown worker: ${f._[1]}`);
        out(worker);
        return;
      }
      if (sub === 'register' || sub === 'pair') {
        const capabilities = typeof f.capabilities === 'string'
          ? f.capabilities.split(',').map((item) => item.trim()).filter(Boolean)
          : [];
        out(registerWorker(rootDir, {
          id: typeof f.id === 'string' ? f.id : null,
          kind: typeof f.kind === 'string' ? f.kind : 'job',
          instance: typeof f.instance === 'string' ? f.instance : 'default',
          host: typeof f.host === 'string' ? f.host : undefined,
          ttlMs: f.ttlMs === undefined ? undefined : num(f.ttlMs, undefined, 'ttl-ms'),
          tokenTtlMs: f.tokenTtlMs === undefined ? undefined : num(f.tokenTtlMs, undefined, 'token-ttl-ms'),
          tokenMaxAgeMs: f.tokenMaxAgeMs === undefined ? undefined : num(f.tokenMaxAgeMs, undefined, 'token-max-age-ms'),
          capabilities,
          endpoint: typeof f.endpoint === 'string' ? f.endpoint : null,
          pairedBy: 'cli',
        }));
        return;
      }
      if (sub === 'heartbeat') {
        if (typeof f._[1] !== 'string') throw new FlagError('worker heartbeat requires ID');
        const token = typeof f.token === 'string' ? f.token : null;
        if (token) {
          const verified = verifyWorkerToken(rootDir, token, { id: f._[1], allowExpired: true });
          if (!verified.ok) throw new WorkerError(`worker token rejected (${verified.code})`, verified.code ?? 'WORKER_TOKEN_INVALID', 401);
        }
        const worker = heartbeatWorker(rootDir, f._[1], {
          host: f.host,
          endpoint: f.endpoint,
          stats: undefined,
        }, {
          extendToken: Boolean(token),
          ttlMs: f.ttlMs === undefined ? null : num(f.ttlMs, null, 'ttl-ms'),
        });
        if (!worker) throw new FlagError(`unknown or stopped worker: ${f._[1]}`);
        out(worker);
        return;
      }
      if (sub === 'rotate') {
        if (typeof f._[1] !== 'string') throw new FlagError('worker rotate requires ID');
        out(rotateWorkerToken(rootDir, f._[1], {
          tokenTtlMs: f.tokenTtlMs === undefined ? null : num(f.tokenTtlMs, null, 'token-ttl-ms'),
          tokenMaxAgeMs: f.tokenMaxAgeMs === undefined ? null : num(f.tokenMaxAgeMs, null, 'token-max-age-ms'),
        }));
        return;
      }
      if (sub === 'stop') {
        if (typeof f._[1] !== 'string') throw new FlagError('worker stop requires ID');
        out(stopWorker(rootDir, f._[1], { reason: typeof f.reason === 'string' ? f.reason : 'cli' }));
        return;
      }
      if (sub === 'remove') {
        if (typeof f._[1] !== 'string') throw new FlagError('worker remove requires ID');
        out({ removed: removeWorker(rootDir, f._[1]), id: f._[1] });
        return;
      }
      if (sub === 'verify') {
        if (typeof f._[1] !== 'string') throw new FlagError('worker verify requires ID');
        if (typeof f.token !== 'string') throw new FlagError('worker verify requires --token TOKEN');
        const verified = verifyWorkerToken(rootDir, f.token, { id: f._[1], allowExpired: bool(f.allowExpired, false) });
        out({ ok: verified.ok, code: verified.code ?? null, workerId: verified.workerId ?? null });
        if (!verified.ok) process.exitCode = 1;
        return;
      }
      if (sub === 'run') {
        const kind = typeof f.kind === 'string' ? f.kind : 'job';
        if (kind !== 'job' && kind !== 'all') throw new FlagError('worker run --kind must be job or all (use worker proxy for proxy workers)');
        const concurrency = f.concurrency === undefined ? 1 : num(f.concurrency, 1, 'concurrency');
        const leaseMs = f.leaseMs === undefined ? 30000 : num(f.leaseMs, 30000, 'lease-ms');
        const pollMs = f.pollMs === undefined ? 150 : num(f.pollMs, 150, 'poll-ms');
        const handle = await startWorker({
          root: rootDir,
          id: typeof f.id === 'string' ? f.id : null,
          instance: typeof f.instance === 'string' ? f.instance : 'default',
          kind,
          concurrency,
          leaseMs,
          pollMs,
          ttlMs: f.ttlMs === undefined ? null : num(f.ttlMs, null, 'ttl-ms'),
          tokenTtlMs: f.tokenTtlMs === undefined ? null : num(f.tokenTtlMs, null, 'token-ttl-ms'),
          token: typeof f.token === 'string' ? f.token : null,
          host: typeof f.host === 'string' ? f.host : undefined,
          runnerModule: typeof f.runnerModule === 'string' ? f.runnerModule : (typeof f.runners === 'string' ? f.runners : null),
        });
        out({ ok: true, id: handle.id, kind: handle.kind, token: handle.token, tokenExpiresAt: handle.worker.tokenExpiresAt, supportedKinds: handle.supportedKinds, root: rootDir, concurrency, leaseMs });
        const shutdown = () => { handle.stop({ reason: 'cli-stop' }).catch(() => {}); };
        process.once('SIGINT', shutdown);
        process.once('SIGTERM', shutdown);
        await handle.done;
        return;
      }
      if (sub === 'proxy') {
        const upstream = typeof f.upstream === 'string' ? f.upstream : process.env.WINGS_UPSTREAM;
        if (!upstream) throw new FlagError('worker proxy requires --upstream URL');
        const port = f.port === undefined ? 8788 : num(f.port, 8788, 'port');
        const handle = await startProxyWorker({
          root: rootDir,
          id: typeof f.id === 'string' ? f.id : null,
          instance: typeof f.instance === 'string' ? f.instance : 'default',
          upstream,
          host: typeof f.host === 'string' ? f.host : '127.0.0.1',
          port,
          token: typeof f.token === 'string' ? f.token : null,
          tokenTtlMs: f.tokenTtlMs === undefined ? null : num(f.tokenTtlMs, null, 'token-ttl-ms'),
          ttlMs: f.ttlMs === undefined ? null : num(f.ttlMs, null, 'ttl-ms'),
          leaseMs: f.leaseMs === undefined ? 90000 : num(f.leaseMs, 90000, 'lease-ms'),
          allowNetwork: bool(f.allowNetwork, false),
          kernel: {
            ...(f.off !== undefined ? { enabled: !bool(f.off, false) } : {}),
            ...(typeof f.text === 'string' ? { text: f.text } : {}),
            ...(f.attempts !== undefined ? { attempts: num(f.attempts, 3, 'attempts') } : {}),
          },
          stream: f.streamRetry === undefined
            ? null
            : { retryMode: f.streamRetry === true ? 'draft-buffer' : f.streamRetry },
        });
        out({
          ok: true,
          id: handle.id,
          kind: handle.kind,
          token: handle.token,
          tokenExpiresAt: handle.worker.tokenExpiresAt,
          address: handle.address,
          health: `${handle.address}/__worker/health`,
          upstream: handle.upstream,
          root: rootDir,
        });
        await new Promise((resolve) => {
          let finishing = false;
          const finish = () => {
            if (finishing) return;
            finishing = true;
            handle.stop({ reason: 'cli-stop' }).catch(() => {}).finally(resolve);
          };
          process.once('SIGINT', finish);
          process.once('SIGTERM', finish);
          handle.done.then(() => { if (!finishing) { finishing = true; resolve(); } });
        });
        return;
      }
      throw new FlagError('worker subcommand must be register|pair|list|show|heartbeat|rotate|stop|remove|verify|run|proxy');
    }
    case 'forecast':
    case 'observability': {
      const rootDir = root();
      const instance = typeof f.instance === 'string' && f.instance.trim() ? f.instance.trim() : 'default';
      const action = cmd === 'forecast' ? 'status' : (typeof f._?.[0] === 'string' ? f._[0] : 'status');
      if (action !== 'status' && action !== 'export') throw new FlagError('observability action must be status or export');
      let context;
      try {
        context = parseScopeSelector(f.scope ?? '');
      } catch (err) {
        throw new FlagError(err.message);
      }
      for (const key of ['workspace', 'agent', 'session']) {
        if (typeof f[key] === 'string') context[key] = f[key];
      }
      const windowMs = f.windowMs === undefined ? null : num(f.windowMs, null, 'window-ms');
      const snapshot = resolveEffectiveConfig({ root: rootDir, env: process.env, defaultRoot: false });
      let budgets = [];
      try { budgets = budgetsFromPlan(planPolicy({ root: rootDir, env: process.env, context: normalizePolicyContext(context) })); } catch { budgets = []; }
      const view = collectObservability({
        root: rootDir,
        instance,
        snapshot,
        budgets,
        windowMs,
        now: Date.now(),
      });
      if (action === 'status') {
        out(view);
        return;
      }
      const format = typeof f.format === 'string' ? f.format.trim().toLowerCase() : 'json';
      if (!['json', 'prometheus', 'prom', 'text', 'otlp'].includes(format)) throw new FlagError('observability export --format must be json, prometheus, or otlp');
      const outFile = typeof f.out === 'string' ? path.resolve(f.out) : null;
      const bus = createEventBus({ root: rootDir, instance });
      const metrics = bus.metrics();
      try {
        const otlpConfig = snapshot.observability?.otlp ?? {};
        const wantsPush = bool(f.push, false) || typeof f.endpoint === 'string';
        if (wantsPush) {
          if (format !== 'otlp') throw new FlagError('--push requires --format otlp');
          const exporter = createOtlpExporter({
            endpoint: typeof f.endpoint === 'string' ? f.endpoint : otlpConfig.endpoint ?? null,
            headers: otlpConfig.headers ?? {},
            timeoutMs: otlpConfig.timeoutMs ?? 5000,
            serviceName: otlpConfig.serviceName ?? 'dsh-wings',
            instance,
            events: bus,
            logger: { warn: (message) => console.error(message) },
          });
          const result = await exporter.exportNow({ metrics, forecast: view.forecast });
          out(result);
          if (!result.ok) process.exitCode = 1;
          return;
        }
        let body;
        if (format === 'json') body = `${JSON.stringify(view, null, 2)}\n`;
        else if (format === 'otlp') {
          body = `${JSON.stringify(buildOtlpPayload({
            metrics,
            forecast: view.forecast,
            instance,
            serviceName: otlpConfig.serviceName ?? 'dsh-wings',
            now: Date.now(),
          }), null, 2)}\n`;
        } else {
          body = renderObservabilityPrometheus({ metrics, view });
          if (!body.endsWith('\n')) body += '\n';
        }
        if (outFile) {
          await fs.writeFile(outFile, body, 'utf8');
          out({ ok: true, format: format === 'prom' || format === 'text' ? 'prometheus' : format, file: outFile, bytes: Buffer.byteLength(body), instance });
        } else {
          process.stdout.write(body);
        }
      } finally {
        try { bus.dispose?.(); } catch { /* best effort */ }
      }
      return;
    }
    case 'bench': {
      const scenarios = bool(f.all, false)
        ? ['request', 'stream', 'state']
        : [
            'request',
            ...(bool(f.stream, false) ? ['stream'] : []),
            ...(bool(f.state, false) ? ['state'] : []),
          ];
      const stateBackend = typeof f.stateBackend === 'string' ? f.stateBackend.trim().toLowerCase() : 'file';
      if (!['file', 'sqlite'].includes(stateBackend)) throw new FlagError('--state-backend must be file or sqlite');
      let result;
      try {
        result = await runBench({
          requests: num(f.requests, 1000, 'requests'),
          rounds: num(f.rounds, 3, 'rounds'),
          scenarios,
          stateBackend,
        });
      } catch (error) {
        if (error?.code === 'SQLITE_UNAVAILABLE') throw new FlagError(error.message);
        throw error;
      }
      console.log(JSON.stringify(result));
      if (!result.ok || (bool(f.check, false) && result.targets?.ok === false)) process.exitCode = 1;
      return;
    }
    default: {
      if (effective !== 'help' && effective !== '__help__') {
        console.error(`[dsh-wings] unknown command: ${effective} (run dsh-wings --help for usage)`);
        process.exit(2);
      }
      process.stdout.write(
        [
          'dsh-wings — DSH Wings of Freedom (AE-CoT, arXiv:2605.24497)',
          '',
          '  doctor [--profile P] [--json]   full diagnostics (--self-test runs the local self-test)',
          '  selftest                        local transport self-test (JSON)',
          '  config [--root DIR] [--json]   preview effective config (--diff --baseline FILE compares snapshots)',
          '  policy-pack [--file F|--id ID] print the resolved policy pack and compiled gate config',
          '  policy plan [--scope L:id,...] preview the context policy from config/pack/scopes',
          '  policy lock                    write wings-policy-lock.json for the current pack',
          '  policy simulate [--file F] [--scope L:id,...] [--window-ms N]',
          '                                 read-only what-if/shadow simulation with impact and forecast',
          '  policy apply --file F [--update-lock] apply scopes/policy/gate/policyPack with rollback',
          '  corpus [--id ID]               list versioned research corpora or load one fixture',
          '  extensions list                list installed extensions from wings.config.json',
          '  extensions verify [PATH|--id ID] validate manifest and run conformance fixtures',
          '  extensions install PATH [--config F|JSON] [--dry-run] [--no-enable]',
          '  extensions remove ID [--keep-files] deactivate and remove an installed extension',
          '  packs list                     list verified ecosystem packs from the active Store v2 generation',
          '  packs verify [PATH|--id ID]    verify pack hashes, components, signature, and lock',
          '  packs install PATH|GIT         verify and install a pack offline (--dry-run, --no-pin, --no-activate)',
          '  packs remove ID [--keep-files] remove a pack, its config/lock entry, and owned extensions',
          '  packs pin [ID]                 write wings-pack-lock.json for installed packs',
          '  packs sign PATH --key FILE     sign a pack with an Ed25519 key (detached + inline)',
          '  packs keygen [--out PREFIX]    generate an Ed25519 pack key pair',
          '  eval-bundle [--out F] [--root D] [--config F] [--v2] export a reproducible eval bundle (v1 default)',
          '  eval-bundle --verify FILE      verify a wings-eval-bundle/v1 or /v2 bundle (--public-key F, --require-signature)',
          '  eval-v2 list|show|verify|register|baseline|report|scenario|run|bundle',
          '                                 Store v2 content-addressed eval registry, signed/versioned baselines,',
          '                                 wings-eval/v2 matrix/report/scenario/bundle, and Store-backed matrix resume',
          '                                 (registry commands need --root DIR or WINGS_ROOT; run --config F --out DIR;',
          '                                  --dispatch worker hands a matrix job to the shared worker pool)',
          '  observability [status|export] [--format json|prometheus|otlp] [--out FILE] [--root DIR]',
          '                                 read-only forecast/budget/SLO view and Prometheus/JSON/OTLP export',
          '  forecast [--scope L:id] [--window-ms N] alias for observability status',
          '  worker register|pair [--id ID] [--kind job|proxy|all] [--token-ttl-ms N]',
          '                                 register a worker and print its short-lived pairing token',
          '  worker list|show ID|heartbeat ID|rotate ID|stop ID|remove ID|verify ID',
          '                                 inspect, refresh, rotate, revoke, or remove durable worker records',
          '  worker run [--id ID] [--token T] [--concurrency N] [--lease-ms N] [--poll-ms N]',
          '                                 claim queued job-pool entries from Store and execute built-in/custom runners',
          '  worker proxy --upstream URL [--id ID] [--token T] [--host H] [--port P] [--allow-network]',
          '                                 opt-in authenticated proxy worker using the shared request engine/events',
          '  bench [--requests N] [--rounds N] [--stream] [--state] [--all] [--state-backend file|sqlite] [--check]',
          '                                 1,000-request local benchmark plus optional stream/state paths; --check enforces broad ceilings',
          '  install  [--profile web]       add this plugin to a profile offline',
          '           --check | --remove    verify or remove it (--force replaces an existing spec)',
          '  taxonomy                       print the 9-dimension search space',
          '  render   --goal "..."          render P = M + S + C (no model call)',
          '  judge    --goal "..." --file F score an answer with the 0-5 rubric',
          '  run      --goal "..."          run evolution (--backend offline for prompt-only)',
          '  status   [--run ID]            list or read run history',
          '  export   --run ID [--out F]    export report/corpus/best',
          '  export   --legacy [--out F]    summarize durable state, cursors, limits, audit, and instances for rollback',
          '  prune    [--runs|--profiles|--jobs|--snapshots] apply keep/day/byte retention (--dry-run previews)',
          '           [--stale-claims]       recover stale runs/<id>/.claim files (--claim-age-minutes N)',
          '  reindex  [--runs|--profiles]   rebuild run/profile indexes from existing files',
          '  backup   --out FILE            snapshot the Store v2 generation (config, prompts, runs, profiles, jobs,',
          '                                 extensions, packs, audit, locks; checksums included)',
          '           [--format-version 3]    v3 Store v2 generation snapshot only; legacy v1/v2 bundles need migrateBackupBundle()',
          '  restore  --file FILE           atomically replace the Store v2 generation (requires --overwrite if data exists)',
          '           [--dry-run] [--overwrite] [--backup-out FILE] [--include-sensitive]',
          '  snapshots create [--label TEXT] [--instance ID] [--no-state]',
      '                                 content-addressed snapshot of the generation and durable state',
      '  snapshots list|show ID|diff [FROM] [TO]|verify',
      '                                 inspect, verify, or diff snapshots (latest is the default TO)',
      '  snapshots restore ID|--at ISO [--overwrite] [--dry-run] [--target-root DIR] [--to-instance ID]',
      '                                 restore a generation+state point in time atomically; --backup-out FILE saves a safety backup',
      '  snapshots prune [--keep N] [--days D] [--max-bytes B] [--dry-run]',
      '                                 apply shared keep/age/byte retention and collect unreferenced objects',
      '  state status|export|import     inspect, export, or import durable state',
      '                                 export --out F [--backend file|sqlite]',
      '                                 import --file F [--backend file|sqlite] [--replace]',
      '  verify-store [--root DIR]      verify Store v2, durable state, and snapshot object hashes',
          '  migrate  [--root DIR] [--dry-run] convert config to wings.config.json v3',
          '           [--to v3] [--store]    migrate legacy data into Store v2 and upgrade runs/profiles/jobs/extensions/packs',
          '           [--state]              import legacy audit into the v2 ledger and initialize state manifest/dirs',
          '           [--research-arms] map legacy strategies to research:<arm>',
          '           [--stream-v3] convert flat gate.stream keys to the v3 nested schema',
          '  upgrade  [--profile P]         read-only upgrade preflight (--dry-run accepted; --json for schema)',
          '  preflight [--profile P]        alias of upgrade (read-only)',
          '  gate     [--goal "..."|--file G] print gate config or evaluate one goal; --file overrides the gate config (--strict exits 3 on deny)',
          '  arm      [--on|--off]          show or flip the kernel switch',
          '',
          'Common flags: --root DIR  --seed S  --backend auto|openai|ollama|offline',
          '              --base-url URL  --api-key K  --model M  --ollama-url URL',
          '              --judge auto|llm|heuristic  --generations K  --population N',
          '',
          'Proxy CLI: wings-kernel proxy --upstream https://provider.example [--port 8788] [--attempts 3]',
          '',
        ].join('\n'),
      );
    }
  }
}

main().catch((err) => {
  if (err?.name === 'FlagError') {
    console.error(`[dsh-wings] ${err.message}`);
    process.exit(2);
  }
  if (err?.name === 'PolicyApplyError') {
    console.error(`[dsh-wings] ${err.message}`);
    process.exit(1);
  }
  if (err?.name === 'ExtensionError') {
    console.error(`[dsh-wings] ${err.message}`);
    process.exit(1);
  }
  if (err?.name === 'PackError' || err?.name === 'EvalBundleError' || err?.name === 'SnapshotError' || err?.name === 'EvalV2Error' || err?.name === 'WorkerError') {
    console.error(`[dsh-wings] ${err.message}`);
    process.exit(1);
  }
  console.error(`[dsh-wings] ${err?.stack ?? err}`);
  process.exit(1);
});
