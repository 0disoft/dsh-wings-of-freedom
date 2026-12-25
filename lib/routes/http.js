export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_RESTORE_BYTES = 64 * 1024 * 1024;

export function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(payload));
}

export const ok = (res, value) => sendJson(res, 200, { ok: true, value: value === undefined ? null : value });
export const bad = (res, status, message, code, headers = null) => {
  if (headers && typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers)) {
      if (value !== undefined && value !== null) {
        try { res.setHeader?.(key, String(value)); } catch { /* header may be unsupported by a mock response */ }
      }
    }
  }
  sendJson(res, status, { ok: false, error: { message: String(message), code: code ?? (status === 400 ? 'BAD_REQUEST' : 'ERROR') } });
};

/** Tie a long-running panel operation to the HTTP response lifetime. */
export async function withRequestAbort(res, run) {
  const controller = new AbortController();
  const onClose = () => { if (!res.writableEnded) controller.abort(); };
  res.once?.('close', onClose);
  try {
    return await run(controller.signal);
  } finally {
    res.off?.('close', onClose);
  }
}

export async function readJson(req, limit = MAX_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk?.length ?? 0;
    if (size > limit) {
      req.resume?.();
      const err = new Error(`请求体超过 ${limit / 1024} KiB`);
      err.status = 413;
      throw err;
    }
    chunks.push(Buffer.from(chunk));
  }
  if (!chunks.length) return {};
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    const err = new Error('请求体不是合法 JSON');
    err.status = 400;
    throw err;
  }
}

/** Owner session plus same-origin POST header, shared by every HTTP registration path. */
export function isAuthorizedRequest(req, peer) {
  if (peer?.principal?.kind !== 'owner') return false;
  if (String(req?.method ?? '').toUpperCase() === 'POST') {
    const site = req?.headers?.['sec-fetch-site'];
    if ((site && site !== 'same-origin') || !req?.headers?.['x-wings-action']) return false;
  }
  return true;
}
