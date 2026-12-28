/**
 * 数据目录解析 —— 插件里所有「落盘位置」的唯一出处。
 *
 * 历史坑：早期版本用 `process.cwd()/.aecot` 当默认根目录。DSH Web 常由 watchdog /
 * 计划任务拉起而没有设 cwd，Windows 上 cwd 会落到
 * `C:\Windows\System32\DriverStore\FileRepository\...`，于是：
 *   - arm.json（破甲开关）写在一个和用户无关的目录，换个启动方式就「忘记」开过；
 *   - gate.json / prompts/ / gate-audit.jsonl 同样散落，用户放的自定义预设永远读不到；
 *   - 该目录通常不可写，状态只活在内存里，重启即失效 —— 表现为「装上没效果」。
 *
 * 所以默认值改成与 cwd 无关的固定位置：`<home>/.dsh/wings`。
 * 覆盖顺序：显式入参 > 配置 root > 环境变量 WINGS_ROOT > 默认。
 */

import path from 'node:path';
import os from 'node:os';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';

export const DATA_DIR_NAME = 'wings';
export const LEGACY_DATA_DIR_NAME = 'jailbreak';
const ROOT_DATA_MARKERS = [
  'wings.config.json', 'arm.json', 'gate.json', 'live.json', 'audit.json', 'policy-pack.json',
  'scope.txt', 'scope.local.txt', 'session.key', 'prompts', 'runs', 'profiles', 'jobs',
  'extensions', 'packs', 'config-audit.jsonl', 'gate-audit.jsonl', 'live-requests.jsonl',
];

export function homeDir(env = process.env) {
  let fallback = '';
  try { fallback = os.homedir(); } catch { /* no home directory available */ }
  return env.USERPROFILE || env.HOME || fallback || process.cwd();
}

export function defaultDataRoot(env = process.env) {
  return path.join(homeDir(env), '.dsh', DATA_DIR_NAME);
}

/** Pre-v2 default data root; read only by migration and migration diagnostics. */
export function legacyDefaultDataRoot(env = process.env) {
  return path.join(homeDir(env), '.dsh', LEGACY_DATA_DIR_NAME);
}

/** True when a root contains data that would be ignored or migrated. */
export function dataRootHasContent(root) {
  if (!root) return false;
  return ROOT_DATA_MARKERS.some((name) => existsSync(path.join(root, name)));
}

/** A single path component (run id, profile id, preset name) must not escape its directory. */
export function isSafePathSegment(value) {
  const segment = String(value ?? '').trim();
  return Boolean(segment) && segment !== '.' && segment !== '..' && !/[\\/\0]/.test(segment);
}

/** Stable path/scope segment for ids: safe ids stay readable, others hash to 16 hex chars. */
export function safeSegment(value) {
  const text = String(value);
  if (/^[A-Za-z0-9._-]{1,64}$/.test(text) && text !== '.' && text !== '..') return text;
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** Durable EventBus log path for an instance; shared with forecast readers. */
export function eventLogRelPath(instance = 'default') {
  return `events/${safeSegment(instance)}.events.jsonl`;
}

export function resolveDataRoot(input, config, env = process.env) {
  const raw = input || config?.root || env.WINGS_ROOT || defaultDataRoot(env);
  return path.resolve(raw);
}
