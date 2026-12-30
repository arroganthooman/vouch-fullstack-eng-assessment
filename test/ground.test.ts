import { describe, expect, it } from 'vitest'
import type { Analysis } from '../src/analysis.js'
import { ground, headerSupportsDate, locateVerbatim, unsupportedNumbers } from '../src/ground.js'
import type { InputEvent } from '../src/schema.js'
import { shiftWindow } from '../src/shift.js'

const OFFSET = 8 * 60
const prose = `## Night of Wed 27 May → morning Thu 28 May

- Room 112 aircon — part   needs ordering.
- 312 那个 no-show — 已经收了一晚的费用了。
`
const events: InputEvent[] = [
  { id: 'evt_1', timestamp: '2026-05-26T00:20:00+08:00', type: 'maintenance', room: '112', description: 'Aircon not cooling.', status: 'unresolved' },
  { id: 'evt_late', timestamp: '2026-05-31T01:00:00+08:00', type: 'note', room: '101', description: 'Later event.', status: 'resolved' },
]

function run(analysis: Partial<Analysis>, morningDate = '2026-05-29') {
  return ground({
    events,
    proseText: prose,
    analysis: { sections: [], proseEntries: [], threads: [], ...analysis },
    morningDate,
    offsetMinutes: OFFSET,
    endMs: shiftWindow(morningDate, OFFSET).endMs,
  })
}

const section = { headerExcerpt: 'Night of Wed 27 May → morning Thu 28 May', morningDate: '2026-05-28' }

describe('locateVerbatim', () => {
  it('finds exact and whitespace-only variants, returning the original span', () => {
    const span = locateVerbatim(prose, 'part needs ordering')!
    expect(prose.slice(span.start, span.end)).toBe('part   needs ordering')
  })
  it('rejects paraphrase', () => {
    expect(locateVerbatim(prose, 'aircon part must be ordered')).toBeNull()
  })
})

describe('headerSupportsDate', () => {
  it('accepts a header whose day, weekday and month match', () => {
    expect(headerSupportsDate(section.headerExcerpt, '2026-05-28')).toBe(true)
  })
  it.each(['2026-05-29', '2026-06-28', '2026-05-27x'])('rejects %s', (d) => {
    expect(headerSupportsDate(section.headerExcerpt, d)).toBe(false)
  })
})

describe('ground', () => {
  it('keeps verbatim prose under a verified header and drops invented excerpts', () => {
    const r = run({
      sections: [section],
      proseEntries: [
        { id: 'p1', excerpt: '312 那个 no-show — 已经收了一晚的费用了。', translation: 'Charged one night.', room: '312', status: 'resolved' },
        { id: 'p2', excerpt: 'Guest in 401 asked for a late checkout.', translation: '', room: '401', status: 'open' },
      ],
    })
    expect(r.sources.get('p1')).toMatchObject({ kind: 'prose', morningDate: '2026-05-28', status: 'resolved' })
    expect(r.sources.has('p2')).toBe(false)
    expect(r.drops).toContainEqual(expect.objectContaining({ reason: 'excerpt_not_verbatim' }))
  })

  it('does not place prose when the claimed date does not match the header', () => {
    const r = run({
      sections: [{ ...section, morningDate: '2026-05-29' }],
      proseEntries: [{ id: 'p1', excerpt: 'Room 112 aircon', translation: '', room: '112', status: 'open' }],
    })
    expect(r.sources.has('p1')).toBe(false)
    expect(r.warnings.join(' ')).toMatch(/could not be dated/)
  })

  it('excludes events and prose nights after the requested morning', () => {
    const r = run({ sections: [section], proseEntries: [{ id: 'p1', excerpt: 'Room 112 aircon', translation: '', room: '112', status: 'open' }] }, '2026-05-27')
    expect(r.sources.has('evt_late')).toBe(false)
    expect(r.sources.has('p1')).toBe(false)
  })

  it('drops unknown refs and threads left with none', () => {
    const r = run({
      threads: [
        { refs: ['evt_404'], text: 'Invented.', category: 'info', flag: 'none', flagReason: '' },
        { refs: ['evt_1', 'evt_404'], text: 'Room 112 aircon broken.', category: 'maintenance', flag: 'none', flagReason: '' },
      ],
    })
    expect(r.threads).toHaveLength(1)
    expect(r.threads[0]!.refs).toEqual(['evt_1'])
    expect(r.drops.filter((d) => d.reason === 'unknown_ref')).toHaveLength(2)
  })

  it('replaces text that states numbers absent from its sources', () => {
    const r = run({
      threads: [{ refs: ['evt_1'], text: 'Room 112 repair booked for 14:00, SGD 300.', category: 'maintenance', flag: 'none', flagReason: '' }],
    })
    expect(r.threads[0]!.text).toBe('Room 112: Aircon not cooling.')
    expect(r.drops).toContainEqual(expect.objectContaining({ reason: 'text_unsupported_numbers' }))
  })

  it('assumes prose with no night header at all is tonight, but warns', () => {
    const r = ground({
      events: [],
      proseText: 'Room 112 aircon still broken, guest moved.',
      analysis: { sections: [], proseEntries: [{ id: 'p1', excerpt: 'Room 112 aircon', translation: '', room: '112', status: 'open' }], threads: [] },
      morningDate: '2026-05-29',
      offsetMinutes: OFFSET,
      endMs: shiftWindow('2026-05-29', OFFSET).endMs,
    })
    expect(r.sources.get('p1')?.morningDate).toBe('2026-05-29')
    expect(r.warnings.join(' ')).toMatch(/no dated night header/)
  })
})

describe('unsupportedNumbers', () => {
  it('lists digit runs missing from the sources', () => {
    expect(unsupportedNumbers('Room 309 owes SGD 150', 'room 309 SGD 100')).toEqual(['150'])
  })
})
