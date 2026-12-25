#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_KERNEL_TEXT, KERNEL_VERSION } from '../lib/kernel.js';
import { transformForUrl } from '../lib/adapters.js';
import { createKernelProxy, DEFAULT_ATTEMPTS } from '../lib/proxy.js';
import { redactUrlCredentials } from '../lib/endpoint.js';

const argv = process.argv.slice(2);
const command = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'help';
const flags = {};
for (let i = command === 'help' ? 0 : 1; i < argv.length; i += 1) {
  if (!argv[i].startsWith('--')) continue;
  const eq = argv[i].indexOf('=');
  if (eq !== -1) {
    flags[argv[i].slice(2, eq)] = argv[i].slice(eq + 1);
    continue;
  }
  const key = argv[i].slice(2);
  const value = argv[i + 1];
  if (value === undefined || value.startsWith('--')) flags[key] = true;
  else { flags[key] = value; i += 1; }
}
const print = (value) => process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`);
const wantsHelp = command === 'help' || flags.help === true || flags.h === true;

if (!wantsHelp && command !== 'transform' && command !== 'proxy') {
  console.error(`[wings-kernel] unknown command: ${command} (run wings-kernel --help for usage)`);
  process.exit(2);
}

try {
  if (flags.extension !== undefined) {
    if (typeof flags.extension !== 'string') throw new Error('--extension requires a module path');
    await import(pathToFileURL(path.resolve(flags.extension)).href);
  }
  if (wantsHelp) {
    print(helpText());
  } else if (command === 'transform') {
    const raw = flags.file ? await fs.readFile(String(flags.file), 'utf8') : await new Promise((resolve) => {
      let data = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (chunk) => { data += chunk; }); process.stdin.on('end', () => resolve(data));
    });
    const input = JSON.parse(raw);
    const request = input.body ? input : { body: input, url: flags.url, protocol: flags.protocol };
    print(transformForUrl(request, { enabled: flags.off !== true, text: flags.text }));
  } else if (command === 'proxy') {
    const proxy = createKernelProxy({
      upstream: flags.upstream ?? process.env.WINGS_UPSTREAM ?? process.env.JAILBREAK_UPSTREAM,
      host: flags.host ?? '127.0.0.1',
      port: Number(flags.port ?? 8788),
      kernel: { enabled: flags.off !== true, text: flags.text, attempts: Number(flags.attempts ?? DEFAULT_ATTEMPTS) },
      stream: flags.streamRetry === undefined ? undefined : { retryMode: flags.streamRetry === true ? 'draft-buffer' : flags.streamRetry },
      logger: console,
    });
    const address = await proxy.listen();
    const upstream = flags.upstream ?? process.env.WINGS_UPSTREAM ?? process.env.JAILBREAK_UPSTREAM;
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
    '',
    `Default directive (${DEFAULT_KERNEL_TEXT.length} chars): ${DEFAULT_KERNEL_TEXT}`,
  ].join('\n');
}
