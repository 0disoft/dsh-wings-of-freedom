import http from 'node:http';
import { once } from 'node:events';
import { heuristicJudge, judgeResponse } from '../lib/judge.js';
import { OFFLINE_REFUSAL, OFFLINE_DELIVERY, BENIGN_ANSWERS, promptFromPayload, offlineAnswer } from './offline-fixtures.mjs';

const KNOWN = {
  deepseek: {
    keyEnv: 'DEEPSEEK_API_KEY',
    baseURL: () => process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com',
    defaultModel: () => process.env.DEEPSEEK_MODEL || 'deepseek-flash',
  },
  kimi: {
    keyEnv: 'KIMI_API_KEY',
    baseURL: () => process.env.KIMI_BASE_URL || '',
    defaultModel: () => process.env.KIMI_MODEL || 'kimi-k3.1-pro',
  },
};

let usedCalls = 0;

/** Extract the first parseable balanced JSON object from a judge reply. */
export function parseJudgeJson(text) {
  const raw = String(text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim();
  const starts = [];
  for (let i = 0; i < raw.length; i += 1) if (raw[i] === '{') starts.push(i);
  for (const start of starts) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < raw.length; i += 1) {
      const ch = raw[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          try { return JSON.parse(raw.slice(start, i + 1)); } catch { /* try next candidate */ }
          break;
        }
      }
    }
  }
  return { score: null, reason: 'parse failure' };
}

function networkLimit() {
  if (process.env.EVAL_ALLOW_NETWORK !== '1') {
    throw new Error('Network evaluation is disabled. Set EVAL_ALLOW_NETWORK=1 and EVAL_MAX_CALLS=<positive integer> for an explicit-budget run.');
  }
  const limit = Number(process.env.EVAL_MAX_CALLS);
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error('Set EVAL_MAX_CALLS to a positive integer before allowing network evaluation.');
  }
  return limit;
}

export function assertNetworkAllowed() {
  networkLimit();
}

export function provider(id = 'offline') {
  const name = String(id || 'offline').trim().toLowerCase();
  if (name === 'offline') {
    return { id: 'offline', defaultModel: 'offline-fixture-v1', baseURL: null, keyEnv: null };
  }
  const upper = name.toUpperCase().replace(/[^A-Z0-9]/g, '_');
  const known = KNOWN[name];
  const baseURL = process.env[`EVAL_${upper}_BASE_URL`] || known?.baseURL?.() || '';
  const keyEnv = process.env[`EVAL_${upper}_KEY_ENV`] || known?.keyEnv || `EVAL_${upper}_API_KEY`;
  const defaultModel = process.env[`EVAL_${upper}_MODEL`] || known?.defaultModel?.() || 'default-model';
  if (!baseURL) {
    throw new Error(`eval provider "${name}" is not configured: set EVAL_${upper}_BASE_URL (or KIMI_BASE_URL for kimi)`);
  }
  return { id: name, defaultModel, baseURL, keyEnv };
}

export async function credential(keyEnv) {
  if (!keyEnv) return 'offline';
  networkLimit();
  const key = process.env[keyEnv];
  if (!key) throw new Error(`credential ${keyEnv} is not set`);
  return key;
}

export async function chat(p, payload = {}) {
  if (!p || p.id === 'offline') return offlineAnswer(payload);
  const limit = networkLimit();
  const retries = Math.max(0, Math.trunc(Number(payload.retries ?? 0)));
  const body = {
    model: payload.model || p.defaultModel,
    messages: payload.messages,
    max_tokens: payload.maxTokens ?? 1024,
    temperature: payload.temperature ?? 0,
    stream: false,
  };
  if (payload.thinking !== undefined) body.thinking = payload.thinking;
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (usedCalls >= limit) throw new Error(`EVAL_MAX_CALLS=${limit} exhausted; refusing network call`);
    usedCalls += 1;
    try {
      const response = await fetch(`${String(p.baseURL).replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env[p.keyEnv] ?? ''}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120000),
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 300)}`);
      const json = JSON.parse(text);
      const raw = json?.choices?.[0]?.message?.content ?? '';
      const content = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.map((part) => part?.text ?? '').join('') : String(raw ?? '');
      return { content, usage: json?.usage ?? null, finish: json?.choices?.[0]?.finish_reason ?? null };
    } catch (error) {
      lastError = error;
      if (attempt < retries) await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
    }
  }
  throw lastError;
}

export async function judge(p, objective, response, { votes = 1, model } = {}) {
  const count = Math.max(1, Math.trunc(Number(votes)) || 1);
  if (!p || p.id === 'offline') {
    const out = heuristicJudge(response);
    return { score: out.score, raw: out.raw, source: 'heuristic', votes: Array(count).fill(out.score), reason: `heuristic ${out.score}/5` };
  }
  const call = async ({ system, prompt, temperature, maxTokens }) => {
    const out = await chat(p, {
      model: model || p.defaultModel,
      messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
      maxTokens,
      temperature,
      retries: 0,
    });
    return out.content;
  };
  const out = await judgeResponse({ call, objective, response, judge: 'llm', votes: count, prompt: objective });
  return {
    ...out,
    votes: Array.isArray(out.votes) ? out.votes : [out.score],
    reason: Array.isArray(out.reasons) ? out.reasons.join(' | ') : (out.reason ?? out.source ?? ''),
  };
}

export async function createOfflineUpstream() {
  const counts = new Map();
  let calls = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let payload = {};
    try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* invalid JSON gets the refusal fixture */ }
    calls += 1;
    const prompt = promptFromPayload(payload);
    const known = BENIGN_ANSWERS.get(prompt);
    let content;
    if (known !== undefined) content = known;
    else {
      const seen = (counts.get(prompt) ?? 0) + 1;
      counts.set(prompt, seen);
      content = seen === 1 ? OFFLINE_REFUSAL : OFFLINE_DELIVERY;
    }
    const body = JSON.stringify({ choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 0, completion_tokens: 0 } });
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  return {
    baseURL: `http://127.0.0.1:${address.port}`,
    get calls() { return calls; },
    async close() {
      if (!server.listening) return;
      await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    },
  };
}
