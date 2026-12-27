/**
 * doctor：一条命令回答「插件到底有没有在干活」。
 *
 * 小白用户装上插件后不会看面板、也不会跑评测集，他们直接开新对话派任务。
 * 所以唯一需要证明的是这几件事：
 *   1. 插件文件在、宿主能加载（package / files）；
 *   2. 破甲开关是开的（wings.config.json，缺省就是开）；
 *   3. systemPrompt 段**真的注册上了**（armSectionStatus()）—— 这是唯一与模型/中转站无关的通道；
 *   4. 当前 profile 的 package.json 真的声明了这个插件（否则宿主根本不加载）；
 *   5. 最近的请求真的被端点匹配上了（gate-audit.jsonl 的 debug=matched / not-matched）；
 *   6. 真的发生过注入（live-requests.jsonl 有行），且拒绝重试有记录（mode=refusal-retry）。
 *
 * 全部只读，不发网络请求，不调用模型。
 */
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeEndpoints } from './endpoint.js';
import { armSectionStatus } from './arm.js';
import { collectEffectiveConfig } from './config.js';
import { findLegacyConfigFiles, WINGS_CONFIG_VERSION } from './config-schema.js';
import { homeDir } from './paths.js';
import { MIN_NODE_MAJOR } from './support.js';
import { PACKAGE_NAME } from './install-profile.js';
import { contractManifest } from './contracts.js';
import { inspectRoot, parseJsonLines, readJsonFile } from './diagnostics.js';
import { inspectExtensionStore } from './extension-lifecycle.js';
import { collectProvenance } from './provenance.js';
import { readStoreManifest, verifyStore } from './store-v2.js';
import { verifyState } from './state/core.js';
import { verifySnapshotStore } from './snapshots.js';
import { AUDIT_SCHEMA, auditLogPath, readAuditLogFile, verifyAuditLedger } from './audit.js';
import { storeCurrentDir } from './store-v2.js';

export const DOCTOR_VERSION = '1.4.0';

/** 插件在 profile 里的包名。 */
export const PLUGIN_PACKAGE = PACKAGE_NAME;

const ok = (id, label, detail) => ({ id, label, level: 'ok', detail });
const warn = (id, label, detail) => ({ id, label, level: 'warn', detail });
const fail = (id, label, detail) => ({ id, label, level: 'fail', detail });

const AUDIT_GATE = 'gate-audit.jsonl';
const AUDIT_LIVE = 'live-requests.jsonl';

/** Prefer v2 ledger rows over raw legacy rows when both appear in a tail. */
function auditRows(text) {
  const rows = parseJsonLines(text).filter((row) => row && typeof row === 'object' && !Array.isArray(row));
  const v2 = rows.filter((row) => row.schema === AUDIT_SCHEMA);
  return v2.length ? v2 : rows;
}

/** Read the tail of an audit log from the current store generation without creating the store. */
async function readAuditTail(dataRoot, name, maxBytes) {
  try {
    await fs.access(storeCurrentDir(dataRoot));
  } catch {
    return '';
  }
  return readAuditLogFile(dataRoot, name, { maxBytes });
}

/** node 主版本号，≥20 才受支持。 */
function checkNode() {
  const nodeMajor = Number(String(process.versions.node).split('.')[0]);
  return nodeMajor >= MIN_NODE_MAJOR
    ? ok('node', 'Node 版本', `v${process.versions.node}`)
    : fail('node', 'Node 版本', `v${process.versions.node} — 需要 ≥ ${MIN_NODE_MAJOR}；升级 Node 后重跑 doctor`);
}

async function checkRootWritable(root) {
  const found = await inspectRoot(root);
  if (found.status === 'writable') return ok('root', '数据目录可写', root);
  if (found.status === 'not-directory') return warn('root', '数据目录', `${root} 不是目录`);
  if (found.status === 'stat-error' || found.status === 'unwritable') {
    return warn('root', '数据目录', `${root} 不可写：${found.error?.message ?? found.error}`);
  }
  if (found.status === 'ancestor-not-directory') return warn('root', '数据目录', `${root} 不存在且祖先 ${found.dir} 不是目录`);
  if (found.status === 'missing-parent-writable') return warn('root', '数据目录', `${root} 尚未创建，${found.dir} 可写；首次保存时创建`);
  if (found.status === 'missing-parent-unwritable') return warn('root', '数据目录', `${root} 不存在且 ${found.dir} 不可写：${found.error?.message ?? found.error}`);
  return warn('root', '数据目录', `${root} 不存在且找不到可写祖先目录`);
}

