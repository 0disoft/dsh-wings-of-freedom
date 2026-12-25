/**
 * Compatibility facade for the Wings request runtime.
 *
 * The implementation moved to lib/runtime.js so config snapshots, gate, arm,
 * presets, audit, and the fetch wrapper share one owner. Existing imports from
 * lib/transport.js keep the same exports.
 */
export { attach, createRuntime, presets, usage, transform } from './runtime.js'
