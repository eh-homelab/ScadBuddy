/**
 * #11899 — fingers on a remote desktop, for a touch screen with no mouse (a phone, the car):
 *
 *  - a tap clicks, two taps double-click, and press and hold is a right click;
 *  - one finger that moves drags with the left button held;
 *  - two fingers that move together turn the wheel, or move the view while it is zoomed in;
 *  - two fingers that spread or close zoom the view.
 *
 * It keeps no DOM: the stage hands it each touch and does what it asks.
 */
export interface Point {
  clientX: number
  clientY: number
}

export interface FingerActs {
  /** The pointer at `at`, with VNC's buttons held. */
  pointer: (at: Point, buttons: number) => void
  /** Two fingers moved by this many pixels, with their middle at `at`. */
  slide: (at: Point, dx: number, dy: number) => void
  /** Two fingers spread by `factor` since the last call, around `at`. */
  zoom: (at: Point, factor: number) => void
}

/** How long a still finger waits before it is a right click. */
export const HOLD_MS = 550
/** How far a finger moves before it drags, in CSS pixels: a tap on a bumpy road is still a tap. */
export const SLOP = 12
/** How far two fingers spread or close before they zoom. */
const PINCH = 24

const LEFT = 1
const RIGHT = 4

type Phase =
  | { is: 'none' }
  | { is: 'pressed'; id: number; from: Point; timer: ReturnType<typeof setTimeout> }
  | { is: 'dragging'; id: number; at: Point }
  | { is: 'two'; at: Point; spread: number; first: number; zooming: boolean }
  /** The gesture is over; the fingers still down do nothing until all are up. */
  | { is: 'spent' }

export class Fingers {
  private phase: Phase = { is: 'none' }
  private readonly acts: FingerActs
  constructor(acts: FingerActs) {
    this.acts = acts
  }

  start(touches: readonly (Point & { identifier: number })[]) {
    const [first] = touches
    if (first && touches.length === 1 && this.phase.is === 'none') {
      const { identifier, clientX, clientY } = first
      const from = { clientX, clientY }
      const timer = setTimeout(() => {
        this.click(from, RIGHT)
        this.phase = { is: 'spent' }
      }, HOLD_MS)
      this.phase = { is: 'pressed', id: identifier, from, timer }
    } else if (touches.length === 2 && this.phase.is !== 'spent') {
      this.letGo()
      const spread = spreadOf(touches)
      this.phase = { is: 'two', at: middleOf(touches), spread, first: spread, zooming: false }
    } else {
      this.letGo()
      this.phase = { is: 'spent' }
    }
  }

  move(touches: readonly (Point & { identifier: number })[]) {
    const phase = this.phase
    if (phase.is === 'pressed') {
      const now = touches.find((touch) => touch.identifier === phase.id)
      if (!now || Math.hypot(now.clientX - phase.from.clientX, now.clientY - phase.from.clientY) < SLOP) return
      clearTimeout(phase.timer)
      // The button goes down where the finger did, so the drag takes what was under it.
      this.acts.pointer(phase.from, 0)
      this.acts.pointer(phase.from, LEFT)
      this.acts.pointer(now, LEFT)
      this.phase = { is: 'dragging', id: phase.id, at: now }
    } else if (phase.is === 'dragging') {
      const now = touches.find((touch) => touch.identifier === phase.id)
      if (!now) return
      phase.at = now
      this.acts.pointer(now, LEFT)
    } else if (phase.is === 'two' && touches.length === 2) {
      const at = middleOf(touches)
      const spread = spreadOf(touches)
      if (!phase.zooming && Math.abs(spread - phase.first) >= PINCH) {
        phase.zooming = true
        phase.spread = spread
      }
      if (phase.zooming) this.acts.zoom(at, spread / Math.max(phase.spread, 1))
      else this.acts.slide(at, at.clientX - phase.at.clientX, at.clientY - phase.at.clientY)
      this.phase = { ...phase, at, spread }
    }
  }

  /** A finger went up; `left` is how many are still down. */
  end(left: number) {
    const phase = this.phase
    if (phase.is === 'pressed') {
      clearTimeout(phase.timer)
      this.click(phase.from, LEFT)
    } else this.letGo()
    this.phase = left === 0 ? { is: 'none' } : { is: 'spent' }
  }

  /** The browser took the touch away: nothing is clicked, and no button stays down. */
  cancel() {
    this.letGo()
    this.phase = { is: 'none' }
  }

  private letGo() {
    if (this.phase.is === 'pressed') clearTimeout(this.phase.timer)
    if (this.phase.is === 'dragging') this.acts.pointer(this.phase.at, 0)
  }

  private click(at: Point, button: number) {
    this.acts.pointer(at, 0)
    this.acts.pointer(at, button)
    this.acts.pointer(at, 0)
  }
}

/** The two fingers; only called with two. */
const pair = ([a, b]: readonly Point[]): [Point, Point] => [a ?? { clientX: 0, clientY: 0 }, b ?? { clientX: 0, clientY: 0 }]
const middleOf = (touches: readonly Point[]): Point => {
  const [a, b] = pair(touches)
  return { clientX: (a.clientX + b.clientX) / 2, clientY: (a.clientY + b.clientY) / 2 }
}
const spreadOf = (touches: readonly Point[]): number => {
  const [a, b] = pair(touches)
  return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)
}
