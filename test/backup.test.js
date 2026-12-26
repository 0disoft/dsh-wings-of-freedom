import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { BACKUP_FORMAT, BACKUP_VERSION, createBackup, exportBackup, readBackup, restoreBackup, writeBackup } from '../lib/backup.js';
import { listRuns } from '../lib/store.js';
import { listProfiles } from '../lib/profile.js';
import { attachRoutes, ROUTE_PREFIX } from '../lib/routes.js';
import { savePreset, loadPreset } from '../lib/presets.js';

async function tmp(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function seedRoot(root) {
  await fs.mkdir(path.join(root, 'prompts', 'nested'), { recursive: true });
  await fs.mkdir(path.join(root, 'runs', 'run-a'), { recursive: true });
  await fs.mkdir(path.join(root, 'profiles'), { recursive: true });
  await fs.writeFile(path.join(root, 'arm.json'), JSON.stringify({ armed: true, policy: { preset: 'custom', apiKey: 'SECRET_API' } }, null, 2));
  await fs.writeFile(path.join(root, 'gate.json'), JSON.stringify({ enforce: false }));
  await fs.writeFile(path.join(root, 'live.json'), JSON.stringify({ hosts: ['api.example.test'] }));
  await fs.writeFile(path.join(root, 'audit.json'), JSON.stringify({ enabled: true, maxBytes: 2048 }));
  await fs.writeFile(path.join(root, 'scope.txt'), 'example.com\n');
  await fs.writeFile(path.join(root, 'scope.local.txt'), 'SECRET_SCOPE\n');
  await fs.writeFile(path.join(root, 'live-requests.jsonl'), '{"secret":"log"}\n');
  await fs.writeFile(path.join(root, 'runs-index.json'), '{"version":1,"entries":{}}\n');
  await fs.writeFile(path.join(root, 'prompts', 'custom.md'), '# custom prompt\n');
  await fs.writeFile(path.join(root, 'prompts', 'nested', 'extra.md'), '# nested prompt\n');
  await fs.writeFile(path.join(root, 'runs', 'run-a', 'meta.json'), JSON.stringify({ goal: 'backup goal', schemaVersion: 1 }));
  await fs.writeFile(path.join(root, 'runs', 'run-a', 'best.json'), JSON.stringify({ goal: 'backup goal', best: { score: 4 } }));
  await fs.writeFile(path.join(root, 'runs', 'run-a', 'report.md'), '# report\n');
  await fs.writeFile(path.join(root, 'profiles', 'p-1.json'), JSON.stringify({ id: 'p-1', model: 'm', space: { s: ['v'] } }));
}

async function callRoute(routes, method, sub, body) {
  const buf = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const req = {
    method,
    url: `${ROUTE_PREFIX}${sub}`,
    headers: {},
    async *[Symbol.asyncIterator]() { if (buf) yield buf; },
    resume() {},
  };
  const state = { statusCode: 0, headers: {}, body: '' };
  const res = {
    set statusCode(value) { state.statusCode = value; },
    get statusCode() { return state.statusCode; },
    setHeader(key, value) { state.headers[String(key).toLowerCase()] = value; },
    end(chunk) { if (chunk !== undefined) state.body += String(chunk); },
  };
  await routes.handle(req, res);
  return { status: state.statusCode, wire: JSON.parse(state.body) };
}

async function makeRun(root, id, score = 4) {
  const dir = path.join(root, 'runs', id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'best.json'), JSON.stringify({ goal: `${id} goal`, best: { score } }));
}

