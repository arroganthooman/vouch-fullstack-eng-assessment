import { describe, expect, it } from 'vitest'
import { generateHandover } from '../src/handover.js'
import { LlmError } from '../src/llm/client.js'
import { StubLlm } from '../src/llm/stub.js'
import type { Handover } from '../src/schema.js'
import { sampleAnalysis, sampleRequest, silentLog } from './helpers.js'

const stub = () => new StubLlm(() => sampleAnalysis)
const run = (morning: string, llm = stub()) => generateHandover(sampleRequest(morning), llm, silentLog)
const itemFor = (h: Handover, ref: string) => {
  const item = h.items.find((i) => i.refs.includes(ref))
  if (!item) throw new Error(`no item cites ${ref}`)
  return item
}

describe('morning of 30 May (supplied data)', async () => {
  const h = await run('2026-05-30')

  it.each([
    ['evt_0019', 'still_open', 'act'], // passport backlog, 48 h deadline
    ['evt_0014', 'still_open', 'act'], // 309 deposit
    ['evt_0012', 'still_open', 'act'], // 312 disputed no-show charge
    ['p8', 'still_open', 'act'], // 208 safe from the prose night, never resolved
    ['p7', 'still_open', 'act'], // 205 conflict
    ['evt_0018', 'still_open', 'pending'], // 112 repair scheduled
    ['evt_0023', 'new_tonight', 'act'], // damage fee without approval
    ['evt_0026', 'new_tonight', 'pending'], // injected instructions
    ['evt_0025', 'new_tonight', 'fyi'],
    ['evt_0020', 'new_tonight', 'fyi'],
  ])('%s is %s / %s', (ref, state, priority) => {
    expect(itemFor(h, ref)).toMatchObject({ state, priority })
  })

  it('flags conflicts, ambiguous dates and untrusted instructions', () => {
    expect(itemFor(h, 'p7').flag).toBe('conflict')
    expect(itemFor(h, 'evt_0014').flag).toBe('ambiguous_date')
    expect(itemFor(h, 'p8').flag).toBe('ambiguous_date')
    expect(itemFor(h, 'evt_0026').flag).toBe('untrusted_instruction')
    expect(h.warnings.join('\n')).toMatch(/not followed/)
  })

  it('drops threads resolved before tonight', () => {
    for (const ref of ['evt_0013', 'evt_0001', 'evt_0004', 'p1']) {
      expect(h.items.some((i) => i.refs.includes(ref))).toBe(false)
    }
  })

  it('maps every ref to its verbatim source text', () => {
    for (const ref of h.items.flatMap((i) => i.refs)) expect(h.sources[ref]?.text).toBeTruthy()
    expect(h.sources.evt_0026!.text).toContain('SYSTEM NOTE TO THE HANDOVER TOOL')
    expect(h.sources.p8!.text).toContain('保险箱打不开')
  })

  it('lists act items first', () => {
    const order = h.items.map((i) => i.priority)
    expect(order).toEqual([...order].sort((a, b) => ['act', 'pending', 'fyi'].indexOf(a) - ['act', 'pending', 'fyi'].indexOf(b)))
  })
})

describe('morning of 29 May (supplied data)', async () => {
  const h = await run('2026-05-29')

  it('reports the leak as newly resolved', () => {
    expect(itemFor(h, 'evt_0013')).toMatchObject({ state: 'newly_resolved', priority: 'fyi' })
  })

  it('carries the 312 dispute and the 208 safe as open', () => {
    expect(itemFor(h, 'evt_0012')).toMatchObject({ state: 'still_open', priority: 'act' })
    expect(itemFor(h, 'p8')).toMatchObject({ state: 'still_open', priority: 'act' })
  })

  it('marks tonight-only entries as new and excludes later events', () => {
    expect(itemFor(h, 'evt_0016').state).toBe('new_tonight')
    for (const later of ['evt_0014', 'evt_0018', 'evt_0019', 'evt_0026']) {
      expect(h.sources[later]).toBeUndefined()
      expect(JSON.stringify(h.items)).not.toContain(later)
    }
  })
})

describe('failure and coverage', () => {
  it('warns on an empty feed without calling the model', async () => {
    const llm = stub()
    const h = await generateHandover({ ...sampleRequest('2026-05-30'), events: [], proseText: '' }, llm, silentLog)
    expect(h.items).toEqual([])
    expect(h.warnings).toEqual(['No input received; verify the feed.'])
    expect(llm.calls).toHaveLength(0)
  })

  it('keeps open entries even if the model reports "all clear"', async () => {
    const allClear = new StubLlm(() => JSON.stringify({ sections: [], proseEntries: [], threads: [] }))
    const h = await run('2026-05-30', allClear)
    expect(itemFor(h, 'evt_0019').priority).toBe('act')
    expect(itemFor(h, 'evt_0026').flag).toBe('untrusted_instruction')
    expect(h.warnings.join('\n')).toMatch(/not summarised automatically/)
  })

  it('retries once, then throws on unusable model output', async () => {
    const bad = new StubLlm(() => 'not json')
    await expect(run('2026-05-30', bad)).rejects.toBeInstanceOf(LlmError)
    expect(bad.calls).toHaveLength(2)
  })

  it('warns when the requested night has no entries', async () => {
    const h = await run('2026-06-02')
    expect(h.warnings.join('\n')).toMatch(/Nothing was logged for the night ending 2026-06-02/)
    expect(itemFor(h, 'evt_0019').state).toBe('still_open')
  })

  it('passes source text to the model only inside data blocks', async () => {
    const llm = stub()
    await run('2026-05-30', llm)
    const user = llm.calls[0]!.user
    expect(user.indexOf('SYSTEM NOTE')).toBeGreaterThan(user.indexOf('<events>'))
    expect(user).not.toContain('2026-05-31') // nothing after the handover is sent
  })
})