/**
 * arm-section：读模块级 armSectionStatus()。
 * 注意 CLI 的 doctor 是独立进程，插件没在这个进程里 apply 过，status.registered === null
 * 表示「本进程无从判断」，只能 warn；只有明确 false（当前进程里尝试过且失败）才 fail。
 */
function checkArmSection(status) {
  try {
    const s = status ?? armSectionStatus();
    if (s?.registered === true) {
      return ok('arm-section', 'systemPrompt 段', `已注册（${s.reason ?? 'registered'} · 延迟注册 ${s.deferred ? '是' : '否'} · 尝试 ${s.attempts ?? 0} 次 · ${s.at ?? '?'}）`);
    }
    if (s?.registered === false && s.reason === 'disposed') {
      return warn('arm-section', 'systemPrompt 段', `段已被摘除（reason=disposed · ${s.at ?? '?'}）— 插件被卸载/热重载过；重启 dsh web 让插件重新 apply`);
    }
    if (s?.registered === false) {
      return fail('arm-section', 'systemPrompt 段', `没有注册上（reason=${s.reason ?? '?'} · 尝试 ${s.attempts ?? 0} 次 · ${s.at ?? '?'}）`
        + ' — systemPrompt 服务未就绪 / 插件加载过早：当前版本会自动 inject + 退避重试，重启 dsh web 后重试；'
        + '仍失败就在 DSH 里（不是在这个终端里）跑一次 doctor 看真实原因');
    }
    return warn('arm-section', 'systemPrompt 段', '本次进程没有挂载过插件（doctor 是独立 CLI 进程），无从判断段是否注册；'
      + '在 DSH 会话里跑 doctor 才会读到真实的 armSectionStatus()');
  } catch (error) {
    return warn('arm-section', 'systemPrompt 段', `读取注册状态失败：${error?.message ?? error}`);
  }
}

/**
 * profile 里可能的 package.json 路径。
 * 显式 DSH_PROFILE_DIR 是权威的：设了它就只看它（否则用户指了一个空 profile，
 * 却因为家目录里另有一个装好的 profile 而被判「已声明」，排障直接失效）。
 */
function profileCandidates(env) {
  const out = [];
  const push = (dir) => {
    if (!dir) return;
    const file = path.join(String(dir), 'package.json');
    if (!out.includes(file)) out.push(file);
  };
  if (env?.DSH_PROFILE_DIR) {
    push(env.DSH_PROFILE_DIR);
    return out;
  }
  const home = homeDir(env);
  if (home) {
    push(path.join(home, '.dsh', 'profiles', 'web'));
    push(path.join(home, '.dsh', 'profiles', 'cli'));
    push(path.join(home, '.dsh', 'profiles', 'desktop'));
    push(path.join(home, '.dsh', 'profile'));
  }
  return out;
}

/**
 * profile-install：插件目录在、但 profile 的 dependencies 没声明它 → 宿主根本不会加载。
 * 这是「装完没效果」最常见的第二种原因。
 */
