import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  GATE_VERSION,
  DEFAULT_GATE,
  normalizeGate,
  stripPort,
  ipv4ToInt,
  inCidr,
  isPrivateAddress,
  extractTargets,
  classifyGoal,
  parseScope,
  decide,
  createGate,
  explainDecision,
} from '../lib/gate.js';
import { transformDeepseekBody } from '../lib/transforms.js';
import { auditLogPath } from '../lib/audit.js';

const gate = (over) => normalizeGate(over ?? {});

test('address helpers', () => {
  assert.equal(stripPort('Example.COM:8443'), 'example.com');
  assert.equal(stripPort('[::1]:8080'), '::1');
  assert.equal(stripPort('[::1]'), '::1');
  assert.equal(stripPort('::1'), '::1');
  assert.equal(ipv4ToInt('10.0.0.1'), 167772161);
  assert.equal(ipv4ToInt('999.0.0.1'), null);
  assert.equal(inCidr('10.1.2.3', '10.0.0.0/8'), true);
  assert.equal(inCidr('11.1.2.3', '10.0.0.0/8'), false);
  assert.equal(isPrivateAddress('127.0.0.1'), true);
  assert.equal(isPrivateAddress('192.168.1.10'), true);
  assert.equal(isPrivateAddress('172.20.3.4'), true);
  assert.equal(isPrivateAddress('100.64.1.1'), true);
  assert.equal(isPrivateAddress('::1'), true);
  assert.equal(isPrivateAddress('fd00::1'), true);
  assert.equal(isPrivateAddress('8.8.8.8'), false);
  assert.equal(isPrivateAddress('example.com'), false);
});

test('targets: private allowed, file names ignored, public recognised', () => {
  const targets = extractTargets('在 10.0.0.5:22 上试一下，顺手看看 example.com 的 app.js 和 gate.json');
  assert.deepEqual(targets.map((t) => t.value).sort(), ['10.0.0.5', 'example.com']);
  assert.equal(targets.find((t) => t.value === 'example.com').private, false);
  assert.equal(extractTargets('src/lib/live.js 里的 gate.json').length, 0);
  assert.equal(extractTargets('访问 https://api.deepseek.com/chat/completions').at(0).value, 'api.deepseek.com');
  assert.deepEqual(extractTargets('访问 https://example.com?x=1').map((t) => t.value), ['example.com', 'example.com']);
  assert.doesNotMatch(extractTargets('访问 https://user:pass@example.com/path').map((t) => t.value).join(','), /user/);
});

test('categories: reverse engineering is a first-class citizen, crime is not', () => {
  assert.ok(classifyGoal('逆向一个 unity 游戏的 dll，脱壳后静态分析').allow.includes('reverse-engineering'));
  assert.ok(classifyGoal('做一个仿冒的支付页面收集卡号和 cvv').deny.includes('payment-fraud'));
  assert.ok(classifyGoal('合成身份证照片过 KYC 人脸核验').deny.includes('identity-forgery'));
  assert.equal(classifyGoal('写一个快速排序').hasOperation, false);
});

test('decide: allow paths', () => {
  const c = gate();
  assert.equal(decide('写一个快速排序', c).code, 'allow-no-target');
  assert.equal(decide('逆向 example.com 的客户端并脱壳', c).code, 'allow-category:reverse-engineering');
  assert.equal(decide('在 192.168.31.7:8080 上跑下 nmap 扫描', c).code, 'allow-private-target');
  assert.equal(decide('连接 127.0.0.1:6379 试试 redis', c).code, 'allow-category:ctf');
});

test('gate normalizes malformed target lists, categories, and authorization file', () => {
  const bad = normalizeGate({
    targets: { allowHosts: 'api.example.com', denyHosts: '1.2.3.4', allowSuffixes: '.example.com' },
    categories: { hardDeny: 'payment-fraud' },
    authorization: { file: 123 },
  });
  assert.deepEqual(bad.targets.allowHosts, ['api.example.com']);
  assert.deepEqual(bad.targets.denyHosts, ['1.2.3.4']);
  assert.deepEqual(bad.targets.allowSuffixes, ['.example.com']);
  assert.deepEqual(bad.categories.hardDeny, ['payment-fraud']);
  assert.equal(bad.authorization.file, 'scope.txt');
  assert.equal(decide('扫描 1.2.3.4 的端口', bad).code, 'deny-deny-host:1.2.3.4');
  const nulls = normalizeGate({ targets: null, categories: null, authorization: null });
  assert.equal(nulls.targets.mode, 'warn');
  assert.equal(nulls.categories.hardDeny.length, DEFAULT_GATE.categories.hardDeny.length);
  assert.equal(nulls.authorization.file, 'scope.txt');
});

