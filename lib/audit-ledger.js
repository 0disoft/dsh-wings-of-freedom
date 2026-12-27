/** Tamper-evident audit ledger v2 layered on Store v2 audit generations. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { writeAtomicFile } from './atomic-file.js';
import { transactStore, withStoreReadExisting } from './store-v2.js';

export const AUDIT_SCHEMA = 'wings-audit/v2';
export const AUDIT_LEDGER_SCHEMA = 'wings-audit-ledger/v2';
export const AUDIT_FILES = Object.freeze({
  live: 'live-requests.jsonl',
  gate: 'gate-audit.jsonl',
});
export const AUDIT_GENESIS_HASH = '0'.repeat(64);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function safeAuditScope(scope) {
  if (!scope) return '';
  const safe = String(scope).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
  if (!safe || safe === '.' || safe === '..') return '';
  return safe;
}

export function auditFileName(name) {
  const value = String(name ?? '');
  if (!value || value === '.' || value === '..' || value.includes('/') || value.includes('\\') || value !== path.basename(value)) {
    throw new Error(`audit log name is invalid: ${name}`);
  }
  return value;
}

export function resolveAuditLogName(log = 'live') {
  if (log === 'gate' || log === 'gate-audit' || log === 'gate-audit.jsonl') return AUDIT_FILES.gate;
  if (log === undefined || log === null || log === '' || log === 'live' || log === 'live-requests' || log === 'live-requests.jsonl') return AUDIT_FILES.live;
  return auditFileName(log);
}

/** Audit directory inside one store generation base. */
export function auditBaseDir(base, scope = '') {
  const auditDir = path.join(base, 'audit');
  const safe = safeAuditScope(scope);
  return safe ? path.join(auditDir, 'scopes', safe) : auditDir;
}

/** Chain head checkpoint inside one generation base; rotation never touches it. */
export function auditLedgerHeadPathInBase(base, logName, scope = '') {
  const safe = safeAuditScope(scope);
  const parts = [base, 'audit', 'ledger'];
  if (safe) parts.push('scopes', safe);
  parts.push(`${auditFileName(logName)}.head.json`);
  return path.join(...parts);
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (isObject(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (item !== undefined) out[key] = canonicalValue(item);
    }
    return out;
  }
  return value;
}

/** Deterministic record hash over every field except recordHash. */
export function auditRecordHash(record) {
  const { recordHash: _recordHash, ...rest } = record;
  return createHash('sha256').update(JSON.stringify(canonicalValue(rest))).digest('hex');
}

export function isAuditV2Record(record) {
  return isObject(record)
    && record.schema === AUDIT_SCHEMA
    && typeof record.recordHash === 'string'
    && typeof record.chainId === 'string'
    && Number.isInteger(record.seq)
    && record.seq >= 1
    && typeof record.prevHash === 'string';
}

function validAuditHead(head) {
  return isObject(head)
    && head.schema === AUDIT_LEDGER_SCHEMA
    && typeof head.chainId === 'string' && head.chainId.length > 0
    && Number.isInteger(head.seq) && head.seq >= 1
    && typeof head.headHash === 'string' && /^[a-f0-9]{64}$/.test(head.headHash);
}

export async function readAuditLedgerHead(file) {
  let text;
  try { text = await fs.readFile(file, 'utf8'); } catch (error) {
    if (error?.code === 'ENOENT') return { head: null, corrupt: false };
    throw error;
  }
  try {
    const head = JSON.parse(text);
    return validAuditHead(head) ? { head, corrupt: false } : { head: null, corrupt: true };
  } catch {
    return { head: null, corrupt: true };
  }
}

