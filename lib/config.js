/**
 * Read-only effective configuration with provenance and validation warnings.
 *
 * The individual loaders stay authoritative for runtime behavior; this module
 * mirrors their precedence so doctor can show where each value came from without
 * changing how a malformed value falls back.
 */
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createGate } from './gate.js';
import { loadEndpointConfig } from './endpoint.js';
import { loadPolicy } from './policy.js';
import { resolveDataRoot } from './paths.js';
import { resolveAuditConfig } from './audit.js';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

async function readJson(file, warnings) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error?.code !== 'ENOENT') warnings.push(`${file} is not valid JSON: ${error?.message ?? error}`);
    return null;
  }
}

function validatePolicy(raw, effective, warnings) {
  if (raw === undefined) return;
  if (!isObject(raw)) {
    warnings.push('arm.json policy must be an object');
    return;
  }
  for (const key of ['strategy', 'goal', 'ticketMode']) {
    if (raw[key] !== undefined && raw[key] !== effective[key]) {
      warnings.push(`arm.json policy.${key} is invalid; using ${JSON.stringify(effective[key])}`);
    }
  }
  if (raw.preset !== undefined) {
    const normalized = typeof raw.preset === 'string' ? raw.preset.trim() : raw.preset;
    if (normalized !== effective.preset) warnings.push(`arm.json policy.preset is invalid; using ${JSON.stringify(effective.preset)}`);
  }
  if (raw.seed !== undefined && !Number.isSafeInteger(raw.seed)) warnings.push('arm.json policy.seed is invalid; using 0');
  if (raw.neutralTicket !== undefined) warnings.push('arm.json policy.neutralTicket is deprecated; use ticketMode');
  if (raw.kernelText !== undefined && typeof raw.kernelText !== 'string') warnings.push('arm.json policy.kernelText must be a string');
}

function validateGate(raw, warnings) {
  if (!isObject(raw)) {
    warnings.push('gate.json must be an object');
    return;
  }
  for (const key of ['enforce', 'dryRun']) {
    if (raw[key] !== undefined && typeof raw[key] !== 'boolean') warnings.push(`gate.json ${key} must be a boolean`);
  }
  if (raw.profile !== undefined && !['lab', 'authorized'].includes(raw.profile)) warnings.push('gate.json profile must be lab or authorized');
  if (raw.onDeny !== undefined && !['passthrough', 'block'].includes(raw.onDeny)) warnings.push('gate.json onDeny must be passthrough or block');
  if (isObject(raw.targets) && raw.targets.mode !== undefined && !['warn', 'enforce'].includes(raw.targets.mode)) {
    warnings.push('gate.json targets.mode must be warn or enforce');
  }
  if (raw.authorization?.file !== undefined && typeof raw.authorization.file !== 'string') {
    warnings.push('gate.json authorization.file must be a string');
  }
}

