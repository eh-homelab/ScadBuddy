import { expect, it } from 'vitest'
import { clockText, durationOf, keysText, parseCast, shortened, sizeOf, typedUntil } from './cast'

it('reads an asciicast v3 recording, with each time from the start', () => {
  const cast = parseCast(
    ['{"version":3,"term":{"cols":90,"rows":20}}', '# a comment', '[0.5,"o","a"]', '[1.5,"i","b"]', '[1,"x","0"]', ''].join('\n'),
  )
  expect(cast).toEqual({
    cols: 90,
    rows: 20,
    events: [
      { at: 0.5, code: 'o', data: 'a' },
      { at: 2, code: 'i', data: 'b' },
      { at: 3, code: 'x', data: '0' },
    ],
  })
})

it('leaves out a line that is no event, and takes no other file for a recording', () => {
  const cast = parseCast(['{"version":3,"term":{"cols":99999,"rows":"x"}}', '[1,"o","a"]', '[-1,"o","b"]', '[1,"z","c"]', '[1,"o",3]', '{}', 'null', '[1,"o"'].join('\n'))
  expect(cast).toEqual({ cols: 80, rows: 24, events: [{ at: 1, code: 'o', data: 'a' }] })
  for (const text of ['', 'hello', 'null', '{"version":2,"width":80,"height":24}']) expect(parseCast(text)).toBeUndefined()
})

it('cuts each long pause', () => {
  const events = [
    { at: 1, code: 'o', data: 'a' },
    { at: 31, code: 'o', data: 'b' },
    { at: 31.5, code: 'o', data: 'c' },
  ] as const
  expect(shortened(events, 2).map((event) => event.at)).toEqual([1, 3, 3.5])
  expect(durationOf([])).toBe(0)
})

it('reads a size only in range', () => {
  expect(sizeOf('100x30')).toEqual({ cols: 100, rows: 30 })
  for (const bad of ['', '0x3', '9999x3', '10x', 'axb']) expect(sizeOf(bad)).toBeUndefined()
})

it('writes typed keys and times as a person reads them', () => {
  expect(keysText('ls\r\x03\x1b[A\x7f\t\x1bq')).toBe('ls⏎^C↑⌫⇥⎋q')
  expect([clockText(0), clockText(61.9), clockText(3725)]).toEqual(['0:00', '1:01', '1:02:05'])
})

it('gives the end of what was typed until a time', () => {
  const inputs = [...'abcdef'].map((data, at) => ({ at, code: 'i', data }) as const)
  expect(typedUntil(inputs, 3, 100)).toBe('abcd')
  expect(typedUntil(inputs, 9, 2)).toBe('ef')
  expect(typedUntil(inputs, -1, 2)).toBe('')
})
