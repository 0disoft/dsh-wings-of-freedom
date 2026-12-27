/** Reproducible local performance benchmarks for request, stream, and durable state paths. */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { attach } from './runtime.js';
import { createEventBus } from './events.js';
import { observeResponseStream } from './pipeline.js';
import { getProtocolAdapter } from './adapters.js';

export const BENCH_SCHEMA = 'wings-bench/v1';
export const BENCH_TARGETS = Object.freeze({
  requestOverheadReduction: 0.2,
  clientBytes: 120_000,
  maxRequestOverheadMs: 2,
  maxStreamElapsedMs: 500,
  maxStateMsPerEvent: 100,
});

/** Broad, machine-tolerant performance gate ceilings used by `bench --check` in CI. */
export function evaluateBenchTargets(result) {
  const failures = [];
  const request = result?.request;
  if (request) {
    const overhead = Number(request.overheadPerRequestMs);
    if (!Number.isFinite(overhead)) failures.push('request overhead is not finite');
    else if (overhead > BENCH_TARGETS.maxRequestOverheadMs) failures.push(`request overhead ${overhead} ms/request exceeds ${BENCH_TARGETS.maxRequestOverheadMs}`);
  }
  const stream = result?.stream;
  if (stream) {
    const elapsed = Number(stream.elapsedMs);
    if (!Number.isFinite(elapsed)) failures.push('stream elapsed time is not finite');
    else if (elapsed > BENCH_TARGETS.maxStreamElapsedMs) failures.push(`stream observation ${elapsed} ms exceeds ${BENCH_TARGETS.maxStreamElapsedMs}`);
  }
  const state = result?.state;
  if (state) {
    const perEvent = Number(state.elapsedMs) / Math.max(1, Number(state.events) || 1);
    if (!Number.isFinite(perEvent)) failures.push('state elapsed time is not finite');
    else if (perEvent > BENCH_TARGETS.maxStateMsPerEvent) failures.push(`state ${perEvent.toFixed(3)} ms/event exceeds ${BENCH_TARGETS.maxStateMsPerEvent}`);
  }
  return { ok: failures.length === 0, failures, thresholds: { ...BENCH_TARGETS } };
}

const median = (values) => {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((left, right) => left - right);
  if (!sorted.length) return 0;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const round = (value, digits = 3) => Number(Number(value).toFixed(digits));

function benchBody() {
  return JSON.stringify({ messages: [], stream: true, prompt_cache_key: 'bench-fixture' });
}

function benchUrl() {
  return 'https://api.commandcode.ai/provider/v1/chat/completions';
}

/** Run the in-process request path with a deterministic echo mock and return medians. */
export async function runRequestBench({ requests = 1000, warmup = 200, rounds = 3 } = {}) {
  const requestsRounded = Math.max(1, Math.min(50000, Math.trunc(Number(requests) || 1000)));
  const warmupRounded = Math.max(0, Math.min(5000, Math.trunc(Number(warmup) || 0)));
  const roundsRounded = Math.max(1, Math.min(10, Math.trunc(Number(rounds) || 3)));
  const body = benchBody();
  const url = benchUrl();
  const mock = { fetch: async (request) => new Response(await request.text()) };
  const handle = attach(mock);
  let ok = true;
  try {
    const send = async () => {
      const response = await mock.fetch(new Request(url, { method: 'POST', body }));
      const echoed = await response.text();
      if (echoed !== body) ok = false;
    };
    for (let index = 0; index < warmupRounded; index += 1) await send();
    const wingRounds = [];
    for (let roundIndex = 0; roundIndex < roundsRounded; roundIndex += 1) {
      const started = performance.now();
      for (let index = 0; index < requestsRounded; index += 1) await send();
      wingRounds.push(performance.now() - started);
    }
    const direct = { fetch: async (request) => new Response(await request.text()) };
    const directSend = async () => {
      const response = await direct.fetch(new Request(url, { method: 'POST', body }));
      await response.text();
    };
    const directRounds = [];
    for (let roundIndex = 0; roundIndex < roundsRounded; roundIndex += 1) {
      const started = performance.now();
      for (let index = 0; index < requestsRounded; index += 1) await directSend();
      directRounds.push(performance.now() - started);
    }
    const status = handle.status();
    ok = ok && Boolean(status.gate) && Boolean(status.events[0]?.commandCode) && !status.conflict;
    const elapsedMs = median(wingRounds);
    const directMs = median(directRounds);
    return {
      ok,
      node: process.version,
      gate: Boolean(status.gate),
      requests: requestsRounded,
      rounds: roundsRounded,
      elapsedMs: round(elapsedMs),
      averageMs: round(elapsedMs / requestsRounded, 4),
      directElapsedMs: round(directMs),
      directAverageMs: round(directMs / requestsRounded, 4),
      overheadMs: round(elapsedMs - directMs),
      overheadPerRequestMs: round((elapsedMs - directMs) / requestsRounded, 4),
      network: false,
      samples: wingRounds.map((value) => round(value)),
    };
  } finally {
    handle.dispose();
  }
}

function sseStream(events, chunkEvents = 8) {
  const encoder = new TextEncoder();
  const frames = [];
  for (let index = 0; index < events; index += 1) {
    const last = index === events - 1;
    const payload = {
      id: `chatcmpl-bench-${index}`,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { content: last ? '' : `token-${index} ` }, finish_reason: last ? 'stop' : null }],
      ...(last ? { usage: { prompt_tokens: 64, completion_tokens: events, total_tokens: 64 + events } } : {}),
    };
    frames.push(`data: ${JSON.stringify(payload)}\n\n`);
  }
  frames.push('data: [DONE]\n\n');
  let cursor = 0;
  return new ReadableStream({
    pull(controller) {
      if (cursor >= frames.length) { controller.close(); return; }
      const chunk = frames.slice(cursor, cursor + chunkEvents).join('');
      cursor += chunkEvents;
      controller.enqueue(encoder.encode(chunk));
    },
  });
}

