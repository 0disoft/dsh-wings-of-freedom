/** Canonical digest of the fields that make a policy pack version distinct. */
import { canonicalJson, sha256 } from './canonical.js';

export function policyPackDigest(pack) {
  return sha256(canonicalJson({
    schema: pack.schema,
    id: pack.id,
    version: pack.version,
    rules: pack.rules,
    categories: pack.categories,
    scope: pack.scope,
    policy: pack.policy,
    ...(pack.limits ? { limits: pack.limits } : {}),
  }));
}
