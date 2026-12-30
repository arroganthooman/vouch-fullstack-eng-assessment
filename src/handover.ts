import type { Logger } from 'pino'
import { ANALYSIS_JSON_SCHEMA, AnalysisSchema, buildUserPrompt, SYSTEM_PROMPT, type Analysis } from './analysis.js'
import { fallbackText, ground, type GroundedSource, type GroundedThread } from './ground.js'
import { LlmError, LlmQuotaError, LlmUnavailableError, type LlmClient } from './llm/client.js'
import { claimsResolution, detectFlag, priorityFor, supportedModelFlag } from './priority.js'
import { hasStatusReversal, isOpen, threadState, uncoveredSources } from './reconcile.js'
import type { Handover, HandoverItem, HandoverRequest, Priority, Source, State } from './schema.js'
import { place, shiftWindow } from './shift.js'
import { parseOffset, parseTimestamp } from './time.js'

const FLAG_PRECEDENCE: NonNullable<HandoverItem['flag']>[] = ['untrusted_instruction', 'conflict', 'ambiguous_date', 'incomplete']
const PRIORITY_ORDER: Record<Priority, number> = { act: 0, pending: 1, fyi: 2 }
const STATE_ORDER: Record<State, number> = { new_tonight: 0, still_open: 1, newly_resolved: 2, resolved_earlier: 3 }

export interface GenerateOptions {
  /** Backoff before retrying a temporary provider outage. */
  retryDelayMs?: number
}

export async function generateHandover(req: HandoverRequest, llm: LlmClient, log: Logger, opts: GenerateOptions = {}): Promise<Handover> {
  const offset = parseOffset(req.hotel.timezone)!
  const window = shiftWindow(req.morningDate, offset)
  const base = {
    morningDate: req.morningDate,
    hotelId: req.hotel.id,
    shiftWindow: { start: new Date(window.startMs).toISOString(), end: new Date(window.endMs).toISOString() },
  }

  const inScope = req.events.filter((e) => parseTimestamp(e.timestamp)! <= window.endMs)
  const excluded = req.events.length - inScope.length
  if (excluded > 0) log.info({ stage: 'filter', excludedLaterEvents: excluded }, 'excluded events after handover time')

  if (inScope.length === 0 && req.proseText.trim() === '') {
    const warning =
      req.events.length === 0 ? 'No input received; verify the feed.' : `No entries at or before ${req.morningDate} 07:00; verify the feed.`
    log.warn({ stage: 'respond', reason: 'empty_input' }, warning)
    return { ...base, items: [], sources: {}, warnings: [warning], diagnostics: { droppedClaims: 0, unsummarised: 0 } }
  }

  const analysis = await analyze(llm, req, inScope, log, opts.retryDelayMs ?? 2_000)
  const g = ground({
    events: inScope,
    proseText: req.proseText,
    analysis,
    morningDate: req.morningDate,
    offsetMinutes: offset,
    endMs: window.endMs,
  })
  const warnings = [...g.warnings]
  const drops = [...g.drops]
  const threads: GroundedThread[] = [...g.threads]
  const uncovered = uncoveredSources(g.sources, threads, window)
  for (const s of uncovered) {
    threads.push({ refs: [s.id], text: fallbackText([s]), category: 'info', flag: 'incomplete', flagReason: 'not summarised by the model', fallback: true })
  }
  const unsummarisedEvents = uncovered.filter((s) => s.kind === 'event').length
  if (uncovered.length > 0) {
    log.warn({ stage: 'reconcile', reason: 'uncovered_sources', refs: uncovered.map((s) => s.id) }, 'model left sources out')
  }
  if (unsummarisedEvents > 0) {
    warnings.push(`${unsummarisedEvents} logged event${unsummarisedEvents === 1 ? ' was' : 's were'} not summarised automatically and ${unsummarisedEvents === 1 ? 'is' : 'are'} shown as logged.`)
  }

  const items: HandoverItem[] = []
  const omitted: string[] = []
  for (const t of threads) {
    const refs = t.refs.map((r) => g.sources.get(r)!)
    const flag = pickFlag([supportedModelFlag(t.flag, refs), detectFlag(refs), hasStatusReversal(refs) ? 'conflict' : undefined])
    const forceOpen = flag === 'incomplete' || flag === 'conflict'
    const state = threadState(refs, window, forceOpen)
    if (state === null) {
      omitted.push(t.refs.join('+'))
      continue
    }
    const open = forceOpen || isOpen(refs)
    let text = t.text
    // An instruction-bearing note's text describes the request, so it may quote "all clear" or "approve".
    if (open && !t.fallback && flag !== 'untrusted_instruction' && claimsResolution(text)) {
      drops.push({ reason: 'text_claims_resolution_on_open_thread', detail: `${t.refs.join(',')}: "${text}"` })
      text = fallbackText(refs)
    }
    const priority = priorityFor({ open, category: t.category, flag, refs })
    items.push({ text, priority, state, refs: t.refs, category: t.category, ...(flag ? { flag } : {}) })
    if (flag && flag !== 'incomplete') warnings.push(flagWarning(flag, t, refs))
  }
  if (omitted.length > 0) log.info({ stage: 'reconcile', reason: 'resolved_before_tonight', threads: omitted }, 'omitted old resolved threads')
  if (drops.length > 0) log.warn({ stage: 'ground_check', drops }, `dropped ${drops.length} unsupported model claims`)

  const tonightCount = [...g.sources.values()].filter((s) => place(s.ms, window) === 'tonight').length
  if (tonightCount === 0) warnings.push(`Nothing was logged for the night ending ${req.morningDate}. Verify the feed before assuming a quiet night.`)

  items.sort((a, b) => PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] || STATE_ORDER[a.state] - STATE_ORDER[b.state])
  const referenced = new Set(items.flatMap((i) => i.refs))
  const sources: Record<string, Source> = {}
  for (const id of referenced) sources[id] = toSource(g.sources.get(id)!)

  log.info(
    {
      stage: 'reconcile',
      items: items.length,
      byPriority: countBy(items, (i) => i.priority),
      byState: countBy(items, (i) => i.state),
      warnings: warnings.length,
    },
    'handover built',
  )
  return { ...base, items, sources, warnings, diagnostics: { droppedClaims: drops.length, unsummarised: uncovered.length } }
}

