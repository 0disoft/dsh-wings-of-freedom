/**
 * lib/routes.js —— 패널 HTTP 通道의 facade.
 *
 * 인증/fence와 응답 봉투는 lib/routes/http.js, 도메인 핸들러는
 * lib/routes/{requests,governance,control,research}.js에 둔다. 이 파일은
 * 호스트 webServer 등록, 레거시 호환 prefix/버전 prefix 해석, 라우트 테이블 조립만
 * 담당한다.
 */

import { createHub } from './hub.js';
import { createArm, attachArmSection } from './arm.js';
import { attachLiveTransport } from './live.js';
import { API_PREFIX, API_VERSION, ROUTE_PREFIX, contractManifest } from './contracts.js';
import { isAuthorizedRequest, ok, bad } from './routes/http.js';
import { requestRoutes } from './routes/requests.js';
import { governanceRoutes } from './routes/governance.js';
import { controlRoutes } from './routes/control.js';
import { researchRoutes } from './routes/research.js';

export { API_PREFIX, API_VERSION, ROUTE_PREFIX };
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

/**
 * 在给定 ctx 上注册 prefix 路由。返回 {hub, dispose}；webServer 缺失时返回 dispose=null。
 */
export function attachRoutes(ctx, { base, resolveRoot, logger, arm: providedArm, liveTransport: providedLive, gate: providedGate, transport } = {}) {
  const hub = createHub({ ctx, base, resolveRoot, logger });
  const fence = fenceOf(ctx);
  const root = (() => {
    try {
      return typeof resolveRoot === 'function' ? resolveRoot(null, base) : (base?.root ?? null);
    } catch {
      return base?.root ?? null;
    }
  })();
  const arm = providedArm !== undefined ? providedArm : (root ? createArm({ root }) : null);
  // 段要挂在**根 ctx** 上：systemPrompt 按调用方 scope 合并段，插件 fiber 的子 scope 不一定
  // 在 agent 会话的祖先链里；ctx.root 是全局层，任何会话装配都能看到。
  let armScope = ctx;
  try {
    if (ctx?.root && typeof ctx.root === 'object') armScope = ctx.root;
  } catch {
    armScope = ctx;
  }
  const armSection = arm ? attachArmSection(armScope, arm, { logger }) : { registered: false, reason: 'no-root' };
  const ownsLive = providedLive === undefined;
  const liveTransport = !ownsLive
    ? providedLive
    : (arm ? attachLiveTransport(arm, { root, logger, gate: providedGate, auditLogs: Boolean(base?.audit), audit: base?.audit }) : { registered: false, reason: 'no-root' });
  try {
    ctx.effect?.(() => () => {
      if (ownsLive) liveTransport.dispose?.();
      armSection.dispose?.();
    }, 'aecot: live conversation hooks');
  } catch {}

  const env = { transport, hub, root, base, arm, armSection, liveTransport, logger };
  const ping = async (req, res) => ok(res, {
    pong: true,
    prefix: ROUTE_PREFIX,
    apiVersion: API_VERSION,
    time: new Date().toISOString(),
  });
  const routeTable = new Map([
    { method: 'GET', path: '/', handler: ping },
    { method: 'GET', path: '/ping', handler: ping },
    { method: 'GET', path: '/meta', handler: async (req, res) => ok(res, contractManifest()) },
    ...requestRoutes(env),
    ...governanceRoutes(env),
    ...controlRoutes(env),
    ...researchRoutes(env),
  ].map((route) => [`${route.method.toUpperCase()} ${route.path}`, route.handler]));

  const handle = async (req, res) => {
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://aecot.local');
    } catch {
      bad(res, 400, '非法 URL');
      return;
    }
    const relative = url.pathname.startsWith(ROUTE_PREFIX) ? url.pathname.slice(ROUTE_PREFIX.length) || '/' : '/';
    const versionPrefix = `/${API_VERSION}`;
    const path = relative === versionPrefix
      ? '/'
      : relative.startsWith(`${versionPrefix}/`)
        ? relative.slice(versionPrefix.length) || '/'
        : relative;
    const method = (req.method ?? 'GET').toUpperCase();

    const rejection = fence(req);
    if (rejection !== undefined) {
      res.statusCode = rejection;
      res.end();
      return;
    }

    try {
      const handler = routeTable.get(`${method} ${path}`);
      if (!handler) {
        bad(res, 404, `未知接口 ${method} ${path}`, 'NOT_FOUND');
        return;
      }
      await handler(req, res, url);
    } catch (err) {
      bad(res, Number(err?.status) || 500, err?.message ?? String(err));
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
      logger?.warn?.('[aecot] webServer 不可用：面板 API 未注册（模型工具与 CLI 不受影响）');
      console.log('[aecot] webServer 不可用：面板 API 未注册');
      return null;
    }
    try {
      dispose = webServer.register({
        kind: 'prefix',
        path: ROUTE_PREFIX,
        auth: 'required',
        handler: (req, res, peer) => {
          if (!isAuthorizedRequest(req, peer)) {
            bad(res, 403, '需要 owner 会话', 'FORBIDDEN');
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
      logger?.info?.(`[aecot] 面板 API 已注册 ${ROUTE_PREFIX}`);
      console.log(`[aecot] 面板 API 已注册 ${ROUTE_PREFIX}`);
      return dispose;
    } catch (err) {
      logger?.warn?.(`[aecot] 路由注册失败: ${err?.message ?? err}`);
      console.log(`[aecot] 路由注册失败: ${err?.message ?? err}`);
      return null;
    }
  };

  return { hub, arm, armSection, liveTransport, handle, register, get dispose() { return dispose; }, get registered() { return Boolean(dispose); } };
}
