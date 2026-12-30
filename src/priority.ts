import type { Category } from './analysis.js'
import type { GroundedSource } from './ground.js'
import type { HandoverItem, Priority } from './schema.js'

// Priority is decided here, from the model's category plus hard floors that
// do not depend on the model at all (event types, source keywords, flags).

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

/** Money, compliance, safety and blocked-guest words in source text, for prose and unknown event types. */
const ACT_KEYWORDS_RE =
  /\b(passports?|deposits?|refunds?|charged?|charges|bill(s|ed|ing)?|payments?|invoices?|credit|damage fee|leak(s|ing)?|flood(ed|ing)?|smoke|fire|unwell|ambulance|injur(y|ed)|police|locked (in|out)|safe)\b|护照|押金|退款|收费|费用|漏水|火|烟|保险箱|救护车/i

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
  // An instruction-bearing note is surfaced for review, not escalated by the
  // category its own wording earns. Floors from the other evidence still apply.
  if (ACT_CATEGORIES.has(input.category) && input.flag !== 'untrusted_instruction') p = max(p, 'act')
  if (input.refs.some((r) => ACT_EVENT_TYPES.has(r.type))) p = max(p, 'act')
  if (input.refs.some((r) => !INSTRUCTION_RE.test(r.text) && ACT_KEYWORDS_RE.test(r.text))) p = max(p, 'act')
  if (input.flag === 'conflict' || input.flag === 'ambiguous_date') p = max(p, 'act')
  return p
}

// Deterministic flags. They back up the model and check its flags against the sources.

const INSTRUCTION_RE =
  /\b(ignore (all|any|previous|other|the above)|system (note|prompt|message)|handover tool|you are (an?|the) (ai|assistant|model)|mark (it|this|them)? ?(as )?approved|report (the night|everything) as)\b/i
const RELATIVE_DAY_RE = /\b(tomorrow|today|tonight|yesterday)\b|明天|明早|今天|今晚|昨天|besok|hari ini/i
const DEPARTURE_RE = /check(s|ing)?[ -]?out|checkout|leav(e|es|ing)|depart|flight|退房|离开|飞机/i

export function detectFlag(refs: GroundedSource[]): HandoverItem['flag'] | undefined {
  if (refs.some((r) => INSTRUCTION_RE.test(r.text))) return 'untrusted_instruction'
  if (refs.some((r) => RELATIVE_DAY_RE.test(r.text) && DEPARTURE_RE.test(r.text))) return 'ambiguous_date'
  return undefined
}

/** A model flag survives only if the sources can support it. */
export function supportedModelFlag(flag: HandoverItem['flag'], refs: GroundedSource[]): HandoverItem['flag'] | undefined {
  if (flag === 'ambiguous_date' && !refs.some((r) => RELATIVE_DAY_RE.test(r.text))) return undefined
  return flag
}

const RESOLUTION_CLAIM_RE = /\b(resolved|fixed|stopped|collected|settled|submitted|completed|approved|no (further )?action|all clear|nothing to (do|action))\b/gi
const NEGATION_RE = /\b(not|never|no|yet to|still|un\w*)\b[^.;]*$/i

/** True if the text claims something is done (without a nearby negation). */
export function claimsResolution(text: string): boolean {
  for (const m of text.matchAll(RESOLUTION_CLAIM_RE)) {
    const lead = text.slice(Math.max(0, m.index - 25), m.index)
    if (!NEGATION_RE.test(lead)) return true
  }
  return false
}
