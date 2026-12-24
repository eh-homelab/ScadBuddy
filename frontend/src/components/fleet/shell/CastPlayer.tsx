import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { PauseIcon, PlayIcon } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Slider } from '@/components/ui/slider'
import { Switch } from '@/components/ui/switch'
import { TERMINAL_BG, TERMINAL_FG, terminalColors } from '../session/terminalColors'
import { clockText, durationOf, keysText, shortened, sizeOf, type Cast } from './cast'

/** The longest pause, in seconds, while "Shorten pauses" is on. */
export const PAUSE_MAX = 1
const SPEEDS = ['1', '2', '4', '8'] as const
/** How many typed characters the line under the terminal shows. */
const TYPED_SHOWN = 160

/**
 * #11495 — plays a recorded shell in the page's own xterm.js, which the live terminal uses too, so
 * it looks as it did. It opens at the end, so what the shell last showed is there at once; Play
 * then starts over. The recording is untrusted text: it goes to the emulator only, which has no
 * input and whose answers go nowhere.
 */
export function CastPlayer({ cast, hostname }: { cast: Cast; hostname: string }) {
  const id = useId()
  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  // The next event to draw, while `at` is the time shown.
  const nextRef = useRef(0)
  // The events whose end the terminal showed first.
  const drawnRef = useRef<Cast['events'] | null>(null)
  const [short, setShort] = useState(true)
  const [speed, setSpeed] = useState<string>('1')
  const [playing, setPlaying] = useState(false)
  const events = useMemo(() => (short ? shortened(cast.events, PAUSE_MAX) : cast.events), [cast, short])
  const end = durationOf(events)
  const [at, setAt] = useState(end)

  /** Draws every event up to `time` that is not drawn yet. The sizes go through the emulator's queue, in order with the output. */
  const drawTo = useCallback(
    (time: number) => {
      const term = termRef.current
      if (!term) return
      let output = ''
      const flush = () => {
        if (output) term.write(output)
        output = ''
      }
      for (; nextRef.current < events.length && events[nextRef.current]!.at <= time; nextRef.current++) {
        const event = events[nextRef.current]!
        if (event.code === 'o') output += event.data
        const resized = event.code === 'r' ? sizeOf(event.data) : undefined
        if (resized) {
          flush()
          term.write('', () => term.resize(resized.cols, resized.rows))
        }
      }
      flush()
    },
    [events],
  )

  const showAt = useCallback(
    (time: number) => {
      const term = termRef.current
      // Backwards draws from the start: a reset (RIS) in order with what still waits to be drawn.
      if (term && nextRef.current > 0 && events[nextRef.current - 1]!.at > time) {
        nextRef.current = 0
        term.write('\x1bc', () => term.resize(cast.cols, cast.rows))
      }
      drawTo(time)
      setAt(time)
    },
    [cast, drawTo, events],
  )

  useEffect(() => {
    const container = containerRef.current!
    const term = new Terminal({
      cols: cast.cols,
      rows: cast.rows,
      disableStdin: true,
      cursorInactiveStyle: 'outline',
      scrollback: 5000,
      fontFamily: getComputedStyle(container).fontFamily || 'monospace',
      fontSize: 13,
      theme: { background: TERMINAL_BG, foreground: TERMINAL_FG, cursor: TERMINAL_FG },
    })
    term.open(container)
    termRef.current = term
    nextRef.current = 0
    drawnRef.current = null
    return () => {
      termRef.current = null
      term.dispose()
    }
  }, [cast])

  // A new recording, or other times for its events, shows its end.
  useEffect(() => {
    if (drawnRef.current === events) return
    drawnRef.current = events
    setPlaying(false)
    showAt(durationOf(events))
  }, [events, showAt])

  useEffect(() => {
    if (!playing) return
    let frame = 0
    let last: number | undefined
    let time = at
    const step = (now: number) => {
      time = Math.min(end, time + ((now - (last ?? now)) / 1000) * Number(speed))
      last = now
      showAt(time)
      if (time >= end) setPlaying(false)
      else frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frame)
    // `at` moves with each frame: the loop reads it only when it starts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, speed, end, showAt])

  const toggle = () => {
    if (!playing && at >= end) showAt(0)
    setPlaying((was) => !was)
  }

  const typed = useMemo(() => cast.events.some((event) => event.code === 'i'), [cast])
  const marks = events.filter((event) => event.code === 'm')
  const typedNow = typed
    ? keysText(
        events
          .filter((event) => event.code === 'i' && event.at <= at)
          .map((event) => event.data)
          .join(''),
      ).slice(-TYPED_SHOWN)
    : ''
  return (
    <div className="flex flex-col gap-2">
      <div role="region" aria-label={`Recording on ${hostname}`} className="overflow-x-auto rounded-sb p-2 font-mono" style={terminalColors}>
        <div ref={containerRef} className="w-fit" />
      </div>
      {typed && (
        <p className="flex min-w-0 items-baseline gap-2 text-xs">
          <span className="shrink-0 text-muted-foreground">Typed</span>
          <span className="truncate font-mono" data-testid="typed">
            {typedNow || 'nothing yet'}
          </span>
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" variant="outline" size="sm" disabled={end === 0} onClick={toggle}>
          {playing ? <PauseIcon aria-hidden="true" /> : <PlayIcon aria-hidden="true" />}
          {playing ? 'Pause' : 'Play'}
        </Button>
        <Slider
          thumbLabel="Position"
          className="min-w-32 flex-1"
          min={0}
          max={Math.max(end, 0.1)}
          step={0.1}
          value={[at]}
          onValueChange={([to]) => {
            setPlaying(false)
            // The thumb's steps stop short of an end between two of them.
            showAt(to! + 0.1 > end ? end : to!)
          }}
        />
        <span className="text-xs text-muted-foreground tabular-nums">
          {clockText(at)} of {clockText(end)}
        </span>
        <Select value={speed} onValueChange={setSpeed}>
          <SelectTrigger size="sm" aria-label="Speed">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SPEEDS.map((each) => (
              <SelectItem key={each} value={each}>
                {each}x
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Label htmlFor={`${id}-short`} className="gap-2 text-xs font-normal text-muted-foreground">
          <Switch id={`${id}-short`} size="sm" checked={short} onCheckedChange={setShort} />
          Shorten pauses
        </Label>
      </div>
      {marks.length > 0 && (
        <ul aria-label="Marks" className="flex flex-wrap gap-1.5 text-xs">
          {marks.map((mark, index) => (
            <li key={index}>
              <Button type="button" variant="ghost" size="xs" onClick={() => (setPlaying(false), showAt(mark.at))}>
                {clockText(mark.at)}: {mark.data}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
