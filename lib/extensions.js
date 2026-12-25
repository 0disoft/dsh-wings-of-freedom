/**
 * Public extension surface for protocol adapters, endpoint rules, backends,
 * answer extraction, and the conformance kit. Internal helpers under lib/*
 * remain outside the versioned contract.
 */
export {
  PROTOCOL_ADAPTER_API_VERSION,
  registerProtocolAdapter,
  getProtocolAdapter,
  transformForProtocol,
  transformForUrl,
  protocolAdapterNames,
} from './adapters.js';
export {
  registerProtocolRule,
  protocolRuleEntries,
  detectProtocol,
  matchProtocolRule,
  matchEndpoint,
  normalizeEndpoints,
} from './endpoint.js';
export {
  BACKEND_API_VERSION,
  registerBackend,
  backendNames,
  createBackend,
  createJudgeBackend,
  redactConfig,
  withTimeout,
} from './backends.js';
export { answerTextOf } from './answer.js';
export { EXTENSION_API_VERSION, createExtensionHost, defaultExtensions, withExtensions } from './extension-host.js';
export { checkProtocolAdapter, checkProtocolStream, checkBackend } from './conformance.js';
export {
  createInstanceRegistry,
  createInstance,
  registerInstance,
  runtimeRegistry,
} from './instances.js';
export { createScopeStore, SCOPE_LEVELS, auditScopeId } from './scopes.js';
export { ARM_SECTION_NAME, armSectionName, armSectionStatus } from './arm.js';
export {
  POLICY_PACK_SCHEMA,
  POLICY_PACK_VERSION,
  BUILTIN_POLICY_PACK,
  normalizePolicyPack,
  compilePolicyPack,
  resolvePolicyPack,
  loadPolicyPackFile,
  registerPolicyPack,
  getPolicyPack,
  listPolicyPacks,
} from './policy-pack.js';
