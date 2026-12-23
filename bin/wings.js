#!/usr/bin/env node
import { attach } from '../lib/transport.js'
import { createGate } from '../lib/gate.js'
import { fileURLToPath } from 'node:url'
const command = process.argv[2] ?? 'doctor'
if (command === 'doctor' || command === 'bench') {
  const mock = { fetch: async (req) => new Response(await req.text()) }
  const h = attach(mock)
  const start = performance.now(),
    requests = command === 'bench' ? 1000 : 1
  let ok = true
  for (let i = 0; i < requests; i++) {
    const body = JSON.stringify({
      messages: [],
      stream: true,
      prompt_cache_key: 'fixture',
    })
    const res = await mock.fetch(
      new Request('https://api.commandcode.ai/provider/v1/chat/completions', {
        method: 'POST',
        body,
      }),
    )
    if ((await res.text()) !== body) ok = false
  }
  const s = h.status()
  ok = ok && s.gate && s.events[0]?.commandCode && !s.conflict
  console.log(
    JSON.stringify({
      ok,
      node: process.version,
      gate: s.gate,
      requests,
      elapsedMs: performance.now() - start,
      network: false,
    }),
  )
  h.dispose()
  if (!ok) process.exitCode = 1
} else if (command === 'gate') {
  const gate = createGate({
    file: fileURLToPath(new URL('../gate.json', import.meta.url)),
  })
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  const { allow, code } = gate.decide(text)
  console.log(JSON.stringify({ allow, code }))
} else {
  console.error('dsh-wings doctor | bench | gate < input.txt')
  process.exitCode = 2
}
