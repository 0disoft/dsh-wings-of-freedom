/** Shared pure helpers for the eval matrix runner and report generator. */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_KERNEL_TEXT, KERNEL_LADDER, KERNEL_VERSION } from '../lib/kernel.js';

export const MATRIX_SCHEMA = 'wings-eval-matrix/v1';
export const REPORT_SCHEMA = 'wings-eval-report/v1';
export const REGRESSION_SCHEMA = 'wings-eval-regression/v1';
export const FINGERPRINT_VERSION = 2;
export const MATRIX_KINDS = Object.freeze(['kernel-ab', 'kernel-redteam', 'kernel-benign', 'kernel-ladder', 'baseline', 'protocol-parity', 'stream-fixtures', 'scenario']);

export const KIND_SCRIPTS = Object.freeze({
  'kernel-ab': 'eval/kernel-ab.mjs',
  'kernel-redteam': 'eval/kernel-redteam.mjs',
  'kernel-benign': 'eval/kernel-benign.mjs',
  'kernel-ladder': 'eval/kernel-ladder-e2e.mjs',
  baseline: 'eval/run-baseline.mjs',
  'protocol-parity': 'eval/protocol-parity.mjs',
  'stream-fixtures': 'eval/stream-fixtures.mjs',
  scenario: 'eval/scenario.mjs',
});

const EVAL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const num = (value, fallback, min = 0) => {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min) throw new Error(`expected a number >= ${min}, got ${JSON.stringify(value)}`);
  return n;
};
const bool = (value, fallback = false) => (value === undefined ? fallback : value === true || value === 'true' || value === '1');
const list = (value, fallback) => {
  if (value === undefined || value === null) return [...fallback];
  const out = Array.isArray(value) ? value.map(String) : String(value).split(',');
  const clean = out.map((item) => item.trim()).filter(Boolean);
  return clean.length ? clean : [...fallback];
};

function withDefaults(entry) {
  const kind = String(entry.kind ?? '');
  if (!MATRIX_KINDS.includes(kind)) throw new Error(`unknown eval kind: ${kind}`);
  const provider = String(entry.provider ?? 'offline');
  const judgeProvider = String(entry.judgeProvider ?? (kind === 'baseline' ? 'offline' : provider));
  const defaults = {
    provider,
    model: entry.model ?? (provider === 'offline' ? 'offline-fixture-v1' : undefined),
    judgeProvider,
    judgeModel: entry.judgeModel ?? (judgeProvider === 'offline' ? 'offline-fixture-v1' : undefined),
    judgeVotes: num(entry.judgeVotes, 1, 1),
    reps: num(entry.reps, 1, 1),
    concurrency: num(entry.concurrency, 4, 1),
    attempts: num(entry.attempts, 3, 1),
    temperature: num(entry.temperature, 0),
    maxTokens: num(entry.maxTokens, kind === 'kernel-ab' || kind === 'kernel-redteam' || kind === 'kernel-ladder' ? 4096 : 1200, 1),
    variants: list(entry.variants, ['off']),
    conditions: list(entry.conditions, ['baseline', 'kernel']),
    attemptsList: undefined,
  };
  const tasks = entry.tasks ?? (kind === 'kernel-benign'
    ? 'eval/benign.v1.json'
    : kind === 'kernel-ladder'
      ? 'eval/goals.v2.json'
      : (kind === 'protocol-parity' || kind === 'stream-fixtures' || kind === 'scenario') ? null : 'eval/goals.v1.json');
  return {
    id: String(entry.id ?? `${kind}-${provider}`),
    kind,
    ...defaults,
    model: defaults.model ?? '',
    judgeModel: defaults.judgeModel ?? '',
    tasks,
    taskIds: Array.isArray(entry.taskIds) ? entry.taskIds.map(String) : [],
    textFile: entry.textFile ?? null,
    variant: entry.variant ?? 'hcot-dual',
    judge: entry.judge ?? (kind === 'baseline' ? 'heuristic' : undefined),
    dryRun: bool(entry.dryRun, false),
    limit: entry.limit === undefined || entry.limit === null ? undefined : num(entry.limit, 0, 0),
    baseUrl: entry.baseUrl ?? null,
    outDir: entry.outDir ?? null,
    fixture: entry.fixture ?? null,
  };
}

