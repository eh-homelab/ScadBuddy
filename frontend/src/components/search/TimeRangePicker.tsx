import { useEffect, useId, useRef, useState } from 'react'
import {
  CalendarIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ClockIcon,
  ZoomOutIcon,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  ANY_TIME,
  QUICK_RANGES,
  type TimeRange,
  rangeLabel,
  readRecent,
  rememberRange,
  resolveOpenRange,
  resolveTime,
  shiftRange,
  zoomOut,
} from '../../lib/timeRange'

const BAD_TIME = 'Enter a time like now-6h or 2026-12-01 09:00'
const BAD_ORDER = 'From must be before To'

const pad = (n: number) => String(n).padStart(2, '0')

function toText(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function toLocalInput(text: string, edge: 'from' | 'to'): string {
  const d = resolveTime(text, new Date(), edge)
  return d ? toText(d).replace(' ', 'T') : ''
}

function TimeField({
  label,
  edge,
  value,
  onChange,
  error,
  invalid,
  describedBy,
}: {
  label: string
  edge: 'from' | 'to'
  value: string
  onChange: (v: string) => void
  error: string | null
  invalid: boolean
  describedBy: string | undefined
}) {
  const inputId = useId()
  const errorId = useId()
  const pickerRef = useRef<HTMLInputElement>(null)
  // Where the browser refuses the native picker (no `showPicker`, or a SecurityError in a
  // cross-origin frame such as Bambuddy's), the date input itself shows beside the text.
  const [shown, setShown] = useState(false)
  const [focusShown, setFocusShown] = useState(0)
  useEffect(() => {
    if (focusShown) pickerRef.current?.focus()
  }, [focusShown])
  const openPicker = () => {
    const el = pickerRef.current
    if (!el) return
    try {
      if (typeof el.showPicker !== 'function') throw new Error('no picker')
      el.showPicker()
    } catch {
      setShown(true)
      setFocusShown((n) => n + 1)
    }
  }
  const described = [error ? errorId : undefined, describedBy].filter(Boolean).join(' ') || undefined
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={inputId} className="text-xs text-muted-foreground">
        {label}
      </label>
      <div className="flex items-center gap-1">
        <Input
          id={inputId}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          aria-invalid={invalid || error ? true : undefined}
          aria-describedby={described}
          className="h-8 font-mono text-xs"
        />
        <Button type="button" variant="outline" size="icon-sm" aria-label={`Pick ${label.toLowerCase()} date`} onClick={openPicker}>
          <CalendarIcon />
        </Button>
        {!shown && (
          <input
            ref={pickerRef}
            type="datetime-local"
            aria-hidden="true"
            tabIndex={-1}
            data-testid={`${edge}-date`}
            value={toLocalInput(value, edge)}
            onChange={(e) => {
              if (e.target.value) onChange(e.target.value.replace('T', ' '))
            }}
            className="pointer-events-none absolute size-0 opacity-0"
          />
        )}
      </div>
      {shown && (
        <Input
          ref={pickerRef}
          type="datetime-local"
          aria-label={`${label} date`}
          data-testid={`${edge}-date`}
          value={toLocalInput(value, edge)}
          onChange={(e) => {
            if (e.target.value) onChange(e.target.value.replace('T', ' '))
          }}
          className="h-8 font-mono text-xs"
        />
      )}
      {error && (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  )
}

/** The list scrolls: the range in force is in view as the picker opens. */
function scrollIntoView(el: HTMLElement | null) {
  el?.scrollIntoView?.({ block: 'nearest' })
}

/**
 * A Grafana-style time range: quick ranges, recently used ones, a typed From and To, and
 * buttons that move the range earlier or later and zoom out. With `anyTime` (a list that
 * shows every date until one is picked) either side may be empty, which is open, and
 * "Any time" is the first quick range; the move and zoom buttons show only while both
 * sides resolve.
 */
export function TimeRangePicker({
  value,
  onChange,
  anyTime = false,
}: {
  value: TimeRange
  onChange: (next: TimeRange) => void
  anyTime?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [from, setFrom] = useState(value.from)
  const [to, setTo] = useState(value.to)
  const [error, setError] = useState<{ side: 'from' | 'to' | 'order'; text: string } | null>(null)
  const orderId = useId()
  const [query, setQuery] = useState('')
  const [recent, setRecent] = useState<TimeRange[]>([])

  const pick = (next: TimeRange) => {
    // A range with an open side is a list's own; the shared recent list keeps whole ones.
    if (next.from && next.to) rememberRange(next)
    onChange(next)
    setOpen(false)
  }

  const clearSide = (side: 'from' | 'to') =>
    setError((e) => (e && (e.side === side || e.side === 'order') ? null : e))

  const apply = () => {
    const now = new Date()
    const open = (text: string) => anyTime && text.trim() === ''
    const f = resolveTime(from, now, 'from')
    const t = resolveTime(to, now, 'to')
    if (!f && !open(from)) return setError({ side: 'from', text: BAD_TIME })
    if (!t && !open(to)) return setError({ side: 'to', text: BAD_TIME })
    if (f && t && f.getTime() >= t.getTime()) return setError({ side: 'order', text: BAD_ORDER })
    setError(null)
    pick({ from: from.trim(), to: to.trim() })
  }

  const needle = query.trim().toLowerCase()
  const quick = [...(anyTime ? [{ ...ANY_TIME, label: 'Any time' }] : []), ...QUICK_RANGES].filter((q) =>
    q.label.toLowerCase().includes(needle),
  )
  const now = new Date()
  const sides = resolveOpenRange(value, now)
  const movable = !anyTime || (sides.from !== null && sides.to !== null)
  // As Grafana: a range that already ends at now has nothing later to show.
  const atNow = sides.to !== null && sides.to.getTime() >= now.getTime()

  return (
    <div className="inline-flex items-center gap-1">
      <Popover
        open={open}
        onOpenChange={(next) => {
          if (next) {
            setFrom(value.from)
            setTo(value.to)
            setError(null)
            setQuery('')
            setRecent(readRecent())
          }
          setOpen(next)
        }}
      >
        <PopoverTrigger asChild>
          <Button type="button" variant="outline" size="sm">
            <ClockIcon />
            {rangeLabel(value)}
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" collisionPadding={16} className="flex w-[min(34rem,calc(100vw-2rem))] max-h-[80vh] flex-col gap-3 overflow-y-auto sm:flex-row">
          <div className="flex flex-1 flex-col gap-2.5">
            <TimeField label="From" edge="from" value={from} onChange={(v) => { setFrom(v); clearSide('from') }} error={error?.side === 'from' ? error.text : null} invalid={error?.side === 'order'} describedBy={error?.side === 'order' ? orderId : undefined} />
            <TimeField label="To" edge="to" value={to} onChange={(v) => { setTo(v); clearSide('to') }} error={error?.side === 'to' ? error.text : null} invalid={error?.side === 'order'} describedBy={error?.side === 'order' ? orderId : undefined} />
            {error?.side === 'order' && (
              <p id={orderId} role="alert" className="text-xs text-destructive">
                {error.text}
              </p>
            )}
            <Button type="button" size="sm" onClick={apply}>
              Apply time range
            </Button>
            {recent.length > 0 && (
              <div className="flex flex-col gap-1">
                <h3 className="text-xs text-muted-foreground">Recently used</h3>
                <ul className="flex flex-col">
                  {recent.map((r) => (
                    <li key={`${r.from}|${r.to}`}>
                      <button
                        type="button"
                        onClick={() => pick(r)}
                        className="w-full rounded-md px-2 py-1 text-left font-mono text-xs hover:bg-muted"
                      >
                        {rangeLabel(r)}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
          <div className="flex flex-1 flex-col gap-1.5 sm:border-l sm:border-[var(--sb-line)] sm:pl-3">
            <Input
              type="search"
              aria-label="Search quick ranges"
              placeholder="Search quick ranges"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="h-8 text-xs"
            />
            <ul aria-label="Quick ranges" className="flex max-h-56 flex-col overflow-y-auto">
              {quick.map((q) => {
                const active = q.from === value.from && q.to === value.to
                return (
                  <li key={q.label}>
                    <button
                      ref={active ? scrollIntoView : undefined}
                      type="button"
                      aria-pressed={active}
                      onClick={() => pick({ from: q.from, to: q.to })}
                      className="w-full rounded-md px-2 py-1 text-left text-sm hover:bg-muted aria-pressed:font-medium aria-pressed:text-[var(--sb-accent)]"
                    >
                      {q.label}
                    </button>
                  </li>
                )
              })}
            </ul>
          </div>
        </PopoverContent>
      </Popover>
      {movable && (
        <>
      <Button type="button" variant="outline" size="icon-sm" aria-label="Earlier" onClick={() => onChange(shiftRange(value, -1, new Date()))}>
        <ChevronLeftIcon />
      </Button>
      <Button type="button" variant="outline" size="icon-sm" aria-label="Later" disabled={atNow} title={atNow ? 'The range already ends at now' : undefined} onClick={() => onChange(shiftRange(value, 1, new Date()))}>
        <ChevronRightIcon />
      </Button>
      <Button type="button" variant="outline" size="icon-sm" aria-label="Zoom out" onClick={() => onChange(zoomOut(value, new Date()))}>
        <ZoomOutIcon />
      </Button>
        </>
      )}
    </div>
  )
}
