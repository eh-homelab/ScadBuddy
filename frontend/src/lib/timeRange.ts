export type TimeRange = { from: string; to: string }

export const DEFAULT_RANGE: TimeRange = { from: 'now-7d', to: 'now' }

/** No bound on either side: a list's range before one is picked (the picker's `anyTime`). */
export const ANY_TIME: TimeRange = { from: '', to: '' }

export const QUICK_RANGES: { from: string; to: string; label: string }[] = [
  { from: 'now-5m', to: 'now', label: 'Last 5 minutes' },
  { from: 'now-15m', to: 'now', label: 'Last 15 minutes' },
  { from: 'now-30m', to: 'now', label: 'Last 30 minutes' },
  { from: 'now-1h', to: 'now', label: 'Last 1 hour' },
  { from: 'now-3h', to: 'now', label: 'Last 3 hours' },
  { from: 'now-6h', to: 'now', label: 'Last 6 hours' },
  { from: 'now-12h', to: 'now', label: 'Last 12 hours' },
  { from: 'now-24h', to: 'now', label: 'Last 24 hours' },
  { from: 'now-2d', to: 'now', label: 'Last 2 days' },
  { from: 'now-7d', to: 'now', label: 'Last 7 days' },
  { from: 'now-30d', to: 'now', label: 'Last 30 days' },
  { from: 'now-90d', to: 'now', label: 'Last 90 days' },
  { from: 'now/d', to: 'now/d', label: 'Today' },
  { from: 'now-1d/d', to: 'now-1d/d', label: 'Yesterday' },
  { from: 'now/w', to: 'now/w', label: 'This week' },
]

const RECENT_KEY = 'scadbuddy.activity.recentRanges'
const RECENT_MAX = 5

const RELATIVE = /^now(?:([+-])(\d+)([smhdwMy]))?(?:\/([dwMy]))?$/
const ABSOLUTE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/

function addUnit(d: Date, sign: number, n: number, unit: string): Date {
  const k = sign * n
  switch (unit) {
    case 's':
      return new Date(d.getTime() + k * 1000)
    case 'm':
      return new Date(d.getTime() + k * 60_000)
    case 'h':
      return new Date(d.getTime() + k * 3_600_000)
  }
  const out = new Date(d)
  switch (unit) {
    case 'd':
      out.setDate(out.getDate() + k)
      break
    case 'w':
      out.setDate(out.getDate() + 7 * k)
      break
    case 'M':
    case 'y': {
      const day = out.getDate()
      out.setDate(1)
      if (unit === 'M') out.setMonth(out.getMonth() + k)
      else out.setFullYear(out.getFullYear() + k)
      const last = new Date(out.getFullYear(), out.getMonth() + 1, 0).getDate()
      out.setDate(Math.min(day, last))
      break
    }
  }
  return out
}

function startOf(d: Date, unit: string): Date {
  switch (unit) {
    case 'd':
      return new Date(d.getFullYear(), d.getMonth(), d.getDate())
    case 'w': {
      const sinceMonday = (d.getDay() + 6) % 7
      return new Date(d.getFullYear(), d.getMonth(), d.getDate() - sinceMonday)
    }
    case 'M':
      return new Date(d.getFullYear(), d.getMonth(), 1)
    default:
      return new Date(d.getFullYear(), 0, 1)
  }
}

function roundTo(d: Date, unit: string, edge: 'from' | 'to'): Date {
  const start = startOf(d, unit)
  if (edge === 'from') return start
  return new Date(addUnit(start, 1, 1, unit).getTime() - 1)
}

