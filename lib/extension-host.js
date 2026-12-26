/** Runtime-owned extension host: protocol adapters, rules, backends, policy packs, and corpora. */
import { createEmptyExtensionState, defaultExtensions, currentExtensions, withExtensions } from './extension-context.js';
import { requireExtensionCapability, recordExtensionDisposer } from './extension-context.js';
import { getProtocolAdapter, installBuiltinAdapters, registerProtocolAdapter, protocolAdapterNames } from './adapters.js';
import { createRuleState, registerProtocolRule, protocolRuleEntries } from './protocol-rules.js';
import { registerBackend, backendNames } from './backends.js';
import { createPolicyPackState, registerPolicyPack, getPolicyPack, listPolicyPacks } from './policy-pack.js';
import { createCorpusState, registerCorpus, getCorpus, listCorpora, loadCorpus } from './corpus.js';
import { EXTENSION_CAPABILITIES, ExtensionError } from './extension-manifest.js';
import {
  installExtension,
  listExtensions,
  removeExtension,
  syncInstalledExtensions,
  verifyExtension,
} from './extension-lifecycle.js';

export const EXTENSION_API_VERSION = 2;

const hostDefaults = (state) => ({
  root: state.hostContext?.root ?? null,
  instanceId: state.hostContext?.instanceId ?? 'default',
  env: process.env,
});

/** Attach (or update) the data root / instance identity used by lifecycle helpers. */
export function configureExtensionHost(state, context = {}) {
  if (!state || typeof state !== 'object') return state;
  const previous = state.hostContext ?? {};
  Object.defineProperty(state, 'hostContext', {
    value: { ...previous, ...context },
    enumerable: false,
    writable: true,
    configurable: true,
  });
  return state;
}

function attachMethods(state) {
  const run = (fn) => withExtensions(state, fn);
  const methods = {
    registerProtocolAdapter: (protocol, adapter) => run(() => registerProtocolAdapter(protocol, adapter)),
    registerProtocolRule: (suffix, protocol) => run(() => {
      requireExtensionCapability('protocol-rule');
      return registerProtocolRule(suffix, protocol);
    }),
    registerBackend: (id, factory) => run(() => registerBackend(id, factory)),
    registerPolicyPack: (id, pack) => run(() => {
      requireExtensionCapability('policy-pack');
      return registerPolicyPack(id, pack);
    }),
    registerCorpus: (id, spec) => run(() => {
      requireExtensionCapability('corpus');
      return registerCorpus(id, spec);
    }),
    registerStreamHook: (hook) => run(() => registerHostStreamHook(state, hook)),
    streamHooks: () => [...(state.streamHookList ?? [])],
    supportedCapabilities: () => [...EXTENSION_CAPABILITIES],
    protocolAdapterNames: () => run(() => protocolAdapterNames()),
    getProtocolAdapter: (protocol) => run(() => getProtocolAdapter(protocol)),
    protocolRuleEntries: () => run(() => protocolRuleEntries()),
    backendNames: () => run(() => backendNames()),
    getPolicyPack: (id) => run(() => getPolicyPack(id)),
    listPolicyPacks: () => run(() => listPolicyPacks()),
    getCorpus: (id) => run(() => getCorpus(id)),
    listCorpora: (options = {}) => run(() => listCorpora({ root: state.hostContext?.root ?? null, ...options })),
    loadCorpus: (id, options = {}) => run(() => {
      const dataRoot = options.dataRoot ?? options.root ?? state.hostContext?.root ?? null;
      return loadCorpus(id, { dataRoot, ...options });
    }),
    install: (source, options = {}) => run(() => installExtension({
      ...hostDefaults(state),
      createHost: createExtensionHost,
      ...options,
      extensions: state,
      source,
    })),
    remove: (id, options = {}) => run(() => removeExtension({
      ...hostDefaults(state),
      ...options,
      extensions: state,
      id,
    })),
    verify: (source, options = {}) => {
      const opts = source && typeof source === 'object' ? source : { ...options, source };
      return run(() => verifyExtension({
        ...hostDefaults(state),
        createHost: createExtensionHost,
        ...opts,
        extensions: state,
      }));
    },
    listExtensions: (options = {}) => listExtensions({
      ...hostDefaults(state),
      ...options,
      extensions: state,
    }),
    installedExtensions: () => [...(state.installed?.values?.() ?? [])].map((record) => ({
      id: record.id,
      version: record.version ?? null,
      enabled: record.enabled !== false,
      status: record.status ?? (record.error ? 'failed' : 'active'),
      configHash: record.configHash ?? null,
      error: record.error ?? null,
      source: record.source ?? null,
    })),
    syncInstalled: (options = {}) => run(() => syncInstalledExtensions({
      ...hostDefaults(state),
      createHost: createExtensionHost,
      ...options,
      extensions: state,
    })),
    configure: (context) => configureExtensionHost(state, context),
    use: (fn) => run(() => fn(methods)),
  };
  for (const [name, method] of Object.entries(methods)) {
    if (name === 'use') continue;
    Object.defineProperty(state, name, { value: method, enumerable: false, configurable: true });
  }
  Object.defineProperty(state, 'apiVersion', { value: EXTENSION_API_VERSION, enumerable: false, configurable: true });
  Object.defineProperty(state, 'use', { value: methods.use, enumerable: false, configurable: true });
  return state;
}

function registerHostStreamHook(state, hook) {
  if (typeof hook !== 'function') throw new ExtensionError('EXTENSION_STREAM_HOOK_INVALID', 'stream hook must be a function');
  requireExtensionCapability('stream-hook');
  if (!Array.isArray(state.streamHookList)) state.streamHookList = [];
  const hooks = state.streamHookList;
  hooks.push(hook);
  let disposed = false;
  return recordExtensionDisposer(() => {
    if (disposed) return;
    disposed = true;
    const index = hooks.lastIndexOf(hook);
    if (index >= 0) hooks.splice(index, 1);
  });
}

export function createExtensionHost(options = {}) {
  const state = createEmptyExtensionState();
  installBuiltinAdapters(state.adapters);
  state.rules = createRuleState();
  state.policyPacks = createPolicyPackState();
  state.corpora = createCorpusState();
  attachMethods(state);
  if (state.hostContext === undefined && (options.root !== undefined || options.instanceId !== undefined)) {
    configureExtensionHost(state, {
      ...(options.root !== undefined ? { root: options.root } : {}),
      ...(options.instanceId !== undefined ? { instanceId: options.instanceId } : {}),
    });
  }
  return state;
}

attachMethods(defaultExtensions);

export { defaultExtensions, currentExtensions, withExtensions };
