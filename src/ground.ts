import type { Analysis, Category } from './analysis.js'
import { CATEGORIES } from './analysis.js'
import type { HandoverItem, InputEvent, Source } from './schema.js'
import { SHIFT_END_HOUR } from './shift.js'
import { isValidDate, localToEpoch, parseTimestamp } from './time.js'

// Everything the model proposed is checked here against the raw input.
// Anything that fails is dropped and reported; nothing is repaired by guessing.

export interface GroundedSource extends Source {
  id: string
  ms: number
  status: 'open' | 'resolved'
  /** Event type, or "prose". */
  type: string
}

export interface GroundedThread {
  refs: string[]
  text: string
  category: Category
  flag?: HandoverItem['flag']
  flagReason?: string
}

export interface Drop {
  reason: string
  detail: string
}

export interface GroundResult {
  sources: Map<string, GroundedSource>
  threads: GroundedThread[]
  drops: Drop[]
  /** Operator-facing problems with the input itself. */
  warnings: string[]
}

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const MAX_PROSE_DRIFT_DAYS = 60

export function normalizeStatus(status: string | undefined | null): 'open' | 'resolved' {
  return status?.trim().toLowerCase() === 'resolved' ? 'resolved' : 'open'
}

/**
 * Finds `excerpt` in `text` exactly, or allowing only whitespace differences.
 * Returns the span of the ORIGINAL text so stored excerpts stay verbatim.
 */
export function locateVerbatim(text: string, excerpt: string): { start: number; end: number } | null {
  const trimmed = excerpt.trim()
  if (trimmed.length < 3) return null
  const exact = text.indexOf(trimmed)
  if (exact >= 0) return { start: exact, end: exact + trimmed.length }
  const pattern = trimmed
    .split(/\s+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('\\s+')
  const m = new RegExp(pattern).exec(text)
  return m ? { start: m.index, end: m.index + m[0].length } : null
}

/** Checks the header the model quoted actually supports the date it claimed. */
export function headerSupportsDate(header: string, date: string): boolean {
  if (!isValidDate(date)) return false
  const [y, m, d] = date.split('-').map(Number) as [number, number, number]
  const lower = header.toLowerCase()
  if (!new RegExp(`(^|\\D)0?${d}(\\D|$)`).test(lower)) return false
  const weekday = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]!
  const mentioned = WEEKDAYS.filter((w) => new RegExp(`\\b${w}`).test(lower))
  if (mentioned.length > 0 && !mentioned.includes(weekday)) return false
  const months = MONTHS.filter((mo) => new RegExp(`\\b${mo}`).test(lower))
  if (months.length > 0 && !months.includes(MONTHS[m - 1]!)) return false
  return true
}

function daysBetween(a: string, b: string): number {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000
}

