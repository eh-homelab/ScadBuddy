import { expect, it } from 'vitest'
import { color256, cssOf, parseAnsi } from './ansi'

it('reads the SGR colors and attributes into runs', () => {
  expect(parseAnsi('plain \x1b[1;31mred\x1b[0m done')).toEqual([
    { text: 'plain ', style: {} },
    { text: 'red', style: { bold: true, fg: '#cd0000' } },
    { text: ' done', style: {} },
  ])
  expect(parseAnsi('\x1b[38;5;196ma\x1b[48;2;1;2;3mb\x1b[39;49mc')).toEqual([
    { text: 'a', style: { fg: 'rgb(255, 0, 0)' } },
    { text: 'b', style: { fg: 'rgb(255, 0, 0)', bg: 'rgb(1, 2, 3)' } },
    { text: 'c', style: { fg: undefined, bg: undefined } },
  ])
  expect(parseAnsi('\x1b[94mx\x1b[mY')).toEqual([
    { text: 'x', style: { fg: '#5c5cff' } },
    { text: 'Y', style: {} },
  ])
})

it('drops every other escape sequence and keeps the text', () => {
  const runs = parseAnsi('a\x1b[2Jb\x1b]8;;https://x\x07link\x1b]8;;\x1b\\c\x1b(Bd\x1b')
  expect(runs.map((run) => run.text).join('')).toBe('ablinkcd')
  expect(runs.every((run) => Object.keys(run.style).length === 0)).toBe(true)
})

it('maps the 256-color palette', () => {
  expect(color256(1)).toBe('#cd0000')
  expect(color256(16)).toBe('rgb(0, 0, 0)')
  expect(color256(231)).toBe('rgb(255, 255, 255)')
  expect(color256(232)).toBe('rgb(8, 8, 8)')
  expect(color256(256)).toBeUndefined()
})

it('swaps the colors of an inverse run', () => {
  expect(cssOf({ inverse: true, fg: '#cd0000' })).toMatchObject({ color: 'var(--terminal-bg)', backgroundColor: '#cd0000' })
})
