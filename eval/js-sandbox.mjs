import vm from 'node:vm';

const PRELUDE = 'globalThis.console = Object.freeze({ log() {}, warn() {}, error() {}, info() {}, debug() {} });';
const TIMEOUT_MS = 1000;

/** Dynamic import has no safe callback in a plain vm context and can abort the host process. */
const rejectImports = (source) => {
  if (/\bimport\b/.test(source)) throw new Error('import is not allowed in sandboxed code tests');
};

/** Run model-generated JavaScript and its assertions in a context with no host objects or code generation. */
export function runCodeTests(code, tests, { timeout = TIMEOUT_MS } = {}) {
  const source = String(code);
  rejectImports(source);
  const context = vm.createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false },
    microtaskMode: 'afterEvaluate',
  });
  const options = { timeout };
  vm.runInContext(PRELUDE, context, options);
  vm.runInContext(source, context, options);
  return (tests ?? []).every((test) => {
    const probe = String(test);
    rejectImports(probe);
    return vm.runInContext(probe, context, options) === true;
  });
}
