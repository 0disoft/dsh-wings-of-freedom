/** Durable instance presence records stored under <root>/store/v2/state/instances/. */
import fs from 'node:fs';
import path from 'node:path';
import {
  isObject,
  listStateFilesSync,
  readStateJsonSync,
  removeStatePathSync,
  sha256,
  statePath,
  withStateLockSync,
  writeStateJsonSync,
} from './core.js';

export const INSTANCE_SCHEMA = 'wings-instance/v2';
export const INSTANCE_VERSION = 2;
export const INSTANCE_DIR = 'instances';

function presenceId(id) {
  const value = String(id ?? '').trim();
  if (!value) throw new Error('instance presence requires an id');
  return value;
}

function presenceFileKey(id) {
  const value = presenceId(id);
  if (/^[A-Za-z0-9._-]{1,80}$/.test(value) && value !== '.' && value !== '..') return value;
  return `x-${sha256(value).slice(0, 16)}`;
}

function presenceLock(id) {
  return `instance:${presenceFileKey(id)}`;
}

function timestamp(value, fallback) {
  return typeof value === 'string' && value ? value : fallback;
}

function normalizePresence(root, record, now = new Date().toISOString()) {
  if (!isObject(record)) throw new Error('instance presence requires a record');
  const id = presenceId(record.id ?? record.instanceId);
  const instanceId = String(record.instanceId ?? id).trim() || id;
  const recordRoot = record.root === undefined || record.root === null || record.root === ''
    ? root
    : record.root;
  const active = record.active !== false;
  const createdAt = timestamp(record.createdAt, now);
  const startedAt = timestamp(record.startedAt, createdAt);
  const pid = Number.isInteger(record.pid) && record.pid > 0 ? record.pid : process.pid;
  let stoppedAt = timestamp(record.stoppedAt, null);
  if (active) stoppedAt = null;
  else if (!stoppedAt) stoppedAt = now;
  return {
    ...record,
    schema: INSTANCE_SCHEMA,
    version: INSTANCE_VERSION,
    id,
    instanceId,
    root: path.resolve(String(recordRoot)),
    pid,
    active,
    createdAt,
    updatedAt: now,
    heartbeatAt: now,
    startedAt,
    stoppedAt,
  };
}

export function instancePresenceKey(id) {
  return `${INSTANCE_DIR}/${presenceFileKey(id)}.json`;
}

export function instancePresencePath(root, id) {
  return statePath(root, instancePresenceKey(id));
}

export function writeInstancePresence(root, record) {
  const normalized = normalizePresence(root, record, new Date().toISOString());
  const rel = instancePresenceKey(normalized.id);
  return withStateLockSync(root, presenceLock(normalized.id), () => {
    writeStateJsonSync(root, rel, normalized);
    return normalized;
  });
}

export function readInstancePresence(root, id) {
  if (id === undefined || id === null) return listInstancePresence(root);
  const key = String(id).trim();
  if (!key) return null;
  const record = readStateJsonSync(root, instancePresenceKey(key), null);
  return isObject(record) ? record : null;
}

export function heartbeatInstance(root, id, patch = {}) {
  const key = String(id ?? '').trim();
  if (!key) return null;
  const patchRecord = isObject(patch) ? patch : {};
  return withStateLockSync(root, presenceLock(key), () => {
    const current = readStateJsonSync(root, instancePresenceKey(key), null);
    if (!isObject(current)) return null;
    const now = new Date().toISOString();
    const nextActive = patchRecord.active === undefined ? current.active !== false : patchRecord.active !== false;
    let stoppedAt = patchRecord.stoppedAt ?? current.stoppedAt ?? null;
    if (nextActive) stoppedAt = null;
    else if (!stoppedAt) stoppedAt = now;
    const next = normalizePresence(root, {
      ...current,
      ...patchRecord,
      id: current.id ?? key,
      instanceId: current.instanceId ?? key,
      createdAt: current.createdAt,
      startedAt: current.startedAt,
      stoppedAt,
    }, now);
    writeStateJsonSync(root, instancePresenceKey(next.id), next);
    return next;
  });
}

export function removeInstancePresence(root, id) {
  const key = String(id ?? '').trim();
  if (!key) return false;
  return withStateLockSync(root, presenceLock(key), () => {
    const rel = instancePresenceKey(key);
    let existed = false;
    try {
      fs.lstatSync(statePath(root, rel));
      existed = true;
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
    }
    if (!existed) return false;
    removeStatePathSync(root, rel);
    return true;
  });
}

export function listInstancePresence(root, { root: filterRoot } = {}) {
  const files = listStateFilesSync(root, INSTANCE_DIR).filter((rel) => rel.endsWith('.json'));
  const wantedRoot = filterRoot === undefined || filterRoot === null || filterRoot === ''
    ? null
    : path.resolve(String(filterRoot));
  const records = [];
  for (const rel of files) {
    const record = readStateJsonSync(root, `${INSTANCE_DIR}/${rel}`, null);
    if (!isObject(record) || typeof record.id !== 'string' || !record.id) continue;
    if (wantedRoot && path.resolve(String(record.root ?? '')) !== wantedRoot) continue;
    records.push(record);
  }
  return records.sort((left, right) => left.id.localeCompare(right.id));
}