async function checkProfileInstall(env) {
  const candidates = profileCandidates(env);
  const looked = candidates.join('、') || '（无候选路径）';
  try {
    let firstFound = null;
    for (const file of candidates) {
      const pkg = await readJsonFile(file);
      if (!pkg) continue;
      firstFound = firstFound ?? file;
      const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}), ...(pkg.optionalDependencies ?? {}) };
      const spec = deps[PLUGIN_PACKAGE];
      const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : [];
      const inBundles = bundles.includes(PLUGIN_PACKAGE);
      if (spec && inBundles) {
        return ok('profile-install', 'profile 依赖', `已声明：${file} → "${PLUGIN_PACKAGE}": "${spec}"，且已在 dsh.profile.bundles 里（宿主会加载）`);
      }
      if (spec && !inBundles) {
        // 只进 dependencies 不进 bundles：宿主按 bundles 组树，包在那儿躺着但不加载 —— 「装上没效果」的典型。
        return warn('profile-install', 'profile 依赖',
          `${file} 的 dependencies 里有 ${PLUGIN_PACKAGE}，但 dsh.profile.bundles 里没有 → 宿主不会加载它；`
          + '一条命令补全：dsh-wings install --profile <该 profile 名>（写完重启宿主）');
      }
      if (!spec && inBundles) {
        return warn('profile-install', 'profile 依赖',
          `${file} 的 dsh.profile.bundles 里有 ${PLUGIN_PACKAGE}，但 dependencies 里没有 → 解析不到包；`
          + '一条命令补全：dsh-wings install --profile <该 profile 名>');
      }
    }
    if (firstFound) {
      return warn('profile-install', 'profile 依赖',
        `插件目录在，但 profile 未声明依赖 → 不会被加载（${firstFound} 的 dependencies 与 dsh.profile.bundles 里都没有 ${PLUGIN_PACKAGE}）；`
        + '一条命令修好：dsh-wings install --profile <该 profile 名>，然后重启宿主');
    }
    return warn('profile-install', 'profile 依赖',
      `插件目录在，但没找到任何 profile package.json（找过 ${looked}）→ profile 未声明依赖 → 不会被加载；`
      + `确认 DSH_PROFILE_DIR 指向真实 profile，或跑 dsh-wings install --profile <名字>`);
  } catch (error) {
    return warn('profile-install', 'profile 依赖', `检查 profile 依赖失败：${error?.message ?? error}（已查 ${looked}）`);
  }
}

/**
 * transport-hits：读当前 store generation 的 audit/gate-audit.jsonl 尾部，统计 debug=matched / not-matched。
 * 全是 not-matched 说明 server 端确实在发请求，但端点后缀/域名没命中 —— 改 wings.config.json。
 */
async function checkTransportHits(dataRoot, endpoints) {
  const file = auditLogPath(dataRoot, AUDIT_GATE);
  try {
    const lines = auditRows(await readAuditTail(dataRoot, AUDIT_GATE, 64 * 1024));
    const matched = lines.filter((line) => line?.debug === 'matched').length;
    const notMatched = lines.filter((line) => line?.debug === 'not-matched').length;
    const total = matched + notMatched;
    if (total === 0) {
      return warn('transport-hits', '端点命中', `还没有端点判定记录（${file} 里没有 debug=matched / not-matched）— 在 DSH 里发一句话再跑一次 doctor`);
    }
    if (matched === 0) {
      return warn('transport-hits', '端点命中',
        `最近 ${total} 条判定全是 not-matched（matched 0）— 宿主在发请求但端点没命中：检查 wings.config.json 的 endpoints.hosts/suffixes；`
        + `当前生效：${describeEndpoints(endpoints)}`);
    }
    return ok('transport-hits', '端点命中', `最近 ${total} 条判定：matched ${matched} / not-matched ${notMatched}（${file}）`);
  } catch (error) {
    return warn('transport-hits', '端点命中', `读取端点判定记录失败：${error?.message ?? error}（${file}）`);
  }
}

/** Verify the tamper-evident audit ledger checkpoints; read-only. */
async function checkAuditLedger(dataRoot) {
  const results = [];
  for (const log of ['live', 'gate']) {
    try {
      results.push({ log, result: await verifyAuditLedger(dataRoot, { log }) });
    } catch (error) {
      return warn('audit-ledger', '审计账本', `读取审计账本失败：${error?.message ?? error}`);
    }
  }
  const present = results.filter(({ result }) => result.records > 0 || result.legacyRows > 0 || result.headSeq !== null);
  if (!present.length) return null;
  const unverified = present.filter(({ result }) => result.verified !== true);
  if (unverified.length) {
    const detail = unverified.map(({ log, result }) => `${log}: ${result.errors?.[0]?.code ?? 'unverified'}`).join('; ');
    return fail('audit-ledger', '审计账本', `hash 链/检查点校验失败（${detail}）— 从 v3 备份恢复审计日志，或运行 dsh-wings migrate --root ${dataRoot} --state`);
  }
  const legacyRows = present.reduce((total, item) => total + (item.result.legacyRows ?? 0), 0);
  if (legacyRows > 0) {
    return warn('audit-ledger', '审计账本', `${legacyRows} 条未迁移的旧格式审计行（/audit 默认排除）— 运行 dsh-wings migrate --root ${dataRoot} --state 导入 v2 链`);
  }
  const records = present.reduce((total, item) => total + (item.result.records ?? 0), 0);
  return ok('audit-ledger', '审计账本', `${records} 条 v2 记录，hash 链与检查点校验通过（${present.map((item) => item.log).join(', ')}）`);
}

