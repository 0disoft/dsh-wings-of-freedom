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
export { EXTENSION_API_VERSION, createExtensionHost, configureExtensionHost, defaultExtensions, withExtensions } from './extension-host.js';
export {
  EXTENSION_MANIFEST_SCHEMA,
  EXTENSION_MANIFEST_VERSION,
  EXTENSION_MANIFEST_FILE,
  EXTENSION_CAPABILITIES,
  ExtensionError,
  extensionSatisfiesRange,
  extensionConfigHash,
  validateExtensionManifest,
  validateExtensionConfig,
  resolveExtensionConfig,
  loadExtensionManifest,
  extensionEntryPath,
} from './extension-manifest.js';
export {
  EXTENSION_INSTALL_SCHEMA,
  extensionsRoot,
  extensionInstallDir,
  readConfiguredExtensions,
  writeConfiguredExtensions,
  readStoredExtension,
  writeStoredExtension,
  deleteStoredExtension,
  runConformance,
  installExtension,
  removeExtension,
  verifyExtension,
  inspectExtensionStore,
  listExtensions,
  syncInstalledExtensions,
} from './extension-lifecycle.js';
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
export {
  POLICY_LOCK_FILE,
  POLICY_LOCK_SCHEMA,
  createPolicyLock,
  readPolicyLock,
  verifyPolicyLock,
  writePolicyLock,
} from './policy-lock.js';
export { normalizePolicyContext, parseScopeSelector, planPolicy } from './policy-plan.js';
export { applyPolicyChange, PolicyApplyError } from './policy-apply.js';
export {
  JOB_SCHEMA,
  JOB_SCHEMA_VERSION,
  jobsRoot,
  newJobId,
  normalizeJobScope,
  createJobManager,
  JobError,
  pruneJobs,
} from './jobs.js';
export { createSseParser, createStreamCollector, parseSseText, observeResponse } from './stream.js';
export {
  STREAM_RETRY_MODES,
  STREAM_DEFAULTS,
  normalizeStreamConfig,
  streamRetryEnabled,
  createStreamInspector,
  observeResponseStream,
  draftResponse,
  streamObservationOf,
  createNodeStreamObserver,
} from './pipeline.js';
export {
  LIMIT_FIELDS,
  LIMIT_DEFAULTS,
  DENY_MODES,
  normalizeLimits,
  hasConfiguredLimits,
  createLimitManager,
  runWithLimitContext,
  noteUpstreamCall,
} from './limits.js';
export {
  EVENT_SCHEMA,
  METRICS_SCHEMA,
  EVENT_BUS_VERSION,
  EVENT_TYPES,
  SLOW_CONSUMER_POLICIES,
  EventBus,
  createEventBus,
  publishEvent,
  formatEventSse,
  formatSseEvent,
  renderPrometheusMetrics,
} from './events.js';
export {
  PACK_SCHEMA,
  PACK_VERSION,
  PACK_MANIFEST_FILE,
  PACK_SIGNATURE_FILE,
  PACK_SIGNATURE_SCHEMA,
  PACK_LOCK_FILE,
  PACK_LOCK_SCHEMA,
  PACK_CONFIG_SCHEMA,
  PackError,
  packsRoot,
  packDir,
  packLockPath,
  canonicalJson,
  normalizePackManifest,
  normalizePackEngines,
  packHash,
  verifyPackFiles,
  generatePackKeyPair,
  signPack,
  verifyPackSignature,
  verifyPackSource,
  installPack,
  verifyPack,
  listPacks,
  removePack,
  pinPacks,
  readPackLock,
  writePackLock,
  collectPackProvenance,
} from './packs.js';
export { PROVENANCE_SCHEMA, collectProvenance } from './provenance.js';
