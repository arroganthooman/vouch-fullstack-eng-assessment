import type { Logger } from 'pino'
import { ANALYSIS_JSON_SCHEMA, AnalysisSchema, buildUserPrompt, SYSTEM_PROMPT, type Analysis } from './analysis.js'
import { fallbackText, ground, type GroundedSource, type GroundedThread } from './ground.js'
import { LlmError, type LlmClient } from './llm/client.js'
import { detectFlag, priorityFor } from './priority.js'
import { isOpen, threadState, uncoveredSources } from './reconcile.js'
import type { Handover, HandoverItem, HandoverRequest, Priority, Source, State } from './schema.js'
import { place, shiftWindow } from './shift.js'
import { parseOffset, parseTimestamp } from './time.js'

const FLAG_PRECEDENCE: NonNullable<HandoverItem['flag']>[] = ['untrusted_instruction', 'conflict', 'ambiguous_date', 'incomplete']
const PRIORITY_ORDER: Record<Priority, number> = { act: 0, pending: 1, fyi: 2 }
const STATE_ORDER: Record<State, number> = { new_tonight: 0, still_open: 1, newly_resolved: 2, resolved_earlier: 3 }

export async function generateHandover(req: HandoverRequest, llm: LlmClient, log: Logger): Promise<Handover> {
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
    return { ...base, items: [], sources: {}, warnings: [warning] }
  }

  const analysis = await analyze(llm, req, inScope, log)
  const g = ground({
    events: inScope,
    proseText: req.proseText,
    analysis,
    morningDate: req.morningDate,
    offsetMinutes: offset,
    endMs: window.endMs,
  })
  if (g.drops.length > 0) log.warn({ stage: 'ground_check', drops: g.drops }, `dropped ${g.drops.length} unsupported model claims`)

  const warnings = [...g.warnings]
  const threads: GroundedThread[] = [...g.threads]
  const uncovered = uncoveredSources(g.sources, threads, window)
  for (const s of uncovered) {
    threads.push({ refs: [s.id], text: fallbackText([s]), category: 'info', flag: 'incomplete', flagReason: 'not summarised by the model' })
  }
  if (uncovered.length > 0) {
    log.warn({ stage: 'reconcile', reason: 'uncovered_sources', refs: uncovered.map((s) => s.id) }, 'model left sources out')
    warnings.push(`${uncovered.length} entr${uncovered.length === 1 ? 'y was' : 'ies were'} not summarised automatically and are shown as logged.`)
  }

  const items: HandoverItem[] = []
  for (const t of threads) {
    const refs = t.refs.map((r) => g.sources.get(r)!)
    const state = threadState(refs, window)
    if (state === null) continue
    const flag = pickFlag(t.flag, detectFlag(refs))
    const open = isOpen(refs)
    const priority = priorityFor({ open, category: t.category, flag, refs })
    items.push({ text: t.text, priority, state, refs: t.refs, category: t.category, ...(flag ? { flag } : {}) })
    if (flag && flag !== 'incomplete') warnings.push(flagWarning(flag, t, refs))
  }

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
  return { ...base, items, sources, warnings }
}

async function analyze(llm: LlmClient, req: HandoverRequest, events: HandoverRequest['events'], log: Logger): Promise<Analysis> {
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
      if (!(err instanceof LlmError)) throw err // quota errors are not retried here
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

function pickFlag(model?: HandoverItem['flag'], detected?: HandoverItem['flag']): HandoverItem['flag'] | undefined {
  return FLAG_PRECEDENCE.find((f) => f === model || f === detected)
}

function flagWarning(flag: NonNullable<HandoverItem['flag']>, t: GroundedThread, refs: GroundedSource[]): string {
  const where = refs.map((r) => r.id).join(', ')
  switch (flag) {
    case 'untrusted_instruction':
      return `Instructions found inside logged text (${where}) were not followed; review manually.`
    case 'conflict':
      return `Sources disagree (${where})${t.flagReason ? `: ${t.flagReason}` : ''}`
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
