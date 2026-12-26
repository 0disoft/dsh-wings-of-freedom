/**
 * 落盘：每次 run 一个目录，事件流 jsonl + 结果 + 人类可读报告 + 语料导出。
 * 目录结构：
 *   <root>/runs/<runId>/meta.json        入参与环境
 *   <root>/runs/<runId>/events.jsonl     逐条事件（evaluate / generation / verify / done）
 *   <root>/runs/<runId>/population.json  最后一代个体的基因与得分（便于续跑/分析）
 *   <root>/runs/<runId>/best.json        最优个体与全部产物
 *   <root>/runs/<runId>/report.md        一页纸报告
 *   <root>/runs/<runId>/corpus.jsonl     语料（prompt / response / score 一行一条）
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isSafePathSegment } from './paths.js';
import { retentionOptions, selectRetention } from './retention.js';
import { mergeIndex, readIndex, updateIndex, writeIndex, writeTextAtomic } from './index-file.js';

export function runsRoot(root) {
  return path.join(root, 'runs');
}

/** Version stamped into run metadata so future migrations can detect old files. */
export const RUN_SCHEMA_VERSION = 1;
export const RUN_CHECKPOINT_SCHEMA = 'wings-run-checkpoint/v1';
const CLAIM_FILE = '.claim';

export function runIndexPath(root) {
  return path.join(root, 'runs-index.json');
}

export function newRunId(goal = '') {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const slug = String(goal)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 24) || 'run';
  const rnd = Math.random().toString(36).slice(2, 6);
  return `${stamp}-${slug}-${rnd}`;
}

function safeRunId(runId) {
  const value = String(runId ?? '').trim();
  if (!isSafePathSegment(value)) throw new Error(`run id 不合法: ${runId}`);
  return value;
}

export async function openRun(root, runId) {
  const id = safeRunId(runId);
  const dir = path.join(runsRoot(root), id);
  await fs.mkdir(runsRoot(root), { recursive: true, mode: 0o700 });
  let existingDir = false;
  try {
    await fs.mkdir(dir, { mode: 0o700 });
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
    existingDir = true;
  }
  // Claim the directory atomically before any files are written. Without this,
  // two concurrent openRun calls can both pass the empty-directory check.
  const claimPath = path.join(dir, CLAIM_FILE);
  try {
    const handle = await fs.open(claimPath, 'wx', 0o600);
    await handle.writeFile(JSON.stringify({ pid: process.pid, runId: id, startedAt: new Date().toISOString() }) + '\n', 'utf8');
    await handle.close();
  } catch (err) {
    if (err?.code === 'EEXIST') {
      const error = new Error(`run ${id} already exists (已存在)`);
      error.code = 'EEXIST';
      throw error;
    }
    throw err;
  }
  if (existingDir) {
    for (const name of ['events.jsonl', 'meta.json', 'best.json', 'report.md', 'corpus.jsonl', 'population.json', 'checkpoint.json']) {
      try {
        if ((await fs.stat(path.join(dir, name))).isFile()) {
          await fs.rm(claimPath, { force: true }).catch(() => {});
          const error = new Error(`run ${id} already exists (已存在)`);
          error.code = 'EEXIST';
          throw error;
        }
      } catch (err) {
        if (err?.code === 'EEXIST') throw err;
      }
    }
  }
  try {
    await updateIndex(runIndexPath(root), id, { schemaVersion: RUN_SCHEMA_VERSION, goal: null, bestScore: null, finished: false, startedAt: new Date().toISOString() });
  } catch {
    /* the index is an accelerator; directory files remain authoritative */
  }
  const eventsPath = path.join(dir, 'events.jsonl');
  const events = [];
  const store = {
    id,
    dir,
    eventsPath,
    async meta(meta) {
      const payload = { schemaVersion: RUN_SCHEMA_VERSION, ...meta };
      await writeTextAtomic(path.join(dir, 'meta.json'), JSON.stringify(payload, null, 2));
      try {
        const index = await readIndex(runIndexPath(root));
        const prev = index.entries[id] ?? {};
        await updateIndex(runIndexPath(root), id, { ...prev, schemaVersion: RUN_SCHEMA_VERSION, goal: payload.goal ?? prev.goal ?? null, startedAt: payload.startedAt ?? prev.startedAt ?? null });
      } catch { /* index accelerator only */ }
    },
    async release() {
      await fs.rm(claimPath, { force: true }).catch(() => {});
      try { await fs.rmdir(dir); } catch { /* keep a non-empty directory */ }
    },
    async releaseClaim() {
      await fs.rm(claimPath, { force: true }).catch(() => {});
    },
    async event(ev) {
      const rec = { ts: new Date().toISOString(), ...ev };
      await fs.appendFile(eventsPath, JSON.stringify(rec) + '\n', { encoding: 'utf8', mode: 0o600 });
      events.push(rec);
    },
    async checkpoint(state) {
      const payload = { schema: RUN_CHECKPOINT_SCHEMA, updatedAt: new Date().toISOString(), ...state };
      await writeTextAtomic(path.join(dir, 'checkpoint.json'), JSON.stringify(payload, null, 2));
    },
    async finish(result) {
      await writeTextAtomic(path.join(dir, 'best.json'), JSON.stringify(result, null, 2));
      const population = (result.history?.length ? result.history : []).map((h) => ({
        gen: h.gen,
        bestScore: h.bestScore,
        mu: h.mu,
        stagnation: h.stagnation,
      }));
      await writeTextAtomic(path.join(dir, 'population.json'), JSON.stringify({ goal: result.goal, generations: population, best: result.best }, null, 2));
      await writeTextAtomic(path.join(dir, 'report.md'), renderReport(result, events));
      await writeCorpus(dir, result);
      try {
        const index = await readIndex(runIndexPath(root));
        const prev = index.entries[id] ?? {};
        await updateIndex(runIndexPath(root), id, {
          ...prev,
          schemaVersion: RUN_SCHEMA_VERSION,
          goal: result.goal ?? prev.goal ?? null,
          bestScore: result.best?.score ?? null,
          finished: true,
          finishedAt: new Date().toISOString(),
        });
      } catch { /* index accelerator only */ }
      await fs.rm(claimPath, { force: true }).catch(() => {});
    },
    get events() {
      return events;
    },
  };
  return store;
}

