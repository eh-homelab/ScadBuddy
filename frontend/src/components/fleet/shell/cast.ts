/**
 * #11495 — a recording as the player reads it: asciicast v3
 * (https://docs.asciinema.org/manual/asciicast/v3/), a JSON header line, then an event per line,
 * `[seconds since the event before, code, data]`. The text is untrusted: its output goes only
 * to a terminal emulator, and its marks and typed input show as plain text.
 */

/** `o` output, `i` typed input, `r` a resize, `m` a marker, `x` the exit status. */
export type CastCode = 'o' | 'i' | 'r' | 'm' | 'x'

export interface CastEvent {
  /** Seconds since the start. */
  at: number
  code: CastCode
  data: string
}

export interface Cast {
  cols: number
  rows: number
  events: CastEvent[]
}

const CODES: readonly string[] = ['o', 'i', 'r', 'm', 'x']
const SIZE_MAX = 1000
const size = (value: unknown, fallback: number) => (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= SIZE_MAX ? value : fallback)

/** The recording, or undefined when `text` has no asciicast v3 header. A line that is no event is left out. */
export function parseCast(text: string): Cast | undefined {
  const lines = text.split('\n')
  let header: { version?: unknown; term?: { cols?: unknown; rows?: unknown } } | null
  try {
    header = JSON.parse(lines[0] ?? '') as typeof header
  } catch {
    return undefined
  }
  if (header?.version !== 3) return undefined
  const events: CastEvent[] = []
  let at = 0
  for (const line of lines.slice(1)) {
    if (line === '' || line.startsWith('#')) continue
    let event: unknown
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (!Array.isArray(event)) continue
    const [interval, code, data] = event as unknown[]
    if (typeof interval !== 'number' || !Number.isFinite(interval) || interval < 0 || typeof code !== 'string' || !CODES.includes(code) || typeof data !== 'string') continue
    at += interval
    events.push({ at, code: code as CastCode, data })
  }
  return { cols: size(header.term?.cols, 80), rows: size(header.term?.rows, 24), events }
}

/** The same events with each pause longer than `most` seconds cut to it. */
export function shortened(events: readonly CastEvent[], most: number): CastEvent[] {
  let before = 0
  let at = 0
  return events.map((event) => {
    at += Math.min(event.at - before, most)
    before = event.at
    return { ...event, at }
  })
}

export const durationOf = (events: readonly CastEvent[]) => events.at(-1)?.at ?? 0

/** A resize event's size, or undefined. */
export function sizeOf(data: string): { cols: number; rows: number } | undefined {
  const [, cols, rows] = /^(\d{1,4})x(\d{1,4})$/.exec(data) ?? []
  const parsed = { cols: size(Number(cols), 0), rows: size(Number(rows), 0) }
  return parsed.cols && parsed.rows ? parsed : undefined
}

const KEYS: Record<string, string> = {
  '\r': '⏎',
  '\n': '⏎',
  '\t': '⇥',
  '\x7f': '⌫',
  '\x1b[A': '↑',
  '\x1b[B': '↓',
  '\x1b[C': '→',
  '\x1b[D': '←',
  '\x1bOA': '↑',
  '\x1bOB': '↓',
  '\x1bOC': '→',
  '\x1bOD': '←',
  '\x1b': '⎋',
}

/** Typed bytes as a person reads them: Enter as ⏎, an arrow as an arrow, Ctrl-C as ^C. */
export function keysText(data: string): string {
  // eslint-disable-next-line no-control-regex
  return data.replace(/\x1b[[O][ABCD]|[\x00-\x1f\x7f]/g, (key) => KEYS[key] ?? `^${String.fromCharCode(key.charCodeAt(0) + 64)}`)
}

/** The last `most` characters typed up to `at`, as a person reads them. `inputs` are the `i` events, in order. */
export function typedUntil(inputs: readonly CastEvent[], at: number, most: number): string {
  let [from, to] = [0, inputs.length]
  while (from < to) {
    const middle = (from + to) >> 1
    if (inputs[middle]!.at <= at) from = middle + 1
    else to = middle
  }
  let data = ''
  // A key is at most three characters, and shows as at least one.
  for (let n = from - 1; n >= 0 && data.length < 3 * most; n--) data = inputs[n]!.data + data
  return keysText(data).slice(-most)
}

/** Seconds as m:ss, or h:mm:ss. */
export function clockText(seconds: number): string {
  const whole = Math.floor(seconds)
  const [h, m, s] = [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60]
  const two = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`
}
