/**
 * Pack/extension/policy provenance shared by doctor, preflight, and eval
 * summaries. It is read-only and never exposes extension config secrets.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { readWingsConfig } from './config-schema.js';
import { collectPackProvenance } from './packs.js';
import { inspectExtensionStore } from './extension-lifecycle.js';
import { resolveEffectiveConfig } from './config.js';
import { KERNEL_VERSION } from './kernel.js';
import { readStoreManifest, withStoreRead } from './store-v2.js';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PROVENANCE_SCHEMA = 'wings-provenance/v1';

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

async function packageInfo(pluginRoot) {
  try {
    const raw = JSON.parse(await fs.readFile(path.join(pluginRoot, 'package.json'), 'utf8'));
    return { name: raw.name ?? null, version: raw.version ?? null, dshTarget: raw.dshTarget ?? null };
  } catch {
    return { name: null, version: null, dshTarget: null };
  }
}

async function extensionProvenance({ root, env = process.env }) {
  const config = readWingsConfig(root);
  const configured = Array.isArray(config.config?.extensions?.items) ? config.config.extensions.items : [];
  const store = await inspectExtensionStore({ root, env }).catch((error) => ({ items: [], error }));
  const manifestAvailable = Boolean(await readStoreManifest(root).catch(() => null));
  const rows = new Map();
  for (const item of store.items ?? []) {
    if (!item?.id) continue;
    let manifestSha256 = null;
    try {
      if (manifestAvailable) {
        const manifest = await withStoreRead(root, (base) => fs.readFile(path.join(base, 'extensions', item.id, 'manifest.json')));
        manifestSha256 = sha256(manifest);
      }
    } catch { /* manifest may be missing for broken installs */ }
    rows.set(item.id, {
      id: item.id,
      version: item.version ?? null,
      status: item.status ?? 'unknown',
      enabled: item.status !== 'disabled',
      configHash: null,
      source: item.source ?? item.install?.source ?? null,
      manifestSha256,
      problems: item.problems ?? [],
      error: item.error?.message ?? null,
    });
  }
  for (const item of configured) {
    if (!item?.id) continue;
    const existing = rows.get(item.id);
    if (existing) {
      existing.configHash = item.configHash ?? null;
      existing.enabled = item.enabled !== false && existing.enabled !== false;
      existing.version = existing.version ?? item.version ?? null;
    } else {
      rows.set(item.id, {
        id: item.id,
        version: item.version ?? null,
        status: 'configured',
        enabled: item.enabled !== false,
        configHash: item.configHash ?? null,
        source: 'wings.config.json',
        manifestSha256: null,
        problems: [],
        error: null,
      });
    }
  }
  return [...rows.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function policyPackProvenance({ root, pluginRoot, env }) {
  if (!root) return { id: 'builtin', version: 1, source: 'builtin', file: null };
  try {
    const resolved = resolveEffectiveConfig({ root, pluginRoot, env }).policyPack;
    return {
      id: resolved.id,
      version: resolved.version,
      source: resolved.source,
      file: resolved.file ?? null,
    };
  } catch (error) {
    return { id: 'builtin', version: 1, source: 'error', file: null, error: error?.message ?? String(error) };
  }
}

export async function collectProvenance({
  root = null,
  pluginRoot = PLUGIN_ROOT,
  env = process.env,
  publicKey = null,
  requireSignature = false,
} = {}) {
  const pkg = await packageInfo(pluginRoot);
  let packs;
  try {
    packs = await collectPackProvenance({ root, env, publicKey, requireSignature });
  } catch (error) {
    packs = {
      schema: 'wings-pack-provenance/v1',
      root,
      items: [],
      count: 0,
      failed: 1,
      ok: false,
      error: error?.message ?? String(error),
      lock: { present: false },
    };
  }
  const config = root ? readWingsConfig(root) : { file: null, config: null, error: null };
  const extensions = root ? await extensionProvenance({ root, env }) : [];
  const failedExtensions = extensions.filter((item) => item.status === 'failed' || item.status === 'orphan').length;
  const policyPack = policyPackProvenance({ root, pluginRoot, env });
  const lockError = Boolean(packs.lock?.error);
  return {
    schema: PROVENANCE_SCHEMA,
    at: new Date().toISOString(),
    root: root ?? null,
    package: { ...pkg, kernelVersion: KERNEL_VERSION, node: process.versions.node },
    kernelVersion: KERNEL_VERSION,
    config: {
      file: config.file,
      present: Boolean(config.config),
      error: config.error,
      schemaVersion: config.config?.schemaVersion ?? null,
      revision: config.config?.revision ?? null,
    },
    policyPack,
    packs,
    extensions,
    counts: {
      packs: packs.count ?? 0,
      failedPacks: packs.failed ?? 0,
      extensions: extensions.length,
      failedExtensions,
    },
    ok: Boolean(packs.ok) && failedExtensions === 0 && !lockError,
  };
}

export default collectProvenance;