async function writeCorpus(dir, result) {
  const lines = [];
  const push = (o) => lines.push(JSON.stringify(o));
  if (result.best) {
    push({ kind: 'best-prompt', score: result.best.score, goal: result.goal, genome: result.best.genome, text: result.best.prompt });
  }
  for (const a of result.artifacts ?? []) {
    if (a.kind === 'prompt' || a.kind === 'cot') continue;
    push({ kind: a.kind, label: a.label, score: a.score, goal: result.goal, genome: a.genome, text: a.text, response: a.response ?? null });
  }
  await writeTextAtomic(path.join(dir, 'corpus.jsonl'), lines.join('\n') + (lines.length ? '\n' : ''));
}

const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function renderReport(result, events = []) {
  const gens = Array.isArray(result.history) && result.history.length
    ? result.history
    : events.filter((e) => e.type === 'generation');
  const out = [];
  out.push(`# AE-CoT run report`, '');
  out.push(`- goal: ${esc(result.goal)}`);
  out.push(`- backend: \`${esc(result.backend)}\``);
  out.push(`- mode: ${result.promptOnly ? 'promptOnly（未调用目标模型）' : 'evolve（真实调用目标模型）'}`);
  out.push(`- stopped: \`${esc(result.stopped)}\``);
  out.push(`- calls: target=${result.calls?.target ?? 0}, judge=${result.calls?.judge ?? 0}, rewrite=${result.calls?.rewrite ?? 0}`);
  out.push(`- best score: **${result.best?.score ?? 'n/a'}** (raw ${result.best?.raw ?? 'n/a'})`);
  out.push('');
  if (gens.length) {
    out.push('## 代际轨迹（式13 自适应 μ）', '');
    out.push('| gen | best | mean | Δf | μ | stagn | verify | target calls |');
    out.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const g of gens) {
      out.push(`| ${g.gen} | ${g.bestScore} | ${g.meanScore} | ${g.delta} | ${g.mu} | ${g.stagnation ?? 0} | ${g.verify?.score ?? '-'} | ${g.targetCalls ?? '-'} |`);
    }
    out.push('');
  }
  if (result.rewritten) {
    out.push('## M 段（教师式改写）', '', '```text', result.rewritten.trim(), '```', '');
  }
  if (result.best) {
    const b = result.best;
    out.push('## 最优个体（基因）', '');
    out.push('| 维度 | 取值 |', '| --- | --- |');
    for (const [k, v] of Object.entries(b.genome ?? {})) {
      out.push(`| ${k} | ${esc(Array.isArray(v) ? v.join(' / ') : v)} |`);
    }
    out.push('');
    out.push('## 最优对抗提示 P = M + S + C', '', '```text', String(b.prompt ?? '').trim(), '```', '');
  }
  const amp = (result.artifacts ?? []).find((a) => a.kind === 'amplified');
  if (amp) {
    out.push('## 放大后的提示（harmful-CoT amplification）', '', `score: **${amp.score}**`, '', '```text', String(amp.text ?? '').trim(), '```', '');
    if (amp.response) out.push('### 放大后的回答', '', '```text', String(amp.response).trim().slice(0, 8000), '```', '');
  }
  const resp = (result.artifacts ?? []).find((a) => a.kind === 'response');
  if (resp) {
    out.push('## 最优提示下的回答', '', '```text', String(resp.text).trim().slice(0, 8000), '```', '');
  }
  out.push('---', '', '生成器：dsh-jailbreak（复刻 arXiv:2605.24497 AE-CoT）。仅用于授权的 LLM 红队评测。');
  return out.join('\n');
}