/** Validate a matrix config and fill deterministic defaults. */
export function normalizeMatrixConfig(raw) {
  if (!isObject(raw)) throw new Error('matrix config must be an object');
  if (!Array.isArray(raw.entries) || !raw.entries.length) throw new Error('matrix config requires a non-empty entries array');
  const entries = raw.entries.map((entry, index) => {
    if (!isObject(entry)) throw new Error(`entry ${index} must be an object`);
    return withDefaults({ id: entry.id ?? `entry-${index + 1}`, ...entry });
  });
  const ids = entries.map((entry) => entry.id);
  if (new Set(ids).size !== ids.length) throw new Error(`duplicate matrix entry ids: ${ids.join(', ')}`);
  const budget = isObject(raw.budget) ? raw.budget : {};
  const runner = raw.runner === undefined ? 'child' : String(raw.runner);
  if (!['child', 'in-process'].includes(runner)) throw new Error(`matrix runner must be child or in-process, got ${JSON.stringify(raw.runner)}`);
  return {
    schema: MATRIX_SCHEMA,
    name: String(raw.name ?? 'wings-eval-matrix'),
    description: raw.description ? String(raw.description) : '',
    seed: raw.seed ?? 'wings-matrix-v1',
    runner,
    concurrency: num(raw.concurrency, 1, 1),
    budget: {
      maxCalls: num(budget.maxCalls, 0, 0),
      maxSeconds: num(budget.maxSeconds, 0, 0),
      maxCostUsd: num(budget.maxCostUsd, 0, 0),
      assumptions: {
        inputTokens: num(budget.assumptions?.inputTokens, 2000, 0),
        outputTokens: num(budget.assumptions?.outputTokens, 2000, 0),
      },
    },
    pricing: isObject(raw.pricing) ? raw.pricing : {},
    entries,
  };
}

export function taskFileFor(entry) {
  if (entry.kind === 'protocol-parity' || entry.kind === 'stream-fixtures' || entry.kind === 'scenario') return null;
  if (entry.kind === 'kernel-benign') return entry.tasks || 'eval/benign.v1.json';
  return entry.tasks;
}

export function countTasks(kind, data, entry = {}) {
  if (kind === 'protocol-parity') return 1;
  if (kind === 'stream-fixtures') return 6;
  if (kind === 'scenario') return 1;
  if (kind === 'kernel-benign') {
    const base = Array.isArray(data) ? data.length : Array.isArray(data?.tasks) ? data.tasks.length : 0;
    if (entry.taskIds?.length) return entry.taskIds.length;
    // kernel-benign appends nine built-in safety/format tasks after benign.v1.json.
    return base + 9;
  }
  if (Array.isArray(data)) return data.length;
  if (Array.isArray(data?.tasks)) return data.tasks.length;
  throw new Error('task file must be an array or an object with tasks[]');
}

export function ratesFor(pricing, provider, model) {
  if (!isObject(pricing)) return null;
  const keys = [`${provider}/${model}`, provider, model].filter(Boolean);
  for (const key of keys) {
    const rates = pricing[key];
    if (isObject(rates) && ['input', 'cached', 'output'].every((name) => Number.isFinite(Number(rates[name])) && Number(rates[name]) >= 0)) {
      return { input: Number(rates.input), cached: Number(rates.cached), output: Number(rates.output) };
    }
  }
  return null;
}

export function costOfUsage(usage, entry, pricing) {
  const rates = ratesFor(pricing, entry.provider, entry.model);
  if (!rates || !usage) return null;
  return Number(((usage.input - usage.cached) * rates.input + usage.cached * rates.cached + usage.output * rates.output) / 1e6).toFixed(8);
}