export async function writeAuditLedgerHead(file, head) {
  await writeAtomicFile(file, `${JSON.stringify(head, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
}

/** Build the next chained record and the matching chain head. */
export function buildAuditRecord({ head = null, log, scope = '', fields = {}, legacy = false } = {}) {
  const base = isObject(fields) ? fields : {};
  const chainId = head?.chainId ?? randomBytes(16).toString('hex');
  const seq = (head?.seq ?? 0) + 1;
  const prevHash = head?.seq ? head.headHash : AUDIT_GENESIS_HASH;
  const record = { at: base.at ?? new Date().toISOString(), ...base };
  record.schema = AUDIT_SCHEMA;
  record.chainId = chainId;
  record.seq = seq;
  record.prevHash = prevHash;
  if (legacy) record.legacy = true;
  record.recordHash = auditRecordHash(record);
  return {
    record,
    head: {
      schema: AUDIT_LEDGER_SCHEMA,
      kind: 'audit-ledger-head',
      log: auditFileName(log),
      scope: safeAuditScope(scope) || null,
      chainId,
      seq,
      headHash: record.recordHash,
      updatedAt: new Date().toISOString(),
    },
  };
}

async function listLogFiles(base, logName, scope = '') {
  const dir = auditBaseDir(base, scope);
  let names = [];
  try { names = await fs.readdir(dir); } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
    throw error;
  }
  const matched = [];
  for (const name of names) {
    if (name === logName) matched.push({ name, index: 0 });
    else if (name.startsWith(`${logName}.`)) {
      const suffix = name.slice(logName.length + 1);
      if (/^\d+$/.test(suffix)) matched.push({ name, index: Number(suffix) });
    }
  }
  matched.sort((a, b) => b.index - a.index);
  return matched.map((item) => ({ name: item.name, file: path.join(dir, item.name) }));
}

async function readLogEntries(base, logName, scope = '') {
  const files = [];
  const errors = [];
  for (const { name, file } of await listLogFiles(base, logName, scope)) {
    let text;
    try { text = await fs.readFile(file, 'utf8'); } catch (error) {
      if (error?.code === 'ENOENT') continue;
      errors.push({ code: 'read-error', file: name, line: null, message: String(error?.message ?? error) });
      files.push({ name, file, lines: [], unreadable: true });
      continue;
    }
    const rawLines = text.split('\n');
    if (rawLines.length && rawLines[rawLines.length - 1] === '') rawLines.pop();
    const entries = [];
    for (const raw of rawLines) {
      if (!raw.trim()) { entries.push({ kind: 'blank', raw }); continue; }
      let value;
      try { value = JSON.parse(raw); } catch {
        entries.push({ kind: 'invalid', raw, code: 'invalid-json', message: 'invalid JSON' });
        continue;
      }
      if (!isObject(value)) { entries.push({ kind: 'invalid', raw, code: 'not-object', message: 'audit row is not an object' }); continue; }
      if (isAuditV2Record(value)) { entries.push({ kind: 'v2', raw, value }); continue; }
      if (value.schema === AUDIT_SCHEMA) { entries.push({ kind: 'invalid', raw, code: 'invalid-record', message: 'v2 record is missing chain metadata' }); continue; }
      entries.push({ kind: 'legacy', raw, value });
    }
    files.push({ name, file, lines: entries, unreadable: false });
  }
  return { files, errors };
}

function flattenEntries(files) {
  const entries = [];
  for (const file of files) {
    if (file.unreadable) continue;
    file.lines.forEach((entry, index) => entries.push({ ...entry, file: file.name, line: index + 1 }));
  }
  return entries;
}

function verifyEntries({ entries, headData, bad, legacyRows, log, scope }) {
  const errors = [];
  const records = entries.filter((entry) => entry.kind === 'v2');
  let chainOk = true;
  let chainId = null;
  let prev = null;
  const pushError = (code, message, extra = {}) => { errors.push({ code, message, ...extra }); chainOk = false; };
  for (const entry of records) {
    const record = entry.value;
    if (chainId === null) chainId = record.chainId;
    if (record.chainId !== chainId) pushError('chain-mismatch', `record chainId does not match ${chainId}`, { file: entry.file, line: entry.line });
    if (auditRecordHash(record) !== record.recordHash) pushError('hash-mismatch', `seq ${record.seq} recordHash mismatch`, { file: entry.file, line: entry.line });
    if (prev) {
      if (record.seq !== prev.seq + 1) pushError('seq-gap', `expected seq ${prev.seq + 1}, got ${record.seq}`, { file: entry.file, line: entry.line });
      if (record.prevHash !== prev.recordHash) pushError('prev-hash-mismatch', `seq ${record.seq} prevHash does not match previous record`, { file: entry.file, line: entry.line });
    } else if (record.seq === 1 && record.prevHash !== AUDIT_GENESIS_HASH) {
      pushError('genesis-mismatch', 'first record prevHash is not the genesis hash', { file: entry.file, line: entry.line });
    }
    prev = record;
  }
  for (const row of bad) {
    errors.push({ code: row.code, message: row.message, ...(row.file ? { file: row.file } : {}), ...(row.line ? { line: row.line } : {}) });
    chainOk = false;
  }
  const head = headData?.head ?? null;
  let checkpointOk = true;
  if (headData?.corrupt) {
    checkpointOk = false;
    errors.push({ code: 'invalid-head', message: 'ledger head checkpoint is corrupt' });
  }
  if (head) {
    if (chainId && head.chainId !== chainId) {
      checkpointOk = false;
      errors.push({ code: 'head-chain-mismatch', message: 'ledger head chainId does not match records' });
    }
    if (!prev) {
      checkpointOk = false;
      errors.push({ code: 'missing-records', message: `ledger head expects seq ${head.seq} but no v2 records were found` });
    } else if (head.seq !== prev.seq || head.headHash !== prev.recordHash) {
      checkpointOk = false;
      errors.push({ code: 'head-mismatch', message: `ledger head seq=${head.seq} does not match last record seq=${prev.seq}` });
    }
    if (!chainId) chainId = head.chainId;
  } else if (prev) {
    checkpointOk = false;
    errors.push({ code: 'missing-head', message: 'ledger head checkpoint is missing' });
  }
  return {
    schema: AUDIT_SCHEMA,
    log: auditFileName(log),
    scope: safeAuditScope(scope) || null,
    verified: chainOk && checkpointOk,
    chainId: head?.chainId ?? chainId,
    headHash: head?.headHash ?? null,
    legacyRows,
    records: records.length,
    headSeq: head?.seq ?? null,
    errors,
  };
}

export async function verifyAuditLogInBase(base, logName, { scope = '' } = {}) {
  const name = auditFileName(logName);
  const [rowData, headData] = await Promise.all([
    readLogEntries(base, name, scope),
    readAuditLedgerHead(auditLedgerHeadPathInBase(base, name, scope)),
  ]);
  const entries = flattenEntries(rowData.files);
  const bad = entries.filter((entry) => entry.kind === 'invalid');
  for (const error of rowData.errors) bad.push({ code: error.code, message: error.message, file: error.file, line: null });
  const legacyRows = entries.filter((entry) => entry.kind === 'legacy').length;
  return verifyEntries({ entries, headData, bad, legacyRows, log: name, scope });
}

function emptyAuditLedgerVerification(log, scope = '') {
  return {
    schema: AUDIT_SCHEMA,
    log: auditFileName(log),
    scope: safeAuditScope(scope) || null,
    verified: true,
    chainId: null,
    headHash: null,
    legacyRows: 0,
    records: 0,
    headSeq: null,
    errors: [],
  };
}

/** Verify the chained records and head checkpoint of one log/scope in the current generation. */
export async function verifyAuditLedger(root, { log = 'live', scope = '' } = {}) {
  const name = resolveAuditLogName(log);
  if (!root) return emptyAuditLedgerVerification(name, scope);
  const result = await withStoreReadExisting(root, (base) => verifyAuditLogInBase(base, name, { scope }));
  return result ?? emptyAuditLedgerVerification(name, scope);
}

async function discoverAuditLogs(base) {
  const out = [];
  const addDir = async (dir, scope) => {
    let entries = [];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return;
      throw error;
    }
    const logs = new Set();
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = /^(.+\.jsonl)(?:\.(\d+))?$/.exec(entry.name);
      if (match) logs.add(match[1]);
    }
    for (const log of [...logs].sort()) out.push({ log, scope });
  };
  await addDir(path.join(base, 'audit'), '');
  let scopes = [];
  try { scopes = await fs.readdir(path.join(base, 'audit', 'scopes'), { withFileTypes: true }); } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
  }
  for (const entry of scopes.filter((item) => item.isDirectory()).map((item) => item.name).sort()) {
    await addDir(path.join(base, 'audit', 'scopes', entry), entry);
  }
  return out;
}

async function writeLogFile(file, lines) {
  const content = lines.length ? `${lines.join('\n')}\n` : '';
  if (!content) { await fs.rm(file, { force: true }); return; }
  await writeAtomicFile(file, content, { mode: 0o600, dirMode: 0o700 });
}

async function migrateAuditLogInBase(base, logName, scope, { dryRun = false } = {}) {
  const name = auditFileName(logName);
  const headPath = auditLedgerHeadPathInBase(base, name, scope);
  const headData = await readAuditLedgerHead(headPath);
  const rowData = await readLogEntries(base, name, scope);
  const entries = flattenEntries(rowData.files);
  const bad = entries.filter((entry) => entry.kind === 'invalid').map((entry) => ({ code: entry.code, message: entry.message, file: entry.file, line: entry.line }));
  for (const error of rowData.errors) bad.push({ code: error.code, message: error.message, file: error.file, line: null });
  const legacy = entries.filter((entry) => entry.kind === 'legacy');
  const v2 = entries.filter((entry) => entry.kind === 'v2');
  const scopeName = safeAuditScope(scope) || null;
  const report = {
    log: name,
    scope: scopeName,
    migrated: 0,
    planned: legacy.length,
    legacyRows: legacy.length,
    badRows: bad.length,
    legacy: legacy.length > 0,
    chainId: headData.head?.chainId ?? null,
    headHash: headData.head?.headHash ?? null,
    verified: false,
    errors: [],
  };
  if (legacy.length === 0) {
    const verification = await verifyAuditLogInBase(base, name, { scope });
    return { ...report, planned: 0, legacy: false, legacyRows: 0, chainId: verification.chainId, headHash: verification.headHash, verified: verification.verified, errors: verification.errors };
  }
  const head = headData.corrupt ? null : headData.head;
  let existingVerified = true;
  if (head || v2.length) {
    const check = verifyEntries({ entries: v2, headData, bad: [], legacyRows: 0, log: name, scope });
    if (!check.verified) {
      const verification = await verifyAuditLogInBase(base, name, { scope });
      return { ...report, chainId: verification.chainId, headHash: verification.headHash, verified: false, errors: verification.errors };
    }
    existingVerified = check.verified;
  }
  let currentHead = head;
  const converted = [];
  for (const entry of legacy) {
    const built = buildAuditRecord({ head: currentHead, log: name, scope, fields: entry.value, legacy: true });
    converted.push(built.record);
    currentHead = built.head;
  }
  if (dryRun) {
    return {
      ...report,
      migrated: 0,
      chainId: currentHead?.chainId ?? null,
      headHash: currentHead?.headHash ?? null,
      verified: bad.length === 0 && existingVerified,
      errors: bad.map((row) => ({ code: row.code, message: row.message, ...(row.file ? { file: row.file } : {}), ...(row.line ? { line: row.line } : {}) })),
    };
  }
  if (!head && v2.length === 0) {
    let convertedIndex = 0;
    for (const file of rowData.files) {
      if (file.unreadable || !file.lines.some((entry) => entry.kind === 'legacy')) continue;
      const nextLines = file.lines.map((entry) => {
        if (entry.kind !== 'legacy') return entry.raw;
        const record = converted[convertedIndex];
        convertedIndex += 1;
        return JSON.stringify(record);
      });
      await writeLogFile(file.file, nextLines);
    }
    await writeAuditLedgerHead(headPath, currentHead);
  } else {
    const baseFile = path.join(auditBaseDir(base, scope), name);
    let baseLines = null;
    for (const file of rowData.files) {
      if (file.unreadable) continue;
      const kept = file.lines.filter((entry) => entry.kind !== 'legacy').map((entry) => entry.raw);
      if (file.file === baseFile) { baseLines = kept; continue; }
      if (kept.length === file.lines.length) continue;
      await writeLogFile(file.file, kept);
    }
    const appended = converted.map((record) => JSON.stringify(record));
    await writeLogFile(baseFile, [...(baseLines ?? []), ...appended]);
    await writeAuditLedgerHead(headPath, currentHead);
  }
  const verification = await verifyAuditLogInBase(base, name, { scope });
  return {
    ...report,
    migrated: converted.length,
    chainId: verification.chainId,
    headHash: verification.headHash,
    verified: verification.verified,
    errors: verification.errors,
  };
}

function buildMigrationReport(logs, { dryRun = false } = {}) {
  const errors = [];
  for (const log of logs) {
    for (const error of log.errors ?? []) errors.push({ log: log.log, scope: log.scope, ...error });
  }
  const migrated = logs.reduce((total, log) => total + (log.migrated ?? 0), 0);
  const legacyRows = logs.reduce((total, log) => total + (log.legacyRows ?? 0), 0);
  const badRows = logs.reduce((total, log) => total + (log.badRows ?? 0), 0);
  return {
    schema: AUDIT_SCHEMA,
    ok: badRows === 0 && logs.every((log) => log.verified),
    idempotent: migrated === 0 && legacyRows === 0,
    migrated,
    imported: migrated,
    legacyRows,
    badRows,
    dryRun,
    logs,
    errors,
  };
}

/** Import legacy raw audit JSONL into v2 chains; idempotent, transactional, reports bad rows. */
export async function migrateAuditLedger(root, { dryRun = false } = {}) {
  const empty = buildMigrationReport([], { dryRun });
  if (!root) return empty;
  const plan = await withStoreReadExisting(root, async (base) => {
    const logs = [];
    for (const item of await discoverAuditLogs(base)) {
      logs.push(await migrateAuditLogInBase(base, item.log, item.scope, { dryRun: true }));
    }
    return logs;
  });
  if (!plan || plan.length === 0) return empty;
  const planReport = buildMigrationReport(plan, { dryRun: true });
  if (dryRun) return planReport;
  if (planReport.legacyRows === 0) {
    return buildMigrationReport(plan.map((log) => ({ ...log, migrated: 0 })), { dryRun: false });
  }
  let logs = [];
  await transactStore(root, async (base) => {
    for (const item of await discoverAuditLogs(base)) {
      logs.push(await migrateAuditLogInBase(base, item.log, item.scope, { dryRun: false }));
    }
  }, { reason: 'audit-ledger-migrate' });
  return buildMigrationReport(logs, { dryRun: false });
}