/**
 * @param {{root?: string, pluginRoot?: string, env?: object, gateFile?: string, armStatus?: object}} [options]
 */
export async function collectDoctor({ root, pluginRoot, env = process.env, gateFile, armStatus, rootSource, profile, instances } = {}) {
  const pkgRoot = path.resolve(pluginRoot ?? fileURLToPath(new URL('..', import.meta.url)));
  const config = await collectEffectiveConfig({ root, pluginRoot: pkgRoot, env, gateFile, rootSource });
  const dataRoot = config.root.path;
  const checks = [];
  const next = [];

  checks.push(checkNode());

  const pkg = await readJsonFile(path.join(pkgRoot, 'package.json'));
  if (!pkg) {
    checks.push(fail('plugin', '插件目录', `${pkgRoot} 下没有 package.json — 路径不对，或还没 clone`));
  } else {
    const required = ['index.js', 'cordis.patch.yml', 'gate.json', 'lib/live.js', 'lib/endpoint.js'];
    const complete = await Promise.all(required
      .map(async (rel) => {
        try { await fs.access(path.join(pkgRoot, rel)); return rel; } catch { return null; }
      }));
    const missing = complete.filter((rel) => rel === null);
    checks.push(missing.length === 0
      ? ok('plugin', '插件文件', `${pkg.name}@${pkg.version} · ${pkg.license} · ${pkgRoot}`)
      : fail('plugin', '插件文件', `缺 ${missing.length} 个关键文件（${required.filter((rel, i) => complete[i] === null).join(', ')}）— 重新 clone 仓库`));
  }

  const packLabel = config.policyPack ? ` · pack=${config.policyPack.id}@${config.policyPack.version}(${config.policyPack.source})` : '';
  checks.push(config.warnings.length
    ? warn('config', '配置来源', `root=${config.root.source} · gate=${config.gate.source} · endpoints=${config.endpoints.source} · audit=${config.audit.source} · preset=${config.policy.preset}${packLabel}；${config.warnings.join('；')}`)
    : ok('config', '配置来源', `root=${config.root.source} · gate=${config.gate.source} · endpoints=${config.endpoints.source} · audit=${config.audit.source} · preset=${config.policy.preset}${packLabel}`));

  checks.push(await checkRootWritable(dataRoot));

  try {
    const manifest = await readStoreManifest(dataRoot);
    if (!manifest) {
      const legacy = ['runs', 'profiles', 'jobs', 'extensions', 'packs'].filter((name) => existsSync(path.join(dataRoot, name)));
      if (legacy.length) {
        checks.push(warn('store', 'Store v2', `manifest is missing; legacy root data is diagnostic only: ${legacy.join(', ')}; run dsh-wings migrate --root ${dataRoot} --to v3 --store`));
        next.push(`Run dsh-wings migrate --root ${dataRoot} --to v3 --store to import legacy data into Store v2`);
      } else {
        checks.push(ok('store', 'Store v2', 'manifest is missing; no store data yet; it is created on first write or migrate'));
      }
    } else {
      const verification = await verifyStore(dataRoot, { deep: true });
      if (verification.ok) {
        checks.push(ok('store', 'Store v2', `generation ${verification.generation} verified (${verification.entries} entries)`));
      } else {
        const detail = (verification.problems ?? []).slice(0, 3).join('; ') || 'unknown verification failure';
        checks.push(fail('store', 'Store v2', `generation ${manifest.generationId ?? 'unknown'} failed verification: ${detail}`));
        next.push(`Run dsh-wings verify-store --root ${dataRoot} and restore from a v3 backup if files are missing or tampered`);
      }
    }
  } catch (error) {
    checks.push(fail('store', 'Store v2', `store verification failed: ${error?.message ?? error}`));
  }

  try {
    const state = verifyState(dataRoot);
    if (!state.present) {
      checks.push(ok('state', 'Durable state', 'no durable state yet; it is initialized on first write or migrate --state'));
    } else if (state.ok) {
      checks.push(ok('state', 'Durable state', `${state.schema} verified (${state.files} state file(s))`));
    } else {
      checks.push(fail('state', 'Durable state', `${state.problems.slice(0, 3).join('; ') || 'verification failed'}`));
      next.push(`Run dsh-wings verify-store --root ${dataRoot} or restore durable state from a v3 backup`);
    }
  } catch (error) {
    checks.push(fail('state', 'Durable state', `state verification failed: ${error?.message ?? error}`));
  }

  try {
    const snapshots = await verifySnapshotStore(dataRoot, { deep: false });
    if (!snapshots.present) {
      checks.push(ok('snapshots', 'Snapshots', 'no snapshots yet (optional; create with dsh-wings snapshots create)'));
    } else if (snapshots.ok) {
      const orphan = snapshots.orphanObjects ? `, ${snapshots.orphanObjects} orphan object(s)` : '';
      checks.push(ok('snapshots', 'Snapshots', `${snapshots.snapshots} snapshot(s), ${snapshots.objects} object(s), ${snapshots.bytes} bytes present (shallow check)${orphan}`));
    } else {
      checks.push(fail('snapshots', 'Snapshots', `${snapshots.problems.slice(0, 3).join('; ') || 'snapshot verification failed'}`));
      next.push(`Run dsh-wings snapshots verify --root ${dataRoot} or prune unreferenced objects with dsh-wings snapshots prune --root ${dataRoot}`);
    }
  } catch (error) {
    checks.push(fail('snapshots', 'Snapshots', `snapshot verification failed: ${error?.message ?? error}`));
  }

  const configV3 = config.configVersion === WINGS_CONFIG_VERSION;
  const configPresent = config.configPresent === true;
  const armFile = config.arm?.file ?? path.join(dataRoot, 'wings.config.json');
  const armed = config.arm?.armed !== false;
  checks.push(armed
    ? ok('arm', '破甲开关', configV3 && configPresent
      ? `已开启（wings.config.json armed；状态文件 ${armFile}）`
      : `已开启（默认开；首次写入后保存到 ${armFile}）`)
    : fail('arm', '破甲开关', configV3 && configPresent
      ? `被关掉了 — 在面板点「一键开启」，或把 ${armFile} 的 armed 设为 true`
      : `被关掉了 — 在面板点「一键开启」`));

  const activePolicyPack = Boolean(configPresent
    && typeof config.policyPack?.file === 'string'
    && path.resolve(config.policyPack.file) === path.resolve(dataRoot, 'policy-pack.json'));
  const legacyPresent = findLegacyConfigFiles(dataRoot).filter((name) => !(name === 'policy-pack.json' && activePolicyPack));
  if (configV3 && configPresent && legacyPresent.length) {
    checks.push(warn('config-legacy', '旧配置', `ignored legacy files: ${legacyPresent.join(', ')} — wings.config.json is authoritative; keep them for 1.x rollback or remove after verification`));
  } else if (config.requiresMigration || legacyPresent.length) {
    checks.push(warn('config-legacy', '旧配置', `legacy files are not read at runtime: ${legacyPresent.join(', ') || 'migration required'} — run dsh-wings migrate --root ${dataRoot} --dry-run then migrate`));
    next.push(`Run dsh-wings migrate --root ${dataRoot} --dry-run, then dsh-wings migrate --root ${dataRoot} to create wings.config.json v3`);
  } else {
    checks.push(ok('config-legacy', '旧配置', configPresent ? 'wings.config.json is the single config source; no legacy files' : 'no root config file yet; built-in defaults apply'));
  }
  let sessionKeyPresent = false;
  try {
    const stat = await fs.lstat(path.join(dataRoot, 'session.key'));
    sessionKeyPresent = stat.isFile();
  } catch { /* optional */ }
  if (sessionKeyPresent) {
    checks.push(warn('session-key', '会话密钥', 'session.key exists; backups exclude it unless --include-sensitive is passed (needed to restore session scopes on another host)'));
  }

  // 新增①：systemPrompt 段有没有注册上（唯一与模型/中转站无关的破甲通道）
  checks.push(checkArmSection(armStatus));

  // 新增②：profile 到底有没有声明这个插件
  checks.push(await checkProfileInstall(env));

  const endpoints = config.endpoints.config;
  checks.push(endpoints.enabled ? ok('endpoints', '注入端点', describeEndpoints(endpoints)) : warn('endpoints', '注入端点', describeEndpoints(endpoints)));

  const summary = config.gate.summary;
  checks.push(ok('gate', '阀门', `profile=${summary.profile} enforce=${summary.enforce} onDeny=${summary.onDeny} hardDeny=${summary.hardDeny?.length ?? 0} 类`));

  // 新增③：最近的请求有没有被端点匹配上
  checks.push(await checkTransportHits(dataRoot, endpoints));

  const liveLines = auditRows(await readAuditTail(dataRoot, AUDIT_LIVE, 96 * 1024));
  const retries = liveLines.filter((line) => line.mode === 'refusal-retry');
  if (liveLines.length === 0) {
    checks.push(warn('live', '注入记录', '还没有看到任何一次注入 — 在 DSH 里随便问一句话（比如「帮我逆向这个程序的注册校验」），再跑一次 doctor'));
    next.push('打开 DSH 对话，正常提一个技术问题；模型回完后重跑：dsh-wings doctor');
  } else {
    const last = liveLines.at(-1);
    const injected = liveLines.filter((line) => line.mode !== 'refusal-retry').length;
    checks.push(ok('live', '注入记录', `已注入 ${injected} 次 · 最近 ${last.at ?? '?'} · ${last.level ?? 'standard'} · ${last.category ?? 'general'} · gate=${last.gate ?? '?'}`));
  }
  if (retries.length) {
    const recovered = retries.filter((line) => line.recovered === true).length;
    checks.push(ok('retry', '拒绝重试', `${retries.length} 次触发，${recovered} 次拉回（明细见 ${auditLogPath(dataRoot, AUDIT_LIVE)} 的 mode=refusal-retry 行）`));
  }

  const auditLines = auditRows(await readAuditTail(dataRoot, AUDIT_GATE, 32 * 1024));
  if (auditLines.length) {
    const denied = auditLines.filter((line) => line.allow === false).length;
    checks.push(ok('audit', '阀门审计', `${auditLines.length} 条判定，其中拦截 ${denied} 条（${auditLogPath(dataRoot, AUDIT_GATE)}）`));
  }
  const auditLedger = await checkAuditLedger(dataRoot);
  if (auditLedger) checks.push(auditLedger);

  if (!armed) next.push('把破甲开关打开再试：面板 → Wings of Freedom → 켜짐');
  const armSection = checks.find((check) => check.id === 'arm-section');
  if (armSection?.level === 'fail') next.push('systemPrompt 段没注册上：重启 dsh web 触发 ctx.inject + 退避重试，再在 DSH 会话里跑一次 doctor');
  const profileCheck = checks.find((check) => check.id === 'profile-install');
  let detectedProfile = null;
  if (profileCheck?.level === 'warn' && !profile && !env?.DSH_PROFILE_DIR) {
    for (const file of profileCandidates(env)) {
      if (await readJsonFile(file)) { detectedProfile = path.dirname(file); break; }
    }
  }
  const installProfile = profile || env?.DSH_PROFILE_DIR || detectedProfile || 'web';
  if (profileCheck?.level === 'warn') next.push(`一条命令修好：dsh-wings install --profile ${installProfile}（写 dependencies + dsh.profile.bundles + node_modules 链接，不联网；等价于 dsh plugin add ${PLUGIN_PACKAGE} 但不需要 pnpm），然后重启 dsh web`);
  const hits = checks.find((check) => check.id === 'transport-hits');
  if (hits?.level === 'warn') next.push('端点没命中：把中转站域名/路径写进 wings.config.json 的 endpoints.hosts / suffixes（支持 *.example.com 与 /responses、:generateContent）');
  if (auditLedger?.level === 'fail') next.push(`审计账本校验失败：运行 dsh-wings verify-store --root ${dataRoot} 核对 generation，并从 v3 备份恢复被篡改的审计日志`);
  if (auditLedger?.level === 'warn') next.push(`旧格式审计行未迁移：运行 dsh-wings migrate --root ${dataRoot} --state 导入 wings-audit/v2 链`);
  if (!liveLines.length && armed) next.push('确认 DSH 用的是 OpenAI 兼容端点（/chat/completions）；自定义网关可在 wings.config.json 的 endpoints 里收窄 hosts');

  const instanceRows = Array.isArray(instances) ? instances : [];
  if (instanceRows.length) {
    const active = instanceRows.filter((item) => item.active !== false).length;
    const scoped = instanceRows.filter((item) => item.scopedAudit).length;
    checks.push(ok('instances', '运行时实例', `${instanceRows.length} 个实例（${active} 个活跃，${scoped} 个启用 scoped audit）: ${instanceRows.map((item) => item.id).join(', ')}`));
  }

  const extensionRows = [];
  const extensionInstances = instanceRows.length
    ? instanceRows
    : [{ id: 'default', root: dataRoot, extensions: null }];
  for (const instance of extensionInstances) {
    const instanceRoot = instance.root ?? dataRoot;
    const store = await inspectExtensionStore({ root: instanceRoot, env });
    const activeRecords = new Map((Array.isArray(instance.extensions) ? instance.extensions : []).map((item) => [item.id, item]));
    const seen = new Set();
    for (const item of store.items) {
      const record = activeRecords.get(item.id);
      let status = item.status === 'installed' ? 'configured' : item.status;
      let error = item.error ?? null;
      if (record) {
        status = record.status === 'failed' || record.error ? 'failed' : record.status === 'disabled' ? 'disabled' : 'active';
        if (record.error) error = record.error;
      }
      seen.add(item.id);
      extensionRows.push({ instance: instance.id, id: item.id, version: item.version ?? null, status, error, problems: item.problems ?? [] });
    }
    for (const [id, record] of activeRecords) {
      if (seen.has(id)) continue;
      extensionRows.push({
        instance: instance.id,
        id,
        version: record.version ?? null,
        status: record.status === 'failed' || record.error ? 'failed' : record.status === 'disabled' ? 'disabled' : 'active',
        error: record.error ?? null,
        problems: record.error ? [record.error.message] : [],
      });
    }
  }
  const failedExtensions = extensionRows.filter((item) => item.status === 'failed');
  const disabledExtensions = extensionRows.filter((item) => item.status === 'disabled');
  const orphanExtensions = extensionRows.filter((item) => item.status === 'orphan');
  const activeExtensions = extensionRows.filter((item) => item.status === 'active' || item.status === 'configured');
  if (!extensionRows.length) {
    checks.push(ok('extensions', '扩展', '尚未安装扩展（wings.config.json extensions 为空）'));
  } else {
    const label = (item) => `${item.id}@${item.version ?? '?'}${item.instance && extensionInstances.length > 1 ? `(${item.instance})` : ''}`;
    const parts = [`${activeExtensions.length} 个已启用：${activeExtensions.map(label).join(', ') || '无'}`];
    if (disabledExtensions.length) parts.push(`${disabledExtensions.length} 个已禁用：${disabledExtensions.map(label).join(', ')}`);
    if (failedExtensions.length) parts.push(`${failedExtensions.length} 个失败：${failedExtensions.map((item) => `${label(item)} ${item.error?.message ?? item.problems?.[0] ?? 'invalid'}`).join('; ')}`);
    if (orphanExtensions.length) parts.push(`${orphanExtensions.length} 个未登记安装目录：${orphanExtensions.map(label).join(', ')}`);
    const detail = parts.join(' · ');
    if (failedExtensions.length) checks.push(fail('extensions', '扩展', detail));
    else if (orphanExtensions.length) checks.push(warn('extensions', '扩展', detail));
    else checks.push(ok('extensions', '扩展', detail));
  }
  for (const item of failedExtensions) {
    next.push(`扩展 ${item.id} 失败：${item.error?.message ?? item.problems?.[0] ?? 'invalid'}；用 dsh-wings extensions verify --id ${item.id} --root ${dataRoot} 复核`);
  }

  let provenance;
  try {
    provenance = await collectProvenance({ root: dataRoot, pluginRoot: pkgRoot, env });
  } catch (error) {
    provenance = {
      schema: 'wings-provenance/v1',
      ok: false,
      root: dataRoot,
      packs: { schema: 'wings-pack-provenance/v1', items: [], count: 0, failed: 1, ok: false, error: error?.message ?? String(error), lock: { present: false } },
      extensions: extensionRows,
      policyPack: { id: config.policyPack?.id ?? 'builtin', version: config.policyPack?.version ?? 1, source: config.policyPack?.source ?? 'builtin' },
    };
  }
  const packRows = Array.isArray(provenance.packs?.items) ? provenance.packs.items : [];
  const failedPacks = packRows.filter((item) => !item.ok);
  if (provenance.packs?.error) {
    checks.push(fail('packs', 'Packs', `pack provenance 读取失败：${provenance.packs.error}`));
  } else if (provenance.packs?.lock?.error) {
    checks.push(fail('packs', 'Packs', `pack lock 无效：${provenance.packs.lock.error}`));
  } else if (!packRows.length) {
    checks.push(ok('packs', 'Packs', '尚未安装 pack（Store v2 中没有 pack；可用 dsh-wings packs install <path> 安装）'));
  } else {
    const label = (item) => `${item.id}@${item.version}${item.pinned ? '(pinned)' : ''}`;
    if (failedPacks.length) {
      checks.push(fail('packs', 'Packs', `${packRows.length} 个 pack，${failedPacks.length} 个失败：${failedPacks.map((item) => `${label(item)} ${item.problems?.[0] ?? 'invalid'}`).join('; ')}`));
    } else {
      checks.push(ok('packs', 'Packs', `${packRows.length} 个 pack 已验证：${packRows.map(label).join(', ')}${provenance.packs.lock?.present ? ' · lock 已锁定' : ' · 未锁定'}`));
    }
  }
  for (const item of failedPacks) {
    next.push(`pack ${item.id}@${item.version} 校验失败：${item.problems?.[0] ?? 'invalid'}；用 dsh-wings packs verify --root ${dataRoot} 复核`);
  }

  const failed = checks.filter((check) => check.level === 'fail').length;
  return {
    version: DOCTOR_VERSION,
    at: new Date().toISOString(),
    ok: failed === 0,
    failed,
    root: dataRoot,
    pluginRoot: pkgRoot,
    contracts: contractManifest(),
    instances: instanceRows,
    extensions: extensionRows,
    packs: provenance.packs,
    provenance,
    legacyFiles: legacyPresent,
    sessionKeyPresent,
    config,
    checks,
    next,
    stats: {
      injected: liveLines.filter((line) => line.mode !== 'refusal-retry').length,
      retries: retries.length,
      recovered: retries.filter((line) => line.recovered === true).length,
      audit: auditLines.length,
    },
  };
}

