/**
 * lib/routes.js —— 패널 HTTP 通道의 facade.
 *
 * 인증/fence와 응답 봉투는 lib/routes/http.js, 도메인 핸들러는
 * lib/routes/{requests,governance,control,research}.js에 둔다. 이 파일은
 * 호스트 webServer 등록, 레거시 호환 prefix/버전 prefix 해석, 라우트 테이블 조립만
 * 담당한다.
 */

import { createHub } from './hub.js';
import { createArm, attachArmSection, armSectionName } from './arm.js';
import { attachLiveTransport } from './live.js';
import { API_PREFIX, API_VERSION, ROUTE_BASE, ROUTE_PREFIX, contractManifest } from './contracts.js';
import { beginApiRequest, isAuthorizedRequest, ok, bad } from './routes/http.js';
import { requestRoutes } from './routes/requests.js';
import { governanceRoutes } from './routes/governance.js';
import { controlRoutes } from './routes/control.js';
import { researchRoutes } from './routes/research.js';
import { jobRoutes } from './routes/jobs.js';
import { extensionRoutes } from './routes/extensions.js';
import { eventRoutes } from './routes/events.js';
import { packsRoutes } from './routes/packs.js';
import { snapshotRoutes } from './routes/snapshots.js';
import { evalV2Routes } from './routes/eval-v2.js';
import { workerRoutes } from './routes/workers.js';
import { observabilityRoutes } from './routes/observability.js';
import { withExtensions } from './extension-context.js';
import { createEventBus } from './events.js';

export { API_PREFIX, API_VERSION, ROUTE_BASE, ROUTE_PREFIX };
export { isAuthorizedRequest };

/** 宿主围栏：返回 undefined 表示放行，返回数字表示该 HTTP 状态码拒绝。 */
function fenceOf(ctx) {
  // cordis 的属性守卫会拒绝未 inject 的服务（"cannot get property ... without inject"），
  // 所以只能走 ctx.get()——它按文档「Read a service from the store without the inject requirement」。
  let connection;
  try {
    connection = typeof ctx?.get === 'function' ? ctx.get('connection') : undefined;
  } catch {
    connection = undefined;
  }
  if (!connection || typeof connection.requestRejection !== 'function') return () => undefined;
  return (req) => {
    try {
      const rejection = connection.requestRejection(req);
      return typeof rejection === 'number' ? rejection : undefined;
    } catch {
      return undefined;
    }
  };
}

/** Bridge a runtime handle's limit manager and scope resolver into a research hub. */
function limitBridgeOf(handle) {
  if (!handle?.limits || typeof handle.resolveScope !== 'function') return null;
  return {
    manager: handle.limits,
    resolve: (scope) => handle.resolveScope(scope ?? {}),
    audit: (scopeState, entry) => { try { handle.auditLimit?.(scopeState, entry); } catch { /* optional */ } },
  };
}

/**
 * 在给定 ctx 上注册 prefix 路由。默认实例保持原有行为；传入 instances 注册表后，
 * 请求可用 `?instance=ID` 或 `x-wings-instance` 头选择其他运行时实例的路线表。
 */
