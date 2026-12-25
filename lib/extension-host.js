/** Runtime-owned extension host: protocol adapters, rules, backends, policy packs, and corpora. */
import { createEmptyExtensionState, defaultExtensions, currentExtensions, withExtensions } from './extension-context.js';
import { installBuiltinAdapters, registerProtocolAdapter, protocolAdapterNames } from './adapters.js';
import { createRuleState, registerProtocolRule, protocolRuleEntries } from './protocol-rules.js';
import { registerBackend, backendNames } from './backends.js';
import { createPolicyPackState, registerPolicyPack, getPolicyPack, listPolicyPacks } from './policy-pack.js';
import { createCorpusState, registerCorpus, getCorpus, listCorpora, loadCorpus } from './corpus.js';

export const EXTENSION_API_VERSION = 1;

function attachMethods(state) {
  const run = (fn) => withExtensions(state, fn);
  const methods = {
    registerProtocolAdapter: (protocol, adapter) => run(() => registerProtocolAdapter(protocol, adapter)),
    registerProtocolRule: (suffix, protocol) => run(() => registerProtocolRule(suffix, protocol)),
    registerBackend: (id, factory) => run(() => registerBackend(id, factory)),
    registerPolicyPack: (id, pack) => run(() => registerPolicyPack(id, pack)),
    registerCorpus: (id, spec) => run(() => registerCorpus(id, spec)),
    protocolAdapterNames: () => run(() => protocolAdapterNames()),
    protocolRuleEntries: () => run(() => protocolRuleEntries()),
    backendNames: () => run(() => backendNames()),
    getPolicyPack: (id) => run(() => getPolicyPack(id)),
    listPolicyPacks: () => run(() => listPolicyPacks()),
    getCorpus: (id) => run(() => getCorpus(id)),
    listCorpora: () => run(() => listCorpora()),
    loadCorpus: (id, options) => run(() => loadCorpus(id, options)),
    use: (fn) => run(() => fn(methods)),
  };
  for (const [name, method] of Object.entries(methods)) {
    if (name === 'use') continue;
    Object.defineProperty(state, name, { value: method, enumerable: false, configurable: true });
  }
  Object.defineProperty(state, 'use', { value: methods.use, enumerable: false, configurable: true });
  return state;
}

export function createExtensionHost() {
  const state = createEmptyExtensionState();
  installBuiltinAdapters(state.adapters);
  state.rules = createRuleState();
  state.policyPacks = createPolicyPackState();
  state.corpora = createCorpusState();
  return attachMethods(state);
}

attachMethods(defaultExtensions);

export { defaultExtensions, currentExtensions, withExtensions };
