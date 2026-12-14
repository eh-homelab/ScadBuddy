import { useEffect, useId, useRef, useState } from 'react'
import { RadioIcon, Undo2Icon } from 'lucide-react'
import { ApiError } from '../../api/client'
import { getFootage, listRecordings, type FootageSpan, type PrintRecording } from '../../api/printRecordings'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/** The windows the track can show, back from now. */
const WINDOWS = [
  { label: '1 h', ms: 3600_000 },
  { label: '6 h', ms: 6 * 3600_000 },
  { label: '24 h', ms: 24 * 3600_000 },
] as const

/** The steps back from the time the recorded view started from (or from now, when live). */
const STEPS = [
  { label: '1 min', ms: 60_000 },
  { label: '5 min', ms: 5 * 60_000 },
  { label: '30 min', ms: 30 * 60_000 },
] as const

/** How often the track reads the footage again while it is shown. */
export const TRACK_READ_MS = 60_000
/** How often the "minutes ago" label moves on. */
const CLOCK_TICK_MS = 15_000
/** How long the scrubber waits after the last move before it plays from there. */
export const SCRUB_SETTLE_MS = 500

function clock(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function ago(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  return `${hours} h ${minutes % 60} min ago`
}

type Track = { from: number; to: number; spans: FootageSpan[]; prints: PrintRecording[] }

/**
 * #7329 — the printer's footage of the last hour, 6 hours or day as a track under the camera,
 * with the prints on it. A pick on the track, or a step back, plays the footage from there
 * (`onRewind`) and "Back to live" returns to the live view. Footage the recorder did not keep
 * shows as a gap. `at` is the time the recorded view started from, or null while live.
 */
export function CameraRewind({
  printerId,
  at,
  onRewind,
  onLive,
}: {
  printerId: string
  at: Date | null
  onRewind: (from: Date) => void
  onLive: () => void
}) {
  const labelId = useId()
  const [windowMs, setWindowMs] = useState<number>(WINDOWS[1].ms)
  const [track, setTrack] = useState<Track | null>(null)
  const [readError, setReadError] = useState<string | null>(null)
  const [scrub, setScrub] = useState<number | null>(null)
  const settle = useRef<ReturnType<typeof setTimeout> | null>(null)
  // The clock the labels read, moved by each read of the track and by a tick.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS)
    return () => clearInterval(timer)
  }, [])

  useEffect(() => {
    let live = true
    const read = () => {
      const to = Date.now()
      const from = to - windowMs
      Promise.all([
        getFootage(printerId, new Date(from), new Date(to)),
        listRecordings({ printerId, limit: 50 }),
      ])
        .then(([footage, page]) => {
          if (!live) return
          const prints = page.items.filter(
            (rec) => Date.parse(rec.started_at) < to && (rec.ended_at === null || Date.parse(rec.ended_at) > from),
          )
          setTrack({ from, to, spans: footage.spans, prints })
          setNow(to)
          setReadError(null)
        })
        .catch((cause: unknown) => {
          if (live) setReadError(cause instanceof ApiError ? cause.detail : 'The footage could not be read.')
        })
    }
    read()
    const timer = setInterval(read, TRACK_READ_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [printerId, windowMs])

  useEffect(
    () => () => {
      if (settle.current) clearTimeout(settle.current)
    },
    [],
  )

  const play = (from: number) => {
    const now = Date.now()
    onRewind(new Date(Math.min(from, now - 5_000)))
  }
  const scrubTo = (value: number) => {
    setScrub(value)
    if (settle.current) clearTimeout(settle.current)
    settle.current = setTimeout(() => {
      settle.current = null
      setScrub(null)
      play(value)
    }, SCRUB_SETTLE_MS)
  }

  const position = scrub ?? at?.getTime() ?? track?.to ?? now
  const share = (value: number) => (track ? ((value - track.from) / (track.to - track.from)) * 100 : 0)
  const shown = at ? `Footage from ${clock(at.getTime())}, ${ago(now - at.getTime())}` : 'Live'

  return (
    <section aria-labelledby={labelId} className="mt-2 space-y-1.5" data-testid="camera-rewind">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h3 id={labelId} className="text-xs font-medium">
          Rewind
        </h3>
        <p className="sb-num text-xs text-muted-foreground" role="status" data-testid="camera-rewind-at">
          {scrub !== null ? `Go to ${clock(scrub)}` : shown}
        </p>
        <div className="ml-auto flex items-center gap-1" role="group" aria-label="Track length">
          {WINDOWS.map((choice) => (
            <Button
              key={choice.label}
              variant={choice.ms === windowMs ? 'secondary' : 'ghost'}
              size="sm"
              className="h-6 px-2 text-[11.5px]"
              aria-pressed={choice.ms === windowMs}
              onClick={() => setWindowMs(choice.ms)}
            >
              {choice.label}
            </Button>
          ))}
        </div>
      </div>

      {readError ? (
        <p className="text-xs text-muted-foreground">{readError}</p>
      ) : track === null ? (
        <div className="h-7 rounded bg-muted motion-safe:animate-pulse" aria-hidden="true" />
      ) : (
        <div className="relative h-7 rounded bg-muted has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring">
          {track.spans.map((span) => (
            <span
              key={span.from}
              aria-hidden="true"
              className="absolute inset-y-2 bg-primary/35"
              style={{ left: `${share(Date.parse(span.from))}%`, width: `${share(Date.parse(span.to)) - share(Date.parse(span.from))}%` }}
            />
          ))}
          {track.prints.map((rec) => {
            const start = Math.max(Date.parse(rec.started_at), track.from)
            const end = rec.ended_at === null ? track.to : Math.min(Date.parse(rec.ended_at), track.to)
            return (
              <span
                key={rec.id}
                aria-hidden="true"
                title={rec.subtask_name || 'Print'}
                className="absolute top-0 h-1.5 rounded-sm bg-primary"
                style={{ left: `${share(start)}%`, width: `max(2px, ${share(end) - share(start)}%)` }}
              />
            )
          })}
          <span
            aria-hidden="true"
            className={cn('absolute inset-y-0 w-0.5 -translate-x-1/2 bg-foreground', at === null && scrub === null && 'bg-ok')}
            style={{ left: `${Math.min(100, Math.max(0, share(position)))}%` }}
          />
          <input
            type="range"
            aria-label="Time to play from"
            aria-valuetext={clock(position)}
            min={track.from}
            max={track.to}
            step={10_000}
            value={Math.min(track.to, Math.max(track.from, position))}
            onChange={(event) => scrubTo(Number(event.target.value))}
            className="absolute inset-0 size-full cursor-pointer opacity-0"
          />
        </div>
      )}
      {track && (
        <div className="sb-num flex justify-between text-[10.5px] text-muted-foreground" aria-hidden="true">
          <span>{clock(track.from)}</span>
          <span>now</span>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1">
        {STEPS.map((step) => (
          <Button
            key={step.label}
            variant="outline"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => play((at?.getTime() ?? Date.now()) - step.ms)}
          >
            <Undo2Icon aria-hidden="true" />
            Back {step.label}
          </Button>
        ))}
        {at && (
          <Button size="sm" className="h-7 px-2 text-xs" onClick={onLive}>
            <RadioIcon aria-hidden="true" />
            Back to live
          </Button>
        )}
      </div>
    </section>
  )
}