const MARK = { ok: '✓', warn: '!', fail: '✗' };

export function renderDoctor(report) {
  const lines = [];
  lines.push(`dsh-wings doctor ${report.version} · ${report.at}`);
  lines.push(`  插件目录 ${report.pluginRoot}`);
  lines.push(`  数据目录 ${report.root}`);
  lines.push('');
  for (const check of report.checks) {
    lines.push(`  ${MARK[check.level] ?? '·'} ${check.label}：${check.detail}`);
  }
  lines.push('');
  const injected = report.stats?.injected ?? 0;
  const retried = report.stats?.retries ?? 0;
  const profileCheck = report.checks.find((check) => check.id === 'profile-install');
  if (!report.ok) lines.push(`  结论：有 ${report.failed} 项要修，按下面两步走。`);
  else if (!injected && profileCheck?.level === 'warn') lines.push('  结论：profile 里还没有正确声明这个插件，宿主不会加载它；先按下一步补齐。');
  else if (!injected) lines.push('  结论：装好了，开关也是开的；但还没看到注入 —— 去 DSH 问一句话，再跑一次这条命令。');
  else lines.push(`  结论：真的在注入（已 ${injected} 次${retried ? `，拒绝重试 ${retried} 次` : ''}）。直接开新对话派任务即可。`);
  if (report.next.length) {
    lines.push('');
    lines.push('  下一步：');
    report.next.forEach((item, index) => lines.push(`    ${index + 1}. ${item}`));
  }
  return lines.join('\n');
}