export function ground(input: {
  events: InputEvent[]
  proseText: string
  analysis: Analysis
  morningDate: string
  offsetMinutes: number
  endMs: number
}): GroundResult {
  const { events, proseText, analysis, morningDate, offsetMinutes, endMs } = input
  const drops: Drop[] = []
  const warnings: string[] = []
  const sources = new Map<string, GroundedSource>()

  for (const e of events) {
    const ms = parseTimestamp(e.timestamp)!
    if (ms > endMs) continue // later than the requested handover: excluded
    sources.set(e.id, {
      id: e.id,
      kind: 'event',
      text: e.description,
      timestamp: e.timestamp,
      room: e.room ?? null,
      ms,
      status: normalizeStatus(e.status),
      type: e.type,
    })
  }

  // Sections: the quoted header must exist verbatim and support the claimed date.
  const sections: { start: number; morningDate: string }[] = []
  for (const s of analysis.sections) {
    const span = locateVerbatim(proseText, s.headerExcerpt)
    if (!span) {
      drops.push({ reason: 'section_header_not_verbatim', detail: s.headerExcerpt })
      continue
    }
    if (!headerSupportsDate(proseText.slice(span.start, span.end), s.morningDate)) {
      drops.push({ reason: 'section_date_unsupported', detail: `${s.headerExcerpt} -> ${s.morningDate}` })
      warnings.push(`Could not confirm the date of prose log night "${s.headerExcerpt.trim()}"; its entries are not placed.`)
      sections.push({ start: span.start, morningDate: '' })
      continue
    }
    if (daysBetween(s.morningDate, morningDate) > MAX_PROSE_DRIFT_DAYS) {
      drops.push({ reason: 'section_date_out_of_range', detail: `${s.headerExcerpt} -> ${s.morningDate}` })
      sections.push({ start: span.start, morningDate: '' })
      continue
    }
    sections.push({ start: span.start, morningDate: s.morningDate })
  }
  sections.sort((a, b) => a.start - b.start)

  // Prose entries: verbatim check, then date by position under a verified header.
  let undatedAssumed = 0
  for (const p of analysis.proseEntries) {
    const span = locateVerbatim(proseText, p.excerpt)
    if (!span) {
      drops.push({ reason: 'excerpt_not_verbatim', detail: `${p.id}: ${p.excerpt.slice(0, 80)}` })
      continue
    }
    if (sources.has(p.id)) {
      drops.push({ reason: 'prose_id_collides_with_event', detail: p.id })
      continue
    }
    let entryMorning: string
    if (sections.length === 0) {
      entryMorning = morningDate
      undatedAssumed++
    } else {
      const owner = [...sections].reverse().find((s) => s.start <= span.start)
      if (!owner || !owner.morningDate) {
        drops.push({ reason: 'excerpt_undated', detail: `${p.id}: ${p.excerpt.slice(0, 80)}` })
        continue
      }
      entryMorning = owner.morningDate
    }
    if (entryMorning > morningDate) continue // a later night: excluded like later events
    sources.set(p.id, {
      id: p.id,
      kind: 'prose',
      text: proseText.slice(span.start, span.end),
      ...(p.translation.trim() ? { translation: p.translation.trim() } : {}),
      morningDate: entryMorning,
      // Prose has no clock times; pin it to the end of its own shift.
      ms: localToEpoch(entryMorning, SHIFT_END_HOUR, 0, offsetMinutes) - 60_000,
      status: p.status === 'open' ? 'open' : 'resolved',
      type: 'prose',
    })
  }
  if (undatedAssumed > 0) {
    warnings.push(
      `The prose log has no dated night header; ${undatedAssumed} entr${undatedAssumed === 1 ? 'y was' : 'ies were'} assumed to be from the night ending ${morningDate}. Verify.`,
    )
  }
  const unplaced = drops.filter((d) => d.reason === 'excerpt_undated').length
  if (unplaced > 0) warnings.push(`${unplaced} prose log entr${unplaced === 1 ? 'y' : 'ies'} could not be dated and are not shown.`)

  // Threads: keep only refs that resolve; check numbers in the text are in the sources.
  const threads: GroundedThread[] = []
  const claimed = new Set<string>()
  for (const t of analysis.threads) {
    const refs = [...new Set(t.refs)].filter((r) => {
      if (sources.has(r) && !claimed.has(r)) return true
      if (!sources.has(r) && !isLaterSource(r, events, endMs)) {
        drops.push({ reason: 'unknown_ref', detail: r })
      }
      return false
    })
    if (refs.length === 0) continue
    refs.forEach((r) => claimed.add(r))
    const category = (CATEGORIES as readonly string[]).includes(t.category) ? t.category : 'info'
    const refText = refs.map((r) => {
      const s = sources.get(r)!
      return `${s.text} ${s.translation ?? ''} ${s.room ?? ''}`
    })
    const unsupported = unsupportedNumbers(t.text, refText.join(' '))
    let text = t.text.trim()
    if (unsupported.length > 0 || !text) {
      drops.push({ reason: 'text_unsupported_numbers', detail: `${refs.join(',')}: ${unsupported.join(',')} in "${text}"` })
      text = fallbackText(refs.map((r) => sources.get(r)!))
    }
    threads.push({
      refs,
      text,
      category,
      ...(t.flag !== 'none' ? { flag: t.flag, flagReason: t.flagReason } : {}),
    })
  }

  return { sources, threads, drops, warnings }
}

function isLaterSource(id: string, events: InputEvent[], endMs: number): boolean {
  const e = events.find((ev) => ev.id === id)
  return !!e && parseTimestamp(e.timestamp)! > endMs
}

/** Digit runs in `text` that never appear in the sources (rooms, amounts, times). */
export function unsupportedNumbers(text: string, sourceText: string): string[] {
  const have = new Set(sourceText.match(/\d+/g) ?? [])
  return [...new Set(text.match(/\d+/g) ?? [])].filter((n) => !have.has(n))
}

/** Source-only wording used when the model's sentence cannot be trusted. */
export function fallbackText(sources: GroundedSource[]): string {
  const latest = [...sources].sort((a, b) => b.ms - a.ms)[0]!
  const room = latest.room ? `Room ${latest.room}: ` : ''
  const body = latest.text
  return `${room}${body.length > 220 ? `${body.slice(0, 217)}...` : body}`
}