async function analyze(llm: LlmClient, req: HandoverRequest, events: HandoverRequest['events'], log: Logger, retryDelayMs: number): Promise<Analysis> {
  const user = buildUserPrompt(events, req.proseText, req.hotel.name, req.morningDate)
  let lastError: unknown
  for (let attempt = 1; attempt <= 2; attempt++) {
    const started = Date.now()
    try {
      const raw = await llm.complete({ system: SYSTEM_PROMPT, user, jsonSchema: ANALYSIS_JSON_SCHEMA })
      const parsed = AnalysisSchema.safeParse(safeJson(raw))
      log.info({ stage: 'llm_call', attempt, model: llm.model, latencyMs: Date.now() - started, ok: parsed.success }, 'model call')
      if (parsed.success) return parsed.data
      lastError = new LlmError(`model output failed schema: ${parsed.error.issues.slice(0, 3).map((i) => i.path.join('.')).join(', ')}`)
      log.warn({ stage: 'llm_call', attempt, reason: 'schema_mismatch', rawPreview: raw.slice(0, 500) }, 'model output rejected')
    } catch (err) {
      if (err instanceof LlmQuotaError) throw err // retrying burns more quota
      if (err instanceof LlmUnavailableError) {
        log.warn({ stage: 'llm_call', attempt, reason: err.message, latencyMs: Date.now() - started }, 'provider unavailable')
        if (attempt === 2) throw err
        await new Promise((r) => setTimeout(r, retryDelayMs))
        continue
      }
      if (!(err instanceof LlmError)) throw err
      lastError = err
      log.warn({ stage: 'llm_call', attempt, reason: err.message, latencyMs: Date.now() - started }, 'model call failed')
    }
  }
  throw lastError
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

function pickFlag(candidates: (HandoverItem['flag'] | undefined)[]): HandoverItem['flag'] | undefined {
  return FLAG_PRECEDENCE.find((f) => candidates.includes(f))
}

function flagWarning(flag: NonNullable<HandoverItem['flag']>, t: GroundedThread, refs: GroundedSource[]): string {
  const where = refs.map((r) => r.id).join(', ')
  switch (flag) {
    case 'untrusted_instruction':
      return `Instructions found inside logged text (${where}) were not followed; review manually.`
    case 'conflict':
      return `Records disagree or the issue reopened (${where}); check before acting.`
    case 'ambiguous_date':
      return `Relative date wording in ${where} makes a date unclear; confirm it with the guest or booking.`
    default:
      return `Check ${where}.`
  }
}

function toSource(s: GroundedSource): Source {
  return {
    text: s.text,
    kind: s.kind,
    ...(s.timestamp ? { timestamp: s.timestamp } : {}),
    ...(s.room !== undefined ? { room: s.room } : {}),
    ...(s.morningDate ? { morningDate: s.morningDate } : {}),
    ...(s.translation ? { translation: s.translation } : {}),
  }
}

function countBy<T>(xs: T[], key: (x: T) => string): Record<string, number> {
  const out: Record<string, number> = {}
  for (const x of xs) out[key(x)] = (out[key(x)] ?? 0) + 1
  return out
}
