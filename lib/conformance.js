/**
 * Conformance test kit for the public adapter and backend contracts.
 *
 * External implementations can call these helpers from their own test suite.
 * They never perform network calls unless checkBackend({ runCall: true }) is
 * explicitly requested with a fixture backend.
 */
import { PROTOCOL_ADAPTER_API_VERSION } from './adapters.js';
import { BACKEND_API_VERSION } from './backends.js';
import { parseSseText } from './stream.js';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const check = (name, pass, detail = '') => ({ name, pass: Boolean(pass), detail });
const stable = (value) => JSON.stringify(value, (key, item) => {
  if (!isObject(item)) return item;
  return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)));
});

function streamRaw(fixture) {
  if (typeof fixture === 'string') return fixture;
  if (typeof fixture?.raw === 'string') return fixture.raw;
  const events = Array.isArray(fixture?.events) ? fixture.events : Array.isArray(fixture) ? fixture : [];
  const body = events.map((event) => (typeof event === 'string' ? event : `data: ${JSON.stringify(event)}`)).join('\n\n');
  const suffix = fixture?.done === false ? '' : '\n\ndata: [DONE]\n\n';
  return `${body}${body ? suffix : 'data: [DONE]\n\n'}`;
}

function streamChecks(adapter, fixture, name = 'sample') {
  const checks = [];
  checks.push(check(`parseStreamEvent:${name}`, typeof adapter?.parseStreamEvent === 'function', 'parseStreamEvent(payload) is required for streaming fixtures'));
  if (typeof adapter?.parseStreamEvent !== 'function') return checks;
  try {
    const result = parseSseText(streamRaw(fixture), adapter);
    if (fixture?.expectText !== undefined) {
      checks.push(check(`streamText:${name}`, result.text === fixture.expectText, `expected ${JSON.stringify(fixture.expectText)}, got ${JSON.stringify(result.text)}`));
    }
    if (fixture?.expectUsage !== undefined) {
      checks.push(check(`streamUsage:${name}`, stable(result.usage) === stable(fixture.expectUsage), `expected ${JSON.stringify(fixture.expectUsage)}, got ${JSON.stringify(result.usage)}`));
    }
    if (fixture?.expectRefused !== undefined) {
      checks.push(check(`streamRefused:${name}`, result.refused === fixture.expectRefused, `expected refused=${fixture.expectRefused}, got ${result.refused}`));
    }
    if (fixture?.expectToolCalls !== undefined) {
      checks.push(check(`streamToolCalls:${name}`, result.toolCalls === fixture.expectToolCalls, `expected toolCalls=${fixture.expectToolCalls}, got ${result.toolCalls}`));
    }
  } catch (error) {
    checks.push(check(`stream:${name}`, false, String(error?.message ?? error)));
  }
  return checks;
}

/** Check descriptor streaming/usage/refusal fixtures with the shared SSE parser. */
export function checkProtocolStream(adapter, fixtures = []) {
  const checks = [];
  checks.push(check(
    'api-version',
    adapter?.apiVersion === PROTOCOL_ADAPTER_API_VERSION,
    `adapter must set apiVersion: ${PROTOCOL_ADAPTER_API_VERSION} (got ${adapter?.apiVersion ?? 'none'})`,
  ));
  checks.push(check('object', isObject(adapter), 'adapter must be an object'));
  checks.push(check('protocol', typeof adapter?.protocol === 'string' && adapter.protocol.length > 0, 'protocol name is required'));
  checks.push(check('usageOf', typeof adapter?.usageOf === 'function', 'usageOf(payload) is required'));
  checks.push(check('isRefusal', typeof adapter?.isRefusal === 'function', 'isRefusal(payload) is required'));
  checks.push(check('parseStreamEvent', typeof adapter?.parseStreamEvent === 'function', 'parseStreamEvent(payload) is required'));
  checks.push(check('isRefusalHeaders', adapter?.isRefusalHeaders === undefined || typeof adapter.isRefusalHeaders === 'function', 'isRefusalHeaders(headers) must be a function when provided'));
  for (const fixture of fixtures) {
    checks.push(...streamChecks(adapter, fixture ?? {}, fixture?.name || 'sample'));
  }
  return { ok: checks.every((item) => item.pass), apiVersion: PROTOCOL_ADAPTER_API_VERSION, protocol: adapter?.protocol ?? null, checks };
}

/** Check a protocol adapter against transform/goal-extraction samples. */
export function checkProtocolAdapter(adapter, samples = []) {
  const checks = [];
  checks.push(check(
    'api-version',
    adapter?.apiVersion === PROTOCOL_ADAPTER_API_VERSION,
    `adapter must set apiVersion: ${PROTOCOL_ADAPTER_API_VERSION} (got ${adapter?.apiVersion ?? 'none'})`,
  ));
  checks.push(check('object', isObject(adapter), 'adapter must be an object'));
  checks.push(check('protocol', typeof adapter?.protocol === 'string' && adapter.protocol.length > 0, 'protocol name is required'));
  checks.push(check('transform', typeof adapter?.transform === 'function', 'transform(body, options) is required'));
  checks.push(check('extractAnswer', typeof adapter?.extractAnswer === 'function', 'extractAnswer(payload) is required'));
  checks.push(check('usageOf', typeof adapter?.usageOf === 'function', 'usageOf(payload) is required'));
  checks.push(check('isRefusal', typeof adapter?.isRefusal === 'function', 'isRefusal(payload) is required'));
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
        if (sample?.stream) checks.push(...streamChecks(adapter, sample.stream, name));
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
  checks.push(check(
    'api-version',
    backend?.apiVersion === BACKEND_API_VERSION,
    `backend must set apiVersion: ${BACKEND_API_VERSION} (got ${backend?.apiVersion ?? 'none'})`,
  ));
  checks.push(check('object', isObject(backend), 'backend must be an object'));
  checks.push(check('call', typeof backend?.call === 'function', 'call({ system, prompt, maxTokens, temperature, signal }) is required'));
  checks.push(check('describe', typeof backend?.describe === 'function', 'describe() is required'));
  checks.push(check('capabilities', isObject(backend?.capabilities), 'capabilities { streaming, cancellation, usage } is required'));
  for (const key of ['streaming', 'cancellation', 'usage']) {
    checks.push(check(`capabilities.${key}`, typeof backend?.capabilities?.[key] === 'boolean', `capabilities.${key} must be a boolean`));
  }
  if (backend?.capabilities?.streaming === true) {
    checks.push(check('stream', typeof backend?.stream === 'function', 'stream({ system, prompt, maxTokens, temperature, signal }) is required when capabilities.streaming is true'));
  } else {
    checks.push(check('stream', backend?.stream === undefined || typeof backend.stream === 'function', 'stream must be a function when provided'));
  }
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
