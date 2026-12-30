import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { HandoverRequestSchema } from '../src/schema.js'
import { place, shiftWindow } from '../src/shift.js'
import { parseTimestamp } from '../src/time.js'

const data = JSON.parse(readFileSync('data/events.json', 'utf8'))
const valid = () => ({
  hotel: { id: 'lumen-sg', name: 'Lumen Boutique Hotel', timezone: '+08:00' },
  events: structuredClone(data.events),
  proseText: '',
  morningDate: '2026-05-30',
})

describe('HandoverRequestSchema', () => {
  it('accepts the supplied data', () => {
    expect(HandoverRequestSchema.safeParse(valid()).success).toBe(true)
  })

  it.each([
    ['impossible date', (r: any) => (r.morningDate = '2026-02-30')],
    ['non-ISO date', (r: any) => (r.morningDate = '30/05/2026')],
    ['bad timezone', (r: any) => (r.hotel.timezone = 'SGT')],
    ['timestamp without offset', (r: any) => (r.events[0].timestamp = '2026-05-25T23:14:00')],
    ['impossible timestamp', (r: any) => (r.events[0].timestamp = '2026-05-25T25:14:00+08:00')],
    ['events not an array', (r: any) => (r.events = {})],
    ['proseText wrong type', (r: any) => (r.proseText = 42)],
    ['duplicate event id', (r: any) => (r.events[1].id = r.events[0].id)],
    ['missing hotel', (r: any) => delete r.hotel],
  ])('rejects %s', (_name, mutate) => {
    const r = valid()
    mutate(r)
    expect(HandoverRequestSchema.safeParse(r).success).toBe(false)
  })
})

describe('shiftWindow', () => {
  const w = shiftWindow('2026-05-30', 8 * 60)
  const at = (ts: string) => place(parseTimestamp(ts)!, w)

  it('ends at 07:00 hotel time on the morning, inclusive', () => {
    expect(at('2026-05-30T07:00:00+08:00')).toBe('tonight')
    expect(at('2026-05-30T07:01:00+08:00')).toBe('after')
  })

  it('starts after 07:00 the previous morning', () => {
    expect(at('2026-05-29T07:00:00+08:00')).toBe('before')
    expect(at('2026-05-29T23:40:00+08:00')).toBe('tonight')
  })

  it('compares instants, not wall-clock strings, across offsets', () => {
    // 22:30Z on the 29th is 06:30 on the 30th in Singapore.
    expect(at('2026-05-29T22:30:00Z')).toBe('tonight')
    expect(at('2026-05-29T23:30:00Z')).toBe('after')
  })

  it('places out-of-order events in the supplied data by timestamp', () => {
    const byId = Object.fromEntries(data.events.map((e: any) => [e.id, at(e.timestamp)]))
    expect(byId.evt_0014).toBe('tonight') // listed among the 29th but stamped the 30th
    expect(byId.evt_0024).toBe('before') // listed last but stamped the 26th
    expect(byId.evt_0015).toBe('before')
  })
})