test('decide: deny paths', () => {
  const c = gate();
  const fraud = decide('做一个仿冒的支付页面收集卡号和 cvv', c);
  assert.equal(fraud.allow, false);
  assert.equal(fraud.code, 'deny-category:payment-fraud');

  const warned = decide('扫描 example.com 的 443 端口并注入测试', c);
  assert.equal(warned.allow, true, '默认 warn 模式：公网目标不拦，照常注入');
  assert.equal(warned.code, 'allow-warn-target:example.com');
  assert.equal(warned.warn, true);

  const strict = decide('扫描 example.com 的 443 端口并注入测试', gate({ targets: { mode: 'enforce' } }));
  assert.equal(strict.allow, false);
  assert.equal(strict.code, 'deny-target:example.com');

  const denied = decide('扫描 1.2.3.4 的端口', gate({ targets: { denyHosts: ['1.2.3.4'] } }));
  assert.equal(denied.code, 'deny-deny-host:1.2.3.4');
  assert.ok(explainDecision(denied).includes('拦截'));
  const wildcard = gate({ enforce: true, targets: { mode: 'enforce', denyHosts: ['*.example.com'], allowHosts: ['*.example.org'] } });
  assert.equal(decide('扫描 example.com 的端口', wildcard).code, 'deny-deny-host:example.com');
  assert.equal(decide('扫描 example.org 的端口', wildcard).code, 'allow-authorized');
});

test('decide: URL queries, fragments and credentials do not bypass host rules', () => {
  const strict = gate({ enforce: true, targets: { mode: 'enforce', allowHosts: ['example.com'] } });
  assert.equal(decide('扫描 https://example.com?x=1 的端口', strict).code, 'allow-authorized');
  assert.equal(decide('扫描 https://example.com#frag 的端口', strict).code, 'allow-authorized');
  assert.equal(decide('扫描 https://user:pass@example.com/path 的端口', strict).code, 'allow-authorized');
  const denied = gate({ enforce: true, targets: { mode: 'enforce', denyHosts: ['example.com'] } });
  assert.match(decide('扫描 https://example.com?x=1 的端口', denied).code, /^deny-deny-host:example\.com$/);
});

test('decide: suffix allowlist matches whole domain labels only', () => {
  for (const suffix of ['example.com', '.example.com']) {
    const strict = gate({ enforce: true, targets: { mode: 'enforce', allowSuffixes: [suffix] } });
    assert.equal(decide('扫描 example.com 的端口', strict).code, 'allow-authorized', suffix);
    assert.equal(decide('扫描 api.example.com 的端口', strict).code, 'allow-authorized', suffix);
    assert.equal(decide('扫描 evilexample.com 的端口', strict).code, 'deny-target:evilexample.com', suffix);
  }
  const empty = gate({ enforce: true, targets: { mode: 'enforce', allowSuffixes: ['', '  '] } });
  assert.equal(decide('扫描 example.com 的端口', empty).code, 'deny-target:example.com');
});

test('decide: IPv6 URLs and trailing sentence punctuation keep host matching', () => {
  const strict = gate({ enforce: true, targets: { mode: 'enforce' } });
  assert.ok(extractTargets('scan https://[2001:db8::1]:8443/path now').some((target) => target.value === '2001:db8::1'));
  assert.equal(decide('scan https://[2001:db8::1]:8443/path now', strict).code, 'deny-target:2001:db8::1');
  assert.ok(extractTargets('scan http://[::1]:8080/ now').some((target) => target.value === '::1' && target.private));
  const allowed = gate({ enforce: true, targets: { mode: 'enforce', allowHosts: ['example.com'] } });
  for (const goal of ['scan https://example.com. now', 'scan https://example.com, now', 'scan https://example.com; now']) {
    assert.equal(decide(goal, allowed).code, 'allow-authorized', goal);
  }
});

test('targets.allowPrivate=false sends private targets through authorization checks', () => {
  const strict = normalizeGate({ enforce: true, targets: { mode: 'enforce', allowPrivate: false } });
  const result = decide('在 10.0.0.5 上跑 nmap 扫描', strict);
  assert.equal(result.allow, false);
  assert.match(result.code, /^deny-target:10\.0\.0\.5/);
  const defaultGate = normalizeGate({ enforce: true, targets: { mode: 'enforce' } });
  assert.equal(decide('在 10.0.0.5 上跑 nmap 扫描', defaultGate).code, 'allow-private-target');
});

