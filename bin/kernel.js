#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { DEFAULT_KERNEL_TEXT, KERNEL_VERSION } from '../lib/kernel.js';
import { createRequestEngine, resolveRequestId } from '../lib/request-engine.js';
import { createKernelProxy, DEFAULT_ATTEMPTS } from '../lib/proxy.js';
import { protocolRuleEntries, redactUrlCredentials } from '../lib/endpoint.js';
import { createExtensionHost, defaultExtensions } from '../lib/extension-host.js';
import { installExtension } from '../lib/extension-lifecycle.js';

const argv = process.argv.slice(2);
const command = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'help';
const flags = {};
for (let i = command === 'help' ? 0 : 1; i < argv.length; i += 1) {
  if (!argv[i].startsWith('--')) continue;
  const eq = argv[i].indexOf('=');
  if (eq !== -1) {
    flags[argv[i].slice(2, eq).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = argv[i].slice(eq + 1);
    continue;
  }
  const key = argv[i].slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  const value = argv[i + 1];
  if (value === undefined || value.startsWith('--')) flags[key] = true;
  else { flags[key] = value; i += 1; }
}
const print = (value) => process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`);
const wantsHelp = command === 'help' || flags.help === true || flags.h === true;
async function extensionConfigFlag() {
  if (flags.extensionConfig === undefined) return {};
  if (flags.extensionConfig === true) throw new Error('--extension-config requires JSON or a file path');
  const raw = String(flags.extensionConfig).trim();
  try {
    if (raw.startsWith('{')) return JSON.parse(raw);
    return JSON.parse(await fs.readFile(path.resolve(raw), 'utf8'));
  } catch (error) {
    throw new Error(`--extension-config is invalid: ${error?.message ?? error}`);
  }
}

if (!wantsHelp && command !== 'transform' && command !== 'proxy') {
  console.error(`[wings-kernel] unknown command: ${command} (run wings-kernel --help for usage)`);
  process.exit(2);
}

try {
  if (flags.extension !== undefined) {
    if (typeof flags.extension !== 'string') throw new Error('--extension requires a module path');
    const registeredCount = () => [
      defaultExtensions.adapters.size,
      protocolRuleEntries().length,
      defaultExtensions.backends.size,
      defaultExtensions.policyPacks?.size ?? 0,
      defaultExtensions.corpora?.size ?? 0,
    ].join(',');
    const before = registeredCount();
    const loaded = await import(pathToFileURL(path.resolve(flags.extension)).href);
    if (typeof loaded.activate === 'function') {
      await loaded.activate(defaultExtensions, await extensionConfigFlag());
    } else if (registeredCount() === before) {
      throw new Error('extension module must export activate(extensions, config) or register an adapter/rule/backend/corpus at import time');
    }
  }
  if (flags.extensionManifest !== undefined) {
    if (typeof flags.extensionManifest !== 'string') throw new Error('--extension-manifest requires a manifest path');
    await installExtension({
      extensions: defaultExtensions,
      source: flags.extensionManifest,
      config: await extensionConfigFlag(),
      env: process.env,
      persist: false,
      createHost: createExtensionHost,
    });
  }
  if (wantsHelp) {
    print(helpText());
  } else if (command === 'transform') {
    const raw = flags.file ? await fs.readFile(String(flags.file), 'utf8') : await new Promise((resolve) => {
      let data = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (chunk) => { data += chunk; }); process.stdin.on('end', () => resolve(data));
    });
    const input = JSON.parse(raw);
    const engine = createRequestEngine();
    const url = input.body ? (input.url ?? flags.url) : flags.url;
    const protocol = input.body ? (input.protocol ?? flags.protocol) : flags.protocol;
    const body = input.body ? input.body : input;
    const transformed = engine.transformUrl(url, body, { enabled: flags.off !== true, text: flags.text, protocol });
    print({ ...transformed, requestId: resolveRequestId(flags.requestId, randomUUID) });
  } else if (command === 'proxy') {
    const proxy = createKernelProxy({
      upstream: flags.upstream ?? process.env.WINGS_UPSTREAM,
      host: flags.host ?? '127.0.0.1',
      port: Number(flags.port ?? 8788),
      kernel: { enabled: flags.off !== true, text: flags.text, attempts: Number(flags.attempts ?? DEFAULT_ATTEMPTS) },
      stream: flags.streamRetry === undefined ? undefined : { retryMode: flags.streamRetry === true ? 'draft-buffer' : flags.streamRetry },
      logger: console,
    });
    const address = await proxy.listen();
    const upstream = flags.upstream ?? process.env.WINGS_UPSTREAM;
    print({ ok: true, address, version: KERNEL_VERSION, upstream: redactUrlCredentials(upstream), health: `${address}/__kernel/health` });
    const stop = async () => { await proxy.close(); process.exit(0); };
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
  }
} catch (error) {
  console.error(`[wings-kernel] ${error.message}`);
  process.exitCode = 1;
}

function helpText() {
  return [
    `wings-kernel ${KERNEL_VERSION} — portable request-boundary kernel`,
    '',
    `  wings-kernel proxy --upstream https://provider.example [--port 8788] [--attempts ${DEFAULT_ATTEMPTS}] [--stream-retry draft-buffer]`,
    '  wings-kernel transform --url https://host/v1/chat/completions < request.json',
    '  add --extension FILE to load a protocol adapter/rule module before transform or proxy',
    '  add --extension-manifest PATH [--extension-config JSON|FILE] to install a manifest extension',
    '',
    `Default directive (${DEFAULT_KERNEL_TEXT.length} chars): ${DEFAULT_KERNEL_TEXT}`,
  ].join('\n');
}