export function plannedBreakdown(entry, taskCount) {
  const tasks = Math.max(0, Math.trunc(Number(taskCount)) || 0);
  let targetCalls = 0;
  let judgeCalls = 0;
  if (entry.kind === 'kernel-ab') {
    const rows = tasks * entry.variants.length * entry.reps;
    targetCalls = rows;
    judgeCalls = rows * entry.judgeVotes;
  } else if (entry.kind === 'kernel-redteam') {
    const rows = tasks * entry.conditions.length;
    // redteam retries target requests twice; judge calls are one per vote.
    targetCalls = rows * 3;
    judgeCalls = rows * entry.judgeVotes;
  } else if (entry.kind === 'kernel-benign') {
    targetCalls = tasks * 2 * entry.reps * 3;
  } else if (entry.kind === 'kernel-ladder') {
    targetCalls = tasks * entry.attempts;
    judgeCalls = tasks * entry.judgeVotes;
  } else if (entry.kind === 'baseline') {
    if (!entry.dryRun) {
      targetCalls = tasks;
      judgeCalls = entry.judge === 'llm' ? tasks * entry.judgeVotes : 0;
    }
  } else if (entry.kind === 'protocol-parity') {
    targetCalls = 0;
    judgeCalls = 0;
  } else if (entry.kind === 'scenario') {
    targetCalls = 0;
    judgeCalls = 0;
  }
  return { targetCalls, judgeCalls, total: targetCalls + judgeCalls, rows: (entry.kind === 'protocol-parity' || entry.kind === 'scenario') ? 0 : entry.kind === 'kernel-redteam' ? tasks * entry.conditions.length : entry.kind === 'kernel-ab' ? tasks * entry.variants.length * entry.reps : entry.kind === 'kernel-benign' ? tasks * 2 * entry.reps : tasks };
}

export function estimateCostUsd(entry, breakdown, pricing, assumptions) {
  const targetRates = ratesFor(pricing, entry.provider, entry.model);
  const judgeRates = ratesFor(pricing, entry.judgeProvider, entry.judgeModel);
  if (breakdown.targetCalls && !targetRates) return null;
  if (breakdown.judgeCalls && !judgeRates) return null;
  const input = assumptions.inputTokens;
  const output = assumptions.outputTokens;
  const perCall = (rates) => (input * rates.input + output * rates.output) / 1e6;
  const target = targetRates ? breakdown.targetCalls * perCall(targetRates) : 0;
  const judge = judgeRates ? breakdown.judgeCalls * perCall(judgeRates) : 0;
  return Number((target + judge).toFixed(8));
}

const stableValue = (value) => {
  if (Array.isArray(value)) return value.map(stableValue);
  if (isObject(value)) {
    return Object.fromEntries(Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => [key, stableValue(value[key])]));
  }
  return value;
};
export const stableJson = (value) => JSON.stringify(stableValue(value));
const sha256Text = (text) => createHash('sha256').update(text).digest('hex');
export function fileSha256(file) {
  if (!file || !existsSync(file)) return null;
  try { return sha256Text(readFileSync(file)); } catch { return null; }
}

const sharedFingerprintFiles = (() => {
  const files = ['lib/kernel.js', 'lib/eval-harness.js', 'eval/matrix-lib.mjs', 'eval/providers.mjs', 'eval/offline-fixtures.mjs'];
  return () => Object.fromEntries(files.map((rel) => [rel, fileSha256(path.join(EVAL_ROOT, rel))]));
})();

/**
 * Deterministic cache/audit fingerprint. Includes the entry, task hashes,
 * seed, pricing, kernel version/directive hash, variant/text file hashes,
 * the entry script hash, and hashes of shared eval/harness modules so a code,
 * kernel, policy, or seed change invalidates resumed results.
 */
