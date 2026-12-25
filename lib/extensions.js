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
export { checkProtocolAdapter, checkProtocolStream, checkBackend } from './conformance.js';
