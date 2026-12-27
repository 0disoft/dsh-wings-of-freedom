/**
 * Read-only upgrade preflight: host/target support, config provenance, root
 * writability, and data-index schema compatibility. It never migrates or writes
 * data; use `dsh-wings reindex` after a compatible upgrade if needed.
 */
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectEffectiveConfig } from './config.js';
import { findLegacyConfigFiles, WINGS_CONFIG_VERSION } from './config-schema.js';
import { verifyProfile } from './install-profile.js';
import { INDEX_VERSION, readIndex } from './index-file.js';
import { RUN_SCHEMA_VERSION } from './store.js';
import { PROFILE_SCHEMA_VERSION } from './profile.js';
import { MIN_NODE_MAJOR, TESTED_NODE_MAJORS, SUPPORTED_DSH_VERSIONS, SUPPORT_POLICY } from './support.js';
import { inspectRoot, readJsonFile } from './diagnostics.js';
import { collectPackProvenance } from './packs.js';
import { findLegacyExtensionInstalls } from './extension-lifecycle.js';
import { readStoreManifest, verifyStore, withStoreRead } from './store-v2.js';
import { listStateFilesSync, readStateTextSync, stateRoot, STATE_DIRS as STATE_CORE_DIRS, STATE_SCHEMA, STATE_VERSION } from './state/core.js';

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

const LEGACY_DOMAIN_DIRS = ['runs', 'profiles', 'jobs', 'extensions', 'packs'];

async function safeReadStoreManifest(root) {
  try {
    return await readStoreManifest(root);
  } catch (error) {
    return null;
  }
}

function legacyDomainDirs(root) {
  return LEGACY_DOMAIN_DIRS.filter((name) => existsSync(path.join(root, name)));
}

async function checkStore(root) {
  let manifest;
  try {
    manifest = await readStoreManifest(root);
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
      return {
        check: fail('store', 'Store v2', `manifest is unreadable: ${error?.message ?? error}`),
        next: `Repair the Store v2 manifest or restore from backup: ${root}`,
      };
    }
    manifest = null;
  }
  if (!manifest) {
    const legacy = legacyDomainDirs(root);
    if (legacy.length) {
      return {
        check: warn('store', 'Store v2', `manifest is missing; legacy root data is diagnostic only: ${legacy.join(', ')}; run dsh-wings migrate --root ${root} --to v3 --store`),
        next: `Run dsh-wings migrate --root ${root} --to v3 --store to import legacy data into Store v2`,
      };
    }
    return {
      check: warn('store', 'Store v2', 'manifest is missing; no store data yet; it is created on first write or migrate'),
      next: null,
    };
  }
  let verification;
  try {
    verification = await verifyStore(root, { deep: true });
  } catch (error) {
    return {
      check: fail('store', 'Store v2', `generation verification failed: ${error?.message ?? error}`),
      next: `Run dsh-wings verify-store --root ${root} and restore from backup if the generation is damaged`,
    };
  }
  if (!verification.ok) {
    const problems = verification.problems ?? [];
    const detail = problems.slice(0, 3).join('; ') + (problems.length > 3 ? `; +${problems.length - 3} more` : '');
    return {
      check: fail('store', 'Store v2', `generation ${verification.generationId ?? 'unknown'} failed verification: ${detail}`),
      next: `Run dsh-wings verify-store --root ${root} and restore from backup if the generation is damaged`,
    };
  }
  return {
    check: ok('store', 'Store v2', `generation ${verification.generation} verified (${verification.entries} entries)`),
    next: null,
  };
}

const STATE_CHECK_DIRS = STATE_CORE_DIRS.filter((name) => name !== 'locks');

async function checkState(root) {
  const dir = stateRoot(root);
  let present = false;
  try {
    present = (await fs.stat(dir)).isDirectory();
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      return {
        check: fail('state', 'Durable state', `state directory is unreadable: ${error?.message ?? error}`),
        next: `Repair the durable state directory or restore from backup: ${dir}`,
        state: { root: dir, present: false, files: 0, manifest: null },
      };
    }
  }
  const files = present ? listStateFilesSync(root) : [];
  const manifestText = present ? readStateTextSync(root, 'manifest.json') : null;
  if (!present) {
    return {
      check: ok('state', 'Durable state', 'no durable state yet'),
      next: null,
      state: { root: dir, present: false, files: 0, manifest: null },
    };
  }
  if (manifestText === null) {
    if (!files.length) {
      return {
        check: ok('state', 'Durable state', 'state directory is empty; durable state is initialized on first use or migrate --state'),
        next: null,
        state: { root: dir, present: true, files: 0, manifest: null },
      };
    }
    return {
      check: warn('state', 'Durable state', `state manifest is missing; ${files.length} durable state file(s) present`),
      next: `Run dsh-wings migrate --root ${root} --to v3 --state to initialize the state manifest`,
      state: { root: dir, present: true, files: files.length, manifest: null },
    };
  }
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    return {
      check: fail('state', 'Durable state', 'state/manifest.json is not valid JSON'),
      next: `Restore durable state from backup or run dsh-wings migrate --root ${root} --to v3 --state after repairing state/manifest.json`,
      state: { root: dir, present: true, files: files.length, manifest: null },
    };
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || manifest.schema !== STATE_SCHEMA || manifest.version !== STATE_VERSION) {
    return {
      check: fail('state', 'Durable state', `state manifest schema must be ${STATE_SCHEMA} (version ${STATE_VERSION})`),
      next: `Restore durable state from backup or run dsh-wings migrate --root ${root} --to v3 --state after repairing state/manifest.json`,
      state: { root: dir, present: true, files: files.length, manifest: null },
    };
  }
  const missing = STATE_CHECK_DIRS.filter((name) => !existsSync(path.join(dir, name)));
  const state = { root: dir, present: true, files: files.length, manifest };
  if (missing.length) {
    return {
      check: warn('state', 'Durable state', `${manifest.schema} manifest present; missing state dirs: ${missing.join(', ')}`),
      next: `Run dsh-wings migrate --root ${root} --to v3 --state to create the missing state directories`,
      state,
    };
  }
  return {
    check: ok('state', 'Durable state', `${manifest.schema} manifest verified (${files.length} state file(s))`),
    next: null,
    state,
  };
}

