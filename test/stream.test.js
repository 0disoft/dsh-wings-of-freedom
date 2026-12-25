import test from 'node:test';
import assert from 'node:assert/strict';

import { getProtocolAdapter } from '../lib/adapters.js';
import { observeResponse, parseSseText } from '../lib/stream.js';
import { attach } from '../lib/transport.js';

const encoder = new TextEncoder();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('observeResponse parses split SSE chunks incrementally and preserves the original stream', async () => {
  const raw = 'data: {"choices":[{"delta":{"content":"a"}}]}\n\n'
    + 'data: {"choices":[{"delta":{"content":"b"}}],"usage":{"prompt_tokens":2}}\n\ndata: [DONE]\n\n';
  const chunks = [raw.slice(0, 17), raw.slice(17, 51), raw.slice(51)];
  const response = new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
  const seen = [];
  const observer = observeResponse(response, getProtocolAdapter('openai'), {
    onEvent: (event, partial) => seen.push({ text: event.text, prompt: partial.usage?.prompt_tokens ?? null }),
  });
  assert.equal(await response.text(), raw);
  const result = await observer.done;
  assert.equal(result.text, 'ab');
  assert.deepEqual(result.usage, { prompt_tokens: 2 });
  assert.equal(result.events, 2);
  assert.equal(result.truncated, false);
  assert.equal(result.bytes, raw.length);
  assert.deepEqual(seen, [{ text: 'a', prompt: null }, { text: 'b', prompt: 2 }]);
});

test('stream collector enforces byte and text limits and survives stream errors', async () => {
  const first = 'data: {"choices":[{"delta":{"content":"a"}}]}\n\n';
  const capped = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(first));
      controller.enqueue(encoder.encode('x'.repeat(100)));
      controller.close();
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
  const cappedResult = await observeResponse(capped, getProtocolAdapter('openai'), { maxBytes: 64 }).done;
  assert.equal(cappedResult.truncated, true);
  assert.equal(cappedResult.text, 'a');
  assert.equal(cappedResult.events, 1);

  const long = `data: ${JSON.stringify({ choices: [{ delta: { content: 'abcdefghij' } }] })}\n\n`;
  const limited = parseSseText(long, getProtocolAdapter('openai'), { maxTextChars: 4 });
  assert.equal(limited.text, 'abcd');
  assert.equal(limited.textTruncated, true);

  let pulls = 0;
  const failing = new Response(new ReadableStream({
    pull(controller) {
      if (pulls === 0) {
        pulls += 1;
        controller.enqueue(encoder.encode(first));
        return;
      }
      controller.error(new Error('upstream stream failed'));
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
  const failedResult = await observeResponse(failing, getProtocolAdapter('openai')).done;
  assert.equal(failedResult.text, 'a');
  assert.equal(failedResult.events, 1);
  assert.match(failedResult.error, /upstream stream failed/);
});

test('observeResponse can be cancelled without hanging', async () => {
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'));
      controller.close();
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
  const observer = observeResponse(response, getProtocolAdapter('openai'));
  observer.cancel();
  const result = await observer.done;
  assert.equal(result.events, 0);
  assert.equal(result.error, undefined);
});

test('custom protocol stream hooks drive parseSseText', () => {
  const adapter = {
    protocol: 'fixture-stream',
    parseStreamEvent(payload) {
      return { text: payload?.delta ?? '', usage: payload?.usage ?? null, refused: payload?.stop === 'refused' };
    },
  };
  const raw = 'data: {"delta":"hi"}\n\ndata: {"delta":"!","usage":{"in":1},"stop":"refused"}\n\n';
  const result = parseSseText(raw, adapter);
  assert.equal(result.text, 'hi!');
  assert.deepEqual(result.usage, { in: 1 });
  assert.equal(result.refused, true);
});

test('observeResponse recognizes SSE bodies without a content-type header', async () => {
  const response = new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n');
  const result = await observeResponse(response, getProtocolAdapter('openai')).done;
  assert.equal(result.text, 'hi');
  assert.equal(result.events, 1);
});

test('runtime status rows update from streaming events before the stream closes', async () => {
  let controller;
  const stream = new ReadableStream({ start(init) { controller = init; } });
  const host = { fetch: async () => new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }) };
  const h = attach(host);
  try {
    const response = await host.fetch('https://api.example.test/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hello' }] }),
    });
    controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"a"}}],"usage":{"prompt_tokens":2,"completion_tokens":1}}\n\n'));
    const usageDeadline = Date.now() + 2000;
    while (!h.status().events[0]?.usage && Date.now() < usageDeadline) await wait(10);
    assert.deepEqual(h.status().events[0].usage, { input: 2, cached: 0, output: 1, cost: null });

    controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"refusal":"no"}}]}\n\n'));
    const refusedDeadline = Date.now() + 2000;
    while (!h.status().events[0]?.refused && Date.now() < refusedDeadline) await wait(10);
    assert.equal(h.status().events[0].refused, true);

    controller.enqueue(encoder.encode('data: [DONE]\n\n'));
    controller.close();
    const original = await response.text();
    assert.match(original, /refusal/);
  } finally {
    try { controller?.close?.(); } catch { /* already closed */ }
    h.dispose();
  }
});
