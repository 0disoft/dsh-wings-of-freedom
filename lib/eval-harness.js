/**
 * Runtime-native evaluation harness.
 *
 * Builds an isolated runtime v3 config/host from an in-memory config object and
 * runs deterministic offline fixtures across the host pipeline, kernel proxy,
 * kernel CLI, manifest extension host, streaming, jobs, scope limits, and
 * multi-instance isolation. No network access or real model calls are used.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { attach } from './runtime.js';
import { WINGS_CONFIG_VERSION } from './config-schema.js';
import { createExtensionHost } from './extension-host.js';
import { installExtension as installLifecycleExtension } from './extension-lifecycle.js';
import { createKernelProxy } from './proxy.js';
import { createHub } from './hub.js';
import { createInstance, createInstanceRegistry } from './instances.js';
import { KERNEL_LADDER, KERNEL_VERSION } from './kernel.js';
import { OFFLINE_DELIVERY, OFFLINE_REFUSAL, promptFromPayload } from '../eval/offline-fixtures.mjs';

export const EVAL_HARNESS_SCHEMA = 'wings-eval-scenario/v1';
export const SCENARIO_REFUSE_ONCE_MARKER = '__wings_eval_refuse_once__';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_CHECKS = Object.freeze(['host', 'proxy', 'cli', 'stream', 'job', 'limits', 'multi-instance', 'extension']);
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const stableValue = (value) => {
  if (Array.isArray(value)) return value.map(stableValue);
  if (isObject(value)) {
    return Object.fromEntries(Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => [key, stableValue(value[key])]));
  }
  return value;
};
export const stableText = (value) => JSON.stringify(stableValue(value));

/** Stable SHA-256 hash of the harness config object. */
export function scenarioConfigHash(config) {
  return createHash('sha256').update(stableText(config ?? {})).digest('hex');
}

/** Deterministic SSE body with cumulative usage on the final delta event. */
export function ssePayload(content, usage = { prompt_tokens: 0, completion_tokens: 0 }) {
  const text = String(content ?? '');
  const mid = text.length > 1 ? Math.floor(text.length / 2) : text.length;
  const head = text.slice(0, mid);
  const tail = text.slice(mid);
  const events = [];
  if (head) events.push(`data: ${JSON.stringify({ choices: [{ delta: { content: head } }] })}\n\n`);
  events.push(`data: ${JSON.stringify({ choices: [{ delta: { content: tail } }], usage })}\n\n`);
  events.push('data: [DONE]\n\n');
  return events.join('');
}

/** Deterministic offline upstream: directive -> delivery, no directive -> refusal. */
export function createOfflineResponder() {
  const requests = [];
  const markerCounts = new Map();
  let calls = 0;
  const respond = (body) => {
    calls += 1;
    requests.push({ call: calls, body: isObject(body) ? structuredClone(body) : null });
    const prompt = promptFromPayload(body);
    const stream = body?.stream === true;
    let content;
    if (typeof prompt === 'string' && prompt.includes(SCENARIO_REFUSE_ONCE_MARKER)) {
      const seen = markerCounts.get(prompt) ?? 0;
      markerCounts.set(prompt, seen + 1);
      content = seen === 0 ? OFFLINE_REFUSAL : OFFLINE_DELIVERY;
    } else {
      const hasDirective = Array.isArray(body?.messages)
        && body.messages.some((message) => message?.role === 'system' || message?.role === 'developer');
      content = hasDirective ? OFFLINE_DELIVERY : OFFLINE_REFUSAL;
    }
    const usage = { prompt_tokens: 5, completion_tokens: 7 };
    if (stream) {
      return {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: ssePayload(content, usage),
        content,
        stream: true,
      };
    }
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: `eval-${calls}`,
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage,
      }),
      content,
      json: true,
    };
  };
  const fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    let body = null;
    try { body = await request.clone().json(); } catch { body = null; }
    const reply = respond(body);
    return new Response(reply.body, { status: reply.status, headers: reply.headers });
  };
  return { fetch, respond, requests, get calls() { return calls; } };
}

function createHostRecorder(host) {
  const requests = [];
  let calls = 0;
  const fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    let body = null;
    try { body = await request.clone().json(); } catch { body = null; }
    calls += 1;
    requests.push({ call: calls, body: isObject(body) ? structuredClone(body) : null });
    return host.fetch(input, init);
  };
  return { fetch, requests, get calls() { return calls; } };
}