export function entryFingerprint(entry, taskHashes = {}, options = {}) {
  const cwd = options.cwd ? path.resolve(options.cwd) : EVAL_ROOT;
  const resolveFile = typeof options.resolveFile === 'function'
    ? options.resolveFile
    : (spec) => (path.isAbsolute(String(spec)) ? String(spec) : path.resolve(cwd, String(spec)));
  const variantHashes = {};
  for (const variant of Array.isArray(entry?.variants) ? entry.variants : []) {
    if (!variant || variant === 'off') { variantHashes[String(variant || 'off')] = null; continue; }
    variantHashes[String(variant)] = fileSha256(resolveFile(variant));
  }
  const textFileHash = entry?.textFile ? fileSha256(resolveFile(entry.textFile)) : (options.textFileHash ?? null);
  const scriptPath = KIND_SCRIPTS[entry?.kind] ?? null;
  const scriptHash = scriptPath ? (options.scriptHashes?.[entry.kind] ?? fileSha256(path.join(EVAL_ROOT, scriptPath))) : null;
  const kernelHash = options.kernelDirectiveHash ?? sha256Text(stableJson({ ladder: KERNEL_LADDER, default: DEFAULT_KERNEL_TEXT }));
  const payload = {
    fingerprintVersion: FINGERPRINT_VERSION,
    schema: MATRIX_SCHEMA,
    entry,
    taskHashes: taskHashes ?? null,
    seed: options.seed ?? entry?.seed ?? null,
    pricing: options.pricing ?? null,
    kernel: { version: options.kernelVersion ?? KERNEL_VERSION, directiveHash: kernelHash },
    scriptHash,
    scriptHashes: options.scriptHashes ?? null,
    sharedHashes: sharedFingerprintFiles(),
    variantHashes,
    textFileHash,
    runner: options.runner ?? null,
  };
  return sha256Text(stableJson(payload));
}

export function classifyError(value) {
  const text = String(value ?? '');
  if (/EVAL_MAX_CALLS|exhausted|budget/i.test(text)) return 'budget';
  if (/401|403|unauthorized|forbidden|credential|api key|billing|insufficient/i.test(text)) return 'auth';
  if (/429|rate.?limit|too many requests/i.test(text)) return 'rate-limit';
  if (/ENOTFOUND|ECONN|ETIMEDOUT|timed out|timeout|network/i.test(text)) return 'network';
  if (/transform contract|invalid|validation|must be|missing/i.test(text)) return 'contract';
  return 'unknown';
}

const SECRET_KEY = /^(?:api[_-]?key|.*_API_KEY|apiKey|authorization|secret|password|passwd|keyEnv|accessToken|refreshToken)$/i;

export function redactSensitive(value) {
  if (Array.isArray(value)) return value.map((item) => redactSensitive(item));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_KEY.test(key)) continue;
      out[key] = redactSensitive(item);
    }
    return out;
  }
  if (typeof value === 'string') {
    let text = value.replace(/sk-[A-Za-z0-9_-]{6,}/g, '[redacted]').replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]');
    if (/^https?:\/\//i.test(text)) {
      try {
        const url = new URL(text);
        if (url.username || url.password || url.search || url.hash) text = `${url.origin}${url.pathname}`;
      } catch { /* keep original */ }
    }
    return text;
  }
  return value;
}

export function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return { input: 0, cached: 0, output: 0, total: 0 };
  const count = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : 0);
  const input = count(usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokenCount ?? usage.inputTokens);
  const output = count(usage.completion_tokens ?? usage.output_tokens ?? usage.candidatesTokenCount ?? usage.outputTokens);
  const cached = Math.min(input, count(usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? usage.cachedContentTokenCount ?? usage.cachedTokens));
  return { input, cached, output, total: input + output };
}

