import type { GroundedSource, GroundedThread } from './ground.js'
import type { State } from './schema.js'
import { place, type ShiftWindow } from './shift.js'

/**
 * Whether `resolver` can close `open`: same room, or the resolver names no room
 * and the open entry is room-less or prose (prose rooms are often just a
 * location hint, e.g. "corridor near 215").
 */
function closes(resolver: GroundedSource, open: GroundedSource): boolean {
  if (resolver.ms <= open.ms) return false
  if ((resolver.room ?? '') === (open.room ?? '')) return true
  return !resolver.room && open.kind === 'prose'
}

/**
 * A thread is open if any open source in it is not closed by a later resolved
 * source (see `closes`). So a resolved entry the model groups in by mistake,
 * e.g. a routine check-in for another room, cannot close an unrelated open
 * issue. "info" sources never open or close anything.
 */
export function isOpen(refs: GroundedSource[]): boolean {
  const opens = refs.filter((s) => s.status === 'open')
  const resolvers = refs.filter((s) => s.status === 'resolved')
  return opens.some((o) => !resolvers.some((r) => closes(r, o)))
}

/** A resolved entry followed by an open one in the same thread: records disagree, or the issue reopened. */
export function hasStatusReversal(refs: GroundedSource[]): boolean {
  const sorted = [...refs].sort((a, b) => a.ms - b.ms)
  const firstResolved = sorted.findIndex((s) => s.status === 'resolved')
  return firstResolved >= 0 && sorted.slice(firstResolved + 1).some((s) => s.status === 'open')
}

/**
 * State comes from timestamps and statuses only, never from the model:
 *  - no ref tonight, still open            → still_open
 *  - no ref tonight, resolved              → dropped (old news, see DECISIONS.md)
 *  - every ref tonight                     → new_tonight
 *  - open before tonight, resolved tonight → newly_resolved
 *  - open before tonight, open now         → still_open (tonight's ref is an update)
 *  - resolved before, reopened tonight     → still_open
 *  - resolved before, touched tonight      → resolved_earlier
 * `forceOpen` keeps an unconfirmed thread (flagged incomplete or conflicting) open.
 */
export function threadState(refs: GroundedSource[], w: ShiftWindow, forceOpen = false): State | null {
  const before = refs.filter((s) => place(s.ms, w) === 'before')
  const tonight = refs.filter((s) => place(s.ms, w) === 'tonight')
  const openNow = forceOpen || isOpen(refs)
  if (tonight.length === 0) return openNow ? 'still_open' : null
  if (before.length === 0) return 'new_tonight'
  const wasOpen = isOpen(before)
  if (openNow) return 'still_open'
  return wasOpen ? 'newly_resolved' : 'resolved_earlier'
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