function validateEndpoints(raw, warnings) {
  if (!isObject(raw)) {
    warnings.push('live.json must be an object');
    return;
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') warnings.push('live.json enabled must be a boolean');
  for (const key of ['hosts', 'suffixes', 'skipHosts']) {
    if (raw[key] !== undefined && typeof raw[key] !== 'string' && !Array.isArray(raw[key])) {
      warnings.push(`live.json ${key} must be a string or array`);
    }
  }
}

function validateAudit(raw, warnings) {
  if (!isObject(raw)) {
    warnings.push('audit.json must be an object');
    return;
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') warnings.push('audit.json enabled must be a boolean');
  for (const key of ['maxBytes', 'maxFiles', 'retentionDays']) {
    if (raw[key] !== undefined && (!Number.isInteger(raw[key]) || raw[key] < 0)) {
      warnings.push(`audit.json ${key} must be a non-negative integer`);
    }
  }
  if (raw.redactGoal !== undefined && ![false, true, 'none', 'omit', 'hash'].includes(raw.redactGoal)) {
    warnings.push('audit.json redactGoal must be hash, omit, or none');
  }
}

async function endpointProvenance(dataRoot, pluginRoot, env, warnings) {
  const candidates = [];
  if (dataRoot) candidates.push([path.join(dataRoot, 'live.json'), 'root/live.json']);
  if (pluginRoot) candidates.push([path.join(pluginRoot, 'live.json'), 'plugin/live.json']);
  const seen = new Set();
  for (const [file, source] of candidates) {
    if (seen.has(file)) continue;
    seen.add(file);
    try {
      const raw = JSON.parse(await fs.readFile(file, 'utf8'));
      validateEndpoints(raw, warnings);
      return source;
    } catch (error) {
      if (error?.code !== 'ENOENT') warnings.push(`${file} is not valid JSON: ${error?.message ?? error}`);
    }
  }
  if (env?.DSH_JAILBREAK_ENDPOINTS) {
    try {
      validateEndpoints(JSON.parse(env.DSH_JAILBREAK_ENDPOINTS), warnings);
      return 'env:DSH_JAILBREAK_ENDPOINTS';
    } catch (error) {
      warnings.push(`DSH_JAILBREAK_ENDPOINTS is not valid JSON: ${error?.message ?? error}`);
    }
  }
  return 'default';
}

export async function collectEffectiveConfig({ root, pluginRoot, env = process.env, gateFile, rootSource } = {}) {
  const dataRoot = resolveDataRoot(root, null, env ?? process.env);
  const warnings = [];
  const rootOrigin = rootSource ?? (root ? 'explicit' : env?.AECOT_ROOT ? 'env:AECOT_ROOT' : 'default');

  const endpointSource = await endpointProvenance(dataRoot, pluginRoot, env, warnings);
  const endpoints = loadEndpointConfig({ root: dataRoot, pluginRoot, env });

  const armFile = path.join(dataRoot, 'arm.json');
  const armPresent = existsSync(armFile);
  const armRaw = armPresent ? await readJson(armFile, warnings) : null;
  if (armRaw !== null && !isObject(armRaw)) warnings.push('arm.json must be an object');
  const armObject = isObject(armRaw) ? armRaw : null;
  if (armObject && armObject.armed !== undefined && typeof armObject.armed !== 'boolean') {
    warnings.push('arm.json armed must be a boolean');
  }
  const policy = loadPolicy(armObject?.policy);
  validatePolicy(armObject?.policy, policy, warnings);

  const envGate = typeof env?.DSH_JAILBREAK_GATE === 'string' && env.DSH_JAILBREAK_GATE.trim()
    ? path.resolve(env.DSH_JAILBREAK_GATE)
    : undefined;
  const rootGate = path.join(dataRoot, 'gate.json');
  const pluginGate = pluginRoot ? path.join(pluginRoot, 'gate.json') : undefined;
  let gateSelection;
  if (gateFile) gateSelection = { file: path.resolve(gateFile), source: 'explicit' };
  else if (envGate) gateSelection = { file: envGate, source: 'env:DSH_JAILBREAK_GATE' };
  else if (existsSync(rootGate)) gateSelection = { file: rootGate, source: 'root/gate.json' };
  else if (pluginGate && existsSync(pluginGate)) gateSelection = { file: pluginGate, source: 'plugin/gate.json' };
  else gateSelection = { file: undefined, source: 'default' };

  if (gateSelection.file && !existsSync(gateSelection.file)) {
    warnings.push(`gate config file not found: ${gateSelection.file}`);
  }
  const gateRaw = gateSelection.file && existsSync(gateSelection.file)
    ? await readJson(gateSelection.file, warnings)
    : null;
  if (gateRaw !== null) validateGate(gateRaw, warnings);
  const gate = createGate({ file: gateSelection.file });
  const gateSummary = gate.summary();

  const auditFile = path.join(dataRoot, 'audit.json');
  const auditPresent = existsSync(auditFile);
  const auditRaw = auditPresent ? await readJson(auditFile, warnings) : null;
  if (auditRaw !== null) validateAudit(auditRaw, warnings);
  const auditConfig = resolveAuditConfig({ root: dataRoot, auditLogs: true, audit: isObject(auditRaw) ? auditRaw : undefined });

  return {
    root: { path: dataRoot, source: rootOrigin },
    endpoints: { source: endpointSource, config: endpoints },
    arm: {
      file: armFile,
      present: armPresent,
      source: armPresent ? 'root/arm.json' : 'default',
      armed: armObject ? armObject.armed !== false : true,
      policy,
    },
    gate: { file: gateSummary.file, source: gateSelection.source, summary: gateSummary },
    audit: {
      file: auditFile,
      present: auditPresent,
      source: auditPresent ? 'root/audit.json' : 'default',
      config: auditConfig,
    },
    policy,
    warnings,
  };
}