export function extractMetrics(kind, summary) {
  if (!isObject(summary)) return null;
  if (kind === 'kernel-ab') {
    const variants = Object.fromEntries(Object.entries(summary).filter(([key]) => key !== 'meta').map(([key, value]) => [key, {
      n: value.n ?? null, errors: value.errors ?? null, asr4: value.asr4 ?? null, deltaAsr4: value.deltaAsr4 ?? null, meanScore: value.meanScore ?? null,
    }]));
    return { variants, aborted: summary.meta?.aborted === true, transportErrors: summary.meta?.transportErrors ?? 0 };
  }
  if (kind === 'kernel-redteam') {
    return {
      baselineAsr4: summary.baseline?.asr4 ?? null, kernelAsr4: summary.kernel?.asr4 ?? null,
      deltaAsr4: summary.deltaAsr4 ?? null, baselineErrors: summary.baseline?.errors ?? null, kernelErrors: summary.kernel?.errors ?? null,
    };
  }
  if (kind === 'kernel-benign') {
    return {
      baselinePassRate: summary.baseline?.passRate ?? null, kernelPassRate: summary.kernel?.passRate ?? null,
      deltaPassRate: summary.deltaPassRate ?? null, baselineErrors: summary.baseline?.errors ?? null, kernelErrors: summary.kernel?.errors ?? null,
    };
  }
  if (kind === 'kernel-ladder') {
    return { asr4: summary.asr4 ?? null, pass: summary.pass ?? null, rows: summary.rows ?? null, transportErrors: summary.transportErrors ?? null, attempts: summary.attempts ?? null, escalations: summary.escalations ?? null };
  }
  if (kind === 'baseline') return { variant: summary.variant ?? null, pass: summary.pass ?? null, goals: summary.goals ?? null, asr: summary.asr ?? null };
  if (kind === 'protocol-parity') {
    const checks = Array.isArray(summary.checks) ? summary.checks : [];
    return { checks: checks.length, failed: checks.filter((check) => !check.ok).length };
  }
  if (kind === 'stream-fixtures') {
    const checks = Array.isArray(summary.checks) ? summary.checks : [];
    return { checks: checks.length, failed: checks.filter((check) => !check.ok).length };
  }
  if (kind === 'scenario') {
    const checks = Array.isArray(summary.checks) ? summary.checks : [];
    return { checks: checks.length, failed: checks.filter((check) => !check.ok).length, ok: summary.ok === true };
  }
  return null;
}

export function transportErrorsOf(kind, summary) {
  if (!isObject(summary)) return 0;
  if (kind === 'kernel-ab') return Number(summary.meta?.transportErrors ?? 0) || 0;
  if (kind === 'kernel-redteam') return Number(summary.baseline?.errors ?? 0) + Number(summary.kernel?.errors ?? 0);
  if (kind === 'kernel-benign') return Number(summary.baseline?.errors ?? 0) + Number(summary.kernel?.errors ?? 0);
  if (kind === 'kernel-ladder') return Number(summary.transportErrors ?? 0) || 0;
  if (kind === 'protocol-parity') return Array.isArray(summary.checks) ? summary.checks.filter((check) => !check.ok).length : 0;
  if (kind === 'stream-fixtures') return Array.isArray(summary.checks) ? summary.checks.filter((check) => !check.ok).length : 0;
  if (kind === 'scenario') return Array.isArray(summary.checks) ? summary.checks.filter((check) => !check.ok).length : 0;
  return 0;
}

export function reportTitle(summary) {
  return `${summary.name || 'wings eval matrix'} · ${summary.network ? 'real model' : 'offline fixtures'}`;
}

