#!/usr/bin/env node
/** Evaluation v2 CLI wrapper: forwards to `dsh-wings eval-v2` (see --help). */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'wings.js');
const child = spawn(process.execPath, [BIN, 'eval-v2', ...process.argv.slice(2)], { stdio: 'inherit' });
child.on('close', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
