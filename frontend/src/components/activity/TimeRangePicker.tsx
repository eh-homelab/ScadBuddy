import { useState } from 'react'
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
  QUICK_RANGES,
  type TimeRange,
  rangeLabel,
  readRecent,
  rememberRange,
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
}: {
  label: string
  edge: 'from' | 'to'
  value: string
  onChange: (v: string) => void
  error: string | null
}) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={`trp-${edge}`} className="text-xs text-muted-foreground">
        {label}
      </label>
      <div className="flex items-center gap-1">
        <Input
          id={`trp-${edge}`}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          aria-invalid={error ? true : undefined}
          className="h-8 font-mono text-xs"
        />
        <span className="relative inline-flex">
          <Button type="button" variant="outline" size="icon-sm" aria-label={`Pick ${label.toLowerCase()} date`} tabIndex={-1}>
            <CalendarIcon />
          </Button>
          <input
            type="datetime-local"
            aria-label={`${label} date and time`}
            value={toLocalInput(value, edge)}
            onChange={(e) => {
              if (e.target.value) onChange(e.target.value.replace('T', ' '))
            }}
            className="absolute inset-0 cursor-pointer opacity-0"
          />
        </span>
      </div>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  )
}

export function TimeRangePicker({
  value,
  onChange,
}: {
  value: TimeRange
  onChange: (next: TimeRange) => void
}) {
  const [open, setOpen] = useState(false)
  const [from, setFrom] = useState(value.from)
  const [to, setTo] = useState(value.to)
  const [error, setError] = useState<{ side: 'from' | 'to' | 'order'; text: string } | null>(null)
  const [query, setQuery] = useState('')
  const [recent, setRecent] = useState<TimeRange[]>([])

  const pick = (next: TimeRange) => {
    rememberRange(next)
    onChange(next)
    setOpen(false)
  }

  const apply = () => {
    const now = new Date()
    const f = resolveTime(from, now, 'from')
    const t = resolveTime(to, now, 'to')
    if (!f) return setError({ side: 'from', text: BAD_TIME })
    if (!t) return setError({ side: 'to', text: BAD_TIME })
    if (f.getTime() >= t.getTime()) return setError({ side: 'order', text: BAD_ORDER })
    setError(null)
    pick({ from: from.trim(), to: to.trim() })
  }

  const needle = query.trim().toLowerCase()
  const quick = QUICK_RANGES.filter((q) => q.label.toLowerCase().includes(needle))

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
        <PopoverContent align="start" className="flex w-[min(34rem,calc(100vw-2rem))] flex-col gap-3 sm:flex-row">
          <div className="flex flex-1 flex-col gap-2.5">
            <TimeField label="From" edge="from" value={from} onChange={setFrom} error={error?.side === 'from' ? error.text : null} />
            <TimeField label="To" edge="to" value={to} onChange={setTo} error={error?.side === 'to' ? error.text : null} />
            {error?.side === 'order' && (
              <p role="alert" className="text-xs text-destructive">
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
      <Button type="button" variant="outline" size="icon-sm" aria-label="Earlier" onClick={() => onChange(shiftRange(value, -1, new Date()))}>
        <ChevronLeftIcon />
      </Button>
      <Button type="button" variant="outline" size="icon-sm" aria-label="Later" onClick={() => onChange(shiftRange(value, 1, new Date()))}>
        <ChevronRightIcon />
      </Button>
      <Button type="button" variant="outline" size="icon-sm" aria-label="Zoom out" onClick={() => onChange(zoomOut(value, new Date()))}>
        <ZoomOutIcon />
      </Button>
    </div>
  )
}
