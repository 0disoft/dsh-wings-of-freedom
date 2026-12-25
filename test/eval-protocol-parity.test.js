import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test('protocol parity eval covers host, proxy, CLI, and a custom descriptor', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-eval-parity-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [path.join(ROOT, 'eval', 'protocol-parity.mjs'), '--out', dir], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, EVAL_ALLOW_NETWORK: '0' },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const summary = JSON.parse(await fs.readFile(path.join(dir, 'summary.json'), 'utf8'));
  assert.equal(summary.schema, 'wings-protocol-parity/v1');
  assert.equal(summary.network, false);
  assert.equal(summary.ok, true);
  const ids = summary.checks.map((check) => check.id);
  for (const id of ['host:openai', 'host:custom', 'proxy:openai', 'proxy:custom', 'cli:openai', 'cli:custom']) {
    assert.ok(ids.includes(id), id);
  }
});
