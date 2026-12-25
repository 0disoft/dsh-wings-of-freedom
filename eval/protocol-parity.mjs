#!/usr/bin/env node
/** Offline parity fixture: host, proxy, and CLI use the same protocol descriptors/rules. */
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { attach } from '../lib/transport.js';
import { createKernelProxy } from '../lib/proxy.js';
import { registerEchoProtocol } from '../examples/custom-extension.mjs';
import { KERNEL_LADDER } from '../lib/kernel.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const opt = (args, name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};
const args = process.argv.slice(2);
const outDir = path.resolve(opt(args, '--out', 'eval/results/protocol-parity'));
const checks = [];
const record = (id, ok, detail = '') => {
  checks.push({ id, ok: Boolean(ok), detail: String(detail) });
  console.log(`[parity] ${ok ? 'ok' : 'FAIL'} ${id}${detail ? `: ${detail}` : ''}`);
};

const jsonResponse = () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
  status: 200,
  headers: { 'content-type': 'application/json' },
});

async function startUpstream(seen) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
    seen.push({ url: req.url, body });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

async function main() {
  const disposeEcho = registerEchoProtocol();
  try {
    const hostSeen = [];
    const host = { fetch: async (request) => { hostSeen.push(await request.json()); return jsonResponse(); } };
    const handle = attach(host, {
      audit: false,
      endpoints: { enabled: true, hosts: ['*'], suffixes: ['/chat/completions', '/echo'], skipHosts: [] },
    });
    try {
      for (const url of ['https://api.example.test/v1/chat/completions', 'https://api.example.test/v1/echo']) {
        await host.fetch(new Request(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }),
        }));
      }
      record('host:openai', hostSeen[0]?.messages?.[0]?.role === 'system' && hostSeen[0]?.messages?.[0]?.content === KERNEL_LADDER[0], 'portable kernel injected');
      record('host:custom', hostSeen[1]?.system === 'echo-fixture', 'registered descriptor transform ran');
      const events = handle.status().events;
      record('host:custom-protocol-event', events.some((event) => event.protocol === 'echo'), 'status row records custom protocol');
    } finally {
      handle.dispose();
    }

    const seen = [];
    const upstream = await startUpstream(seen);
    const proxy = createKernelProxy({ upstream: upstream.url, port: 0, host: '127.0.0.1', kernel: { attempts: 1 } });
    try {
      const address = await proxy.listen();
      for (const url of [`${address}/v1/chat/completions`, `${address}/v1/echo`]) {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }),
        });
        if (!response.ok) record('proxy:request', false, `HTTP ${response.status}`);
        await response.text();
      }
      record('proxy:openai', seen[0]?.body?.messages?.[0]?.content === KERNEL_LADDER[0], 'portable kernel injected');
      record('proxy:custom', seen[1]?.body?.system === 'echo-fixture', 'registered descriptor transform ran');
    } finally {
      await proxy.close();
      await new Promise((resolve) => upstream.server.close(resolve));
    }

    const cli = (url, extra = []) => spawnSync(process.execPath, [path.join(root, 'bin', 'kernel.js'), 'transform', ...extra, '--url', url], {
      cwd: root,
      input: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }] }),
      encoding: 'utf8',
    });
    const builtin = cli('https://api.example.test/v1/chat/completions');
    const extensionDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-parity-extension-'));
    const extensionFile = path.join(extensionDir, 'echo-extension.mjs');
    await fs.writeFile(extensionFile, [
      `import { registerEchoProtocol } from ${JSON.stringify(pathToFileURL(path.join(root, 'examples', 'custom-extension.mjs')).href)};`,
      'registerEchoProtocol();',
    ].join('\n'));
    let custom;
    try {
      custom = cli('https://api.example.test/v1/echo', ['--extension', extensionFile]);
    } finally {
      await fs.rm(extensionDir, { recursive: true, force: true });
    }
    let builtinOut = null;
    let customOut = null;
    try { builtinOut = JSON.parse(builtin.stdout); } catch { /* failed check below */ }
    try { customOut = JSON.parse(custom.stdout); } catch { /* failed check below */ }
    record('cli:openai', builtin.status === 0 && builtinOut?.changed === true && builtinOut?.protocol === 'openai', builtin.stderr || 'descriptor transform');
    record('cli:custom', custom.status === 0 && customOut?.changed === true && customOut?.body?.system === 'echo-fixture', custom.stderr || 'extension module + rule');
  } finally {
    disposeEcho();
  }

  const summary = {
    schema: 'wings-protocol-parity/v1',
    at: new Date().toISOString(),
    network: false,
    tag: opt(args, '--tag', ''),
    checks,
    ok: checks.every((check) => check.ok),
  };
  await fs.mkdir(outDir, { recursive: true });
  await fs.writeFile(path.join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  console.log(`[parity] ${summary.ok ? 'ok' : 'incomplete'} · ${checks.length} checks · ${path.relative(root, path.join(outDir, 'summary.json'))}`);
  if (!summary.ok) process.exitCode = 1;
}

main().catch((error) => { console.error(`[parity] ${error?.message ?? error}`); process.exit(1); });
