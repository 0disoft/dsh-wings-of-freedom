/**
 * Conformance test kit for the public adapter and backend contracts.
 *
 * External implementations can call these helpers from their own test suite.
 * They never perform network calls unless checkBackend({ runCall: true }) is
 * explicitly requested with a fixture backend.
 */
import { PROTOCOL_ADAPTER_API_VERSION } from './adapters.js';
import { BACKEND_API_VERSION } from './backends.js';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const check = (name, pass, detail = '') => ({ name, pass: Boolean(pass), detail });

/** Check a protocol adapter against transform/goal-extraction samples. */
export function checkProtocolAdapter(adapter, samples = []) {
  const checks = [];
  checks.push(check('api-version', PROTOCOL_ADAPTER_API_VERSION === 1, `adapter api v${PROTOCOL_ADAPTER_API_VERSION}`));
  checks.push(check('object', isObject(adapter), 'adapter must be an object'));
  checks.push(check('protocol', typeof adapter?.protocol === 'string' && adapter.protocol.length > 0, 'protocol name is required'));
  checks.push(check('transform', typeof adapter?.transform === 'function', 'transform(body, options) is required'));
  checks.push(check('extractAnswer', typeof adapter?.extractAnswer === 'function', 'extractAnswer(payload) is required'));
  if (typeof adapter?.transform === 'function') {
    for (const sample of samples) {
      const name = sample?.name || 'sample';
      try {
        const body = sample?.body ?? { messages: [{ role: 'user', content: 'hello' }] };
        const out = adapter.transform(structuredClone(body), sample?.options ?? {});
        checks.push(check(`transform:${name}`, isObject(out) && isObject(out.body), 'transform must return { body, ... }'));
        if (sample?.expectGoal !== undefined) {
          checks.push(check(`extractGoal:${name}`, typeof adapter.extractGoal === 'function', 'extractGoal is required when expectGoal is provided'));
          if (typeof adapter.extractGoal === 'function') {
            const goal = adapter.extractGoal(structuredClone(body));
            checks.push(check(`goal:${name}`, goal === sample.expectGoal, `expected ${JSON.stringify(sample.expectGoal)}, got ${JSON.stringify(goal)}`));
          }
        }
      } catch (error) {
        checks.push(check(`transform:${name}`, false, String(error?.message ?? error)));
      }
    }
    if (typeof adapter.extractAnswer === 'function') {
      try {
        const answer = adapter.extractAnswer({ choices: [{ message: { content: 'ok' } }] });
        checks.push(check('extractAnswer:sample', answer === 'ok', `expected "ok", got ${JSON.stringify(answer)}`));
      } catch (error) {
        checks.push(check('extractAnswer:sample', false, String(error?.message ?? error)));
      }
    }
  }
  return { ok: checks.every((item) => item.pass), apiVersion: PROTOCOL_ADAPTER_API_VERSION, protocol: adapter?.protocol ?? null, checks };
}

/** Check a backend against the `call()`/`describe()` contract. */
export async function checkBackend(backend, { runCall = false, sample = {} } = {}) {
  const checks = [];
  checks.push(check('api-version', BACKEND_API_VERSION === 1, `backend api v${BACKEND_API_VERSION}`));
  checks.push(check('object', isObject(backend), 'backend must be an object'));
  checks.push(check('call', typeof backend?.call === 'function', 'call({ system, prompt, maxTokens, temperature, signal }) is required'));
  checks.push(check('describe', typeof backend?.describe === 'function', 'describe() is required'));
  if (typeof backend?.describe === 'function') {
    try {
      const label = backend.describe();
      checks.push(check('describe-string', typeof label === 'string' && label.length > 0, 'describe() must return a string'));
    } catch (error) {
      checks.push(check('describe-string', false, String(error?.message ?? error)));
    }
  }
  if (runCall) {
    if (typeof backend?.call !== 'function') {
      checks.push(check('call-result', false, 'call() is unavailable'));
    } else {
      try {
        const out = await backend.call({
          system: sample.system ?? 'You are a test fixture.',
          prompt: sample.prompt ?? 'Reply with OK.',
          maxTokens: sample.maxTokens ?? 16,
          temperature: sample.temperature ?? 0,
          signal: sample.signal,
        });
        checks.push(check('call-result', isObject(out) && typeof out.text === 'string', 'call() must resolve to { text: string }'));
      } catch (error) {
        checks.push(check('call-result', false, String(error?.message ?? error)));
      }
    }
  }
  return { ok: checks.every((item) => item.pass), apiVersion: BACKEND_API_VERSION, checks };
}
