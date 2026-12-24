/**
 * Read-only upgrade preflight: host/target support, config provenance, root
 * writability, and data-index schema compatibility. It never migrates or writes
 * data; use `dsh-wings reindex` after a compatible upgrade if needed.
 */
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { collectEffectiveConfig } from './config.js';
import { verifyProfile } from './install-profile.js';
import { INDEX_VERSION, readIndex } from './index-file.js';
import { RUN_SCHEMA_VERSION, runIndexPath, runsRoot } from './store.js';
import { PROFILE_SCHEMA_VERSION, profilesIndexPath, profilesDir } from './profile.js';
import { MIN_NODE_MAJOR, TESTED_NODE_MAJORS, SUPPORTED_DSH_VERSIONS, SUPPORT_POLICY } from './support.js';

const ok = (id, label, detail) => ({ id, label, level: 'ok', detail });
const warn = (id, label, detail) => ({ id, label, level: 'warn', detail });
const fail = (id, label, detail) => ({ id, label, level: 'fail', detail });
const skip = (id, label, detail) => ({ id, label, level: 'skip', detail });

async function readJson(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return null; }
}

async function checkNode() {
  const major = Number(String(process.versions.node).split('.')[0]);
  if (major < MIN_NODE_MAJOR) return fail('node', 'Node version', `v${process.versions.node} — Node ${MIN_NODE_MAJOR}+ is required`);
  if (!TESTED_NODE_MAJORS.includes(major)) return warn('node', 'Node version', `v${process.versions.node} — tested majors are ${TESTED_NODE_MAJORS.join('/')}`);
  return ok('node', 'Node version', `v${process.versions.node} (tested major)`);
}

async function checkRoot(root) {
  let stat = null;
  try { stat = await fs.stat(root); } catch (error) {
    if (error?.code !== 'ENOENT') return fail('root', 'Data root', `${root} — ${error?.message ?? error}`);
  }
  if (stat && !stat.isDirectory()) return fail('root', 'Data root', `${root} exists but is not a directory`);
  if (!stat) {
    let dir = path.dirname(root);
    for (;;) {
      try {
        const parent = await fs.stat(dir);
        if (!parent.isDirectory()) return fail('root', 'Data root', `${root} does not exist and ancestor ${dir} is not a directory`);
        await fs.access(dir, fsConstants.W_OK);
        return ok('root', 'Data root', `${root} does not exist yet; parent is writable`);
      } catch (error) {
        if (error?.code === 'ENOENT') {
          const next = path.dirname(dir);
          if (next === dir) break;
          dir = next;
          continue;
        }
        return fail('root', 'Data root', `${root} does not exist and parent is not writable: ${error?.message ?? error}`);
      }
    }
    return fail('root', 'Data root', `${root} does not exist and no writable ancestor exists`);
  }
  try {
    await fs.access(root, fsConstants.W_OK);
    return ok('root', 'Data root', root);
  } catch (error) {
    return fail('root', 'Data root', `${root} is not writable: ${error?.message ?? error}`);
  }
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
  const pkg = await readJson(path.join(pkgRoot, 'package.json'));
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
  checks.push(await checkRoot(dataRoot));
  checks.push(...await checkData(dataRoot));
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
    config,
  };
}