async function checkData(root) {
  const checks = [];
  const manifest = await safeReadStoreManifest(root);
  const storeBacked = Boolean(manifest);
  const baseRoot = storeBacked ? await withStoreRead(root, async (base) => base) : root;
  const runFile = storeBacked ? path.join(baseRoot, 'runs-index.json') : path.join(root, 'runs-index.json');
  const profileFile = storeBacked ? path.join(baseRoot, 'profiles-index.json') : path.join(root, 'profiles-index.json');
  const hasRunsDir = existsSync(path.join(baseRoot, 'runs'));
  const hasProfilesDir = existsSync(path.join(baseRoot, 'profiles'));
  const scopeLabel = storeBacked ? 'store generation' : 'legacy root diagnostic';
  const runIndexPresent = existsSync(runFile);
  const profileIndexPresent = existsSync(profileFile);
  const runIndex = runIndexPresent ? await readIndex(runFile) : null;
  const profileIndex = profileIndexPresent ? await readIndex(profileFile) : null;
  if (runIndex && Number(runIndex.version) > INDEX_VERSION) {
    checks.push(fail('data-runs', 'Run data schema', `runs-index.json version ${runIndex.version} is newer than supported ${INDEX_VERSION} (${scopeLabel})`));
  } else if (runIndex) {
    const newer = Object.entries(runIndex.entries).filter(([, entry]) => Number(entry?.schemaVersion) > RUN_SCHEMA_VERSION).map(([id]) => id);
    checks.push(newer.length
      ? fail('data-runs', 'Run data schema', `newer run schema version in index: ${newer.slice(0, 5).join(', ')} (${scopeLabel})`)
      : ok('data-runs', 'Run data schema', `${Object.keys(runIndex.entries).length} indexed run(s), schema ${RUN_SCHEMA_VERSION} (${scopeLabel})`));
  } else if (hasRunsDir) {
    checks.push(warn('data-runs', 'Run data schema', `runs/ exists without runs-index.json (${scopeLabel}); run or index will be lazily migrated`));
  } else {
    checks.push(ok('data-runs', 'Run data schema', 'no run data yet'));
  }
  if (profileIndex && Number(profileIndex.version) > INDEX_VERSION) {
    checks.push(fail('data-profiles', 'Profile data schema', `profiles-index.json version ${profileIndex.version} is newer than supported ${INDEX_VERSION} (${scopeLabel})`));
  } else if (profileIndex) {
    const newer = Object.entries(profileIndex.entries).filter(([, entry]) => Number(entry?.schemaVersion) > PROFILE_SCHEMA_VERSION).map(([id]) => id);
    checks.push(newer.length
      ? fail('data-profiles', 'Profile data schema', `newer profile schema version in index: ${newer.slice(0, 5).join(', ')} (${scopeLabel})`)
      : ok('data-profiles', 'Profile data schema', `${Object.keys(profileIndex.entries).length} indexed profile(s), schema ${PROFILE_SCHEMA_VERSION} (${scopeLabel})`));
  } else if (hasProfilesDir) {
    checks.push(warn('data-profiles', 'Profile data schema', `profiles/ exists without profiles-index.json (${scopeLabel}); run or index will be lazily migrated`));
  } else {
    checks.push(ok('data-profiles', 'Profile data schema', 'no profile data yet'));
  }
  return checks;
}

export async function collectPreflight({ root, pluginRoot, env = process.env, profile, hostVersion, gateFile, rootSource } = {}) {
  const pkgRoot = path.resolve(pluginRoot ?? fileURLToPath(new URL('..', import.meta.url)));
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
  const storeCheck = await checkStore(dataRoot);
  checks.push(storeCheck.check);
  if (storeCheck.next) next.push(storeCheck.next);
  const stateCheck = await checkState(dataRoot);
  checks.push(stateCheck.check);
  if (stateCheck.next) next.push(stateCheck.next);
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
  let packs;
  if (await safeReadStoreManifest(dataRoot)) {
    packs = await collectPackProvenance({ root: dataRoot, env });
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
  } else {
    const legacyPacks = existsSync(path.join(dataRoot, 'packs'));
    packs = { schema: 'wings-pack-provenance/v1', root: dataRoot, count: 0, failed: 0, ok: true, items: [], lock: { present: false }, legacyDiagnostic: legacyPacks };
    checks.push(legacyPacks
      ? warn('packs', 'Packs', 'packs/ exists outside Store v2 (legacy root diagnostic); run dsh-wings migrate --to v3 --store')
      : ok('packs', 'Packs', 'no packs installed'));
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
    state: stateCheck.state,
    config,
  };
}
