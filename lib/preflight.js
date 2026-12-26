/**
 * Read-only upgrade preflight: host/target support, config provenance, root
 * writability, and data-index schema compatibility. It never migrates or writes
 * data; use `dsh-wings reindex` after a compatible upgrade if needed.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { collectEffectiveConfig } from './config.js';
import { findLegacyConfigFiles, WINGS_CONFIG_VERSION } from './config-schema.js';
import { verifyProfile } from './install-profile.js';
import { INDEX_VERSION, readIndex } from './index-file.js';
import { RUN_SCHEMA_VERSION, runIndexPath, runsRoot } from './store.js';
import { PROFILE_SCHEMA_VERSION, profilesIndexPath, profilesDir } from './profile.js';
import { MIN_NODE_MAJOR, TESTED_NODE_MAJORS, SUPPORTED_DSH_VERSIONS, SUPPORT_POLICY } from './support.js';
import { inspectRoot, readJsonFile } from './diagnostics.js';
import { collectPackProvenance } from './packs.js';
import { findLegacyExtensionInstalls } from './extension-lifecycle.js';

export { findLegacyExtensionInstalls };

const ok = (id, label, detail) => ({ id, label, level: 'ok', detail });
const warn = (id, label, detail) => ({ id, label, level: 'warn', detail });
const fail = (id, label, detail) => ({ id, label, level: 'fail', detail });
const skip = (id, label, detail) => ({ id, label, level: 'skip', detail });

async function checkNode() {
  const major = Number(String(process.versions.node).split('.')[0]);
  if (major < MIN_NODE_MAJOR) return fail('node', 'Node version', `v${process.versions.node} — Node ${MIN_NODE_MAJOR}+ is required`);
  if (!TESTED_NODE_MAJORS.includes(major)) return warn('node', 'Node version', `v${process.versions.node} — tested majors are ${TESTED_NODE_MAJORS.join('/')}`);
  return ok('node', 'Node version', `v${process.versions.node} (tested major)`);
}

async function checkRoot(root) {
  const found = await inspectRoot(root);
  if (found.status === 'writable') return ok('root', 'Data root', root);
  if (found.status === 'not-directory') return fail('root', 'Data root', `${root} exists but is not a directory`);
  if (found.status === 'stat-error') return fail('root', 'Data root', `${root} — ${found.error?.message ?? found.error}`);
  if (found.status === 'unwritable') return fail('root', 'Data root', `${root} is not writable: ${found.error?.message ?? found.error}`);
  if (found.status === 'ancestor-not-directory') return fail('root', 'Data root', `${root} does not exist and ancestor ${found.dir} is not a directory`);
  if (found.status === 'missing-parent-writable') return ok('root', 'Data root', `${root} does not exist yet; parent is writable`);
  if (found.status === 'missing-parent-unwritable') return fail('root', 'Data root', `${root} does not exist and parent is not writable: ${found.error?.message ?? found.error}`);
  return fail('root', 'Data root', `${root} does not exist and no writable ancestor exists`);
}

async function checkData(root) {
  const checks = [];
  const runFile = runIndexPath(root);
  const profileFile = profilesIndexPath(root);
  const hasRunsDir = existsSync(runsRoot(root));
  const hasProfilesDir = existsSync(profilesDir(root));
  const runIndexPresent = existsSync(runFile);
  const profileIndexPresent = existsSync(profileFile);
  const runIndex = runIndexPresent ? await readIndex(runFile) : null;
  const profileIndex = profileIndexPresent ? await readIndex(profileFile) : null;
  if (runIndex && Number(runIndex.version) > INDEX_VERSION) {
    checks.push(fail('data-runs', 'Run data schema', `runs-index.json version ${runIndex.version} is newer than supported ${INDEX_VERSION}`));
  } else if (runIndex) {
    const newer = Object.entries(runIndex.entries).filter(([, entry]) => Number(entry?.schemaVersion) > RUN_SCHEMA_VERSION).map(([id]) => id);
    checks.push(newer.length
      ? fail('data-runs', 'Run data schema', `newer run schema version in index: ${newer.slice(0, 5).join(', ')}`)
      : ok('data-runs', 'Run data schema', `${Object.keys(runIndex.entries).length} indexed run(s), schema ${RUN_SCHEMA_VERSION}`));
  } else if (hasRunsDir) {
    checks.push(warn('data-runs', 'Run data schema', 'runs/ exists without runs-index.json; run or index will be lazily migrated'));
  } else {
    checks.push(ok('data-runs', 'Run data schema', 'no run data yet'));
  }
  if (profileIndex && Number(profileIndex.version) > INDEX_VERSION) {
    checks.push(fail('data-profiles', 'Profile data schema', `profiles-index.json version ${profileIndex.version} is newer than supported ${INDEX_VERSION}`));
  } else if (profileIndex) {
    const newer = Object.entries(profileIndex.entries).filter(([, entry]) => Number(entry?.schemaVersion) > PROFILE_SCHEMA_VERSION).map(([id]) => id);
    checks.push(newer.length
      ? fail('data-profiles', 'Profile data schema', `newer profile schema version in index: ${newer.slice(0, 5).join(', ')}`)
      : ok('data-profiles', 'Profile data schema', `${Object.keys(profileIndex.entries).length} indexed profile(s), schema ${PROFILE_SCHEMA_VERSION}`));
  } else if (hasProfilesDir) {
    checks.push(warn('data-profiles', 'Profile data schema', 'profiles/ exists without profiles-index.json; run or index will be lazily migrated'));
  } else {
    checks.push(ok('data-profiles', 'Profile data schema', 'no profile data yet'));
  }
  return checks;
}

export async function collectPreflight({ root, pluginRoot, env = process.env, profile, hostVersion, gateFile, rootSource } = {}) {
  const pkgRoot = path.resolve(pluginRoot ?? path.join(import.meta.dirname ?? '.', '..'));
  const pkg = await readJsonFile(path.join(pkgRoot, 'package.json'));
  const config = await collectEffectiveConfig({ root, pluginRoot: pkgRoot, env, gateFile, rootSource });
  const dataRoot = config.root.path;
  const checks = [];
  const next = [];
  checks.push(await checkNode());
  const target = pkg?.dshTarget ?? null;
  const actualHost = hostVersion ?? env?.DSH_VERSION;
  if (!target) checks.push(warn('host', 'Host target', `package dshTarget is missing; supported: ${SUPPORTED_DSH_VERSIONS.join(', ')}`));
  else if (!actualHost) checks.push(warn('host', 'Host target', `DSH_VERSION is not set; package targets ${target} (supported: ${SUPPORTED_DSH_VERSIONS.join(', ')})`));
  else if (actualHost === target) checks.push(ok('host', 'Host target', `DSH ${actualHost}`));
  else checks.push(warn('host', 'Host target', `DSH ${actualHost} differs from tested target ${target}; supported: ${SUPPORTED_DSH_VERSIONS.join(', ')}`));
  checks.push(typeof globalThis.fetch === 'function' ? ok('host-fetch', 'Host capability', 'fetch is available') : fail('host-fetch', 'Host capability', 'global fetch is unavailable'));
  checks.push(config.warnings.length ? warn('config', 'Config schema', config.warnings.join('; ')) : ok('config', 'Config schema', `root=${config.root.source}; gate=${config.gate.source}; endpoints=${config.endpoints.source}`));
  const configV3 = config.configVersion === WINGS_CONFIG_VERSION;
  const configPresent = config.configPresent === true;
  const activePolicyPack = Boolean(configPresent
    && typeof config.policyPack?.file === 'string'
    && path.resolve(config.policyPack.file) === path.resolve(dataRoot, 'policy-pack.json'));
  const legacyPresent = findLegacyConfigFiles(dataRoot).filter((name) => !(name === 'policy-pack.json' && activePolicyPack));
  if (configV3 && configPresent && legacyPresent.length) {
    checks.push(warn('config-legacy', 'Legacy config files', `ignored legacy files: ${legacyPresent.join(', ')}; wings.config.json is authoritative (keep for 1.x rollback or remove after verification)`));
  } else if (config.requiresMigration || legacyPresent.length) {
    checks.push(warn('config-legacy', 'Legacy config files', `legacy files are not read at runtime: ${legacyPresent.join(', ') || 'migration required'}; run dsh-wings migrate before upgrading`));
    next.push(`Run dsh-wings migrate --root ${dataRoot} --dry-run, then migrate to create wings.config.json v3`);
  } else {
    checks.push(ok('config-legacy', 'Legacy config files', configPresent ? 'none; wings.config.json is the single source' : 'none; built-in defaults will be saved on first write'));
  }
  if (existsSync(path.join(dataRoot, 'session.key'))) {
    checks.push(warn('session-key', 'Session key', 'session.key exists; backups exclude it unless --include-sensitive is passed (needed to restore session scopes on another host)'));
  }
  checks.push(await checkRoot(dataRoot));
  checks.push(...await checkData(dataRoot));
  const legacyExtensions = findLegacyExtensionInstalls(dataRoot);
  if (legacyExtensions.length) {
    const ids = legacyExtensions.map((item) => item.id).join(', ');
    checks.push(fail(
      'extension-contract',
      'Extension contract',
      `legacy extension installs are not loaded by Wings 2.x: ${ids}; reinstall each with a wings-extension/v2 manifest (dsh-wings extensions install <path>)`,
    ));
    next.push(`Upgrade extensions to wings-extension/v2 and reinstall: ${ids}`);
  } else {
    checks.push(ok('extension-contract', 'Extension contract', 'no legacy extension installs (wings-extension/v2)'));
  }
  const packs = await collectPackProvenance({ root: dataRoot, env });
  if (packs.error) {
    checks.push(fail('packs', 'Packs', packs.error));
  } else if (packs.lock?.error) {
    checks.push(fail('packs', 'Packs', `pack lock is invalid: ${packs.lock.error}`));
  } else if (packs.failed) {
    checks.push(fail('packs', 'Packs', `${packs.failed} of ${packs.count} pack(s) failed verification`));
  } else if (packs.count) {
    checks.push(ok('packs', 'Packs', `${packs.count} pack(s) verified${packs.lock?.present ? '; lock present' : '; not pinned'}`));
  } else {
    checks.push(ok('packs', 'Packs', 'no packs installed'));
  }
  if (packs.failed || packs.lock?.error) next.push('Verify or remove failed packs before upgrading: dsh-wings packs verify --root ' + dataRoot);
  if (profile) {
    const verified = await verifyProfile({ name: profile, pluginRoot: pkgRoot, env });
    checks.push(verified.ok
      ? ok('profile', 'Profile install', verified.dir)
      : warn('profile', 'Profile install', verified.problems.join('; ')));
  } else {
    checks.push(skip('profile', 'Profile install', 'not requested; pass --profile <name|dir> to check'));
  }
  const failed = checks.filter((item) => item.level === 'fail').length;
  const warnings = checks.filter((item) => item.level === 'warn').length;
  if (config.warnings.length) next.push('Fix config warnings before upgrading: ' + config.warnings.join('; '));
  if (checks.some((item) => item.id.startsWith('data-') && item.level === 'warn')) next.push('Back up the data root, then run `dsh-wings backup --out <file>` and `dsh-wings reindex` before upgrading.');
  if (failed) next.push('Resolve failed preflight checks before upgrading.');
  if (!next.length) next.push('Back up with `dsh-wings backup --out <file>`; apply the package update; restart the host; then verify with `dsh-wings doctor`.');
  return {
    schema: 'wings-preflight/v1',
    at: new Date().toISOString(),
    ok: failed === 0,
    failed,
    warnings,
    support: SUPPORT_POLICY,
    root: dataRoot,
    target: { node: process.versions.node, nodeMajor: Number(String(process.versions.node).split('.')[0]), dshTarget: target, hostVersion: actualHost ?? null, testedNodeMajors: TESTED_NODE_MAJORS, supportedDsh: SUPPORTED_DSH_VERSIONS },
    checks,
    next,
    packs,
    config,
  };
}
