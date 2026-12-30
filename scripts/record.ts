// Runs the real model on the sample data and prints the handover.
// Usage: npx tsx scripts/record.ts 2026-05-30 [raw-output.json]
// The optional second argument saves the raw model response, e.g. to refresh a fixture.
import { writeFileSync } from 'node:fs'
import pino from 'pino'
import { generateHandover } from '../src/handover.js'
import type { LlmClient, LlmRequest } from '../src/llm/client.js'
import { GeminiClient } from '../src/llm/gemini.js'
import { sampleRequest } from '../test/helpers.js'

process.loadEnvFile('.env')
const [morning, rawOut] = process.argv.slice(2)
if (!morning) throw new Error('usage: record.ts YYYY-MM-DD [raw-output.json]')

const gemini = new GeminiClient(process.env.GEMINI_API_KEY!, process.env.MODEL ?? 'gemini-3.5-flash-lite')
const llm: LlmClient = {
  model: gemini.model,
  async complete(req: LlmRequest) {
    const text = await gemini.complete(req)
    if (rawOut) writeFileSync(rawOut, text)
    return text
  },
}

const h = await generateHandover(sampleRequest(morning), llm, pino({ level: 'warn' }))
for (const i of h.items) {
  console.log(i.priority.padEnd(7), i.state.padEnd(15), (i.flag ?? '').padEnd(22), i.refs.join(','), '|', i.text)
}
console.log(JSON.stringify(h.warnings, null, 1))