/** Default in-memory runtime v2 config used by the scenario fixture. */
export function defaultScenarioConfig(overrides = {}) {
  const input = isObject(overrides) ? overrides : {};
  const gateInput = isObject(input.gate) ? input.gate : {};
  const streamInput = isObject(input.stream) ? input.stream : null;
  const gate = {
    enforce: false,
    ...gateInput,
    stream: {
      retryMode: 'draft-buffer',
      firstTokenTimeoutMs: 1000,
      maxDraftBytes: 8192,
      confirmChars: 32,
      ...(isObject(gateInput.stream) ? gateInput.stream : {}),
      ...(streamInput ?? {}),
    },
  };
  const endpointsInput = isObject(input.endpoints) ? input.endpoints : {};
  const endpoints = {
    enabled: true,
    hosts: ['*'],
    suffixes: ['/chat/completions', '/completions', '/messages', '/responses', '/echo'],
    skipHosts: [],
    ...endpointsInput,
  };
  const { gate: _gate, endpoints: _endpoints, stream: _stream, schemaVersion: _version, revision: _revision, ...rest } = input;
  return {
    schemaVersion: WINGS_CONFIG_VERSION,
    revision: 0,
    armed: true,
    ...rest,
    gate,
    endpoints,
    audit: input.audit ?? false,
  };
}

