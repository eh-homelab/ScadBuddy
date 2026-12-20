import { describe, expect, it } from 'vitest'
import type { FilamentInventorySpool } from '../api/types'
import { spoolChip, spoolColour, spoolName, spoolValue } from './filamentColour'

describe('spoolName (#10883)', () => {
  const row = (effective: string | null, own: string | null) =>
    ({
      spool: { number: 4, names: null, colour_name: own, effective: { colour_name: effective } },
    }) as unknown as Pick<FilamentInventorySpool, 'spool'>

  it("takes the spool's own colour name when the effective one is empty, as the AMS slot does", () => {
    expect(spoolName(row('', 'Gold'))).toBe('Gold')
    expect(spoolName(row(null, 'Gold'))).toBe('Gold')
    expect(spoolName(row('Silver', 'Gold'))).toBe('Silver')
    expect(spoolName(row('', null))).toBe('Spool #4')
  })
})

describe('spoolChip (#3358)', () => {
  it('reads a colour, keeping whether it is translucent', () => {
    expect(spoolChip({ rgba: 'F5547CFF' })).toEqual({ kind: 'colour', hex: '#F5547C', translucent: false })
    expect(spoolChip({ rgba: '#F5547C80' })).toEqual({ kind: 'colour', hex: '#F5547C', translucent: true })
    expect(spoolChip({ rgba: 'F5547C' })).toEqual({ kind: 'colour', hex: '#F5547C', translucent: false })
    // #3486 review: a leading # and surrounding space, as the removed CLEAR_RGBA took.
    expect(spoolChip({ rgba: ' #F5547C ' })).toEqual({ kind: 'colour', hex: '#F5547C', translucent: false })
  })

  it('tells a spool recorded clear from one with no readable colour', () => {
    expect(spoolChip({ rgba: '00000000' })).toEqual({ kind: 'clear' })
    expect(spoolChip({ rgba: null })).toEqual({ kind: 'unknown' })
    expect(spoolChip({ rgba: '' })).toEqual({ kind: 'unknown' })
    expect(spoolChip({ rgba: 'not-a-colour' })).toEqual({ kind: 'unknown' })
  })

  it('leaves spoolColour as it was: a colour, or none for clear and unknown alike', () => {
    expect(spoolColour({ rgba: 'F5547CFF' })).toEqual({ hex: '#F5547C', translucent: false })
    expect(spoolColour({ rgba: '00000000' })).toBeNull()
    expect(spoolColour({ rgba: null })).toBeNull()
  })
})

describe('spoolValue (owner, 2026-11-14)', () => {
  it("keeps a translucent spool's alpha, so the part draws see-through", () => {
    expect(spoolValue({ rgba: 'ffffff80' })).toBe('#FFFFFF80')
    expect(spoolValue({ rgba: ' #F5547C80 ' })).toBe('#F5547C80')
    expect(spoolValue({ rgba: 'F5547CFF' })).toBe('#F5547C')
    expect(spoolValue({ rgba: 'F5547C' })).toBe('#F5547C')
    expect(spoolValue({ rgba: '00000000' })).toBeNull()
  })
})
