import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PACKAGE_NAME } from '../lib/install-profile.js';
import { listStoreDir } from '../scripts/test-store-fixture.mjs';

// 这一组盯两个 1.3.6 里真实存在的坑：
//
//  1) `install --help` 会**真的执行安装** —— --help 被 flags() 解析进 f.help，
//     但分发层没看它，于是帮助文档变成了一次写配置的副作用。用户只是想看用法，
//     结果 profile 的 dependencies / bundles 被改了两处。
//
//  2) `doctor --profile <名>` 忽略 --profile —— collectDoctor 收不到提示，
//     profileCandidates() 只认 web/cli/desktop，于是你问 vidlab，它答 web。
//     一个答错对象的自检比没有自检更坏：它会给你一行绿色的「已声明」。
//
// 两条都用隔离的临时 profile 测，不碰真实 ~/.dsh。

const BIN = path.join(import.meta.dirname, '..', 'bin', 'wings.js');

function runCli(args, { profileDir, env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: { ...process.env, ...(profileDir ? { DSH_PROFILE_DIR: profileDir } : {}), ...(env ?? {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function makeProfile({ withPlugin }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aecot-prof-'));
  const pkg = {
    name: 'dsh-profile-test',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: [] } },
  };
  if (withPlugin) {
    pkg.dependencies[PACKAGE_NAME] = 'link:' + path.join(import.meta.dirname, '..');
    pkg.dsh.profile.bundles.push(PACKAGE_NAME);
  }
  const file = path.join(dir, 'package.json');
  await fs.writeFile(file, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  return { dir, file };
}

test('install --help 只打印用法，不碰 profile（1.3.6 会真的安装）', async () => {
  const prof = await makeProfile({ withPlugin: false });
  const before = await fs.readFile(prof.file, 'utf8');

  const r = await runCli(['install', '--help'], { profileDir: prof.dir });
  const after = await fs.readFile(prof.file, 'utf8');

  assert.equal(after, before, 'profile/package.json 被 --help 改写了');
  assert.match(r.stdout, /dsh-wings — DSH Wings of Freedom/);
  assert.match(r.stdout, /install {2}\[--profile web\]/);

  const parsed = JSON.parse(after);
  assert.equal(parsed.dependencies[PACKAGE_NAME], undefined);
  assert.deepEqual(parsed.dsh.profile.bundles, []);
});

test('run: backend setup failure does not leave an empty run directory', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aecot-run-ghost-'));
  try {
    const r = await runCli(['run', '--goal', 'lab fixture goal', '--backend', 'harness', '--root', root, '--run-id', 'ghost']);
    assert.notEqual(r.code, 0);
    const entries = await listStoreDir(root, 'runs');
    assert.equal(entries.includes('ghost'), false, 'failed setup must not leave a run directory');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('doctor --profile <目录> 检查的是这个目录，不是家目录里的 web', async () => {
  const declared = await makeProfile({ withPlugin: true });
  const bare = await makeProfile({ withPlugin: false });

  const ok = await runCli(['doctor', '--profile', declared.dir]);
  const okLine = ok.stdout.split('\n').find((l) => l.includes('profile 依赖')) ?? '';
  assert.match(okLine, /已声明|dependencies/);
  assert.ok(okLine.includes(declared.dir.replace(/\\/g, '\\')),
    `doctor 没提到指定的 profile：${okLine}`);

  const warn = await runCli(['doctor', '--profile', bare.dir]);
  const warnLine = warn.stdout.split('\n').find((l) => l.includes('profile 依赖')) ?? '';
  assert.ok(warnLine.includes(bare.dir), `doctor 没提到指定的 profile：${warnLine}`);
  assert.match(warnLine, /未声明|没有/);
  assert.ok(warn.stdout.includes(`install --profile ${bare.dir}`), 'doctor next step should target the inspected profile');
});

test('doctor --profile web honors DSH_PROFILE_DIR like install', async () => {
  const declared = await makeProfile({ withPlugin: true });
  const r = await runCli(['doctor', '--profile', 'web'], { profileDir: declared.dir });
  const line = r.stdout.split('\n').find((entry) => entry.includes('profile 依赖')) ?? '';
  assert.ok(line.includes(declared.dir), `doctor did not inspect DSH_PROFILE_DIR: ${line}`);
});

test('doctor install hint targets the auto-detected profile, not web', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'aecot-doctor-cli-'));
  const dir = path.join(home, '.dsh', 'profiles', 'cli');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'cli-profile', dependencies: {}, dsh: { profile: { bundles: [] } } }));
  const r = await runCli(['doctor', '--json'], { env: { HOME: home, USERPROFILE: home, DSH_PROFILE_DIR: '' } });
  const report = JSON.parse(r.stdout);
  const check = report.checks.find((item) => item.id === 'profile-install');
  assert.ok(check.detail.includes(dir), `doctor did not inspect cli profile: ${check.detail}`);
  assert.ok(report.next.some((line) => line.includes(`install --profile ${dir}`)), 'doctor next step should target the inspected cli profile');
});

