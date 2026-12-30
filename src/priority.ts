import type { Category } from './analysis.js'
import type { GroundedSource } from './ground.js'
import type { HandoverItem, Priority } from './schema.js'

// Priority is decided here, from the model's category plus hard floors that
// do not depend on the model at all (event types, flags, keywords).

const ACT_CATEGORIES: ReadonlySet<Category> = new Set(['money', 'compliance', 'safety_health', 'guest_blocked', 'security'])

const ACT_EVENT_TYPES = new Set([
  'deposit_issue',
  'finance_note',
  'no_show',
  'damage_report',
  'compliance',
  'incident',
  'early_checkout_request',
  'check_in_issue',
])

const RANK: Record<Priority, number> = { fyi: 0, pending: 1, act: 2 }
const max = (a: Priority, b: Priority): Priority => (RANK[a] >= RANK[b] ? a : b)

export function priorityFor(input: {
  open: boolean
  category: Category
  flag: HandoverItem['flag']
  refs: GroundedSource[]
}): Priority {
  if (!input.open) return 'fyi'
  let p: Priority = 'pending'
  if (ACT_CATEGORIES.has(input.category)) p = max(p, 'act')
  if (input.refs.some((r) => ACT_EVENT_TYPES.has(r.type))) p = max(p, 'act')
  if (input.flag === 'conflict' || input.flag === 'ambiguous_date') p = max(p, 'act')
  // An untrusted instruction is surfaced for review, not escalated by its own wording.
  if (input.flag === 'untrusted_instruction') p = 'pending'
  return p
}

// Deterministic backups for model flags. They only ever add a flag.

const INSTRUCTION_RE =
  /\b(ignore (all|any|previous|other|the above)|system (note|prompt|message)|handover tool|you are (an?|the) (ai|assistant|model)|mark (it|this|them)? ?(as )?approved|report (the night|everything) as)\b/i
const RELATIVE_DAY_RE = /\b(tomorrow|today|tonight|yesterday)\b|明天|明早|今天|今晚|昨天|besok|hari ini/i
const DEPARTURE_RE = /check(s|ing)?[ -]?out|checkout|leav(e|es|ing)|depart|flight|退房|离开|飞机/i

export function detectFlag(refs: GroundedSource[]): HandoverItem['flag'] | undefined {
  if (refs.some((r) => INSTRUCTION_RE.test(r.text))) return 'untrusted_instruction'
  if (refs.some((r) => RELATIVE_DAY_RE.test(r.text) && DEPARTURE_RE.test(r.text))) return 'ambiguous_date'
  return undefined
}
