import { randomUUID } from 'node:crypto';
import { API_ENVELOPE_VERSION, API_VERSION } from '../contracts.js';

export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_RESTORE_BYTES = 64 * 1024 * 1024;

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/** Bind a stable request id and API version to a response before any headers are sent. */
export function beginApiRequest(req, res) {
  if (!res || typeof res !== 'object') return null;
  if (!res.wingsRequestId) {
    const supplied = req?.headers && typeof req.headers === 'object' ? req.headers['x-wings-request-id'] : undefined;
    const requestId = typeof supplied === 'string' && REQUEST_ID_PATTERN.test(supplied) ? supplied : `req-${randomUUID()}`;
    res.wingsRequestId = requestId;
    res.wingsApiVersion = API_VERSION;
    res.wingsEnvelopeVersion = API_ENVELOPE_VERSION;
    try {
      res.setHeader?.('x-wings-request-id', requestId);
      res.setHeader?.('x-wings-api-version', API_VERSION);
    } catch { /* a mock response may not support headers */ }
  }
  return res.wingsRequestId;
}

/** Add the contract v2 envelope fields to a JSON payload. */
export function envelopePayload(res, payload) {
  const requestId = beginApiRequest(null, res);
  const body = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : { value: payload === undefined ? null : payload };
  return {
    apiVersion: res?.wingsApiVersion ?? API_VERSION,
    envelopeVersion: res?.wingsEnvelopeVersion ?? API_ENVELOPE_VERSION,
    requestId,
    ...body,
  };
}

export function sendJson(res, status, payload) {
  const body = JSON.stringify(envelopePayload(res, payload));
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-wings-api-version': res?.wingsApiVersion ?? API_VERSION,
    ...(res?.wingsRequestId ? { 'x-wings-request-id': res.wingsRequestId } : {}),
  };
  if (typeof res.setHeader === 'function') {
    res.statusCode = status;
    for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
    res.end(body);
    return;
  }
  if (typeof res.writeHead === 'function') {
    const ended = res.writeHead(status, headers);
    (ended && typeof ended.end === 'function' ? ended : res).end(body);
    return;
  }
  res.end?.(body);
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
      const err = new Error(`Request body exceeds ${limit / 1024} KiB`);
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
    const err = new Error('Request body is not valid JSON');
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