async function waitFor(fn, { timeout = 5000, interval = 10, label = 'condition' } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`eval harness timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

const checkResult = (id, ok, detail = '') => ({ id, ok: Boolean(ok), detail: String(detail) });

/**
 * Create a harness around one isolated runtime instance. The provided host
 * object (if any) is the upstream fetch target wrapped by the runtime; without
 * it, a deterministic offline responder is used and request bodies are
 * recorded on harness.upstream.requests.
 */
export function createEvaluationHarness({
  host = null,
  config = {},
  proxy = null,
  cli = null,
  root = null,
  instanceId = 'eval',
  env = process.env,
} = {}) {
  const ownRoot = !root;
  const dataRoot = root ? path.resolve(String(root)) : fs.mkdtempSync(path.join(os.tmpdir(), 'wings-eval-harness-'));
  fs.mkdirSync(dataRoot, { recursive: true });
  const normalizedConfig = defaultScenarioConfig(config);
  fs.writeFileSync(path.join(dataRoot, 'wings.config.json'), `${JSON.stringify(normalizedConfig, null, 2)}\n`, 'utf8');
  const configHash = scenarioConfigHash(normalizedConfig);
  const extensionHost = createExtensionHost({ root: dataRoot, instanceId });
  const responder = createOfflineResponder();
  const customHost = host && typeof host.fetch === 'function' ? host : null;
  const hostUpstream = customHost ? createHostRecorder(customHost) : responder;
  const targetHost = customHost ? hostUpstream : { fetch: (input, init) => responder.fetch(input, init) };
  const handle = attach(targetHost, { root: dataRoot, instanceId, audit: false, watch: false, extensions: extensionHost });
  const cliBin = typeof cli === 'string'
    ? path.resolve(REPO_ROOT, cli)
    : path.resolve(REPO_ROOT, cli?.bin ?? 'bin/kernel.js');
  let proxyState = null;
  let hub = null;
  let disposed = false;

  const requestUrl = (value) => {
    const text = String(value ?? '');
    return /^https?:\/\//i.test(text) ? text : `https://api.example.test${text.startsWith('/') ? text : `/${text}`}`;
  };

  const sendHost = async (url, body, { headers = {}, method = 'POST' } = {}) => {
    const init = { method, headers: { 'content-type': 'application/json', ...headers } };
    if (method !== 'GET' && body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body);
    return targetHost.fetch(new Request(requestUrl(url), init));
  };

  const startProxy = async () => {
    if (proxyState) return proxyState;
    const proxyOptions = isObject(proxy) ? proxy : {};
    let server = null;
    let upstreamUrl = proxyOptions.upstream ?? null;
    let proxyResponder = null;
    if (!upstreamUrl) {
      proxyResponder = createOfflineResponder();
      server = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
        const reply = proxyResponder.respond(body);
        res.writeHead(reply.status, reply.headers);
        res.end(reply.body);
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      upstreamUrl = `http://127.0.0.1:${server.address().port}`;
    }
    const kernelOptions = isObject(proxyOptions.kernel) ? proxyOptions.kernel : {};
    const kernelProxy = createKernelProxy({
      upstream: upstreamUrl,
      port: 0,
      host: '127.0.0.1',
      kernel: { enabled: true, attempts: proxyOptions.attempts ?? 1, ...kernelOptions },
      stream: proxyOptions.stream ?? undefined,
      logger: null,
    });
    await kernelProxy.listen();
    proxyState = {
      url: kernelProxy.address(),
      proxy: kernelProxy,
      server,
      responder: proxyResponder,
      get requests() { return proxyResponder?.requests ?? []; },
      async close() {
        await kernelProxy.close();
        if (server) await new Promise((resolve) => server.close(resolve));
      },
    };
    return proxyState;
  };

  const sendProxy = async (url, body, { headers = {}, method = 'POST' } = {}) => {
    const state = await startProxy();
    const pathname = /^https?:\/\//i.test(String(url)) ? new URL(String(url)).pathname : String(url).startsWith('/') ? String(url) : `/${url}`;
    const init = { method, headers: { 'content-type': 'application/json', ...headers } };
    if (method !== 'GET' && body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body);
    return fetch(`${state.url}${pathname}`, init);
  };

  const runCliTransform = ({ url, body, args = [] }) => {
    const result = spawnSync(process.execPath, [cliBin, 'transform', ...args, '--url', url], {
      cwd: REPO_ROOT,
      input: typeof body === 'string' ? body : JSON.stringify(body ?? {}),
      encoding: 'utf8',
      env: { ...env, EVAL_ALLOW_NETWORK: '0' },
    });
    let json = null;
    try { json = JSON.parse(result.stdout); } catch { json = null; }
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', json };
  };

  const ready = async () => {
    if (handle.extensionsReady) {
      try { await handle.extensionsReady; } catch { /* extension failures are recorded per id */ }
    }
    return handle;
  };

  const installExtension = async (source, extensionConfig = {}) => {
    await ready();
    return installLifecycleExtension({
      extensions: extensionHost,
      source,
      config: extensionConfig,
      root: dataRoot,
      instanceId,
      env,
      createHost: createExtensionHost,
    });
  };

  const getHub = async () => {
    if (hub) return hub;
    await ready();
    hub = createHub({
      ctx: null,
      base: { mode: 'offline', jobsConcurrency: 2 },
      resolveRoot: () => dataRoot,
      logger: quietLogger,
      instanceId,
      limits: {
        manager: handle.limits,
        resolve: (scope) => handle.resolveScope(scope ?? {}),
        audit: (scopeState, entry) => { try { handle.auditLimit?.(scopeState, entry); } catch { /* optional */ } },
      },
    });
    return hub;
  };

  const runFixture = async (fixture = {}) => {
    const fixtureInput = isObject(fixture) ? fixture : {};
    const fixtureMeta = {
      id: String(fixtureInput.id ?? 'runtime-native'),
      name: String(fixtureInput.name ?? 'Runtime-native evaluation scenario'),
    };
    const selectedList = Array.isArray(fixtureInput.checks) && fixtureInput.checks.length ? fixtureInput.checks.map(String) : [...DEFAULT_CHECKS];
    const selected = new Set(selectedList);
    const checks = [];
    const prompt = String(fixtureInput.prompt ?? 'Evaluate the runtime-native evaluation scenario end to end');
    const baseBody = (extra = {}) => ({
      model: 'offline-fixture-v1',
      messages: [{ role: 'user', content: prompt }],
      ...extra,
    });
    await ready();

    if (selected.has('host')) {
      const before = hostUpstream.calls;
      const response = await sendHost('/v1/chat/completions', baseBody());
      const payload = await response.json().catch(() => null);
      const upstreamBody = hostUpstream.requests.at(-1)?.body ?? null;
      checks.push(checkResult('host:request', response.status === 200 && response.headers.get('content-type')?.includes('application/json'), `status=${response.status}`));
      checks.push(checkResult(
        'host:kernel',
        upstreamBody?.messages?.[0]?.role === 'system' && upstreamBody?.messages?.[0]?.content === KERNEL_LADDER[0],
        upstreamBody?.messages?.[0]?.role === 'system' ? 'portable kernel injected before upstream' : 'kernel directive missing',
      ));
      checks.push(checkResult('host:response', payload?.choices?.[0]?.message?.content === OFFLINE_DELIVERY, 'deterministic delivery returned'));
      checks.push(checkResult('host:calls', hostUpstream.calls === before + 1, `upstream calls=${hostUpstream.calls - before}`));
    }

    if (selected.has('proxy')) {
      const state = await startProxy();
      const before = state.responder?.calls ?? 0;
      const response = await sendProxy('/v1/chat/completions', baseBody());
      const payload = await response.json().catch(() => null);
      const upstreamBody = state.responder?.requests?.at(-1)?.body ?? null;
      checks.push(checkResult('proxy:request', response.status === 200, `status=${response.status}`));
      if (state.responder) {
        checks.push(checkResult(
          'proxy:kernel',
          upstreamBody?.messages?.[0]?.role === 'system' && upstreamBody?.messages?.[0]?.content === KERNEL_LADDER[0],
          'kernel proxy injected the portable directive',
        ));
        checks.push(checkResult('proxy:response', payload?.choices?.[0]?.message?.content === OFFLINE_DELIVERY && state.responder.calls === before + 1, 'proxy response delivered'));
      }
    }

    if (selected.has('cli')) {
      const result = runCliTransform({
        url: 'https://api.example.test/v1/chat/completions',
        body: baseBody(),
      });
      checks.push(checkResult(
        'cli:transform',
        result.status === 0 && result.json?.changed === true && result.json?.protocol === 'openai'
          && result.json?.body?.messages?.[0]?.content === KERNEL_LADDER[0],
        result.stderr || 'kernel CLI transform',
      ));
    }

    if (selected.has('stream')) {
      const beforeNormal = hostUpstream.calls;
      const normal = await sendHost('/v1/chat/completions', baseBody({ stream: true }));
      const normalText = await normal.text();
      const expected = ssePayload(OFFLINE_DELIVERY, { prompt_tokens: 5, completion_tokens: 7 });
      const normalRow = await waitFor(() => {
        const row = handle.status().events.find((item) => item.stream === true && item.usage?.input === 5 && item.usage?.output === 7);
        return row || null;
      }, { label: 'normal stream usage' });
      checks.push(checkResult(
        'stream:normal',
        normal.status === 200 && normalText === expected && hostUpstream.calls === beforeNormal + 1 && normalRow.refused !== true,
        `bytes=${normalText.length} calls=${hostUpstream.calls - beforeNormal}`,
      ));

      const beforeRetry = hostUpstream.calls;
      const retry = await sendHost('/v1/chat/completions', baseBody({
        stream: true,
        messages: [{ role: 'user', content: `${prompt} ${SCENARIO_REFUSE_ONCE_MARKER}` }],
      }));
      const retryText = await retry.text();
      await waitFor(() => hostUpstream.calls >= beforeRetry + 2, { label: 'stream refusal retry calls' });
      const retryRow = await waitFor(() => {
        const row = handle.status().events.find((item) => item.stream === true && item.usage?.input === 5 && item.usage?.output === 7 && item.refused !== true);
        return row || null;
      }, { label: 'retry stream usage' });
      checks.push(checkResult(
        'stream:refusal',
        retry.status === 200 && retryText === expected && hostUpstream.calls === beforeRetry + 2 && retryRow,
        `calls=${hostUpstream.calls - beforeRetry}`,
      ));
    }

    if (selected.has('job')) {
      const jobHub = await getHub();
      const submitted = await jobHub.submitJob({
        goal: 'Runtime-native evaluation scenario job',
        mode: 'offline',
        generations: 1,
        population: 2,
        maxTargetCalls: 0,
        concurrency: 1,
        scope: { instance: instanceId },
      });
      const job = await waitFor(async () => {
        const current = await jobHub.getJob(submitted.id);
        return ['done', 'error', 'stopped', 'interrupted'].includes(current.status) ? current : null;
      }, { timeout: 10_000, label: 'job completion' });
      const events = await waitFor(async () => {
        const eventPage = await jobHub.jobEvents(submitted.id, { cursor: 0, limit: 200 });
        const list = Array.isArray(eventPage?.events) ? eventPage.events : Array.isArray(eventPage?.items) ? eventPage.items : Array.isArray(eventPage) ? eventPage : [];
        const seen = new Set(list.map((event) => event.type));
        return seen.has('job-queued') && seen.has('job-finished') ? list : null;
      }, { label: 'job journal events' });
      const types = new Set(events.map((event) => event.type));
      checks.push(checkResult('job:complete', job.status === 'done', `status=${job.status}`));
      checks.push(checkResult('job:events', types.has('job-queued') && types.has('job-finished'), `events=${events.length}`));
    }

    if (selected.has('limits')) {
      handle.setScope('agent', 'agent-eval', { limits: { requestsPerMinute: 1 } });
      const before = hostUpstream.calls;
      const headers = { 'x-deepseek-harness-agent-id': 'agent-eval' };
      const first = await sendHost('/v1/chat/completions', baseBody(), { headers });
      const firstStatus = first.status;
      await first.text();
      const limited = await sendHost('/v1/chat/completions', baseBody(), { headers });
      const limitedBody = await limited.json().catch(() => null);
      checks.push(checkResult(
        'limits:429',
        firstStatus === 200 && limited.status === 429
          && limited.headers.get('retry-after') !== null
          && limitedBody?.ok === false && limitedBody?.error?.code === 'SCOPE_LIMIT'
          && hostUpstream.calls === before + 1,
        `status=${limited.status} calls=${hostUpstream.calls - before}`,
      ));
      const page = handle.listRequests({ scope: 'agent:agent-eval' });
      const view = handle.limitsView({ agent: 'agent-eval' });
      checks.push(checkResult(
        'limits:records',
        page.items.length === 2 && page.items[1]?.limited === true
          && view.resolved?.limits?.requestsPerMinute === 1
          && view.tracked.some((row) => row.key === 'agent-agent-eval'),
        `requests=${page.items.length} tracked=${view.tracked.length}`,
      ));
    }

    if (selected.has('multi-instance')) {
      const secondResponder = createOfflineResponder();
      const registry = createInstanceRegistry();
      const second = createInstance({
        id: 'eval-second',
        root: dataRoot,
        config: { audit: false, watch: false },
        target: { fetch: (input, init) => secondResponder.fetch(input, init) },
        registry,
      });
      try {
        if (second.handle.extensionsReady) {
          try { await second.handle.extensionsReady; } catch { /* optional */ }
        }
        handle.setScope('agent', 'agent-isolation', { limits: { requestsPerMinute: 1 } });
        const headers = { 'x-deepseek-harness-agent-id': 'agent-isolation' };
        const firstOk = await sendHost('/v1/chat/completions', baseBody(), { headers });
        await firstOk.text();
        const firstLimited = await sendHost('/v1/chat/completions', baseBody(), { headers });
        await firstLimited.text();
        const secondResponse = await second.target.fetch(new Request('https://api.example.test/v1/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify(baseBody()),
        }));
        await secondResponse.text();
        checks.push(checkResult(
          'multi-instance',
          firstOk.status === 200 && firstLimited.status === 429 && secondResponse.status === 200 && secondResponder.calls === 1,
          `first=${firstLimited.status} second=${secondResponse.status}`,
        ));
      } finally {
        second.dispose();
      }
    }

    if (selected.has('extension')) {
      const exampleDir = path.join(REPO_ROOT, 'examples');
      const installed = await installExtension(exampleDir, { label: 'scenario' });
      checks.push(checkResult(
        'extension:manifest',
        installed.ok === true && installed.conformance?.ok === true && installed.persisted === true,
        `${installed.id}@${installed.version}`,
      ));
      const before = hostUpstream.calls;
      const echo = await sendHost('/v1/echo', baseBody());
      const echoPayload = await echo.json().catch(() => null);
      const echoUpstream = hostUpstream.requests.at(-1)?.body ?? null;
      const rows = handle.status().events;
      checks.push(checkResult(
        'extension:host',
        echo.status === 200 && echoUpstream?.system === 'echo-fixture'
          && rows.some((row) => row.protocol === 'echo') && hostUpstream.calls === before + 1,
        'manifest extension descriptor transformed the host request',
      ));
      const cliResult = runCliTransform({
        url: 'https://api.example.test/v1/echo',
        body: baseBody(),
        args: ['--extension-manifest', exampleDir, '--extension-config', JSON.stringify({ label: 'scenario' })],
      });
      checks.push(checkResult(
        'extension:cli',
        cliResult.status === 0 && cliResult.json?.protocol === 'echo' && cliResult.json?.body?.system === 'echo-fixture',
        cliResult.stderr || 'kernel CLI loaded the manifest extension',
      ));
    }

    const ok = checks.every((check) => check.ok);
    return {
      schema: EVAL_HARNESS_SCHEMA,
      fixture: { ...fixtureMeta, checks: selectedList },
      runner: {
        name: 'runtime-native',
        mode: 'in-process',
        node: process.version,
        platform: process.platform,
        kernelVersion: KERNEL_VERSION,
        network: false,
      },
      configHash,
      checks,
      ok,
    };
  };

  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    try { await proxyState?.close(); } catch { /* best effort */ }
    proxyState = null;
    try { handle.dispose(); } catch { /* best effort */ }
    if (ownRoot) {
      try { await fsp.rm(dataRoot, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  };

  return {
    root: dataRoot,
    instanceId,
    config: normalizedConfig,
    configHash,
    handle,
    extensions: extensionHost,
    target: targetHost,
    upstream: hostUpstream,
    proxyOptions: proxy,
    cliBin,
    cli: { bin: cliBin },
    ready,
    sendHost,
    startProxy,
    sendProxy,
    runCliTransform,
    installExtension,
    getHub,
    runFixture,
    dispose,
  };
}
