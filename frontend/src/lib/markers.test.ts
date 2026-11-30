import { describe, expect, it } from 'vitest'
import type { Diagnostic, PinLibraryFix } from '../api/types'
import { baseAfterPin, pinActions, pinFixes, toMarkers } from './markers'

const SOURCE = 'size = 10;\n  cube([size, size, size)\n'

describe('toMarkers', () => {
  it('spans the line the diagnostic names, from its first character', () => {
    expect(
      toMarkers([{ severity: 'error', message: 'Parser error: syntax error', line: 2 }], SOURCE),
    ).toEqual([
      {
        severity: 8,
        message: 'Parser error: syntax error',
        startLineNumber: 2,
        startColumn: 3,
        endLineNumber: 2,
        endColumn: 26,
        source: 'OpenSCAD',
      },
    ])
  })

  it('maps warnings and traces below errors', () => {
    const markers = toMarkers(
      [
        { severity: 'warning', message: 'unknown module', line: 1 },
        { severity: 'trace', message: "called by 'assert'", line: 1 },
      ],
      SOURCE,
    )
    expect(markers.map((marker) => marker.severity)).toEqual([4, 2])
  })

  it('puts a diagnostic with no line on the first one rather than dropping it', () => {
    const [marker] = toMarkers(
      [{ severity: 'error', message: 'the customizer schema could not be derived' }],
      SOURCE,
    )
    expect(marker?.startLineNumber).toBe(1)
    expect(marker?.endColumn).toBe(11)
  })

  it('does not trust a line number past the end of the source', () => {
    const [marker] = toMarkers([{ severity: 'error', message: 'boom', line: 99 }], SOURCE)
    expect(marker?.startLineNumber).toBe(1)
  })
})

const BOSL2: PinLibraryFix = {
  kind: 'pin_library',
  name: 'BOSL2',
  url: 'https://github.com/BelfrySCAD/BOSL2.git',
  ref: 'v2.0.761',
  source: 'catalogue',
}
const MISSING: Diagnostic = {
  severity: 'warning',
  message: "Can't find include file 'BOSL2/std.scad'.",
  line: 1,
  file: 'model.scad',
  fix: BOSL2,
}

describe('pinActions (#8638)', () => {
  const source = 'include <BOSL2/std.scad>\ncuboid(1);\n'

  it('gives the marker of a diagnostic with a fix its fix', () => {
    const [marker] = toMarkers([MISSING], source)
    expect(pinActions([marker!], [MISSING], source)).toEqual([{ marker, fix: BOSL2 }])
  })

  it('gives nothing for a marker on another line or with another message', () => {
    const other = { message: MISSING.message, startLineNumber: 2 }
    const syntax = { message: 'Parser error: syntax error', startLineNumber: 1 }
    expect(pinActions([other, syntax], [MISSING], source)).toEqual([])
  })

  it('matches a diagnostic with no line on line 1, where its marker is', () => {
    const lineless = { ...MISSING, line: null }
    expect(pinActions([{ message: MISSING.message, startLineNumber: 1 }], [lineless], source)).toHaveLength(1)
  })
})

describe('pinFixes (#8638)', () => {
  it('lists each library once, in order', () => {
    const gears = { ...MISSING, line: 2, message: "Can't open library 'BOSL2/gears.scad'." }
    const syntax: Diagnostic = { severity: 'error', message: 'Parser error: syntax error' }
    expect(pinFixes([syntax, MISSING, gears])).toEqual([BOSL2])
  })
})

describe('baseAfterPin (#8638)', () => {
  const base = 'a'.repeat(40)
  const pinned = 'b'.repeat(40)

  it('moves past a pin that is the only revision since the base', () => {
    expect(baseAfterPin(base, { version: pinned, previous_version: base })).toBe(pinned)
  })

  it('keeps the base when another revision came between', () => {
    expect(baseAfterPin(base, { version: pinned, previous_version: 'c'.repeat(40) })).toBe(base)
  })

  it('keeps no base as none', () => {
    expect(baseAfterPin(undefined, { version: pinned, previous_version: base })).toBeUndefined()
  })
})