export function resolveTime(text: string, now: Date, edge: 'from' | 'to'): Date | null {
  const s = text.trim()
  const rel = RELATIVE.exec(s)
  if (rel) {
    let d = new Date(now)
    if (rel[1]) d = addUnit(d, rel[1] === '-' ? -1 : 1, Number(rel[2]), rel[3] ?? '')
    if (rel[4]) d = roundTo(d, rel[4], edge)
    return d
  }
  const abs = ABSOLUTE.exec(s)
  if (!abs) return null
  const [, y, mo, da, h, mi, sec, frac, zone] = abs
  let d = new Date(Number(y), Number(mo) - 1, Number(da))
  if (d.getMonth() !== Number(mo) - 1 || d.getDate() !== Number(da)) return null
  if (h === undefined) {
    if (edge === 'to') d = roundTo(d, 'd', 'to')
  } else if (Number(h) > 23 || Number(mi) > 59 || Number(sec ?? 0) > 59) {
    return null
  } else if (zone) {
    d = new Date(s.replace(' ', 'T'))
  } else {
    d = new Date(
      Number(y),
      Number(mo) - 1,
      Number(da),
      Number(h),
      Number(mi),
      Number(sec ?? 0),
      Math.round(Number(frac ?? 0) * 1000),
    )
  }
  return Number.isNaN(d.getTime()) ? null : d
}

export function resolveRange(
  range: TimeRange,
  now: Date,
): { since: string; until: string } | null {
  const from = resolveTime(range.from, now, 'from')
  const to = resolveTime(range.to, now, 'to')
  if (!from || !to || from.getTime() >= to.getTime()) return null
  return { since: from.toISOString(), until: to.toISOString() }
}

const sideFormat = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

function sideLabel(text: string, edge: 'from' | 'to'): string {
  if (RELATIVE.test(text.trim())) return text
  const d = resolveTime(text, new Date(), edge)
  return d ? sideFormat.format(d) : text
}

export function rangeLabel(range: TimeRange): string {
  const quick = QUICK_RANGES.find((q) => q.from === range.from && q.to === range.to)
  if (quick) return quick.label
  if (range.from === '' && range.to === '') return 'Any time'
  if (range.to === '') return `Since ${sideLabel(range.from, 'from')}`
  if (range.from === '') return `Until ${sideLabel(range.to, 'to')}`
  return `${sideLabel(range.from, 'from')} to ${sideLabel(range.to, 'to')}`
}

/**
 * A list's optional date range (the picker's `anyTime`): an empty side is open. Each side
 * resolved to a `Date`, or null when it is empty or does not resolve.
 */
export function resolveOpenRange(range: TimeRange, now: Date): { from: Date | null; to: Date | null } {
  return {
    from: range.from ? resolveTime(range.from, now, 'from') : null,
    to: range.to ? resolveTime(range.to, now, 'to') : null,
  }
}

/**
 * The range moved by its own width. A move later that reaches now ends at `now`, so the
 * range follows live updates again. A move earlier is never capped.
 */
export function shiftRange(range: TimeRange, direction: -1 | 1, now: Date): TimeRange {
  const from = resolveTime(range.from, now, 'from')
  const to = resolveTime(range.to, now, 'to')
  if (!from || !to) return range
  const width = to.getTime() - from.getTime()
  const delta = direction * width
  const newTo = to.getTime() + delta
  return {
    from: new Date(from.getTime() + delta).toISOString(),
    to: direction === 1 && newTo >= now.getTime() ? 'now' : new Date(newTo).toISOString(),
  }
}

export function zoomOut(range: TimeRange, now: Date): TimeRange {
  const from = resolveTime(range.from, now, 'from')
  const to = resolveTime(range.to, now, 'to')
  if (!from || !to) return range
  const width = to.getTime() - from.getTime()
  const centre = from.getTime() + width / 2
  const newFrom = new Date(centre - width)
  const newTo = centre + width
  return {
    from: newFrom.toISOString(),
    to: newTo >= now.getTime() ? 'now' : new Date(newTo).toISOString(),
  }
}

function isRange(v: unknown): v is TimeRange {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as TimeRange).from === 'string' &&
    typeof (v as TimeRange).to === 'string'
  )
}

export function readRecent(): TimeRange[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter(isRange).slice(0, RECENT_MAX) : []
  } catch {
    return []
  }
}

export function rememberRange(range: TimeRange): void {
  try {
    const rest = readRecent().filter((r) => r.from !== range.from || r.to !== range.to)
    const next = [{ from: range.from, to: range.to }, ...rest].slice(0, RECENT_MAX)
    localStorage.setItem(RECENT_KEY, JSON.stringify(next))
  } catch {
    // Storage can be blocked; the recent list is a convenience.
  }
}
