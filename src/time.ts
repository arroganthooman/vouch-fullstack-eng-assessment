// Strict date/time parsing. `new Date()` silently rolls 2026-02-30 into March,
// so every component is range-checked before a value is trusted.

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const OFFSET_RE = /^([+-])(\d{2}):(\d{2})$/
const TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/

function isRealDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return d <= daysInMonth
}

export function isValidDate(value: string): boolean {
  const m = DATE_RE.exec(value)
  if (!m) return false
  return isRealDate(Number(m[1]), Number(m[2]), Number(m[3]))
}

/** Offset like "+08:00" → minutes east of UTC, or null if malformed. */
export function parseOffset(value: string): number | null {
  const m = OFFSET_RE.exec(value)
  if (!m) return null
  const hours = Number(m[2])
  const minutes = Number(m[3])
  if (hours > 14 || minutes > 59) return null
  const sign = m[1] === '-' ? -1 : 1
  return sign * (hours * 60 + minutes)
}

/** ISO-8601 timestamp with an explicit offset → epoch ms, or null if invalid. */
export function parseTimestamp(value: string): number | null {
  const m = TIMESTAMP_RE.exec(value)
  if (!m) return null
  const [, y, mo, d, h, mi, s, tz] = m
  if (!isRealDate(Number(y), Number(mo), Number(d))) return null
  if (Number(h) > 23 || Number(mi) > 59 || Number(s ?? 0) > 59) return null
  if (tz !== 'Z' && parseOffset(tz!) === null) return null
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? null : ms
}

/** Epoch ms for `date` at `hh:mm` local time in a hotel at `offsetMinutes`. */
export function localToEpoch(date: string, hh: number, mm: number, offsetMinutes: number): number {
  const [y, mo, d] = date.split('-').map(Number) as [number, number, number]
  return Date.UTC(y, mo - 1, d, hh, mm) - offsetMinutes * 60_000
}
