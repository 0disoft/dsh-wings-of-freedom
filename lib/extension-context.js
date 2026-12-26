/**
 * Per-runtime extension state. AsyncLocalStorage keeps module-level helpers
 * such as transformForProtocol() and createBackend() scoped to the runtime
 * currently serving a request without threading a registry through every call.
 * The active installation recording captures dispose functions returned by
 * registry helpers so a failed manifest install or sync can be rolled back.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { ExtensionError } from './extension-manifest.js';

const storage = new AsyncLocalStorage();

export const defaultExtensions = {
  adapters: new Map(),
  rules: null,
  backends: new Map(),
  policyPacks: null,
  corpora: null,
  streamHookList: [],
  installed: new Map(),
};

export function createEmptyExtensionState() {
  return {
    adapters: new Map(),
    rules: null,
    backends: new Map(),
    policyPacks: null,
    corpora: null,
    streamHookList: [],
    installed: new Map(),
  };
}

export function currentExtensions() {
  return storage.getStore()?.extensions ?? defaultExtensions;
}

export function withExtensions(extensions, fn) {
  const current = storage.getStore();
  return storage.run({
    extensions: extensions ?? defaultExtensions,
    recording: current?.recording ?? null,
    activation: current?.activation ?? null,
  }, fn);
}

/** Run fn with a fresh disposer recording for the given runtime extension host. */
export function withExtensionRecording(extensions, recording, fn, activation = null) {
  return storage.run({ extensions: extensions ?? defaultExtensions, recording, activation }, fn);
}

/** Record a registration disposer when an install/activation is in progress. */
export function recordExtensionDisposer(dispose) {
  const recording = storage.getStore()?.recording;
  if (recording && typeof dispose === 'function') recording.push(dispose);
  return dispose;
}

/** Reject capability-gated registrations made during manifest activation. */
export function requireExtensionCapability(capability) {
  const activation = storage.getStore()?.activation;
  if (!activation) return;
  const declared = activation.capabilities;
  if (declared && typeof declared.has === 'function' && declared.has(capability)) return;
  throw new ExtensionError(
    'EXTENSION_CAPABILITY_UNDECLARED',
    `extension ${activation.id ?? 'unknown'} did not declare capability ${capability} in its manifest`,
    { extension: activation.id ?? null, capability },
  );
}