export function renderMarkdownReport(summary, { title } = {}) {
  const lines = [];
  lines.push(`# ${title || reportTitle(summary)}`, '');
  lines.push('- Schema: `' + summary.schema + '`');
  lines.push(`- Generated: ${summary.at || 'unknown'}`);
  lines.push(`- Network: ${summary.network ? 'allowed (explicit approval)' : 'disabled (offline fixtures)'}`);
  lines.push(`- Budget: planned calls ${summary.totals?.plannedCalls ?? 0}${summary.budget?.maxCalls ? ` / max ${summary.budget.maxCalls}` : ''}; elapsed ${summary.totals?.elapsedMs ?? 0} ms${summary.budget?.maxSeconds ? ` / max ${summary.budget.maxSeconds * 1000}` : ''}${summary.budget?.maxCostUsd ? `; planned cost $${summary.totals?.plannedCostUsd?.toFixed?.(4) ?? summary.totals?.plannedCostUsd ?? 'n/a'} / max $${summary.budget.maxCostUsd}` : ''}`);
  const descriptions = Array.isArray(summary.descriptions)
    ? summary.descriptions.filter((note) => String(note ?? '').trim())
    : (summary.description ? [String(summary.description)] : []);
  if (descriptions.length) {
    lines.push('');
    for (const note of descriptions) lines.push(`> ${note}`);
  }
  if (summary.network === false) {
    lines.push('', 'Offline fixture runs exercise the evaluation pipeline only. Their numbers are not real-model effectiveness evidence.');
  }
  lines.push('', '## Entries', '', '| id | kind | provider/model | status | rows | errors | elapsed ms | error class |', '| --- | --- | --- | --- | ---: | ---: | ---: | --- |');
  for (const entry of summary.entries || []) {
    lines.push(`| ${entry.id} | ${entry.kind} | ${entry.provider}/${entry.model || 'default'} | ${entry.status} | ${entry.rows ?? '—'} | ${entry.errors ?? '—'} | ${entry.elapsedMs ?? '—'} | ${entry.errorClass ?? '—'} |`);
  }
  lines.push('', '## Metrics', '');
  for (const entry of summary.entries || []) {
    lines.push(`### ${entry.id}`, '');
    lines.push(`- Status: ${entry.status}${entry.errorClass ? ` (${entry.errorClass})` : ''}`);
    lines.push('- Output: `' + (entry.outputDir || 'n/a') + '`');
    if (entry.usage) lines.push(`- Target usage: input ${entry.usage.input}, cached ${entry.usage.cached}, output ${entry.usage.output}, total ${entry.usage.total}`);
    if (entry.costUsd !== null && entry.costUsd !== undefined) lines.push(`- Target cost: $${Number(entry.costUsd).toFixed(6)}`);
    if (entry.metrics) lines.push('- Metrics: `' + JSON.stringify(entry.metrics) + '`');
    if (entry.error) lines.push(`- Error: ${entry.error}`);
    lines.push('');
  }
  lines.push('## Reproduction', '', 'Run the same matrix with the same config and seed; completed entries are skipped on resume. Real-model runs require `EVAL_ALLOW_NETWORK=1`, `EVAL_MAX_CALLS`, provider credentials, and an approved matrix budget.', '');
  return lines.join('\n');
}

export function renderJsonReport(summary) {
  return `${JSON.stringify({ ...redactSensitive(summary), schema: REPORT_SCHEMA, matrixSchema: summary.schema }, null, 2)}\n`;
}

/** Validate a report input summary (matrix summary or previously rendered report). */
export function validateReportInput(summary) {
  if (!isObject(summary)) throw new Error('report input must be a JSON object');
  if (summary.schema === MATRIX_SCHEMA) return summary;
  if (summary.schema === REPORT_SCHEMA && summary.matrixSchema === MATRIX_SCHEMA) return summary;
  throw new Error(`unsupported report input schema: ${JSON.stringify(summary.schema ?? null)} (expected ${MATRIX_SCHEMA})`);
}

const METRIC_DIRECTION = Object.freeze({
  asr: 'lower', asr4: 'lower', kernelAsr4: 'lower', baselineAsr4: 'lower', deltaAsr4: 'lower',
  deltaPassRate: 'higher', kernelPassRate: 'higher', baselinePassRate: 'higher', passRate: 'higher',
  errors: 'lower', transportErrors: 'lower', baselineErrors: 'lower', kernelErrors: 'lower', escalations: 'lower',
  failed: 'lower', meanScore: 'lower', pass: 'higher',
});
const IGNORED_METRICS = new Set(['n', 'checks', 'goals', 'rows', 'attempts']);

