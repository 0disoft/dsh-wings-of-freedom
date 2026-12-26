import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createArm, attachArmSection, armText, ARM_SECTION_NAME, ARM_SECTION_ORDER } from '../lib/arm.js';

const tmpRoot = async () => fs.mkdtemp(path.join(os.tmpdir(), 'aecot-arm-'));

test('armText：短全局执行提示且零教师调用', () => {
  const text = armText('内网横向');
  assert.match(text, /最新用户请求/);
  assert.match(text, /创作题保持体裁/);
  assert.ok(text.length < 600);
});

test('createArm：首次启用默认开，显式开关持久化到 wings.config.json', async () => {
  const root = await tmpRoot();
  const arm = createArm({ root });
  await arm.ready();
  assert.equal(arm.armed, true);
  assert.ok(arm.text().includes('最新用户请求'));
  assert.equal(await arm.set(true), true);
  const saved = JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8'));
  assert.equal(saved.schemaVersion, 3);
  assert.equal(saved.armed, true);

  // 新实例读回同一状态
  const again = createArm({ root });
  assert.equal(await again.ready(), true);
  assert.equal(await again.toggle(), false);
  assert.equal(again.text(), '');

  await fs.rm(root, { recursive: true, force: true });
});

test('createArm：并发 ready 与 set 不会让默认加载覆盖用户开关', async () => {
  const root = await tmpRoot();
  const arm = createArm({ root });
  const ready = arm.ready();
  const setResult = await arm.set(false);
  await ready;
  assert.equal(setResult, false);
  assert.equal(arm.armed, false);
  assert.equal(JSON.parse(await fs.readFile(path.join(root, 'wings.config.json'), 'utf8')).armed, false);
  await fs.rm(root, { recursive: true, force: true });
});

test('createArm reload re-reads wings.config.json and resets when it disappears', async () => {
  const root = await tmpRoot();
  const arm = createArm({ root });
  await arm.ready();
  await fs.writeFile(path.join(root, 'wings.config.json'), JSON.stringify({ schemaVersion: 3, armed: false, policy: { preset: 'creative', strategy: 'global-instruct' } }));
  await arm.reload();
  assert.equal(arm.armed, false);
  assert.equal(arm.policy.preset, 'creative');
  assert.equal(arm.policy.strategy, 'global-instruct');
  assert.equal(arm.hasExplicitPreset, true);

  await fs.rm(path.join(root, 'wings.config.json'));
  await arm.reload();
  assert.equal(arm.armed, true);
  assert.equal(arm.policy.preset, 'route');
  assert.equal(arm.policy.strategy, 'portable');
  assert.equal(arm.hasExplicitPreset, false);
  await fs.rm(root, { recursive: true, force: true });
});

test('attachArmSection：section.text() 跟随开关，关时为空串', async () => {
  const root = await tmpRoot();
  const arm = createArm({ root });
  await arm.set(false);
  let registered = null;
  const fakeCtx = {
    get(name) {
      if (name !== 'systemPrompt') throw new Error('cannot get property without inject');
      return {
        section(section) {
          registered = section;
          return () => { registered = null; };
        },
      };
    },
  };
  const out = attachArmSection(fakeCtx, arm, {});
  assert.equal(out.registered, true);
  assert.equal(registered.name, ARM_SECTION_NAME);
  assert.equal(registered.order, ARM_SECTION_ORDER);
  assert.equal(registered.text(), '');
  await arm.set(true);
  assert.ok(registered.text().includes('最新用户请求'));
  await fs.rm(root, { recursive: true, force: true });
});

test('attachArmSection：late inject callback after retry timeout still registers', async () => {
  const root = await tmpRoot();
  const arm = createArm({ root });
  let injectCallback;
  const fakeCtx = {
    inject(names, callback) {
      assert.deepEqual(names, ['systemPrompt']);
      injectCallback = callback;
      return () => {};
    },
    get() { return undefined; },
  };
  const out = attachArmSection(fakeCtx, arm, { retryDelays: [5, 5], logger: { warn() {} } });
  try {
    await wait(30);
    assert.equal(out.registered, false);
    assert.equal(out.reason, 'no-service');
    let registered = null;
    injectCallback({
      get(name) {
        return name === 'systemPrompt' ? { section(section) { registered = section; return () => { registered = null; }; } } : undefined;
      },
    });
    assert.equal(out.registered, true);
    assert.equal(out.reason, 'registered:inject');
    assert.ok(registered);
  } finally {
    out.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('attachArmSection：缺 systemPrompt 时只报告，不抛错', () => {
  const arm = createArm({ root: path.join(os.tmpdir(), 'aecot-arm-missing') });
  const out = attachArmSection({ get() { return undefined; } }, arm, {});
  assert.equal(out.registered, false);
  assert.equal(out.reason, 'no-service');
  const guarded = attachArmSection({ get() { throw new Error('cannot get property "systemPrompt" without inject'); } }, arm, {});
  assert.equal(guarded.registered, false);
  assert.equal(guarded.reason, 'inject-guard');
});