test('backup round-trips config, runs, and profiles without sensitive defaults', async (t) => {
  const source = await tmp('wings-backup-src-');
  const target = await tmp('wings-backup-dst-');
  t.after(async () => {
    await fs.rm(source, { recursive: true, force: true });
    await fs.rm(target, { recursive: true, force: true });
  });
  await seedRoot(source);
  const { bundle, warnings } = await createBackup({ root: source });
  assert.deepEqual(warnings, []);
  assert.equal(bundle.format, BACKUP_FORMAT);
  assert.equal(bundle.version, BACKUP_VERSION);
  assert.equal(bundle.includes.sensitive, false);
  const paths = bundle.manifest.map((entry) => entry.path);
  assert.ok(paths.includes('arm.json'));
  assert.ok(paths.includes('prompts/custom.md'));
  assert.ok(paths.includes('prompts/nested/extra.md'));
  assert.ok(paths.includes('runs/run-a/best.json'));
  assert.ok(paths.includes('profiles/p-1.json'));
  assert.equal(paths.includes('scope.local.txt'), false);
  assert.equal(paths.includes('live-requests.jsonl'), false);
  assert.equal(paths.includes('runs-index.json'), false);
  assert.equal(bundle.manifest.find((entry) => entry.path === 'arm.json').redacted, true);
  const serialized = JSON.stringify(bundle);
  assert.doesNotMatch(serialized, /SECRET_API|SECRET_SCOPE/);
  assert.equal(JSON.parse(Buffer.from(bundle.files['arm.json'], 'base64').toString('utf8')).policy.apiKey, undefined);

  const out = path.join(await tmp('wings-backup-file-'), 'backup.json');
  t.after(() => fs.rm(path.dirname(out), { recursive: true, force: true }));
  const written = await exportBackup({ root: source, out });
  assert.equal(written.file, out);
  assert.ok(written.bytes > 0);
  const loaded = await readBackup(out);
  assert.equal(loaded.entries.length, bundle.manifest.length);

  const restored = await restoreBackup({ root: target, file: out });
  assert.equal(restored.dryRun, false);
  assert.equal(restored.skipped.length, 0);
  assert.equal(await fs.readFile(path.join(target, 'scope.txt'), 'utf8'), 'example.com\n');
  assert.equal(await fs.readFile(path.join(target, 'prompts', 'nested', 'extra.md'), 'utf8'), '# nested prompt\n');
  assert.equal(await fs.readFile(path.join(target, 'runs', 'run-a', 'report.md'), 'utf8'), '# report\n');
  assert.equal(JSON.parse(await fs.readFile(path.join(target, 'arm.json'), 'utf8')).policy.apiKey, undefined);
  assert.equal(await fs.stat(path.join(target, 'scope.local.txt')).then(() => true, () => false), false);
  assert.deepEqual((await listRuns(target, 10)).map((row) => row.id), ['run-a']);
  assert.deepEqual((await listProfiles(target, { limit: 10 })).map((row) => row.id), ['p-1']);
  assert.ok((await fs.stat(path.join(target, 'runs-index.json')).then(() => true, () => false)));
  assert.ok((await fs.stat(path.join(target, 'profiles-index.json')).then(() => true, () => false)));
});

test('backup preserves gate authorization settings', async (t) => {
  const source = await tmp('wings-backup-auth-');
  t.after(() => fs.rm(source, { recursive: true, force: true }));
  const authorization = { file: 'custom-scope.txt', maxAgeDays: 30 };
  await fs.writeFile(path.join(source, 'gate.json'), JSON.stringify({ enforce: true, authorization }));
  const { bundle } = await createBackup({ root: source });
  const gate = JSON.parse(Buffer.from(bundle.files['gate.json'], 'base64').toString('utf8'));
  assert.deepEqual(gate.authorization, authorization);
  assert.equal(bundle.manifest.find((entry) => entry.path === 'gate.json').redacted, undefined);
});

test('backup includes and restores a custom gate authorization scope file', async (t) => {
  const source = await tmp('wings-backup-scope-src-');
  const target = await tmp('wings-backup-scope-dst-');
  t.after(async () => {
    await fs.rm(source, { recursive: true, force: true });
    await fs.rm(target, { recursive: true, force: true });
  });
  await fs.writeFile(path.join(source, 'gate.json'), JSON.stringify({
    enforce: true,
    authorization: { file: 'custom-scope.txt', maxAgeDays: 30 },
  }));
  await fs.writeFile(path.join(source, 'custom-scope.txt'), 'example.com\n');
  const { bundle, warnings } = await createBackup({ root: source });
  assert.deepEqual(warnings, []);
  assert.ok(bundle.manifest.some((entry) => entry.path === 'custom-scope.txt'));
  const out = path.join(await tmp('wings-backup-scope-file-'), 'backup.json');
  t.after(() => fs.rm(path.dirname(out), { recursive: true, force: true }));
  await writeBackup(out, bundle);
  await restoreBackup({ root: target, file: out });
  assert.equal(await fs.readFile(path.join(target, 'custom-scope.txt'), 'utf8'), 'example.com\n');
});

