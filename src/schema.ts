import { z } from 'zod'
import { isValidDate, parseOffset, parseTimestamp } from './time.js'

export const EventSchema = z.looseObject({
  id: z.string().min(1),
  timestamp: z.string().refine((v) => parseTimestamp(v) !== null, {
    message: 'must be an ISO-8601 timestamp with offset, e.g. 2026-05-29T02:15:00+08:00',
  }),
  type: z.string().min(1),
  room: z.string().nullable().optional(),
  guest: z.string().nullable().optional(),
  description: z.string(),
  // Free string on purpose: unseen feeds may use other words. Normalized later.
  status: z.string().optional(),
})

export const HandoverRequestSchema = z
  .object({
    hotel: z.object({
      id: z.string().min(1),
      name: z.string().min(1),
      timezone: z.string().refine((v) => parseOffset(v) !== null, {
        message: 'must be a UTC offset like +08:00',
      }),
    }),
    events: z.array(EventSchema),
    proseText: z.string(),
    morningDate: z.string().refine(isValidDate, { message: 'must be a real date YYYY-MM-DD' }),
  })
  .superRefine((req, ctx) => {
    const seen = new Set<string>()
    req.events.forEach((e, i) => {
      if (seen.has(e.id)) {
        ctx.addIssue({ code: 'custom', path: ['events', i, 'id'], message: `duplicate event id ${e.id}` })
      }
      seen.add(e.id)
    })
  })

export type HandoverRequest = z.infer<typeof HandoverRequestSchema>
export type InputEvent = z.infer<typeof EventSchema>

export const PRIORITIES = ['act', 'pending', 'fyi'] as const
export const STATES = ['still_open', 'newly_resolved', 'new_tonight', 'resolved_earlier'] as const
export type Priority = (typeof PRIORITIES)[number]
export type State = (typeof STATES)[number]

export interface HandoverItem {
  text: string
  priority: Priority
  state: State
  refs: string[]
  category: string
  /** Set when sources disagree or an entry lacks key facts; the UI highlights it. */
  flag?: 'conflict' | 'incomplete' | 'ambiguous_date' | 'untrusted_instruction'
}

export interface Source {
  text: string
  kind: 'event' | 'prose'
  timestamp?: string
  room?: string | null
  /** For prose: which logged night the excerpt came from. */
  morningDate?: string
  /** Model translation of a non-English excerpt. Unverified; `text` is the evidence. */
  translation?: string
}

export interface Handover {
  morningDate: string
  hotelId: string
  shiftWindow: { start: string; end: string }
  items: HandoverItem[]
  sources: Record<string, Source>
  warnings: string[]
  /** Counts of model output the grounding checks rejected or had to fill in. Non-zero means degraded. */
  diagnostics: { droppedClaims: number; unsummarised: number }
}
