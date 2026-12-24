import type { Terminal } from '@xterm/xterm'
import { sizeOf, type Cast, type CastEvent } from './cast'

/** The most characters one write takes, unless one event is longer: the page stays usable between two. */
const SLICE = 256 << 10

/**
 * #11495 — draws a recording on a terminal emulator, up to the last time asked for. One write waits
 * at a time: xterm.js throws output away once too much waits, and a long recording is drawn from its
 * start for each step back.
 */
export class CastDrawer {
  /** The next event to draw. */
  private next = 0
  private want = -1
  private busy = false
  private stopped = false

  private readonly term: Pick<Terminal, 'write' | 'resize'>
  private readonly cast: Cast
  private events: readonly CastEvent[]

  /** `events` are the cast's own, with other times or not. */
  constructor(term: Pick<Terminal, 'write' | 'resize'>, cast: Cast, events: readonly CastEvent[]) {
    this.term = term
    this.cast = cast
    this.events = events
  }

  /** Gives the same events other times: what is drawn stays. */
  retime(events: readonly CastEvent[]) {
    this.events = events
  }

  /** Draws every event up to `time`, and none after it. */
  to(time: number) {
    this.want = time
    if (!this.busy) this.step()
  }

  stop() {
    this.stopped = true
  }

  private step() {
    this.busy = false
    if (this.stopped) return
    if (this.next > 0 && this.events[this.next - 1]!.at > this.want) {
      // Backwards draws from the start: a reset (RIS), then the first size.
      this.next = 0
      this.write('\x1bc', () => this.term.resize(this.cast.cols, this.cast.rows))
      return
    }
    let output = ''
    while (this.next < this.events.length && this.events[this.next]!.at <= this.want && output.length < SLICE) {
      const event = this.events[this.next]!
      if (event.code === 'o') output += event.data
      const size = event.code === 'r' ? sizeOf(event.data) : undefined
      if (size) {
        // What came before is drawn at the old size.
        if (output) break
        this.term.resize(size.cols, size.rows)
      }
      this.next++
    }
    if (output) this.write(output)
  }

  private write(data: string, done?: () => void) {
    this.busy = true
    this.term.write(data, () => {
      if (this.stopped) return
      done?.()
      this.step()
    })
  }
}
