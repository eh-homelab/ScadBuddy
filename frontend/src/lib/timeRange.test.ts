import { beforeEach, describe, expect, it } from 'vitest'
import {
  ANY_TIME,
  DEFAULT_RANGE,
  QUICK_RANGES,
  rangeLabel,
  readRecent,
  rememberRange,
  resolveOpenRange,
  resolveRange,
  resolveTime,
  shiftRange,
  zoomOut,
} from './timeRange'

// Local constructors keep every expectation independent of the machine's zone.
const now = new Date(2026, 11, 1, 12, 0, 0)
const at = (h: number, m = 0, d = 1) => new Date(2026, 11, d, h, m, 0)

describe('resolveTime', () => {
  it('resolves now and offsets', () => {
    expect(resolveTime('now', now, 'from')).toEqual(now)
    expect(resolveTime('now-6h', now, 'from')).toEqual(at(6))
    expect(resolveTime('now+30m', now, 'to')).toEqual(at(12, 30))
    expect(resolveTime('now-90s', now, 'from')).toEqual(new Date(2026, 11, 1, 11, 58, 30))
    expect(resolveTime('now-2d', now, 'from')).toEqual(new Date(2026, 10, 29, 12))
    expect(resolveTime('now-1M', now, 'from')).toEqual(new Date(2026, 10, 1, 12))
    expect(resolveTime('now-1y', now, 'from')).toEqual(new Date(2025, 11, 1, 12))
  })

  it('rounds to the start for from and the end for to', () => {
    expect(resolveTime('now/d', now, 'from')).toEqual(at(0))
    expect(resolveTime('now/d', now, 'to')).toEqual(new Date(2026, 11, 1, 23, 59, 59, 999))
    expect(resolveTime('now-1d/d', now, 'from')).toEqual(new Date(2026, 10, 30))
    expect(resolveTime('now/M', now, 'from')).toEqual(new Date(2026, 11, 1))
    expect(resolveTime('now/y', now, 'to')).toEqual(new Date(2026, 11, 31, 23, 59, 59, 999))
  })

  it('starts weeks on Monday', () => {
    // 2026-12-01 is a Tuesday.
    expect(resolveTime('now/w', now, 'from')).toEqual(new Date(2026, 10, 30))
    expect(resolveTime('now/w', now, 'to')).toEqual(new Date(2026, 11, 6, 23, 59, 59, 999))
    const sunday = new Date(2026, 11, 6, 10)
    expect(resolveTime('now/w', sunday, 'from')).toEqual(new Date(2026, 10, 30))
  })

  it('reads absolute times', () => {
    expect(resolveTime('2026-12-01 09:00', now, 'from')).toEqual(at(9))
    expect(resolveTime('2026-12-01T09:00', now, 'from')).toEqual(at(9))
    expect(resolveTime('2026-12-01T09:00:00Z', now, 'from')).toEqual(new Date('2026-12-01T09:00:00Z'))
    expect(resolveTime('2026-12-01', now, 'from')).toEqual(at(0))
  })

  it('keeps fractional seconds', () => {
    expect(resolveTime('2026-12-01T09:00:01.250', now, 'from')).toEqual(new Date(2026, 11, 1, 9, 0, 1, 250))
  })

  it('returns null for garbage', () => {
    expect(resolveTime('garbage', now, 'from')).toBeNull()
    expect(resolveTime('', now, 'from')).toBeNull()
    expect(resolveTime('now-6x', now, 'from')).toBeNull()
    expect(resolveTime('now/h', now, 'from')).toBeNull()
    expect(resolveTime('2026-13-45', now, 'from')).toBeNull()
  })
})

describe('resolveTime calendar edges', () => {
  it('clamps month and year steps to the last day', () => {
    expect(resolveTime('now-1M', new Date(2026, 2, 31, 12), 'from')).toEqual(new Date(2026, 1, 28, 12))
    expect(resolveTime('now-1y', new Date(2028, 1, 29, 12), 'from')).toEqual(new Date(2027, 1, 28, 12))
  })

  it('steps hours by elapsed time in any zone', () => {
    expect(resolveTime('now-6h', now, 'from')?.getTime()).toBe(now.getTime() - 6 * 3600e3)
    expect(resolveTime('now+90m', now, 'to')?.getTime()).toBe(now.getTime() + 90 * 60e3)
  })

  it('steps hours by elapsed time across a DST change', () => {
    const saved = process.env.TZ
    process.env.TZ = 'America/New_York'
    try {
      const at = new Date('2026-03-08T12:00:00Z')
      expect(resolveTime('now-12h', at, 'from')!.getTime()).toBe(at.getTime() - 12 * 3600e3)
    } finally {
      if (saved === undefined) delete process.env.TZ
      else process.env.TZ = saved
    }
  })

  it('rejects an absolute time that would roll over', () => {
    expect(resolveTime('2026-02-31 09:00', now, 'from')).toBeNull()
    expect(resolveTime('2026-12-01T24:00', now, 'from')).toBeNull()
  })

  it('labels a date-only end at the end of its day', () => {
    expect(rangeLabel({ from: 'now-1h', to: '2026-12-01' })).toBe('now-1h to Dec 1, 23:59')
  })
})

