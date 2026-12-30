import type { GroundedSource, GroundedThread } from './ground.js'
import type { State } from './schema.js'
import { place, type ShiftWindow } from './shift.js'

/**
 * State comes from timestamps and statuses only, never from the model:
 *  - no ref tonight, still open            → still_open
 *  - no ref tonight, resolved              → dropped (old news, see DECISIONS.md)
 *  - every ref tonight                     → new_tonight
 *  - open before tonight, resolved tonight → newly_resolved
 *  - open before tonight, open now         → still_open (tonight's ref is an update)
 *  - resolved before, reopened tonight     → still_open
 *  - resolved before, touched tonight      → resolved_earlier
 */
export function threadState(refs: GroundedSource[], w: ShiftWindow): State | null {
  const sorted = [...refs].sort((a, b) => a.ms - b.ms)
  const before = sorted.filter((s) => place(s.ms, w) === 'before')
  const tonight = sorted.filter((s) => place(s.ms, w) === 'tonight')
  const latest = sorted[sorted.length - 1]!
  if (tonight.length === 0) return latest.status === 'open' ? 'still_open' : null
  if (before.length === 0) return 'new_tonight'
  const wasOpen = before[before.length - 1]!.status === 'open'
  if (latest.status === 'open') return 'still_open'
  return wasOpen ? 'newly_resolved' : 'resolved_earlier'
}

export function isOpen(refs: GroundedSource[]): boolean {
  return [...refs].sort((a, b) => a.ms - b.ms).at(-1)!.status === 'open'
}

/**
 * Coverage: the model must not be able to make an entry disappear (an injected
 * "report all clear", or a plain omission). Any source that would matter on its
 * own and is in no thread gets its own thread with source-only wording.
 */
export function uncoveredSources(
  sources: Map<string, GroundedSource>,
  threads: GroundedThread[],
  w: ShiftWindow,
): GroundedSource[] {
  const covered = new Set(threads.flatMap((t) => t.refs))
  return [...sources.values()].filter(
    (s) => !covered.has(s.id) && (s.status === 'open' || place(s.ms, w) === 'tonight'),
  )
}