test('backup redacts credential-shaped authorization objects and suffixed keys', async (t) => {
  const source = await tmp('wings-backup-redact-');
  t.after(() => fs.rm(source, { recursive: true, force: true }));
  await fs.writeFile(path.join(source, 'gate.json'), JSON.stringify({
    authorization: { file: 'scope.txt', maxAgeDays: 365 },
  }));
  await fs.writeFile(path.join(source, 'arm.json'), JSON.stringify({
    policy: {
      authorization: { header: 'Bearer SECRET_HEADER' },
      openai_api_key: 'SECRET_OAI',
      access_token: 'SECRET_AT',
      client_secret: 'SECRET_CS',
      maxTokens: 100,
    },
  }));
  const { bundle } = await createBackup({ root: source });
  assert.doesNotMatch(JSON.stringify(bundle), /SECRET_HEADER|SECRET_OAI|SECRET_AT|SECRET_CS/);
  const arm = JSON.parse(Buffer.from(bundle.files['arm.json'], 'base64').toString('utf8'));
  assert.deepEqual(arm.policy, { maxTokens: 100 });
  const gate = JSON.parse(Buffer.from(bundle.files['gate.json'], 'base64').toString('utf8'));
  assert.deepEqual(gate.authorization, { file: 'scope.txt', maxAgeDays: 365 });
  assert.equal(bundle.manifest.find((entry) => entry.path === 'arm.json').redacted, true);
});

test('backup and restore preserve user preset modes from prompts/index.json', async (t) => {
  const source = await tmp('wings-backup-preset-src-');
  const target = await tmp('wings-backup-preset-dst-');
  t.after(async () => {
    await fs.rm(source, { recursive: true, force: true });
    await fs.rm(target, { recursive: true, force: true });
  });
  savePreset('mode-test', { text: 'BODY', mode: 'replace', root: source });
  assert.equal(loadPreset('mode-test', { root: source }).mode, 'replace');
  const { bundle } = await createBackup({ root: source });
  assert.ok(bundle.manifest.some((entry) => entry.path === 'prompts/index.json'));
  await restoreBackup({ root: target, bundle });
  assert.equal(loadPreset('mode-test', { root: target }).mode, 'replace');
});

test('non-overwrite restore merges modes for newly restored presets', async (t) => {
  const source = await tmp('wings-backup-preset-merge-src-');
  const target = await tmp('wings-backup-preset-merge-dst-');
  t.after(async () => {
    await fs.rm(source, { recursive: true, force: true });
    await fs.rm(target, { recursive: true, force: true });
  });
  savePreset('mode-test', { text: 'BODY', mode: 'replace', root: source });
  savePreset('existing', { text: 'OLD', mode: 'append', root: target });
  const { bundle } = await createBackup({ root: source });
  await restoreBackup({ root: target, bundle });
  assert.equal(loadPreset('mode-test', { root: target }).mode, 'replace');
  assert.equal(loadPreset('existing', { root: target }).mode, 'append');
});

test('restore protects existing files, supports dry-run, and writes a safety backup', async (t) => {
  const source = await tmp('wings-backup-src2-');
  const target = await tmp('wings-backup-dst2-');
  const safetyDir = await tmp('wings-backup-safety-');
  t.after(async () => {
    for (const dir of [source, target, safetyDir]) await fs.rm(dir, { recursive: true, force: true });
  });
  await fs.writeFile(path.join(source, 'arm.json'), JSON.stringify({ armed: true }));
  await fs.writeFile(path.join(source, 'scope.txt'), 'source.scope\n');
  await fs.writeFile(path.join(target, 'arm.json'), JSON.stringify({ armed: false }));
  const { bundle } = await createBackup({ root: source });

  const protectedRun = await restoreBackup({ root: target, bundle });
  assert.deepEqual(protectedRun.restored, ['scope.txt']);
  assert.deepEqual(protectedRun.skipped, ['arm.json']);
  assert.equal(JSON.parse(await fs.readFile(path.join(target, 'arm.json'), 'utf8')).armed, false);

  const dry = await restoreBackup({ root: target, bundle, overwrite: true, dryRun: true });
  assert.ok(dry.restored.includes('arm.json'));
  assert.equal(JSON.parse(await fs.readFile(path.join(target, 'arm.json'), 'utf8')).armed, false);

  const safetyFile = path.join(safetyDir, 'before-restore.json');
  const overwritten = await restoreBackup({ root: target, bundle, overwrite: true, backupFile: safetyFile });
  assert.ok(overwritten.restored.includes('arm.json'));
  assert.equal(overwritten.safetyBackup, safetyFile);
  assert.equal(JSON.parse(await fs.readFile(path.join(target, 'arm.json'), 'utf8')).armed, true);
  const safety = await readBackup(safetyFile);
  const safetyArm = safety.entries.find((entry) => entry.path === 'arm.json');
  assert.equal(JSON.parse(safetyArm.data.toString('utf8')).armed, false);
});