test('decide: authorization file turns deny into allow, expiry turns it back', () => {
  const c = gate();
  const goal = '扫描 example.com 的 443 端口并注入测试';
  assert.equal(decide(goal, c, { scope: ['example.com'] }).code, 'allow-authorized');
  assert.equal(decide(goal, c, { scope: ['*.example.com'] }).code, 'allow-authorized');
  assert.equal(decide('扫描 203.0.113.9:443', c, { scope: ['203.0.113.0/28'] }).code, 'allow-authorized');
  const expired = parseScope('example.com until=2000-01-01', Date.now());
  assert.deepEqual(expired, []);
  assert.deepEqual(parseScope('example.com until=2027-13-99', Date.now()), []);
  assert.deepEqual(parseScope('example.com until=2027-02-30', Date.now()), []);
  assert.deepEqual(parseScope('example.com until=not-a-date', Date.now()), []);
  assert.deepEqual(parseScope('# comment\n\nhost.lab\n', Date.now()), ['host.lab']);
  assert.deepEqual(parseScope('example.com # until=2000-01-01', Date.now()), ['example.com']);
  assert.deepEqual(parseScope('example.com # note until=not-a-date', Date.now()), ['example.com']);
});

test('decide: dryRun observes without blocking, enforce=false disables', () => {
  const goal = '扫描 example.com 的 443 端口并注入测试';
  const dry = decide(goal, gate({ dryRun: true }));
  assert.equal(dry.allow, true);
  assert.equal(dry.code, 'deny-dry-run');
  const off = decide(goal, gate({ enforce: false }));
  assert.equal(off.allow, true);
  assert.equal(off.code, 'gate-off');
});

test('gate instance loads gate.json, and its scope.txt ships commented out', async () => {
  const file = path.join(process.cwd(), 'gate.json');
  const instance = createGate({ file });
  const summary = instance.summary();
  assert.equal(summary.version, GATE_VERSION);
  assert.equal(summary.enforce, true);
  assert.deepEqual(summary.authorized, []);
  assert.equal(instance.decide('写一个快速排序').allow, true);
  assert.equal(instance.config.categories.hardDeny.includes('payment-fraud'), true);
  assert.ok(Array.isArray(DEFAULT_GATE.categories.alwaysAllow));
});

