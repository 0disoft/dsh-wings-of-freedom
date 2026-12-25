/**
 * Per-runtime extension state. AsyncLocalStorage keeps module-level helpers
 * such as transformForProtocol() and createBackend() scoped to the runtime
 * currently serving a request without threading a registry through every call.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const storage = new AsyncLocalStorage();

export const defaultExtensions = {
  adapters: new Map(),
  rules: null,
  backends: new Map(),
  policyPacks: null,
  corpora: null,
};

export function createEmptyExtensionState() {
  return {
    adapters: new Map(),
    rules: null,
    backends: new Map(),
    policyPacks: null,
    corpora: null,
  };
}

export function currentExtensions() {
  return storage.getStore()?.extensions ?? defaultExtensions;
}

export function withExtensions(extensions, fn) {
  return storage.run({ extensions: extensions ?? defaultExtensions }, fn);
}