describe('resolveRange', () => {
  it('returns ISO strings', () => {
    expect(resolveRange({ from: 'now-1h', to: 'now' }, now)).toEqual({
      since: at(11).toISOString(),
      until: at(12).toISOString(),
    })
  })

  it('is null when a side fails or the range is empty', () => {
    expect(resolveRange({ from: 'now', to: 'now-1h' }, now)).toBeNull()
    expect(resolveRange({ from: 'now', to: 'now' }, now)).toBeNull()
    expect(resolveRange({ from: 'x', to: 'now' }, now)).toBeNull()
    expect(resolveRange({ from: 'now-1h', to: 'x' }, now)).toBeNull()
  })

  it('has a default of the last 7 days', () => {
    expect(DEFAULT_RANGE).toEqual({ from: 'now-7d', to: 'now' })
  })
})

describe('shiftRange and zoomOut', () => {
  it('shifts back and forward by the width', () => {
    const back = shiftRange({ from: 'now-1h', to: 'now' }, -1, now)
    expect(back).toEqual({ from: at(10).toISOString(), to: at(11).toISOString() })
    const fwd = shiftRange({ from: 'now-3h', to: 'now-2h' }, 1, now)
    expect(fwd).toEqual({ from: at(10).toISOString(), to: at(11).toISOString() })
  })

  it('caps a forward shift that reaches now to now, so the range follows live updates', () => {
    expect(shiftRange({ from: 'now-2h', to: 'now-1h' }, 1, now)).toEqual({ from: at(11).toISOString(), to: 'now' })
    const r = { from: at(4).toISOString(), to: at(10).toISOString() }
    expect(shiftRange(r, 1, now)).toEqual({ from: at(10).toISOString(), to: 'now' })
  })

  it('moves a range in the future earlier by its width, with no cap at now (#9801)', () => {
    const future = { from: at(14).toISOString(), to: at(15).toISOString() }
    expect(shiftRange(future, -1, now)).toEqual({ from: at(13).toISOString(), to: at(14).toISOString() })
  })

  it('leaves an unresolved range alone', () => {
    const bad = { from: 'x', to: 'now' }
    expect(shiftRange(bad, -1, now)).toEqual(bad)
    expect(zoomOut(bad, now)).toEqual(bad)
  })

  it('doubles the width about the centre and caps to at now', () => {
    expect(zoomOut({ from: 'now-1h', to: 'now' }, now)).toEqual({
      from: at(10, 30).toISOString(),
      to: 'now',
    })
  })

  it('keeps an absolute end that is in the past', () => {
    const r = { from: at(8).toISOString(), to: at(10).toISOString() }
    expect(zoomOut(r, now)).toEqual({ from: at(7).toISOString(), to: at(11).toISOString() })
  })
})

describe('rangeLabel', () => {
  it('names a quick range', () => {
    expect(rangeLabel({ from: 'now-24h', to: 'now' })).toBe('Last 24 hours')
    expect(rangeLabel({ from: 'now/d', to: 'now/d' })).toBe('Today')
  })

  it('joins two sides otherwise', () => {
    expect(rangeLabel({ from: 'now-2h', to: 'now-1h' })).toBe('now-2h to now-1h')
  })

  it('formats an absolute side locally', () => {
    expect(rangeLabel({ from: at(9).toISOString(), to: 'now' })).toBe('Dec 1, 09:00 to now')
  })

  it('lists the quick ranges', () => {
    expect(QUICK_RANGES.map((q) => q.label)).toEqual([
      'Last 5 minutes',
      'Last 15 minutes',
      'Last 30 minutes',
      'Last 1 hour',
      'Last 3 hours',
      'Last 6 hours',
      'Last 12 hours',
      'Last 24 hours',
      'Last 2 days',
      'Last 7 days',
      'Last 30 days',
      'Last 90 days',
      'Today',
      'Yesterday',
      'This week',
    ])
  })
})

describe('recent ranges', () => {
  beforeEach(() => localStorage.clear())

  it('keeps newest first, unique, at most 5', () => {
    expect(readRecent()).toEqual([])
    for (let i = 1; i <= 6; i++) rememberRange({ from: `now-${i}h`, to: 'now' })
    rememberRange({ from: 'now-4h', to: 'now' })
    expect(readRecent().map((r) => r.from)).toEqual(['now-4h', 'now-6h', 'now-5h', 'now-3h', 'now-2h'])
  })

  it('survives bad storage', () => {
    localStorage.setItem('scadbuddy.activity.recentRanges', '{nope')
    expect(readRecent()).toEqual([])
  })
})

describe('an open range (#9487)', () => {
  it('names any time, and a range open on one side', () => {
    expect(rangeLabel(ANY_TIME)).toBe('Any time')
    expect(rangeLabel({ from: 'now-2h', to: '' })).toBe('Since now-2h')
    expect(rangeLabel({ from: '', to: 'now-1h' })).toBe('Until now-1h')
  })

  it('resolves each side, an empty one as open', () => {
    const now = new Date('2026-12-01T12:00:00Z')
    expect(resolveOpenRange({ from: 'now-1h', to: '' }, now)).toEqual({ from: new Date('2026-12-01T11:00:00Z'), to: null })
    expect(resolveOpenRange({ from: 'soon', to: 'now' }, now)).toEqual({ from: null, to: now })
  })
})