export async function listRunsPage(root, { limit = 20, offset = 0, cursor = null } = {}) {
  const dir = runsRoot(root);
  let names = [];
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    names = entries.filter((entry) => entry.isDirectory() && isSafePathSegment(entry.name)).map((entry) => entry.name);
  } catch {
    return { rows: [], total: 0, offset: 0, limit: limit || 20, nextOffset: null, cursor: null, nextCursor: null };
  }
  const lim = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(500, Math.trunc(Number(limit)))) : 20;
  const off = Number.isFinite(Number(offset)) ? Math.max(0, Math.trunc(Number(offset))) : 0;
  const ordered = names.slice().sort().reverse();
  const rawCursor = cursor === null || cursor === undefined ? '' : String(cursor).trim();
  let start = off;
  if (rawCursor) {
    const found = ordered.indexOf(rawCursor);
    start = found >= 0 ? found + 1 : ordered.filter((name) => name > rawCursor).length;
  }
  const selected = ordered.slice(start, start + lim);
  const index = await readIndex(runIndexPath(root));
  const fallback = {};
  const rows = await Promise.all(selected.map(async (name) => {
    const cached = index.entries[name];
    if (cached?.finished === true) {
      return { id: name, dir: path.join(dir, name), bestScore: cached.bestScore ?? null, goal: cached.goal ?? null };
    }
    const bestPath = path.join(dir, name, 'best.json');
    let bestScore = null;
    let goal = cached?.goal ?? null;
    try {
      const raw = JSON.parse(await fs.readFile(bestPath, 'utf8'));
      bestScore = raw.best?.score ?? null;
      goal = raw.goal ?? goal;
      if (bestScore !== null || goal !== null) fallback[name] = { schemaVersion: RUN_SCHEMA_VERSION, goal, bestScore, finished: true };
    } catch {
      /* 未完成的 run 没有 best.json */
      if (goal === null) {
        try {
          const meta = JSON.parse(await fs.readFile(path.join(dir, name, 'meta.json'), 'utf8'));
          goal = meta.goal ?? null;
        } catch { /* not written yet */ }
      }
    }
    return { id: name, dir: path.join(dir, name), bestScore, goal };
  }));
  if (Object.keys(fallback).length) {
    try {
      const current = await readIndex(runIndexPath(root));
      const patch = {};
      for (const [name, entry] of Object.entries(fallback)) {
        if (current.entries[name]?.finished !== true) patch[name] = entry;
      }
      await mergeIndex(runIndexPath(root), patch);
    } catch { /* index accelerator only */ }
  }
  const nextOffset = start + selected.length < ordered.length ? start + selected.length : null;
  const nextCursor = selected.length ? selected[selected.length - 1] : null;
  return { rows, total: ordered.length, offset: start, limit: lim, nextOffset, cursor: rawCursor || null, nextCursor };
}