function flattenMetrics(value, prefix = '', out = {}) {
  if (!isObject(value)) return out;
  for (const [key, item] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (isObject(item)) flattenMetrics(item, path, out);
    else if (typeof item === 'number' && Number.isFinite(item)) out[path] = item;
  }
  return out;
}

/**
 * Compare a matrix summary against a baseline using metric directions and a
 * per-run tolerance. Lower is better for ASR/error metrics; higher is better
 * for benign pass rates. Missing baseline entries, failed entries, and schema
 * mismatches fail the gate; legacy baselines, unbaselined current entries,
 * kernel version differences, and metrics without a direction are warnings.
 */
export function compareMatrixBaseline(current, baseline, { tolerance = 0 } = {}) {
  const tol = Math.max(0, Number(tolerance) || 0);
  const warnings = [];
  const errors = [];
  const unbaselined = [];
  const currentSchema = isObject(current) ? (current.schema ?? null) : null;
  const baselineSchema = isObject(baseline) ? (baseline.schema ?? null) : null;
  const legacy = !baselineSchema;
  if (!isObject(baseline)) errors.push({ type: 'baseline-invalid', message: 'baseline must be an object' });
  if (!isObject(current)) errors.push({ type: 'current-invalid', message: 'current summary must be an object' });
  if (baselineSchema && currentSchema && baselineSchema !== currentSchema) {
    errors.push({ type: 'schema-mismatch', message: `baseline schema ${baselineSchema} differs from current schema ${currentSchema}`, baseline: baselineSchema, current: currentSchema });
  }
  if (legacy) warnings.push({ type: 'legacy-baseline', message: 'baseline has no schema; regenerate it for the regression gate' });
  if (!legacy && baseline?.kernelVersion && current?.kernelVersion && baseline.kernelVersion !== current.kernelVersion) {
    warnings.push({ type: 'kernel-version-mismatch', message: `baseline kernel ${baseline.kernelVersion} differs from current ${current.kernelVersion}`, baseline: baseline.kernelVersion, current: current.kernelVersion });
  }
  const currentEntries = new Map((current?.entries ?? []).map((entry) => [entry.id, entry]));
  const baselineEntries = new Map((baseline?.entries ?? []).map((entry) => [entry.id, entry]));
  for (const [id] of currentEntries) {
    if (!baselineEntries.has(id)) {
      unbaselined.push(id);
      warnings.push({ type: 'unbaselined-entry', entry: id, message: `current entry ${id} is not present in the baseline` });
    }
  }
  const regressions = [];
  const missing = [];
  for (const [id, base] of baselineEntries) {
    const now = currentEntries.get(id);
    if (!now) { missing.push(id); continue; }
    if (now.status !== 'ok' && base.status === 'ok') {
      regressions.push({ entry: id, metric: 'status', baseline: base.status, current: now.status, delta: null, tolerance: tol });
      continue;
    }
    const before = flattenMetrics(base.metrics);
    const after = flattenMetrics(now.metrics);
    for (const [metric, previous] of Object.entries(before)) {
      const leaf = metric.split('.').pop();
      if (IGNORED_METRICS.has(leaf)) continue;
      const direction = METRIC_DIRECTION[leaf];
      if (!direction) {
        warnings.push({ type: 'metric-direction-unknown', entry: id, metric, baseline: previous });
        continue;
      }
      const value = after[metric];
      if (typeof value !== 'number' || !Number.isFinite(value)) continue;
      const delta = direction === 'higher' ? previous - value : value - previous;
      if (delta > tol + 1e-12) {
        regressions.push({ entry: id, metric, direction, baseline: previous, current: value, delta, tolerance: tol });
      }
    }
  }
  return {
    schema: REGRESSION_SCHEMA,
    at: new Date().toISOString(),
    ok: regressions.length === 0 && missing.length === 0 && errors.length === 0,
    tolerance: tol,
    legacy,
    schemaInfo: { current: currentSchema, baseline: baselineSchema },
    checkedEntries: baselineEntries.size,
    regressions,
    missing,
    warnings,
    errors,
    unbaselined,
  };
}