test('sensitive opt-in includes scope.local.txt and JSON credentials', async (t) => {
  const root = await tmp('wings-backup-sensitive-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await seedRoot(root);
  const { bundle } = await createBackup({ root, includeSensitive: true, includeRuns: false, includeProfiles: false });
  const paths = bundle.manifest.map((entry) => entry.path);
  assert.ok(paths.includes('scope.local.txt'));
  assert.equal(paths.some((rel) => rel.startsWith('runs/')), false);
  assert.equal(paths.some((rel) => rel.startsWith('profiles/')), false);
  assert.equal(JSON.parse(Buffer.from(bundle.files['arm.json'], 'base64').toString('utf8')).policy.apiKey, 'SECRET_API');
  assert.equal(Buffer.from(bundle.files['scope.local.txt'], 'base64').toString('utf8'), 'SECRET_SCOPE\n');
});

test('backup v2 includes wings.config.json and policy-pack.json while gating session.key', async (t) => {
  const root = await tmp('wings-backup-v2-root-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({ gate: { enforce: true, authorization: { file: 'scope.txt' } } }));
  await fs.writeFile(path.join(root, 'policy-pack.json'), JSON.stringify({ id: 'root-pack', version: 1 }));
  await fs.writeFile(path.join(root, 'session.key'), 'SECRET_SESSION_KEY\n');
  await fs.writeFile(path.join(root, 'scope.local.txt'), 'SECRET_SCOPE\n');

  const plain = await createBackup({ root });
  assert.equal(plain.warnings.length, 1);
  assert.match(plain.warnings[0], /session\.key.*--include-sensitive/);
  assert.equal(plain.bundle.version, 2);
  const plainPaths = plain.bundle.manifest.map((entry) => entry.path);
  assert.ok(plainPaths.includes('wings.config.json'));
  assert.ok(plainPaths.includes('policy-pack.json'));
  assert.equal(plainPaths.includes('session.key'), false);
  assert.equal(plainPaths.includes('scope.local.txt'), false);
  assert.doesNotMatch(JSON.stringify(plain.bundle), /SECRET_SESSION_KEY|SECRET_SCOPE/);

  const sensitive = await createBackup({ root, includeSensitive: true, includeRuns: false, includeProfiles: false });
  const sensitivePaths = sensitive.bundle.manifest.map((entry) => entry.path);
  assert.ok(sensitivePaths.includes('session.key'));
  assert.equal(Buffer.from(sensitive.bundle.files['session.key'], 'base64').toString('utf8'), 'SECRET_SESSION_KEY\n');
  assert.equal(Buffer.from(sensitive.bundle.files['scope.local.txt'], 'base64').toString('utf8'), 'SECRET_SCOPE\n');

  const out = path.join(await tmp('wings-backup-v2-file-'), 'backup.json');
  t.after(() => fs.rm(path.dirname(out), { recursive: true, force: true }));
  const written = await exportBackup({ root, out });
  const loaded = await readBackup(out);
  assert.equal(loaded.bundle.version, 2);
  assert.equal(written.files, plain.bundle.manifest.length);
});

test('backup formatVersion 1 emits a legacy bundle that restores without v2 files', async (t) => {
  const source = await tmp('wings-backup-legacy-src-');
  const target = await tmp('wings-backup-legacy-dst-');
  t.after(async () => {
    await fs.rm(source, { recursive: true, force: true });
    await fs.rm(target, { recursive: true, force: true });
  });
  await fs.writeFile(path.join(source, 'arm.json'), JSON.stringify({ armed: true }));
  await fs.writeFile(path.join(source, 'scope.txt'), 'example.com\n');
  await fs.writeFile(path.join(source, 'scope.local.txt'), 'SECRET_LOCAL\n');
  await fs.writeFile(path.join(source, 'session.key'), 'SECRET_SESSION_KEY\n');
  await fs.writeFile(path.join(source, 'wings.config.json'), JSON.stringify({ enforce: true }));
  await fs.writeFile(path.join(source, 'policy-pack.json'), JSON.stringify({ id: 'root-pack', version: 1 }));
  await fs.writeFile(path.join(source, 'gate.json'), JSON.stringify({ enforce: true, authorization: { file: 'custom-scope.txt' } }));
  await fs.writeFile(path.join(source, 'custom-scope.txt'), 'legacy.example\n');

  const legacy = await createBackup({ root: source, formatVersion: 1, includeSensitive: true });
  assert.equal(legacy.bundle.version, 1);
  const legacyPaths = legacy.bundle.manifest.map((entry) => entry.path);
  assert.ok(legacyPaths.includes('arm.json'));
  assert.ok(legacyPaths.includes('custom-scope.txt'));
  assert.ok(legacyPaths.includes('scope.local.txt'));
  assert.equal(legacyPaths.includes('wings.config.json'), false);
  assert.equal(legacyPaths.includes('policy-pack.json'), false);
  assert.equal(legacyPaths.includes('session.key'), false);
  assert.doesNotMatch(JSON.stringify(legacy.bundle), /SECRET_SESSION_KEY/);

  const out = path.join(await tmp('wings-backup-legacy-file-'), 'backup.json');
  t.after(() => fs.rm(path.dirname(out), { recursive: true, force: true }));
  const exported = await exportBackup({ root: source, out, formatVersion: 1, includeSensitive: true });
  assert.equal((await readBackup(out, { includeSensitive: true })).bundle.version, 1);
  assert.ok(exported.files > 0);
  const restored = await restoreBackup({ root: target, file: out, includeSensitive: true });
  assert.ok(restored.restored.includes('custom-scope.txt'));
  assert.equal(await fs.readFile(path.join(target, 'custom-scope.txt'), 'utf8'), 'legacy.example\n');
  assert.equal(await fs.readFile(path.join(target, 'scope.local.txt'), 'utf8'), 'SECRET_LOCAL\n');

  const current = await createBackup({ root: source });
  assert.equal(current.bundle.version, 2);
  assert.ok(current.bundle.manifest.some((entry) => entry.path === 'wings.config.json'));

  await assert.rejects(() => createBackup({ root: source, formatVersion: 3 }), /formatVersion/);
  await assert.rejects(() => exportBackup({ root: source, out, formatVersion: '1' }), /formatVersion/);

  const downgraded = { ...current.bundle, version: 1 };
  await assert.rejects(() => restoreBackup({ root: target, bundle: downgraded }), /not allowed/);
  await assert.rejects(() => restoreBackup({ root: target, bundle: { ...current.bundle, version: 99 } }), /unsupported backup version: 99/);
});

test('backup v2 includes authorization scope files referenced by wings.config.json and policy packs', async (t) => {
  const source = await tmp('wings-backup-refs-src-');
  const target = await tmp('wings-backup-refs-dst-');
  t.after(async () => {
    await fs.rm(source, { recursive: true, force: true });
    await fs.rm(target, { recursive: true, force: true });
  });
  await fs.mkdir(path.join(source, 'packs'), { recursive: true });
  await fs.writeFile(path.join(source, 'wings.config.json'), JSON.stringify({
    gate: { authorization: { file: 'wings-scope.txt' } },
    policyPack: { file: 'packs/custom.json' },
  }));
  await fs.writeFile(path.join(source, 'packs', 'custom.json'), JSON.stringify({
    id: 'custom-pack',
    version: 1,
    scope: { authorization: { file: 'pack-scope.txt' } },
  }));
  await fs.writeFile(path.join(source, 'policy-pack.json'), JSON.stringify({
    id: 'root-pack',
    version: 1,
    scope: { authorization: { file: 'root-scope.txt' } },
  }));
  await fs.writeFile(path.join(source, 'wings-scope.txt'), 'wings.example\n');
  await fs.writeFile(path.join(source, 'pack-scope.txt'), 'pack.example\n');
  await fs.writeFile(path.join(source, 'root-scope.txt'), 'root.example\n');

  const { bundle, warnings } = await createBackup({ root: source });
  assert.deepEqual(warnings, []);
  const paths = bundle.manifest.map((entry) => entry.path);
  for (const rel of ['wings.config.json', 'policy-pack.json', 'packs/custom.json', 'wings-scope.txt', 'pack-scope.txt', 'root-scope.txt']) {
    assert.ok(paths.includes(rel), rel);
  }
  await restoreBackup({ root: target, bundle });
  assert.equal(await fs.readFile(path.join(target, 'wings-scope.txt'), 'utf8'), 'wings.example\n');
  assert.equal(await fs.readFile(path.join(target, 'pack-scope.txt'), 'utf8'), 'pack.example\n');
  assert.equal(await fs.readFile(path.join(target, 'root-scope.txt'), 'utf8'), 'root.example\n');
  assert.equal(JSON.parse(await fs.readFile(path.join(target, 'packs', 'custom.json'), 'utf8')).id, 'custom-pack');
});

test('backup tolerates unreadable policy pack references when collecting scope files', async (t) => {
  const root = await tmp('wings-backup-badpack-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'packs'), { recursive: true });
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({ policyPack: { file: 'packs/broken.json' } }));
  await fs.writeFile(path.join(root, 'packs', 'broken.json'), '{broken');
  const broken = await createBackup({ root });
  assert.ok(broken.warnings.some((warning) => warning.includes('packs/broken.json')));
  assert.equal(broken.bundle.manifest.some((entry) => entry.path === 'packs/broken.json'), false);

  await fs.rm(path.join(root, 'packs', 'broken.json'), { force: true });
  const missing = await createBackup({ root });
  assert.deepEqual(missing.warnings, []);
  assert.ok(missing.bundle.manifest.some((entry) => entry.path === 'wings.config.json'));
});

test('handcrafted version 1 bundles validate and restore with the legacy allowlist', async (t) => {
  const root = await tmp('wings-backup-v1-dst-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const files = {
    'gate.json': JSON.stringify({ enforce: true, authorization: { file: 'legacy-scope.txt' } }),
    'legacy-scope.txt': 'legacy.example\n',
    'scope.txt': 'example.com\n',
  };
  const manifest = [];
  const encoded = {};
  for (const [rel, content] of Object.entries(files)) {
    const data = Buffer.from(content, 'utf8');
    manifest.push({ path: rel, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') });
    encoded[rel] = data.toString('base64');
  }
  const bundle = {
    format: BACKUP_FORMAT,
    version: 1,
    createdAt: new Date().toISOString(),
    includes: { config: true, runs: false, profiles: false, sensitive: false },
    manifest,
    files: encoded,
  };
  const restored = await restoreBackup({ root, bundle });
  assert.deepEqual(restored.restored.sort(), ['gate.json', 'legacy-scope.txt', 'scope.txt']);
  assert.equal(await fs.readFile(path.join(root, 'legacy-scope.txt'), 'utf8'), 'legacy.example\n');

  const withV2File = structuredClone(bundle);
  const extra = Buffer.from(JSON.stringify({ ok: true }), 'utf8');
  withV2File.manifest.push({ path: 'wings.config.json', bytes: extra.length, sha256: createHash('sha256').update(extra).digest('hex') });
  withV2File.files['wings.config.json'] = extra.toString('base64');
  await assert.rejects(() => restoreBackup({ root, bundle: withV2File }), /not allowed/);
});

test('backup rejects checksum mismatches, path traversal, and unsupported formats', async (t) => {
  const root = await tmp('wings-backup-tamper-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'scope.txt'), 'safe\n');
  const { bundle } = await createBackup({ root });

  const tampered = structuredClone(bundle);
  tampered.files['scope.txt'] = Buffer.from('evil\n').toString('base64');
  await assert.rejects(() => restoreBackup({ root: path.join(root, 'out'), bundle: tampered }), /byte count|checksum/);

  const traversal = structuredClone(bundle);
  traversal.manifest.push({ path: '../outside.txt', bytes: 1, sha256: 'x' });
  traversal.files['../outside.txt'] = Buffer.from('x').toString('base64');
  await assert.rejects(() => restoreBackup({ root, bundle: traversal }), /not allowed|unsafe/);

  const wrongFormat = { ...bundle, format: 'other' };
  await assert.rejects(() => restoreBackup({ root, bundle: wrongFormat }), /format/);
  const wrongVersion = { ...bundle, version: 99 };
  await assert.rejects(() => restoreBackup({ root, bundle: wrongVersion }), /version/);

  const extra = structuredClone(bundle);
  extra.files['extra.txt'] = Buffer.from('x').toString('base64');
  await assert.rejects(() => restoreBackup({ root, bundle: extra }), /manifest/);

  const sensitive = structuredClone(bundle);
  sensitive.includes = { ...sensitive.includes, sensitive: false };
  sensitive.manifest.push({ path: 'scope.local.txt', bytes: 1, sha256: 'x' });
  sensitive.files['scope.local.txt'] = Buffer.from('x').toString('base64');
  await assert.rejects(() => restoreBackup({ root, bundle: sensitive }), /sensitive/);
});

test('malformed config JSON is skipped with a warning when sensitive redaction is on', async (t) => {
  const root = await tmp('wings-backup-malformed-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'arm.json'), '{broken');
  await fs.writeFile(path.join(root, 'gate.json'), JSON.stringify({ enforce: true }));
  const { bundle, warnings } = await createBackup({ root });
  assert.ok(warnings.some((warning) => warning.includes('arm.json')));
  assert.deepEqual(bundle.manifest.map((entry) => entry.path), ['gate.json']);
  await fs.rm(path.join(root, 'arm.json'), { force: true });
  await fs.writeFile(path.join(root, 'live-requests.jsonl'), 'x\n');
  const malformed = path.join(root, 'bundle.json');
  await fs.writeFile(malformed, '{broken', 'utf8');
  await assert.rejects(() => readBackup(malformed));
  await writeBackup(malformed, bundle);
  assert.ok((await readBackup(malformed)).entries.length === 1);
});

test('panel API exports and restores a backup without overwriting by default', async (t) => {
  const source = await tmp('wings-backup-api-src-');
  const target = await tmp('wings-backup-api-dst-');
  t.after(async () => {
    await fs.rm(source, { recursive: true, force: true });
    await fs.rm(target, { recursive: true, force: true });
  });
  await fs.writeFile(path.join(source, 'arm.json'), JSON.stringify({ armed: true, policy: { apiKey: 'SECRET' } }));
  await fs.writeFile(path.join(source, 'scope.local.txt'), 'SECRET_LOCAL\n');
  await makeRun(source, 'run-a', 4);
  const sourceRoutes = attachRoutes({ get: () => null }, {
    base: { mode: 'offline', audit: false },
    resolveRoot: () => source,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
  const exported = await callRoute(sourceRoutes, 'GET', '/backup?runs=true&profiles=false');
  assert.equal(exported.wire.ok, true);
  assert.equal(exported.wire.value.bundle.format, BACKUP_FORMAT);
  assert.equal(exported.wire.value.bundle.manifest.some((entry) => entry.path === 'scope.local.txt'), false);
  assert.equal(exported.wire.value.bundle.includes.runs, true);
  assert.equal(exported.wire.value.bundle.includes.profiles, false);

  const targetRoutes = attachRoutes({ get: () => null }, {
    base: { mode: 'offline', audit: false },
    resolveRoot: () => target,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
  await fs.writeFile(path.join(target, 'arm.json'), JSON.stringify({ armed: false }));
  const restored = await callRoute(targetRoutes, 'POST', '/restore', { bundle: exported.wire.value.bundle });
  assert.equal(restored.wire.ok, true);
  assert.deepEqual(restored.wire.value.skipped, ['arm.json']);
  assert.ok(restored.wire.value.restored.includes('runs/run-a/best.json'));

  const bad = await callRoute(targetRoutes, 'POST', '/restore', {});
  assert.equal(bad.status, 400);
  assert.equal(bad.wire.ok, false);
});
