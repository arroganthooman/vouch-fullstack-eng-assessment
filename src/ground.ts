import type { Analysis, Category } from './analysis.js'
import { CATEGORIES } from './analysis.js'
import type { HandoverItem, InputEvent, Source } from './schema.js'
import { SHIFT_END_HOUR } from './shift.js'
import { isValidDate, localToEpoch, parseTimestamp } from './time.js'

// Everything the model proposed is checked here against the raw input.
// Anything that fails is dropped and reported; nothing is repaired by guessing.

export type SourceStatus = 'open' | 'resolved' | 'info'

export interface GroundedSource extends Source {
  id: string
  ms: number
  /** "info" never opens or closes a thread. */
  status: SourceStatus
  /** Event type, or "prose". */
  type: string
}

export interface GroundedThread {
  refs: string[]
  text: string
  category: Category
  flag?: HandoverItem['flag']
  flagReason?: string
  /** True when `text` is source wording, not the model's sentence. */
  fallback?: boolean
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
const MIN_EXCERPT_CHARS = 8
/** Shorter prose lines ("Few things to pass on:") are not worth an item if unextracted. */
const MIN_UNCOVERED_LINE_CHARS = 25
/** A thread spanning more rooms than this is treated as a bad grouping and dissolved. */
const MAX_THREAD_ROOMS = 2
const RESOLVED_WORDS = new Set(['resolved', 'closed', 'done', 'completed', 'complete', 'fixed', 'settled'])

export function normalizeStatus(status: string | undefined | null): 'open' | 'resolved' {
  const word = status?.trim().toLowerCase().replace(/[^a-z]/g, '') ?? ''
  return RESOLVED_WORDS.has(word) ? 'resolved' : 'open'
}

/**
 * Finds `excerpt` in `text` exactly, or allowing only whitespace differences,
 * preferring the first match at or after `from` so repeated lines on later
 * nights are matched in order. Returns the span of the ORIGINAL text.
 */
export function locateVerbatim(text: string, excerpt: string, from = 0): { start: number; end: number } | null {
  const trimmed = excerpt.trim()
  if (trimmed.length < MIN_EXCERPT_CHARS) return null
  const pattern = new RegExp(
    trimmed
      .split(/\s+/)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('\\s+'),
    'g',
  )
  for (const start of [from, 0]) {
    pattern.lastIndex = start
    const m = pattern.exec(text)
    if (m) return { start: m.index, end: m.index + m[0].length }
  }
  return null
}

/**
 * Checks the header the model quoted supports the date it claimed. When a
 * header names two days ("Night of Wed 27 May → morning Thu 28 May"), the
 * morning is the later one, so the claimed day must be the last day number.
 */
export function headerSupportsDate(header: string, date: string): boolean {
  if (!isValidDate(date)) return false
  const [y, m, d] = date.split('-').map(Number) as [number, number, number]
  const lower = header.toLowerCase()
  const days = [...lower.matchAll(/(?<![\d:])(\d{1,2})(?![\d:])/g)].map((x) => Number(x[1]))
  if (days.length === 0 || days[days.length - 1] !== d) return false
  const weekday = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]!
  const mentioned = WEEKDAYS.filter((w) => new RegExp(`\\b${w}`).test(lower))
  if (mentioned.length > 0 && !mentioned.includes(weekday)) return false
  const months = MONTHS.filter((mo) => new RegExp(`\\b${mo}`).test(lower))
  if (months.length > 0 && !months.includes(MONTHS[m - 1]!)) return false
  return true
}