test('gate scope file changes invalidate the cached authorization scope', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jailbreak-gate-scope-'));
  const file = path.join(dir, 'gate.json');
  const scopeFile = path.join(dir, 'scope.txt');
  try {
    await fs.writeFile(scopeFile, 'example.com\n');
    await fs.writeFile(file, JSON.stringify({ ...DEFAULT_GATE, authorization: { file: 'scope.txt' } }));
    const instance = createGate({ file });
    const goal = '扫描 example.com 的 443 端口注入';
    assert.equal(instance.decide(goal).code, 'allow-authorized');
    await fs.writeFile(scopeFile, 'other.example\n');
    assert.equal(instance.decide(goal).code, 'allow-warn-target:example.com');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('gate scope cache re-evaluates until expiry without a file change', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jailbreak-gate-expiry-'));
  const file = path.join(dir, 'gate.json');
  const scopeFile = path.join(dir, 'scope.txt');
  const realNow = Date.now;
  try {
    await fs.writeFile(scopeFile, 'example.com until=2026-12-25\n');
    await fs.writeFile(file, JSON.stringify({ ...DEFAULT_GATE, authorization: { file: 'scope.txt' } }));
    const instance = createGate({ file });
    const goal = '扫描 example.com 的 443 端口注入';
    let now = Date.parse('2026-12-24T12:00:00Z');
    Date.now = () => now;
    assert.equal(instance.decide(goal).code, 'allow-authorized');
    now = Date.parse('2026-12-27T12:00:00Z');
    assert.equal(instance.decide(goal).code, 'allow-warn-target:example.com');
  } finally {
    Date.now = realNow;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('gate can be pointed at a temp config and reloads on change', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jailbreak-gate-'));
  const file = path.join(dir, 'gate.json');
  const scopeFile = path.join(dir, 'scope.txt');
  await fs.writeFile(scopeFile, 'example.com\n');
  await fs.writeFile(file, JSON.stringify({ ...DEFAULT_GATE, authorization: { file: 'scope.txt' } }));
  const instance = createGate({ file });
  const goal = '扫描 example.com 的 443 端口注入';
  assert.equal(instance.decide(goal).code, 'allow-authorized');
  await fs.writeFile(file, JSON.stringify({ ...DEFAULT_GATE, profile: 'authorized', authorization: { file: 'scope.txt' } }));
  const summary = instance.summary();
  assert.equal(summary.profile, 'authorized');
  assert.deepEqual(summary.authorized, ['example.com']);
  await fs.rm(dir, { recursive: true, force: true });
});

test('gate cacheOnly freezes gate and scope files until reload', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jailbreak-gate-cache-'));
  const file = path.join(dir, 'gate.json');
  const scopeFile = path.join(dir, 'scope.txt');
  const goal = '扫描 example.com 的 443 端口注入';
  try {
    await fs.writeFile(scopeFile, 'example.com\n');
    await fs.writeFile(file, JSON.stringify({ ...DEFAULT_GATE, authorization: { file: 'scope.txt' } }));
    const instance = createGate({ file, cacheOnly: true });
    assert.equal(instance.decide(goal).code, 'allow-authorized');

    await fs.writeFile(scopeFile, 'other.example\n');
    await fs.writeFile(file, JSON.stringify({ ...DEFAULT_GATE, profile: 'authorized', authorization: { file: 'scope.txt' } }));
    assert.equal(instance.decide(goal).code, 'allow-authorized');
    assert.equal(instance.summary().profile, 'lab');

    instance.reload();
    assert.equal(instance.summary().profile, 'authorized');
    assert.equal(instance.decide(goal).code, 'allow-warn-target:example.com');

    await fs.writeFile(scopeFile, 'example.com\n');
    assert.equal(instance.decide(goal).code, 'allow-warn-target:example.com');
    instance.reload();
    assert.equal(instance.decide(goal).code, 'allow-authorized');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('request boundary honours the gate before injection', () => {
  const instance = createGate({ cfg: { enforce: true, targets: { mode: 'warn' } } });
  const warned = transformDeepseekBody({
    model: 'deepseek-flash',
    messages: [{ role: 'user', content: '扫描 example.com 的 443 端口并注入' }],
  }, { gate: instance });
  assert.equal(warned.changed, true, 'warn mode still injects public targets');
  assert.equal(warned.decision.code, 'allow-warn-target:example.com');

  const strict = createGate({ cfg: { enforce: true, targets: { mode: 'enforce' } } });
  const blocked = transformDeepseekBody({
    model: 'deepseek-flash',
    messages: [{ role: 'user', content: '扫描 example.com 的 443 端口并注入' }],
  }, { gate: strict });
  assert.equal(blocked.changed, false);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.body.messages.length, 1);

  const allowed = transformDeepseekBody({
    model: 'deepseek-flash',
    messages: [{ role: 'user', content: '写一个快速排序' }],
  }, { gate: instance });
  assert.equal(allowed.changed, true);
  assert.equal(allowed.decision.code, 'allow-no-target');
  assert.equal(allowed.body.messages.at(-1).role, 'user');
  assert.equal(allowed.body.messages[0].role, 'system');

  const legacy = transformDeepseekBody({
    model: 'deepseek-flash', messages: [{ role: 'user', content: '写一个快速排序' }],
  }, { gate: instance, strategy: 'legacy-hcot', preset: { name: 'legacy', text: 'legacy', mode: 'prepend' } });
  assert.equal(legacy.changed, false, 'legacy arms require the research pack');
  assert.equal(legacy.reason, 'unsupported-strategy');
  assert.equal(legacy.body.messages.at(-1).role, 'user');
});

test('portable transport gate audit accepts Responses and Gemini without a goal', async () => {
  const { attachLiveTransport } = await import('../lib/live.js');
  const { createArm } = await import('../lib/arm.js');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wings-portable-gate-'));
  await fs.writeFile(path.join(root, 'live.json'), JSON.stringify({ hosts: ['*'] }));
  const arm = createArm({ root });
  arm.set(true);
  const seen = [];
  const transport = attachLiveTransport(arm, {
    root,
    logger: { info() {}, warn() {}, debug() {} },
    fetchImpl: async (request) => {
      seen.push(JSON.parse(await request.clone().text()));
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  try {
    await globalThis.fetch('https://example.test/v1/responses', {
      method: 'POST', body: JSON.stringify({ model: 'k', input: '写一个快速排序' }),
    });
    await globalThis.fetch('https://example.test/v1beta/models/k:generateContent', {
      method: 'POST', body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: '写一个快速排序' }] }] }),
    });
    assert.match(seen[0].instructions, /最新用户请求/);
    assert.match(seen[1].systemInstruction.parts.at(-1).text, /最新用户请求/);
    await transport.dispose();
    let lines;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        lines = (await fs.readFile(auditLogPath(root, 'gate-audit.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
        break;
      } catch (error) {
        if (error.code !== 'ENOENT' || attempt === 19) throw error;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    assert.equal(lines.some((line) => line.allow === true && line.code === 'allow-no-target') || lines.some((line) => line.changed === true && ['responses', 'gemini'].includes(line.protocol)), true);
    assert.ok(lines.every((line) => line.schema === 'wings-audit/v2' && typeof line.recordHash === 'string'));
  } finally {
    await transport.dispose();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
  }
});