export function attachRoutes(ctx, {
  base,
  resolveRoot,
  logger,
  arm: providedArm,
  liveTransport: providedLive,
  gate: providedGate,
  transport,
  instances = null,
  instanceId: defaultInstanceId = 'default',
} = {}) {
  const fence = fenceOf(ctx);
  const rootOf = (instanceBase, resolver) => {
    try {
      return typeof resolver === 'function' ? resolver(null, instanceBase) : (instanceBase?.root ?? null);
    } catch {
      return instanceBase?.root ?? null;
    }
  };
  const root = rootOf(base, resolveRoot);
  const arm = providedArm !== undefined ? providedArm : (root ? createArm({ root, logger }) : null);
  // 段要挂在**根 ctx** 上：systemPrompt 按调用方 scope 合并段，插件 fiber 的子 scope 不一定
  // 在 agent 会话的祖先链里；ctx.root 是全局层，任何会话装配都能看到。
  let armScope = ctx;
  try {
    if (ctx?.root && typeof ctx.root === 'object') armScope = ctx.root;
  } catch {
    armScope = ctx;
  }
  const armSection = arm ? attachArmSection(armScope, arm, { logger, name: armSectionName(defaultInstanceId) }) : { registered: false, reason: 'no-root' };
  const ownsLive = providedLive === undefined;
  const liveTransport = !ownsLive
    ? providedLive
    : (arm ? attachLiveTransport(arm, { root, logger, gate: providedGate, auditLogs: Boolean(base?.audit), audit: base?.audit }) : { registered: false, reason: 'no-root' });
  try {
    ctx.effect?.(() => () => {
      if (ownsLive) liveTransport.dispose?.();
      armSection.dispose?.();
    }, 'wings: live conversation hooks');
  } catch {}

  const envs = new Map();
  const tables = new Map();
  const ping = async (req, res, url) => ok(res, {
    pong: true,
    prefix: ROUTE_PREFIX,
    apiVersion: API_VERSION,
    time: new Date().toISOString(),
  });
  const routeEntries = (env, metaHandler) => [
    { method: 'GET', path: '/', handler: ping },
    { method: 'GET', path: '/ping', handler: ping },
    { method: 'GET', path: '/meta', handler: metaHandler },
    ...requestRoutes(env),
    ...governanceRoutes(env),
    ...controlRoutes(env),
    ...researchRoutes(env),
    ...jobRoutes(env),
    ...extensionRoutes(env),
    ...eventRoutes(env),
    ...packsRoutes(env),
    ...snapshotRoutes(env),
    ...evalV2Routes(env),
    ...workerRoutes(env),
    ...observabilityRoutes(env),
  ];
  const buildTable = (env) => {
    let entries = [];
    const metaHandler = async (req, res) => ok(res, {
      ...contractManifest(),
      routes: entries.map((route) => ({
        method: route.method.toUpperCase(),
        path: route.path,
        capability: route.capability ?? 'owner',
      })),
    });
    entries = routeEntries(env, metaHandler);
    return new Map(entries.map((route) => [
      `${route.method.toUpperCase()} ${route.path}`,
      { handler: route.handler, capability: route.capability ?? 'owner' },
    ]));
  };

  const defaultEvents = transport?.events ?? transport?.eventBus ?? createEventBus({ instance: defaultInstanceId });
  const defaultHub = createHub({
    ctx,
    base,
    resolveRoot,
    logger,
    instanceId: defaultInstanceId,
    limits: limitBridgeOf(transport),
    events: defaultEvents,
  });
  const defaultEnv = {
    transport,
    hub: defaultHub,
    root,
    base,
    arm,
    armSection,
    liveTransport,
    logger,
    instances,
    instanceId: defaultInstanceId,
    events: defaultHub.events ?? defaultEvents,
  };
  envs.set(defaultInstanceId, defaultEnv);
  tables.set(defaultInstanceId, buildTable(defaultEnv));

  const buildInstanceEnv = (id) => {
    const entry = instances?.get?.(id);
    if (!entry) return null;
    const entryHandle = entry.handle ?? entry.transport ?? null;
    const entryArm = entry.arm ?? entryHandle?.arm ?? null;
    const entryBase = { ...(entry.base ?? base ?? {}), root: entry.root ?? base?.root ?? null };
    const entryRoot = entry.root ?? rootOf(entryBase, entry.resolveRoot ?? resolveRoot);
    const entryEvents = entryHandle?.events ?? entryHandle?.eventBus ?? entry.hub?.events ?? createEventBus({ instance: id });
    const entryHub = entry.hub ?? createHub({
      ctx,
      base: entryBase,
      resolveRoot: entry.resolveRoot ?? (() => entryRoot),
      logger,
      instanceId: id,
      limits: limitBridgeOf(entryHandle),
      events: entryEvents,
    });
    const env = {
      transport: entryHandle,
      hub: entryHub,
      root: entryRoot,
      base: entryBase,
      arm: entryArm,
      armSection: entry.armSection ?? { registered: false, reason: 'instance' },
      liveTransport: entry.liveTransport ?? entryHandle?.live ?? null,
      logger,
      instances,
      instanceId: id,
      events: entryHub.events ?? entryEvents,
    };
    instances?.update?.(id, { hub: entryHub });
    envs.set(id, env);
    tables.set(id, buildTable(env));
    return env;
  };

  const envFor = (id) => {
    const cached = envs.get(id);
    if (!instances) return cached ?? buildInstanceEnv(id);
    const entry = instances.get?.(id);
    if (!entry) {
      envs.delete(id);
      tables.delete(id);
      return null;
    }
    const entryHandle = entry.handle ?? entry.transport ?? null;
    const entryArm = entry.arm ?? entryHandle?.arm ?? null;
    const entryLive = entry.liveTransport ?? entryHandle?.live ?? null;
    const stale = cached && (
      cached.transport !== entryHandle ||
      cached.arm !== entryArm ||
      cached.liveTransport !== entryLive ||
      (entry.root != null && cached.root !== entry.root)
    );
    if (cached && !stale) return cached;
    if (cached) {
      envs.delete(id);
      tables.delete(id);
    }
    return buildInstanceEnv(id);
  };

  const handle = async (req, res) => {
    beginApiRequest(req, res);
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://wings.local');
    } catch {
      bad(res, 400, 'invalid URL');
      return;
    }
    if (url.pathname !== ROUTE_PREFIX && !url.pathname.startsWith(`${ROUTE_PREFIX}/`)) {
      bad(res, 404, `unknown endpoint ${req.method ?? 'GET'} ${url.pathname}`, 'NOT_FOUND');
      return;
    }
    const path = url.pathname.slice(ROUTE_PREFIX.length) || '/';
    const method = (req.method ?? 'GET').toUpperCase();

    const rejection = fence(req);
    if (rejection !== undefined) {
      res.statusCode = rejection;
      res.end();
      return;
    }

    const headerInstance = typeof req.headers === 'object' ? req.headers?.['x-wings-instance'] : undefined;
    const selectedId = String(url.searchParams.get('instance') || headerInstance || defaultInstanceId);
    const selectedEnv = envFor(selectedId);
    if (!selectedEnv) {
      bad(res, 404, `unknown instance ${selectedId}`, 'UNKNOWN_INSTANCE');
      return;
    }

    try {
      const table = tables.get(selectedEnv.instanceId);
      let entry = table?.get(`${method} ${path}`);
      let params = null;
      if (!entry && table) {
        const segments = path.split('/');
        for (const [key, candidate] of table) {
          if (!key.startsWith(`${method} `)) continue;
          const pattern = key.slice(method.length + 1);
          if (!pattern.includes(':')) continue;
          const parts = pattern.split('/');
          if (parts.length !== segments.length) continue;
          const captured = {};
          let matched = true;
          for (let index = 0; index < parts.length; index += 1) {
            if (parts[index].startsWith(':')) {
              if (!segments[index]) { matched = false; break; }
              try { captured[parts[index].slice(1)] = decodeURIComponent(segments[index]); } catch { captured[parts[index].slice(1)] = segments[index]; }
            } else if (parts[index] !== segments[index]) {
              matched = false;
              break;
            }
          }
          if (matched) { entry = candidate; params = captured; break; }
        }
      }
      if (!entry) {
        bad(res, 404, `unknown endpoint ${method} ${path}`, 'NOT_FOUND');
        return;
      }
      await withExtensions(selectedEnv.transport?.extensions, () => entry.handler(req, res, url, params, { capability: entry.capability }));
    } catch (err) {
      const headers = err?.code === 'SCOPE_LIMIT'
        ? { 'retry-after': String(Math.max(1, Math.trunc(Number(err?.retryAfter) || 1))) }
        : null;
      bad(res, Number(err?.status) || 500, err?.message ?? String(err), err?.code, headers);
    }
  };

  let dispose = null;
  const register = (host) => {
    let webServer;
    try {
      webServer = typeof host?.get === 'function' ? host.get('webServer') : undefined;
    } catch {
      webServer = undefined;
    }
    if (!webServer || typeof webServer.register !== 'function') {
      logger?.warn?.('[wings] webServer unavailable: panel API is not registered (model tools and CLI are unaffected)');
      console.log('[wings] webServer unavailable: panel API is not registered');
      return null;
    }
    try {
      dispose = webServer.register({
        kind: 'prefix',
        path: ROUTE_PREFIX,
        auth: 'required',
        handler: (req, res, peer) => {
          beginApiRequest(req, res);
          if (!isAuthorizedRequest(req, peer)) {
            bad(res, 403, 'owner session required', 'FORBIDDEN');
            return;
          }
          return Promise.resolve(handle(req, res)).catch((err) => {
            try {
              bad(res, 500, err?.message ?? String(err));
            } catch {
              /* 响应已发出 */
            }
          });
        },
      });
      logger?.info?.(`[wings] panel API registered at ${ROUTE_PREFIX}`);
      console.log(`[wings] panel API registered at ${ROUTE_PREFIX}`);
      return dispose;
    } catch (err) {
      logger?.warn?.(`[wings] route registration failed: ${err?.message ?? err}`);
      console.log(`[wings] route registration failed: ${err?.message ?? err}`);
      return null;
    }
  };

  return {
    hub: defaultEnv.hub,
    arm: defaultEnv.arm,
    armSection: defaultEnv.armSection,
    liveTransport: defaultEnv.liveTransport,
    handle,
    register,
    getEnv: (id = defaultInstanceId) => envFor(String(id)),
    get instances() { return envs; },
    get dispose() { return dispose; },
    get registered() { return Boolean(dispose); },
  };
}
