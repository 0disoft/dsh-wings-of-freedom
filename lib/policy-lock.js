/** Reproducible policy pack lockfile (`wings-policy-lock.json`). */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const POLICY_LOCK_FILE = 'wings-policy-lock.json';
export const POLICY_LOCK_SCHEMA = 'wings-policy-lock/v1';

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function packHash(pack) {
  return sha256(canonical({
    schema: pack.schema,
    id: pack.id,
    version: pack.version,
    rules: pack.rules,
    categories: pack.categories,
    scope: pack.scope,
    policy: pack.policy,
    ...(pack.limits ? { limits: pack.limits } : {}),
  }));
}

function relativeFile(root, file) {
  if (!file) return null;
  const resolved = path.isAbsolute(file) ? file : path.resolve(root ?? process.cwd(), file);
  if (!root) return resolved;
  const relative = path.relative(root, resolved);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative.split(path.sep).join('/') : resolved;
}

export function lockEntry(root, pack) {
  if (!pack || typeof pack !== 'object') return null;
  const file = typeof pack.file === 'string' && pack.file ? (path.isAbsolute(pack.file) ? pack.file : path.resolve(root ?? process.cwd(), pack.file)) : null;
  let digest = null;
  if (file && fs.existsSync(file)) {
    try { digest = sha256(fs.readFileSync(file)); } catch { digest = null; }
  }
  if (!digest) digest = packHash(pack);
  return {
    id: pack.id ?? 'builtin',
    version: pack.version ?? null,
    schema: pack.schema ?? null,
    source: pack.source ?? null,
    file: relativeFile(root, file),
    sha256: digest,
  };
}

export function createPolicyLock(root, snapshot) {
  const pack = snapshot?.policyPack;
  if (!pack) throw new Error('no policy pack is configured');
  const extendsList = Array.isArray(pack.composition?.extends) ? pack.composition.extends : [];
  const chain = extendsList.map((item) => ({ id: item.id ?? null, version: item.version ?? null }));
  const extendHashes = extendsList.map((item) => ({
    id: item.id ?? null,
    version: item.version ?? null,
    ...(typeof item.key === 'string' && path.isAbsolute(item.key) && fs.existsSync(item.key) ? { file: relativeFile(root, item.key) } : {}),
    sha256: item.sha256 ?? null,
  }));
  return {
    schema: POLICY_LOCK_SCHEMA,
    lockedAt: new Date().toISOString(),
    pack: lockEntry(root, pack),
    extends: chain,
    extendHashes,
  };
}

export function readPolicyLock(root) {
  const file = root ? path.join(root, POLICY_LOCK_FILE) : null;
  if (!file) return { file: null, present: false, lock: null, error: null };
  try {
    const lock = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { file, present: true, lock, error: null };
  } catch (error) {
    if (error?.code === 'ENOENT') return { file, present: false, lock: null, error: null };
    return { file, present: true, lock: null, error: `wings-policy-lock.json is not valid JSON: ${error?.message ?? error}` };
  }
}