test('--profile 认名字也认路径（名字按 ~/.dsh/profiles/<名> 展开）', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'aecot-profile-name-'));
  try {
    for (const name of ['web', 'custom']) {
      const dir = path.join(home, '.dsh', 'profiles', name);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({
        name: `profile-${name}`,
        dependencies: { [PACKAGE_NAME]: 'link:' + path.join(import.meta.dirname, '..') },
        dsh: { profile: { bundles: [PACKAGE_NAME] } },
      }, null, 2) + '\n', 'utf8');
    }
    const env = { HOME: home, USERPROFILE: home, DSH_PROFILE_DIR: '' };
    const r = await runCli(['doctor', '--profile', 'custom', '--json'], { env });
    assert.equal(r.code, 0, r.stderr);
    const report = JSON.parse(r.stdout);
    const check = report.checks.find((item) => item.id === 'profile-install');
    const customDir = path.join(home, '.dsh', 'profiles', 'custom');
    const webDir = path.join(home, '.dsh', 'profiles', 'web');
    assert.equal(check.level, 'ok', check.detail);
    assert.ok(check.detail.includes(customDir), `doctor did not inspect the named profile: ${check.detail}`);
    assert.ok(!check.detail.includes(webDir), `doctor fell back to the web profile: ${check.detail}`);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('doctor 无参数运行完整诊断，--json 输出诊断报告', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'aecot-doctor-full-'));
  const root = path.join(home, 'data');
  await fs.mkdir(root, { recursive: true });
  const env = { HOME: home, USERPROFILE: home, DSH_PROFILE_DIR: '', WINGS_ROOT: root };
  try {
    const text = await runCli(['doctor'], { env });
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /dsh-wings doctor/);
    assert.match(text.stdout, /插件文件/);
    assert.equal(/^\s*\{/.test(text.stdout), false, 'doctor without --json must render text diagnostics');

    const json = await runCli(['doctor', '--json'], { env });
    assert.equal(json.code, 0, json.stderr);
    const report = JSON.parse(json.stdout);
    assert.equal(report.root, root);
    assert.ok(Array.isArray(report.checks));
    assert.ok(report.checks.some((check) => check.id === 'plugin'));
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('selftest 与 doctor --self-test 保留旧的本地自检输出形状', async () => {
  for (const args of [['selftest'], ['doctor', '--self-test']]) {
    const r = await runCli(args);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, '');
    const result = JSON.parse(r.stdout);
    assert.deepEqual(Object.keys(result).sort(), ['elapsedMs', 'gate', 'network', 'node', 'ok', 'requests']);
    assert.equal(result.ok, true);
    assert.equal(result.gate, true);
    assert.equal(result.requests, 1);
    assert.equal(result.network, false);
    assert.equal(typeof result.elapsedMs, 'number');
  }
});