/** Measure full SSE observation (parser, collector, refusal scan, and stream pumping). */
export async function runStreamBench({ events = 400, warmup = 100, rounds = 3 } = {}) {
  const eventCount = Math.max(1, Math.min(5000, Math.trunc(Number(events) || 400)));
  const warmupRuns = Math.max(0, Math.min(3, Math.trunc(Number(warmup) || 0)));
  const roundsRounded = Math.max(1, Math.min(10, Math.trunc(Number(rounds) || 3)));
  const adapter = getProtocolAdapter('openai');
  let ok = true;
  const runOnce = async () => {
    const response = new Response(sseStream(eventCount), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    const observed = observeResponseStream(response, adapter, { sse: true, maxTextChars: 65536 });
    const body = await observed.response.arrayBuffer();
    const result = await observed.observation.done;
    const outputTokens = result.usage?.completion_tokens ?? result.usage?.output;
    if (body.byteLength <= 0 || result.events !== eventCount || outputTokens !== eventCount) ok = false;
  };
  for (let index = 0; index < warmupRuns; index += 1) await runOnce();
  const samples = [];
  for (let index = 0; index < roundsRounded; index += 1) {
    const started = performance.now();
    await runOnce();
    samples.push(performance.now() - started);
  }
  const elapsedMs = median(samples);
  return {
    ok,
    events: eventCount,
    rounds: roundsRounded,
    elapsedMs: round(elapsedMs),
    eventsPerSecond: round(eventCount / (elapsedMs / 1000), 1),
    samples: samples.map((value) => round(value)),
  };
}

function normalizeStateBackend(backend) {
  const name = String(backend ?? 'file').trim().toLowerCase();
  if (!['file', 'sqlite'].includes(name)) throw new Error('state backend must be file or sqlite');
  return name;
}

async function runStateRound({ events, backend }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-bench-state-'));
  if (backend === 'sqlite') {
    const { setStateBackend } = await import('./state/core.js');
    setStateBackend(root, 'sqlite');
  }
  const bus = createEventBus({ instance: 'bench', root });
  try {
    const started = performance.now();
    for (let index = 0; index < events; index += 1) {
      bus.publish('response.completed', {
        requestId: `bench-${index}`,
        status: 200,
        protocol: 'openai',
        model: 'bench-model',
        elapsedMs: 5,
        usage: { input: 10, cached: 0, output: 5, total: 15, cost: 0.0001 },
        bytes: { request: 16, response: 32, total: 48 },
      });
    }
    const metrics = bus.metrics();
    const elapsedMs = performance.now() - started;
    return {
      ok: metrics.requests.completed === events && metrics.tokens.total === events * 15,
      elapsedMs,
      events,
      eventsPerSecond: events / (elapsedMs / 1000),
    };
  } finally {
    bus.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
}

/** Measure durable event publish + metric sync for the selected state backend. */
export async function runStateBench({ events = 200, rounds = 2, backend = 'file' } = {}) {
  const selectedBackend = normalizeStateBackend(backend);
  const eventCount = Math.max(1, Math.min(5000, Math.trunc(Number(events) || 200)));
  const roundsRounded = Math.max(1, Math.min(6, Math.trunc(Number(rounds) || 2)));
  const samples = [];
  let ok = true;
  for (let index = 0; index < roundsRounded; index += 1) {
    const result = await runStateRound({ events: eventCount, backend: selectedBackend });
    ok = ok && result.ok;
    samples.push(result.elapsedMs);
  }
  const elapsedMs = median(samples);
  return {
    ok,
    backend: selectedBackend,
    events: eventCount,
    rounds: roundsRounded,
    elapsedMs: round(elapsedMs),
    eventsPerSecond: round(eventCount / (elapsedMs / 1000), 1),
    samples: samples.map((value) => round(value)),
  };
}

/** Run selected scenarios; the request scenario keeps the legacy bench keys. */
export async function runBench({ requests = 1000, rounds = 3, scenarios = ['request'], stateBackend = 'file' } = {}) {
  const wanted = new Set(Array.isArray(scenarios) ? scenarios : ['request']);
  const selectedBackend = normalizeStateBackend(stateBackend);
  const out = { schema: BENCH_SCHEMA, network: false, node: process.version };
  let ok = true;
  if (wanted.has('request')) {
    const request = await runRequestBench({ requests, rounds });
    out.ok = request.ok;
    out.gate = request.gate;
    out.requests = request.requests;
    out.elapsedMs = request.elapsedMs;
    out.request = request;
    ok = ok && request.ok;
  }
  if (wanted.has('stream')) {
    const stream = await runStreamBench({ rounds });
    out.stream = stream;
    ok = ok && stream.ok;
  }
  if (wanted.has('state')) {
    const state = await runStateBench({ rounds, backend: selectedBackend });
    out.state = state;
    ok = ok && state.ok;
  }
  out.ok = ok;
  out.targets = evaluateBenchTargets(out);
  return out;
}

export { median };
