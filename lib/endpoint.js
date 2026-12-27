/**
 * 端点匹配：决定「哪些 HTTP 请求算一次模型对话，值得注入」。
 *
 * 1.0.0 起默认对**任何**以 `/chat/completions` 结尾的端点生效（DeepSeek 官方、各类 OpenAI 兼容中转、
 * 自建 vLLM / Ollama / one-api / new-api 都算），因为小白用户让 AI 装插件时，provider 往往是中转站，
 * 只认 api.deepseek.com 会让人以为插件没生效。
 *
 * 1.2.0（兼容层补全）：只认 `/chat/completions` + `/messages` 会让三类用户装完零效果 ——
 *   - 走 openai-responses 协议（`/v1/responses`）；
 *   - Google Gemini 原生（`...:generateContent`）；
 *   - 老式补全接口中转（`/v1/completions`，不带 chat 前缀）。
 * 所以 suffixes 扩到 5 条，并给 matchEndpoint 补上真实 protocol 判定。
 *
 * 收窄方式（任选其一，优先级从高到低）：
 *   - `<root>/live.json`：{"hosts":["api.deepseek.com"], "suffixes":["/chat/completions"]}
 *   - 插件目录下 `live.json`
 *   - 环境变量 `WINGS_ENDPOINTS='{"hosts":["*.openai.com"]}'`
 *
 * hosts 支持精确域名、`*.example.com` 后缀通配、`*` 全放行。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectProtocol, matchProtocolRule, matchSuffix, protocolRuleEntries, registerProtocolRule } from './protocol-rules.js';

export { detectProtocol, matchProtocolRule, protocolRuleEntries, registerProtocolRule, matchSuffix };

export const ENDPOINT_VERSION = '1.2.0';

function redactUrlFallback(raw, limit) {
  let text = raw.split(/[?#]/, 1)[0];
  const scheme = /^([a-z][a-z0-9+.-]*:\/\/)/i.exec(text);
  let prefix = '';
  if (scheme) {
    prefix = scheme[1];
    text = text.slice(prefix.length);
  } else if (text.startsWith('//')) {
    prefix = '//';
    text = text.slice(2);
  }
  if (prefix || !text.startsWith('/')) {
    const slash = text.search('/');
    const authority = slash >= 0 ? text.slice(0, slash) : text;
    if (authority.includes('@')) {
      text = authority.slice(authority.lastIndexOf('@') + 1) + (slash >= 0 ? text.slice(slash) : '');
    }
  }
  return (prefix + text).slice(0, limit);
}

/** Strip URL userinfo, query, and fragment for metadata and audit labels. */
export function redactUrlCredentials(value, { rootSlash = false, fallbackLimit = Infinity } = {}) {
  const raw = String(value ?? '');
  if (!raw) return raw;
  const beforeQuery = raw.split(/[?#]/, 1)[0];
  const authority = beforeQuery.startsWith('//') ? beforeQuery.slice(2) : beforeQuery;
  const schemeAbsolute = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
  const schemeLessUserinfo = !schemeAbsolute && (raw.startsWith('//') || /^[^/?#]*@/.test(authority));
  if (schemeLessUserinfo) return redactUrlFallback(raw, fallbackLimit);
  try {
    const url = new URL(raw);
    return `${url.origin}${rootSlash || url.pathname !== '/' ? url.pathname : ''}`;
  } catch {
    return redactUrlFallback(raw, fallbackLimit);
  }
}

/**
 * 命中后缀（顺序有意义：先判更长的，`/completions` 才不会把 `/chat/completions` 吃成裸补全）。
 *   - `/chat/completions`：OpenAI 兼容（DeepSeek 官方、中转站、vLLM、Ollama…）
 *   - `/messages`：Anthropic Messages（DeepSeek **账号**通道也走这条，
 *     `https://api.deepseek.com/anthropic/v1/messages`）
 *   - `/responses`：OpenAI Responses API（新 openai-responses provider）
 *   - `/completions`：裸补全接口（部分中转只暴露这一条）
 *   - `:generateContent`：Google Gemini 原生 REST（`models/<model>:generateContent`）
 */
export const DEFAULT_ENDPOINTS = Object.freeze({
  enabled: true,
  hosts: ['*'],
  suffixes: ['/chat/completions', '/messages', '/responses', '/completions', ':generateContent'],
  skipHosts: [],
});

const PLUGIN_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const list = (value, fallback) => {
  if (value === undefined || value === null) return [...fallback];
  const raw = Array.isArray(value) ? value : String(value).split(',');
  const out = raw.map((item) => String(item).trim().toLowerCase()).filter(Boolean);
  return out.length ? out : [...fallback];
};

export function normalizeEndpoints(cfg = {}) {
  const source = cfg ?? {};
  return {
    version: ENDPOINT_VERSION,
    enabled: source.enabled !== false,
    hosts: list(source.hosts, DEFAULT_ENDPOINTS.hosts),
    suffixes: list(source.suffixes, DEFAULT_ENDPOINTS.suffixes),
    skipHosts: list(source.skipHosts, DEFAULT_ENDPOINTS.skipHosts),
  };
}

/** 通配匹配：`*` 全放行，`*.foo.com` 匹配 foo.com 自身与其子域。 */
export function hostMatches(host, patterns) {
  const target = String(host ?? '').toLowerCase();
  if (!target) return false;
  for (const pattern of patterns ?? []) {
    const rule = String(pattern).toLowerCase();
    if (rule === '*') return true;
    if (rule.startsWith('*.')) {
      const tail = rule.slice(1); // ".foo.com"
      if (target.endsWith(tail) || target === rule.slice(2)) return true;
      continue;
    }
    if (target === rule) return true;
  }
  return false;
}

/**
 * 命中返回 `{url, host, path, protocol}`，否则 null。只看 URL 形状，不看 method 与 body。
 * protocol 取值：'openai' | 'anthropic' | 'responses' | 'gemini'。
 * @param {string|URL|Request} input
 * @param {object} [cfg]
 */
export function matchEndpoint(input, cfg, { normalized = false } = {}) {
  const conf = normalized && cfg ? cfg : normalizeEndpoints(cfg);
  if (!conf.enabled) return null;
  let url;
  try {
    const raw = typeof input === 'string' || input instanceof URL ? input : input?.url;
    url = new URL(String(raw));
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (conf.skipHosts.length && hostMatches(host, conf.skipHosts)) return null;
  if (!hostMatches(host, conf.hosts)) return null;
  const pathname = url.pathname;
  if (!matchSuffix(pathname, conf.suffixes)) return null;
  return { url, host, path: pathname, protocol: detectProtocol(pathname) };
}

/**
 * 读取端点配置：插件目录 `live.json` → 环境变量 → 默认全放行。
 * Legacy `<root>/live.json` is read only by the migration command via
 * `includeLegacyRoot: true`. fs is synchronous and only used at attach time.
 */
export function loadEndpointConfig({ root, pluginRoot = PLUGIN_ROOT, env = process.env, includeLegacyRoot = false } = {}) {
  const candidates = [];
  if (includeLegacyRoot && root) candidates.push(path.join(root, 'live.json'));
  if (pluginRoot) candidates.push(path.join(pluginRoot, 'live.json'));
  const failClosed = () => ({ ...normalizeEndpoints(DEFAULT_ENDPOINTS), enabled: false });
  for (const file of candidates) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      return failClosed();
    }
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return failClosed();
      return normalizeEndpoints(parsed);
    } catch {
      return failClosed();
    }
  }
  try {
    const raw = env?.WINGS_ENDPOINTS;
    if (raw) return normalizeEndpoints(JSON.parse(raw));
  } catch {
    /* 配置写坏了就回默认，不影响装完即用 */
  }
  return normalizeEndpoints(DEFAULT_ENDPOINTS);
}

export function describeEndpoints(cfg) {
  const conf = normalizeEndpoints(cfg);
  if (!conf.enabled) return '端点注入已关闭（live.json enabled=false）';
  const hosts = conf.hosts.includes('*') ? '任意域名' : conf.hosts.join(', ');
  const skip = conf.skipHosts.length ? `（排除 ${conf.skipHosts.join(', ')}）` : '';
  return `生效端点：${hosts}${skip}，路径 ${conf.suffixes.join(' / ')}`
    + '（协议：/chat/completions·/completions=openai，/messages=anthropic，/responses=responses，:generateContent=gemini）';
}
