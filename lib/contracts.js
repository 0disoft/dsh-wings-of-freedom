import { readFileSync } from 'node:fs';
import { PROTOCOL_ADAPTER_API_VERSION } from './adapters.js';
import { BACKEND_API_VERSION } from './backends.js';
import { INDEX_VERSION } from './index-file.js';
import { RUN_SCHEMA_VERSION } from './store.js';
import { PROFILE_SCHEMA_VERSION } from './profile.js';
import { BACKUP_VERSION } from './backup.js';
import { PACKAGE_NAME } from './install-profile.js';
import { EXTENSION_API_VERSION } from './extension-host.js';
import { JOB_SCHEMA_VERSION } from './jobs.js';
import { EXTENSION_MANIFEST_VERSION } from './extension-manifest.js';
import { REQUEST_ENGINE_VERSION } from './request-engine.js';
import { STORE_V2_SCHEMA } from './store-v2.js';
import { PACK_SCHEMA } from './packs.js';
import { EXTENSION_INSTALL_SCHEMA } from './extension-lifecycle.js';
import { EVENT_SCHEMA, METRICS_SCHEMA, EVENT_BUS_VERSION } from './events.js';
import { STATE_SCHEMA } from './state/core.js';
import { SQLITE_BACKEND_SCHEMA } from './state/sqlite.js';
import { STATE_EXPORT_SCHEMA } from './state/transfer.js';
import { INSTANCE_SCHEMA } from './state/instances.js';
import { LIMITS_SCHEMA } from './limits.js';
import { AUDIT_SCHEMA, AUDIT_LEDGER_SCHEMA } from './audit-ledger.js';
import { SNAPSHOT_SCHEMA, SNAPSHOT_STORE_SCHEMA } from './snapshots.js';
import { EVAL_V2_SCHEMA, EVAL_REGISTRY_SCHEMA, EVAL_V2_BUNDLE_VERSION } from './eval-v2.js';
import { WORKER_SCHEMA, WORKER_TOKEN_SCHEMA } from './state/workers.js';
import { FORECAST_SCHEMA, SLO_SCHEMA } from './forecast.js';
import { OBSERVABILITY_SCHEMA } from './observability.js';
import { SETTINGS_STATE_SCHEMA, SETTINGS_JOURNAL_SCHEMA, SETTINGS_SNAPSHOT_SCHEMA, SETTINGS_RUNTIME_SCHEMA } from './settings-apply.js';
import { PROVENANCE_SCHEMA } from './settings-policy.js';
import { INSIGHTS_SCHEMA } from './insights.js';

export const API_VERSION = 'v2';
export const API_ENVELOPE_VERSION = 2;
export const ROUTE_BASE = '/plugins/wings-of-freedom/api';
export const API_PREFIX = `${ROUTE_BASE}/${API_VERSION}`;
/** Public panel API prefix. Only the versioned prefix is registered. */
export const ROUTE_PREFIX = API_PREFIX;

export const CONTRACT_VERSIONS = Object.freeze({
  api: API_VERSION,
  envelope: API_ENVELOPE_VERSION,
  extensionHost: EXTENSION_API_VERSION,
  protocolAdapter: PROTOCOL_ADAPTER_API_VERSION,
  backend: BACKEND_API_VERSION,
  requestEngine: REQUEST_ENGINE_VERSION,
  runSchema: RUN_SCHEMA_VERSION,
  profileSchema: PROFILE_SCHEMA_VERSION,
  index: INDEX_VERSION,
  backup: BACKUP_VERSION,
  jobSchema: JOB_SCHEMA_VERSION,
  extensionManifest: EXTENSION_MANIFEST_VERSION,
  storeSchema: STORE_V2_SCHEMA,
  packSchema: PACK_SCHEMA,
  extensionInstallSchema: EXTENSION_INSTALL_SCHEMA,
  stateSchema: STATE_SCHEMA,
  stateBackendSchema: SQLITE_BACKEND_SCHEMA,
  stateExportSchema: STATE_EXPORT_SCHEMA,
  eventSchema: EVENT_SCHEMA,
  metricsSchema: METRICS_SCHEMA,
  eventBus: EVENT_BUS_VERSION,
  instanceSchema: INSTANCE_SCHEMA,
  limitsSchema: LIMITS_SCHEMA,
  auditSchema: AUDIT_SCHEMA,
  auditLedgerSchema: AUDIT_LEDGER_SCHEMA,
  snapshotSchema: SNAPSHOT_SCHEMA,
  snapshotStoreSchema: SNAPSHOT_STORE_SCHEMA,
  evalV2: EVAL_V2_SCHEMA,
  evalV2Registry: EVAL_REGISTRY_SCHEMA,
  evalV2Bundle: EVAL_V2_BUNDLE_VERSION,
  workerSchema: WORKER_SCHEMA,
  workerTokenSchema: WORKER_TOKEN_SCHEMA,
  forecastSchema: FORECAST_SCHEMA,
  sloSchema: SLO_SCHEMA,
  observabilitySchema: OBSERVABILITY_SCHEMA,
  settingsState: SETTINGS_STATE_SCHEMA,
  settingsJournal: SETTINGS_JOURNAL_SCHEMA,
  settingsSnapshot: SETTINGS_SNAPSHOT_SCHEMA,
  settingsRuntime: SETTINGS_RUNTIME_SCHEMA,
  settingsProvenance: PROVENANCE_SCHEMA,
  insightsSchema: INSIGHTS_SCHEMA,
});

let packageVersion = null;
try {
  packageVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
} catch {
  packageVersion = null;
}

/** Version and schema identifiers advertised by the API and doctor. */
export function contractManifest() {
  return {
    apiVersion: API_VERSION,
    envelopeVersion: API_ENVELOPE_VERSION,
    package: PACKAGE_NAME,
    packageVersion,
    versions: CONTRACT_VERSIONS,
    prefixes: { versioned: API_PREFIX },
  };
}