export function verifyPolicyLock(root, snapshot) {
  const found = readPolicyLock(root);
  if (!found.present) return { present: false, ok: null, status: 'absent', file: found.file, lock: null, current: lockEntry(root, snapshot?.policyPack), warnings: [] };
  const warnings = [];
  if (found.error) {
    warnings.push(found.error);
    return { present: true, ok: false, status: 'invalid', file: found.file, lock: null, current: lockEntry(root, snapshot?.policyPack), warnings };
  }
  const lock = found.lock;
  if (!lock || lock.schema !== POLICY_LOCK_SCHEMA || !lock.pack) {
    warnings.push(`wings-policy-lock.json schema must be ${POLICY_LOCK_SCHEMA}`);
    return { present: true, ok: false, status: 'invalid', file: found.file, lock, current: lockEntry(root, snapshot?.policyPack), warnings };
  }
  const current = lockEntry(root, snapshot?.policyPack);
  for (const key of ['id', 'version', 'sha256']) {
    if (lock.pack[key] !== current?.[key]) {
      warnings.push(`policy lock mismatch for pack ${key}: locked=${JSON.stringify(lock.pack[key])} current=${JSON.stringify(current?.[key])}`);
    }
  }
  const currentExtends = Array.isArray(snapshot?.policyPack?.composition?.extends) ? snapshot.policyPack.composition.extends : [];
  if (Array.isArray(lock.extendHashes)) {
    if (lock.extendHashes.length !== currentExtends.length) {
      warnings.push(`policy lock mismatch for extends length: locked=${lock.extendHashes.length} current=${currentExtends.length}`);
    } else {
      for (let index = 0; index < currentExtends.length; index += 1) {
        const locked = lock.extendHashes[index] ?? {};
        const live = currentExtends[index] ?? {};
        for (const key of ['id', 'version']) {
          if (locked[key] !== live[key]) warnings.push(`policy lock mismatch for extends[${index}].${key}: locked=${JSON.stringify(locked[key])} current=${JSON.stringify(live[key])}`);
        }
        if (locked.sha256 !== undefined && locked.sha256 !== live.sha256) {
          warnings.push(`policy lock mismatch for extends[${index}] ${live.id ?? ''}: locked=${JSON.stringify(locked.sha256)} current=${JSON.stringify(live.sha256)}`);
        }
        if (locked.file !== undefined) {
          const lockedFile = relativeFile(root, locked.file);
          const liveFile = typeof live.key === 'string' && path.isAbsolute(live.key) ? relativeFile(root, live.key) : null;
          if (lockedFile !== liveFile) warnings.push(`policy lock mismatch for extends[${index}] file: locked=${JSON.stringify(locked.file)} current=${JSON.stringify(liveFile)}`);
        }
      }
    }
  } else if (Array.isArray(lock.extends)) {
    const lockedIds = lock.extends.map((item) => `${item?.id ?? ''}@${item?.version ?? ''}`).join(',');
    const liveIds = currentExtends.map((item) => `${item?.id ?? ''}@${item?.version ?? ''}`).join(',');
    if (lockedIds !== liveIds) warnings.push(`policy lock mismatch for extends chain: locked=${lockedIds} current=${liveIds}`);
  }
  return { present: true, ok: warnings.length === 0, status: warnings.length ? 'mismatch' : 'ok', file: found.file, lock, current, warnings };
}

export function writePolicyLock(root, snapshot) {
  if (!root) throw new Error('data root is required to write a policy lock');
  const file = path.join(root, POLICY_LOCK_FILE);
  const lock = createPolicyLock(root, snapshot);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(lock, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, file);
  return { file, lock };
}

/** Capture the lock file bytes so a failed atomic change can restore it. */
export function snapshotPolicyLock(root) {
  const file = root ? path.join(root, POLICY_LOCK_FILE) : null;
  if (!file) return { file: null, present: false, content: null };
  try {
    return { file, present: true, content: fs.readFileSync(file, 'utf8') };
  } catch (error) {
    if (error?.code === 'ENOENT') return { file, present: false, content: null };
    return { file, present: false, content: null, error: String(error?.message ?? error) };
  }
}

/** Restore a snapshot produced by snapshotPolicyLock (or remove a newly created lock). */
export function restorePolicyLock(snapshot) {
  if (!snapshot?.file) return;
  if (snapshot.error) throw new Error(`cannot restore policy lock: ${snapshot.error}`);
  if (snapshot.present && typeof snapshot.content === 'string') {
    fs.mkdirSync(path.dirname(snapshot.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(snapshot.file, snapshot.content, { encoding: 'utf8', mode: 0o600 });
    return;
  }
  try { fs.rmSync(snapshot.file, { force: true }); } catch { /* best effort */ }
}