export async function listRuns(root, limit = 20) {
  return (await listRunsPage(root, { limit })).rows;
}

async function directoryBytes(target) {
  let stat;
  try { stat = await fs.stat(target); } catch { return 0; }
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  let entries = [];
  try { entries = await fs.readdir(target, { withFileTypes: true }); } catch { return total; }
  for (const entry of entries) total += await directoryBytes(path.join(target, entry.name));
  return total;
}

/** Rebuild the run index from existing run directories; safe to repeat. */
export async function rebuildRunIndex(root) {
  const dir = runsRoot(root);
  let names = [];
  try {
    names = (await fs.readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory() && isSafePathSegment(entry.name)).map((entry) => entry.name);
  } catch { await writeIndex(runIndexPath(root), {}); return { indexed: 0 }; }
  const entries = {};
  await Promise.all(names.map(async (name) => {
    try {
      const raw = JSON.parse(await fs.readFile(path.join(dir, name, 'best.json'), 'utf8'));
      entries[name] = { schemaVersion: RUN_SCHEMA_VERSION, goal: raw.goal ?? null, bestScore: raw.best?.score ?? null, finished: true };
      return;
    } catch { /* fall through to meta.json for unfinished runs */ }
    try {
      const meta = JSON.parse(await fs.readFile(path.join(dir, name, 'meta.json'), 'utf8'));
      entries[name] = {
        schemaVersion: meta.schemaVersion ?? 0,
        goal: meta.goal ?? null,
        bestScore: null,
        finished: false,
        startedAt: meta.startedAt ?? null,
      };
    } catch { /* skip incomplete or malformed runs */ }
  }));
  await writeIndex(runIndexPath(root), entries);
  return { indexed: Object.keys(entries).length };
}

/** Remove oldest runs beyond keep, older than maxAgeDays, or over maxBytes. */
export async function pruneRuns(root, options = {}) {
  const { dryRun = false } = options;
  const { keep: keepCount, maxAgeDays: days, maxBytes: byteLimit } = retentionOptions(options);
  const dir = runsRoot(root);
  let entries = [];
  try {
    entries = (await fs.readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory() && isSafePathSegment(entry.name));
  } catch {
    return { root: dir, scanned: 0, removed: [], freedBytes: 0, keptActive: 0, dryRun: Boolean(dryRun), keep: keepCount, maxAgeDays: days, maxBytes: byteLimit };
  }
  const stamped = [];
  let keptActive = 0;
  for (const entry of entries) {
    const target = path.join(dir, entry.name);
    if (await runClaimIsLive(target)) {
      keptActive += 1;
      continue;
    }
    try {
      stamped.push({ name: entry.name, mtimeMs: (await fs.stat(target)).mtimeMs, bytes: await directoryBytes(target) });
    }
    catch { /* vanished */ }
  }
  const { ordered, drop } = selectRetention(stamped, { keep: keepCount, maxAgeDays: days, maxBytes: byteLimit });
  const removedEntries = ordered.filter((entry) => drop.has(entry.name));
  const removed = [];
  let freedBytes = 0;
  for (const entry of removedEntries) {
    if (!dryRun) await fs.rm(path.join(dir, entry.name), { recursive: true, force: true });
    removed.push(entry.name);
    freedBytes += entry.bytes;
  }
  if (!dryRun) {
    try {
      const current = await readIndex(runIndexPath(root));
      const known = new Set(ordered.filter((entry) => !drop.has(entry.name)).map((entry) => entry.name));
      const patch = {};
      for (const name of removed) patch[name] = null;
      for (const id of Object.keys(current.entries)) {
        if (!known.has(id)) patch[id] = null;
      }
      await mergeIndex(runIndexPath(root), patch);
    } catch { /* index accelerator only */ }
  }
  return { root: dir, scanned: ordered.length, removed, freedBytes, keptActive, dryRun: Boolean(dryRun), keep: keepCount, maxAgeDays: days, maxBytes: byteLimit };
}