/** Markdown headings that carry a number: candidate night headers, found without the model. */
export function headingLines(text: string): { start: number; end: number }[] {
  return [...text.matchAll(/^#{1,6}[ \t]+[^\n]*\d[^\n]*$/gm)].map((m) => ({ start: m.index, end: m.index + m[0].length }))
}

function daysBetween(a: string, b: string): number {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000
}

/** Night sections with verified dates. `morningDate` is null when the date could not be confirmed. */
interface Section {
  start: number
  morningDate: string | null
  label: string
}

function verifySections(
  proseText: string,
  analysis: Analysis,
  morningDate: string,
  drops: Drop[],
): { sections: Section[]; headed: boolean } {
  const verified: (Section & { end: number })[] = []
  for (const s of analysis.sections) {
    const span = locateVerbatim(proseText, s.headerExcerpt)
    if (!span) {
      drops.push({ reason: 'section_header_not_verbatim', detail: s.headerExcerpt })
      continue
    }
    const label = proseText.slice(span.start, span.end).trim()
    let date: string | null = s.morningDate
    if (!headerSupportsDate(label, s.morningDate)) {
      drops.push({ reason: 'section_date_unsupported', detail: `${label} -> ${s.morningDate}` })
      date = null
    } else if (daysBetween(s.morningDate, morningDate) > MAX_PROSE_DRIFT_DAYS) {
      drops.push({ reason: 'section_date_out_of_range', detail: `${label} -> ${s.morningDate}` })
      date = null
    }
    verified.push({ ...span, morningDate: date, label })
  }

  // When the log has markdown headings, those decide where each night starts,
  // so a heading the model skipped cannot let entries inherit an earlier date.
  const headings = headingLines(proseText)
  if (headings.length > 0) {
    const sections = headings.map((h) => {
      const match = verified.find((v) => v.start >= h.start && v.end <= h.end)
      return { start: h.start, morningDate: match?.morningDate ?? null, label: proseText.slice(h.start, h.end).replace(/^#+\s*/, '') }
    })
    return { sections, headed: true }
  }
  return { sections: verified.sort((a, b) => a.start - b.start), headed: verified.length > 0 }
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

  const { sections, headed } = verifySections(proseText, analysis, morningDate, drops)
  const undatedNights = new Set<string>()
  let undatedEntries = 0
  let assumedTonight = 0

  /** Date for a prose span, or null if it cannot be placed. */
  const dateFor = (start: number): string | null => {
    if (!headed) {
      assumedTonight++
      return morningDate
    }
    const owner = [...sections].reverse().find((s) => s.start <= start)
    if (!owner || !owner.morningDate) {
      undatedEntries++
      if (owner) undatedNights.add(owner.label)
      return null
    }
    return owner.morningDate
  }

  /** Prose ids absent on purpose (later night, or undated and already warned about). */
  const excluded = new Set<string>()
  const addProse = (id: string, span: { start: number; end: number }, extra: { status: SourceStatus; room: string | null; translation?: string }) => {
    const entryMorning = dateFor(span.start)
    if (!entryMorning) {
      excluded.add(id)
      drops.push({ reason: 'excerpt_undated', detail: `${id}: ${proseText.slice(span.start, span.start + 80)}` })
      return
    }
    if (entryMorning > morningDate) {
      excluded.add(id) // a later night: excluded like later events
      return
    }
    sources.set(id, {
      id,
      kind: 'prose',
      text: proseText.slice(span.start, span.end),
      ...(extra.translation ? { translation: extra.translation } : {}),
      room: extra.room,
      morningDate: entryMorning,
      // Prose has no clock times; pin it to the end of its own shift.
      ms: localToEpoch(entryMorning, SHIFT_END_HOUR, 0, offsetMinutes) - 60_000,
      status: extra.status,
      type: 'prose',
    })
  }

  // Prose entries: verbatim check (in order, so repeats map to later nights), then date by position.
  const spans: { start: number; end: number }[] = []
  const idMap = new Map<string, string>() // model id -> our id, for the first use of each model id
  let cursor = 0
  for (const p of analysis.proseEntries) {
    const span = locateVerbatim(proseText, p.excerpt, cursor)
    if (!span) {
      drops.push({ reason: 'excerpt_not_verbatim', detail: `${p.id}: ${p.excerpt.slice(0, 80)}` })
      continue
    }
    cursor = span.end
    spans.push(span)
    let id = p.id
    if (sources.has(id) || idMap.has(p.id) || [...idMap.values()].includes(id)) {
      id = uniqueId(`${p.id}_dup`, sources, idMap)
      drops.push({ reason: 'duplicate_prose_id', detail: `${p.id} -> ${id}` })
    } else {
      idMap.set(p.id, id)
    }
    // A room is kept only if its digits appear in the excerpt itself.
    const room = p.room && /\d/.test(p.room) && proseText.slice(span.start, span.end).includes(p.room) ? p.room : null
    addProse(id, span, { status: p.status, room, translation: p.translation.trim() || undefined })
  }

  // Coverage of the prose itself: a line no verified excerpt touches becomes its own source.
  let uncoveredLines = 0
  for (const line of proseLines(proseText)) {
    if (spans.some((s) => s.start < line.end && s.end > line.start)) continue
    const id = uniqueId('x', sources, idMap)
    const before = sources.size
    addProse(id, line, { status: 'open', room: null })
    if (sources.size > before) {
      uncoveredLines++
      drops.push({ reason: 'prose_line_not_extracted', detail: `${id}: ${proseText.slice(line.start, line.start + 80)}` })
    }
  }

  if (assumedTonight > 0) {
    warnings.push(`The prose log has no dated night header; its entries were assumed to be from the night ending ${morningDate}. Verify.`)
  }
  if (undatedEntries > 0) {
    const nights = undatedNights.size ? ` (${[...undatedNights].map((n) => `"${n}"`).join(', ')})` : ''
    warnings.push(`${plural(undatedEntries, 'prose log entry', 'prose log entries')} could not be dated${nights} and ${undatedEntries === 1 ? 'is' : 'are'} not shown. Check the log.`)
  }
  if (uncoveredLines > 0) {
    warnings.push(`${plural(uncoveredLines, 'prose log line was', 'prose log lines were')} not analysed automatically and ${uncoveredLines === 1 ? 'is' : 'are'} shown as written.`)
  }

  // Threads: keep only refs that resolve; any dropped ref or unsupported number discards the model's wording.
  const threads: GroundedThread[] = []
  const claimed = new Set<string>()
  for (const t of analysis.threads) {
    let lostRef = false
    const refs = [...new Set(t.refs.map((r) => idMap.get(r) ?? r))].filter((r) => {
      if (!sources.has(r)) {
        if (!excluded.has(r) && !isLaterEvent(r, events, endMs)) {
          drops.push({ reason: 'unknown_ref', detail: r })
          lostRef = true
        }
        return false
      }
      if (claimed.has(r)) {
        drops.push({ reason: 'ref_in_multiple_threads', detail: r })
        lostRef = true
        return false
      }
      return true
    })
    if (refs.length === 0) continue
    const refSources = refs.map((r) => sources.get(r)!)
    const rooms = new Set(refSources.map((s) => s.room).filter(Boolean))
    if (rooms.size > MAX_THREAD_ROOMS) {
      drops.push({ reason: 'thread_spans_rooms', detail: `${refs.join(',')} rooms=${[...rooms].join(',')}` })
      continue // refs stay unclaimed and come back as source-only items
    }
    refs.forEach((r) => claimed.add(r))
    const category = (CATEGORIES as readonly string[]).includes(t.category) ? t.category : 'info'
    // Numbers are checked against original text only; the model's translation is not evidence.
    const evidence = refSources.map((s) => `${s.text} ${s.room ?? ''}`).join(' ')
    const unsupported = unsupportedNumbers(t.text, evidence)
    let text = t.text.trim()
    let fallback = false
    if (unsupported.length > 0 || !text || lostRef) {
      drops.push({ reason: lostRef ? 'text_from_lost_ref' : 'text_unsupported_numbers', detail: `${refs.join(',')}: ${unsupported.join(',')} in "${text}"` })
      text = fallbackText(refSources)
      fallback = true
    }
    threads.push({
      refs,
      text,
      category,
      ...(fallback ? { fallback } : {}),
      ...(t.flag !== 'none' ? { flag: t.flag, flagReason: t.flagReason } : {}),
    })
  }

  return { sources, threads, drops, warnings }
}

/** Non-blank prose lines that could carry an operational item. */
function proseLines(text: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = []
  for (const m of text.matchAll(/^[^\n]*$/gm)) {
    const line = m[0].trim()
    if (line.length < MIN_UNCOVERED_LINE_CHARS) continue
    if (/^(#|>|-{3,}|\*{3,}|_{3,})/.test(line)) continue
    out.push({ start: m.index, end: m.index + m[0].length })
  }
  return out
}

function uniqueId(prefix: string, sources: Map<string, unknown>, idMap: Map<string, string>): string {
  const taken = new Set([...sources.keys(), ...idMap.values()])
  for (let n = 1; ; n++) if (!taken.has(`${prefix}${n}`)) return `${prefix}${n}`
}

function isLaterEvent(id: string, events: InputEvent[], endMs: number): boolean {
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
  const body = latest.text.trim().replace(/^[-*]\s+/, '')
  return `${room}${body.length > 220 ? `${body.slice(0, 217)}...` : body}`
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}
