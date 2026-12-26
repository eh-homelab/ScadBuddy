import { expect, it } from 'vitest'
import { MARK, WheelTurns, buttonsOf, keyOf, pastedText, placeOn, stroke, typedSince } from './input'
import { reasonText } from './reasons'
import { screenSize } from './screens'

// #11899 — what the page's keys, mouse and boxes are to a remote desktop.

it('names a key the desktop knows, and no half-composed one', () => {
  expect(['a', 'É', '€', 'ArrowLeft', 'F12'].map(keyOf)).toEqual(['a', 'É', '€', 'ArrowLeft', 'F12'])
  expect(['Dead', 'Process', 'Unidentified', 'AltGraph', 'AudioVolumeUp'].map(keyOf)).toEqual(Array(5).fill(undefined))
})

it('holds the modifiers around a key, and lets them go in reverse', () => {
  expect(stroke('Delete', ['Control', 'Alt']).map((event) => event.type === 'key' && `${event.down ? '+' : '-'}${event.key}`)).toEqual([
    '+Control',
    '+Alt',
    '+Delete',
    '-Delete',
    '-Alt',
    '-Control',
  ])
})

it('counts the buttons as VNC does', () => {
  expect([0, 1, 2, 4, 3, 8].map(buttonsOf)).toEqual([0, 1, 4, 2, 5, 0])
})

it('finds the place on the desktop, and stays inside it', () => {
  const box = { left: 100, top: 50, width: 640, height: 360 }
  const desktop = { width: 1280, height: 720 }
  expect(placeOn(box, desktop, { clientX: 420, clientY: 230 })).toEqual({ x: 640, y: 360 })
  expect(placeOn(box, desktop, { clientX: 0, clientY: 9999 })).toEqual({ x: 0, y: 719 })
  expect(placeOn({ ...box, width: 0, height: 0 }, desktop, { clientX: 100, clientY: 50 })).toEqual({ x: 0, y: 0 })
})

it('gathers small scrolls into whole turns', () => {
  const wheel = new WheelTurns()
  expect(wheel.add(0, 30)).toBeUndefined()
  expect(wheel.add(0, 30)).toEqual({ dx: 0, dy: 1 })
  expect(wheel.add(-120, 0)).toEqual({ dx: -2, dy: 0 })
  expect(wheel.add(0, -10)).toBeUndefined()
})

it('reads what an on-screen keyboard changed', () => {
  expect(typedSince(MARK, `${MARK}hello`)).toEqual({ back: 0, text: 'hello' })
  expect(typedSince(MARK, '')).toEqual({ back: 1, text: '' })
  expect(typedSince(`${MARK}teh`, `${MARK}the`)).toEqual({ back: 2, text: 'he' })
})

it('pastes one kind of line end, and no Enter for the end of a copied line', () => {
  expect(pastedText('a\r\nb\rc\n\n')).toBe('a\nb\nc')
})

it('asks for a screen that fits the window', () => {
  expect(screenSize('fit', { innerWidth: 1181, innerHeight: 919 })).toEqual({ width: 1180, height: 872 })
  expect(screenSize('fit', { innerWidth: 390, innerHeight: 300 })).toEqual({ width: 640, height: 480 })
  expect(screenSize('fit', { innerWidth: 5120, innerHeight: 2880 })).toEqual({ width: 2560, height: 1600 })
  expect(screenSize('1920x1080', { innerWidth: 1, innerHeight: 1 })).toEqual({ width: 1920, height: 1080 })
})

it('has a text for a known reason, and the fallback for any other', () => {
  expect(reasonText('login-failed')).toMatch(/did not accept/)
  expect(reasonText('constructor', 'It failed.')).toBe('It failed.')
  expect(reasonText(undefined)).toBe('The desktop did not open.')
})
