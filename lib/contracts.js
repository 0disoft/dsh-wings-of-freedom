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

export const API_VERSION = 'v1';
export const ROUTE_PREFIX = '/plugins/wings-of-freedom/api';
export const API_PREFIX = `${ROUTE_PREFIX}/${API_VERSION}`;

export const CONTRACT_VERSIONS = Object.freeze({
  api: API_VERSION,
  extensionHost: EXTENSION_API_VERSION,
  protocolAdapter: PROTOCOL_ADAPTER_API_VERSION,
  backend: BACKEND_API_VERSION,
  runSchema: RUN_SCHEMA_VERSION,
  profileSchema: PROFILE_SCHEMA_VERSION,
  index: INDEX_VERSION,
  backup: BACKUP_VERSION,
  jobSchema: JOB_SCHEMA_VERSION,
  extensionManifest: EXTENSION_MANIFEST_VERSION,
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
    package: PACKAGE_NAME,
    packageVersion,
    versions: CONTRACT_VERSIONS,
    prefixes: { legacy: ROUTE_PREFIX, versioned: API_PREFIX },
  };
}
