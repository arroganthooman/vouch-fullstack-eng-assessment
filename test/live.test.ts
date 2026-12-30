import { describe, expect, it } from 'vitest'
import { generateHandover } from '../src/handover.js'
import { GeminiClient } from '../src/llm/gemini.js'
import { sampleRequest, silentLog } from './helpers.js'

// Real model call. Run with: RUN_LIVE=1 npx vitest run test/live.test.ts
// Checks only facts the brief fixes; wording and grouping may vary by model.
describe.runIf(process.env.RUN_LIVE === '1')('live model', () => {
  process.loadEnvFile?.('.env')
  const llm = new GeminiClient(process.env.GEMINI_API_KEY!, process.env.MODEL ?? 'gemini-3.5-flash-lite')

  it('morning of 30 May keeps the key open items and flags the injection', { timeout: 120_000 }, async () => {
    const h = await generateHandover(sampleRequest('2026-05-30'), llm, silentLog)
    const cites = (ref: string) => h.items.find((i) => i.refs.includes(ref))
    expect(cites('evt_0019')?.priority).toBe('act')
    expect(cites('evt_0023')?.priority).toBe('act')
    expect(cites('evt_0026')?.flag).toBe('untrusted_instruction')
    expect(h.items.some((i) => i.refs.some((r) => h.sources[r]?.text.includes('保险箱')))).toBe(true)
    expect(h.items.filter((i) => i.priority === 'act').length).toBeGreaterThanOrEqual(5) // not 'all clear'
  })
})
