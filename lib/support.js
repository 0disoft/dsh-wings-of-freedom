/** Release support matrix used by upgrade preflight and documentation. */
export const MIN_NODE_MAJOR = 20;
export const TESTED_NODE_MAJORS = Object.freeze([20, 22, 24, 26]);
export const SUPPORTED_DSH_VERSIONS = Object.freeze(['0.4.0-alpha.1']);
export const SUPPORT_POLICY = `Node ${MIN_NODE_MAJOR}+; DSH target ${SUPPORTED_DSH_VERSIONS.join(', ')}. Other DSH versions are checked but not guaranteed.`;
