import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Fingers, HOLD_MS, type Point } from './fingers'

// #11899 — fingers on a remote desktop.

const at = (identifier: number, clientX: number, clientY: number) => ({ identifier, clientX, clientY })
let did: string[]
let fingers: Fingers
const xy = ({ clientX, clientY }: Point) => `${clientX},${clientY}`

beforeEach(() => {
  vi.useFakeTimers()
  did = []
  fingers = new Fingers({
    pointer: (point, buttons) => did.push(`${buttons}@${xy(point)}`),
    slide: (point, dx, dy) => did.push(`slide ${dx},${dy}@${xy(point)}`),
    zoom: (point, factor) => did.push(`zoom ${factor.toFixed(2)}@${xy(point)}`),
  })
})
afterEach(() => vi.useRealTimers())

it('clicks on a tap, also on a bumpy road', () => {
  fingers.start([at(1, 10, 10)])
  fingers.move([at(1, 16, 15)])
  fingers.end(0)
  expect(did).toEqual(['0@10,10', '1@10,10', '0@10,10'])
  vi.advanceTimersByTime(HOLD_MS)
  expect(did).toHaveLength(3)
})

it('right-clicks on press and hold, once', () => {
  fingers.start([at(1, 10, 10)])
  vi.advanceTimersByTime(HOLD_MS)
  expect(did).toEqual(['0@10,10', '4@10,10', '0@10,10'])
  fingers.move([at(1, 90, 90)])
  fingers.end(0)
  expect(did).toHaveLength(3)
  fingers.start([at(2, 5, 5)])
  fingers.end(0)
  expect(did.at(-2)).toBe('1@5,5')
})

it('drags from where the finger went down', () => {
  fingers.start([at(1, 10, 10)])
  fingers.move([at(1, 40, 10)])
  fingers.move([at(1, 60, 20)])
  fingers.end(0)
  expect(did).toEqual(['0@10,10', '1@10,10', '1@40,10', '1@60,20', '0@60,20'])
})

it('turns the wheel with two fingers, and clicks nothing', () => {
  fingers.start([at(1, 100, 100)])
  fingers.start([at(1, 100, 100), at(2, 200, 100)])
  fingers.move([at(1, 100, 80), at(2, 200, 80)])
  fingers.end(1)
  // The finger that stays drags nothing.
  fingers.move([at(1, 300, 300)])
  fingers.end(0)
  expect(did).toEqual(['slide 0,-20@150,80'])
})

it('zooms once two fingers spread far enough', () => {
  fingers.start([at(1, 100, 100), at(2, 200, 100)])
  fingers.move([at(1, 95, 100), at(2, 205, 100)])
  fingers.move([at(1, 80, 100), at(2, 220, 100)])
  fingers.move([at(1, 45, 100), at(2, 255, 100)])
  expect(did).toEqual(['slide 0,0@150,100', 'zoom 1.00@150,100', 'zoom 1.50@150,100'])
})

it('leaves no button down when a second finger lands or the browser takes the touch', () => {
  for (const interrupt of [() => fingers.start([at(1, 40, 10), at(2, 90, 10)]), () => fingers.cancel()]) {
    did = []
    fingers.cancel()
    fingers.start([at(1, 10, 10)])
    fingers.move([at(1, 40, 10)])
    interrupt()
    expect(did.at(-1)).toBe('0@40,10')
  }
})