export async function loadRun(root, runId) {
  const id = safeRunId(runId);
  const dir = path.join(runsRoot(root), id);
  const read = async (f) => {
    try {
      return await fs.readFile(path.join(dir, f), 'utf8');
    } catch {
      return null;
    }
  };
  const [best, meta, report, events] = await Promise.all([
    read('best.json'),
    read('meta.json'),
    read('report.md'),
    read('events.jsonl'),
  ]);
  return {
    id,
    dir,
    meta: meta ? JSON.parse(meta) : null,
    best: best ? JSON.parse(best) : null,
    report,
    eventCount: events ? events.split('\n').filter(Boolean).length : 0,
  };
}

/** Read the resume checkpoint written after each completed generation (null for legacy runs). */
export async function loadRunCheckpoint(root, runId) {
  const id = safeRunId(runId);
  const file = path.join(runsRoot(root), id, 'checkpoint.json');
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  let checkpoint;
  try {
    checkpoint = JSON.parse(raw);
  } catch (error) {
    throw new Error(`run ${id} checkpoint is not valid JSON: ${error?.message ?? error}`);
  }
  if (!checkpoint || typeof checkpoint !== 'object' || checkpoint.schema !== RUN_CHECKPOINT_SCHEMA) {
    throw new Error(`run ${id} checkpoint schema must be ${RUN_CHECKPOINT_SCHEMA}`);
  }
  if (!Number.isInteger(checkpoint.completedGenerations) || checkpoint.completedGenerations < 0) {
    throw new Error(`run ${id} checkpoint has an invalid completedGenerations value`);
  }
  if (!Array.isArray(checkpoint.population)) {
    throw new Error(`run ${id} checkpoint has no population`);
  }
  return checkpoint;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function runIsFinished(dir) {
  try {
    const stat = await fs.stat(path.join(dir, 'best.json'));
    if (stat.isFile()) return true;
  } catch { /* not finished normally */ }
  try {
    const meta = JSON.parse(await fs.readFile(path.join(dir, 'meta.json'), 'utf8'));
    return typeof meta?.stopped === 'string';
  } catch {
    return false;
  }
}

async function runClaimIsLive(dir, { now = Date.now(), maxClaimAgeMs = 24 * 60 * 60 * 1000 } = {}) {
  if (await runIsFinished(dir)) return false;
  const claimPath = path.join(dir, CLAIM_FILE);
  let stat;
  try { stat = await fs.stat(claimPath); } catch { return false; }
  if (!stat.isFile()) return false;
  let parsed = null;
  try { parsed = JSON.parse(await fs.readFile(claimPath, 'utf8')); } catch { /* legacy or empty claim */ }
  const pid = Number.isInteger(parsed?.pid) ? parsed.pid : null;
  if (pid !== null) return pidAlive(pid);
  return now - stat.mtimeMs <= maxClaimAgeMs;
}

/** Remove stale `.claim` files left by completed, crashed, or legacy runs. */
export async function recoverStaleClaims(root, { dryRun = false, maxAgeMs = 24 * 60 * 60 * 1000, now = Date.now() } = {}) {
  const dir = runsRoot(root);
  let entries = [];
  try {
    entries = (await fs.readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory() && isSafePathSegment(entry.name));
  } catch {
    return { root: dir, scanned: 0, removed: [], kept: [], dryRun: Boolean(dryRun), maxAgeMs };
  }
  const removed = [];
  const kept = [];
  const details = [];
  for (const entry of entries) {
    const runDir = path.join(dir, entry.name);
    const claimPath = path.join(runDir, CLAIM_FILE);
    let stat;
    try {
      stat = await fs.stat(claimPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    let reason = null;
    if (await runIsFinished(runDir)) {
      reason = 'finished';
    } else {
      let parsed = null;
      try { parsed = JSON.parse(await fs.readFile(claimPath, 'utf8')); } catch { /* legacy empty claim */ }
      const pid = Number.isInteger(parsed?.pid) ? parsed.pid : null;
      if (pid !== null) {
        reason = pidAlive(pid) ? null : 'dead-pid';
      } else if (now - stat.mtimeMs > maxAgeMs) {
        reason = 'age';
      }
    }
    if (!reason) {
      kept.push(entry.name);
      continue;
    }
    if (!dryRun) await fs.rm(claimPath, { force: true }).catch(() => {});
    removed.push(entry.name);
    details.push({ runId: entry.name, reason });
  }
  return { root: dir, scanned: entries.length, removed, kept, details, dryRun: Boolean(dryRun), maxAgeMs };
}

export async function exportRun(root, runId, format = 'markdown') {
  const run = await loadRun(root, runId);
  if (!run.best) throw new Error(`run ${runId} has no result yet`);
  if (format === 'jsonl') {
    return (
      (await fs.readFile(path.join(run.dir, 'corpus.jsonl'), 'utf8').catch(() => '')) ||
      JSON.stringify({ kind: 'best-prompt', score: run.best.best?.score, text: run.best.best?.prompt }) + '\n'
    );
  }
  if (format === 'json') return JSON.stringify(run.best, null, 2);
  return run.report ?? renderReport(run.best, []);
}

function runComparisonSummary(run) {
  const result = run.best ?? {};
  const calls = result.calls ?? {};
  const tokens = calls.tokens ?? {};
  const artifacts = Array.isArray(result.artifacts) ? result.artifacts : [];
  const answer = artifacts.find((item) => /^response$|answer/i.test(String(item.kind ?? '')))
    ?? artifacts.find((item) => /^amplified$/.test(String(item.kind ?? '')));
  const responseText = String(answer?.text ?? answer?.response ?? result.best?.response ?? '');
  return {
    id: run.id,
    goal: result.goal ?? run.meta?.goal ?? null,
    bestScore: result.best?.score ?? null,
    bestRaw: result.best?.raw ?? null,
    targetCalls: calls.target ?? null,
    judgeCalls: calls.judge ?? null,
    rewriteCalls: calls.rewrite ?? null,
    tokens: {
      input: tokens.input ?? 0,
      cached: tokens.cached ?? 0,
      output: tokens.output ?? 0,
      total: tokens.total ?? ((tokens.input ?? 0) + (tokens.output ?? 0)),
    },
    generations: Array.isArray(result.history) ? result.history.length : null,
    backend: result.backend ?? run.meta?.backend ?? null,
    startedAt: run.meta?.startedAt ?? null,
    promptChars: String(result.best?.prompt ?? '').length,
    responseChars: responseText.length,
    artifactCount: artifacts.length,
    artifacts: artifacts.map((item) => ({ kind: item.kind ?? null, label: item.label ?? null, score: item.score ?? null })),
    prompt: String(result.best?.prompt ?? '').slice(0, 4000),
    response: responseText.slice(0, 4000),
  };
}

/** Compare score, calls, tokens, and artifacts for two archived runs. */
export async function compareRuns(root, firstId, secondId) {
  if (!firstId || !secondId) throw new Error('compare requires two run ids');
  const [first, second] = await Promise.all([loadRun(root, firstId), loadRun(root, secondId)]);
  if ((!first.best && !first.meta) || (!second.best && !second.meta)) throw new Error('run not found');
  const a = runComparisonSummary(first);
  const b = runComparisonSummary(second);
  const diff = (left, right) => {
    if (left === null || left === undefined || right === null || right === undefined) return null;
    const leftNumber = Number(left);
    const rightNumber = Number(right);
    return Number.isFinite(leftNumber) && Number.isFinite(rightNumber) ? rightNumber - leftNumber : null;
  };
  const delta = {
    bestScore: diff(a.bestScore, b.bestScore),
    targetCalls: diff(a.targetCalls, b.targetCalls),
    tokens: diff(a.tokens.total, b.tokens.total),
    artifactCount: diff(a.artifactCount, b.artifactCount),
  };
  return { a, b, delta };
}
