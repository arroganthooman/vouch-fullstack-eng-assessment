import { localToEpoch } from './time.js'

export const SHIFT_END_HOUR = 7

export interface ShiftWindow {
  /** Exclusive: the previous morning's 07:00. */
  startMs: number
  /** Inclusive: the requested morning's 07:00. */
  endMs: number
}

/**
 * The shift that ends at 07:00 hotel time on `morningDate`. A 24-hour window
 * ending at handover is used instead of a strict 23:00 start, so a late-evening
 * entry logged at 22:30 still counts as tonight rather than vanishing.
 */
export function shiftWindow(morningDate: string, offsetMinutes: number): ShiftWindow {
  const endMs = localToEpoch(morningDate, SHIFT_END_HOUR, 0, offsetMinutes)
  return { startMs: endMs - 24 * 60 * 60_000, endMs }
}

export type Placement = 'before' | 'tonight' | 'after'

export function place(ms: number, w: ShiftWindow): Placement {
  if (ms <= w.startMs) return 'before'
  if (ms <= w.endMs) return 'tonight'
  return 'after'
}
