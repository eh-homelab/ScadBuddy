import type { DesktopInput } from '../../../api/fleetDesktops'

/** #11899 — what the page's keys, mouse and fingers are to a remote desktop. No DOM state, so each rule has a test. */

/** The service's names of keys with no character (`tools/go/fleetdesktop/keys.go` `named`). */
const NAMED = new Set([
  'Backspace', 'Tab', 'Enter', 'Escape', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown',
  'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown', 'Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'NumLock',
  'ScrollLock', 'PrintScreen', 'ContextMenu',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
])

export type Modifier = 'Control' | 'Alt' | 'Shift' | 'Meta'

/** The key to send for a browser's key, or undefined for one that has none (a dead key, a half-composed one). */
export function keyOf(key: string): string | undefined {
  if (NAMED.has(key)) return key
  // AltGr types the character itself, which arrives as its own key.
  return [...key].length === 1 ? key : undefined
}

/** A key pressed and let go with the modifiers held around it. */
export function stroke(key: string, held: readonly Modifier[] = []): DesktopInput[] {
  const send = (name: string, down: boolean): DesktopInput => ({ type: 'key', key: name, down })
  return [...held.map((name) => send(name, true)), send(key, true), send(key, false), ...[...held].reverse().map((name) => send(name, false))]
}

/** A DOM event's `buttons` (1 left, 2 right, 4 middle) as VNC counts them (1 left, 2 middle, 4 right). */
export const buttonsOf = (dom: number): number => (dom & 1) | (dom & 2 ? 4 : 0) | (dom & 4 ? 2 : 0)

export interface Box {
  left: number
  top: number
  width: number
  height: number
}

/** A place on the page as a place on the desktop, kept inside it. */
export function placeOn(box: Box, desktop: { width: number; height: number }, at: { clientX: number; clientY: number }): { x: number; y: number } {
  const on = (offset: number, shown: number, whole: number) => Math.min(Math.max(Math.floor((offset / Math.max(shown, 1)) * whole), 0), Math.max(whole - 1, 0))
  return { x: on(at.clientX - box.left, box.width, desktop.width), y: on(at.clientY - box.top, box.height, desktop.height) }
}

/** The pixels of a wheel event, or of two fingers, that are one turn of the desktop's wheel. */
export const WHEEL_STEP = 50

/** Gathers pixels into whole turns of the wheel, and keeps the rest for the next event. */
export class WheelTurns {
  private restX = 0
  private restY = 0
  add(dx: number, dy: number): { dx: number; dy: number } | undefined {
    this.restX += dx
    this.restY += dy
    const turns = { dx: Math.trunc(this.restX / WHEEL_STEP), dy: Math.trunc(this.restY / WHEEL_STEP) }
    this.restX -= turns.dx * WHEEL_STEP
    this.restY -= turns.dy * WHEEL_STEP
    return turns.dx || turns.dy ? turns : undefined
  }
}

/** One invisible character in the typing box, so that a backspace in an empty box shows. */
export const MARK = '\u200b'

/**
 * What an on-screen keyboard did to the typing box: it swipes words in and corrects them, with no
 * key of its own. The change since the last look is what was typed.
 */
export function typedSince(before: string, after: string): { back: number; text: string } {
  const a = [...before]
  const b = [...after]
  let same = 0
  while (same < a.length && same < b.length && a[same] === b[same]) same++
  return { back: a.length - same, text: b.slice(same).join('').replaceAll(MARK, '') }
}

/** A pasted text as it is typed: one kind of line end, and no Enter for the end of a copied line. */
export const pastedText = (raw: string): string => raw.replace(/\r\n?/g, '\n').replace(/\n+$/, '')
