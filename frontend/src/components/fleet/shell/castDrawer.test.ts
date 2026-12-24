import { expect, it } from 'vitest'
import type { Cast, CastEvent } from './cast'
import { CastDrawer } from './castDrawer'

/** A terminal that keeps what it was told, and answers a write only when asked to. */
function fakeTerminal() {
  const said: string[] = []
  const waiting: (() => void)[] = []
  return {
    said,
    waiting,
    write: (data: string | Uint8Array, done?: () => void) => {
      said.push(String(data))
      waiting.push(done!)
    },
    resize: (cols: number, rows: number) => void said.push(`${cols}x${rows}`),
    /** Every write that waits is done, and those that it starts. */
    settle: () => {
      while (waiting.length > 0) waiting.shift()!()
    },
  }
}

const events: CastEvent[] = [
  { at: 1, code: 'o', data: 'a' },
  { at: 2, code: 'i', data: 'typed' },
  { at: 3, code: 'o', data: 'b' },
  { at: 4, code: 'r', data: '100x30' },
  { at: 5, code: 'o', data: 'c' },
]
const cast: Cast = { cols: 80, rows: 24, events }

it('draws in order, with each resize between what came before and after it', () => {
  const term = fakeTerminal()
  const drawer = new CastDrawer(term, cast, events)
  drawer.to(5)
  term.settle()
  expect(term.said).toEqual(['ab', '100x30', 'c'])
  drawer.to(5)
  expect(term.said).toHaveLength(3)
})

it('has one write waiting, however often the time changes, and ends at the last one', () => {
  const term = fakeTerminal()
  const drawer = new CastDrawer(term, cast, events)
  for (const time of [5, 4, 1, 5, 2, 3]) {
    drawer.to(time)
    expect(term.waiting).toHaveLength(1)
  }
  term.settle()
  drawer.to(1)
  term.settle()
  // Up to 3 as the first write was, then back to the start for 1.
  expect(term.said).toEqual(['ab', '\x1bc', '80x24', 'a'])
})

it('writes a long recording in slices', () => {
  const term = fakeTerminal()
  const long = Array.from({ length: 100 }, (_, n): CastEvent => ({ at: n, code: 'o', data: 'x'.repeat(10_000) }))
  new CastDrawer(term, { ...cast, events: long }, long).to(100)
  expect(term.said[0]!.length).toBeLessThan(300_000)
  term.settle()
  expect(term.said.length).toBeGreaterThan(3)
  expect(term.said.join('')).toHaveLength(1_000_000)
})

it('draws nothing more once it stopped', () => {
  const term = fakeTerminal()
  const drawer = new CastDrawer(term, cast, events)
  drawer.to(5)
  drawer.stop()
  term.settle()
  expect(term.said).toEqual(['ab'])
})
