import { describe, expect, it } from 'vitest'
import type { CatalogRows, Spool } from '../../api/filament'
import { brandKeys, catalogKey, collection, lineMaterial, inLine, spoolLines, type Line } from './colourCollection'

type Colour = CatalogRows['colours']

const spool = (number: number, values: { brand?: string | null; material?: string | null; subtype?: string | null; colour?: string | null; rgba?: string | null; archived?: boolean }): Spool =>
  ({
    id: `s${number}`,
    number,
    archived_at: values.archived ? '2026-11-01T00:00:00Z' : null,
    effective: {
      brand_id: values.brand === null ? null : `brand-${values.brand ?? 'bambu'}`,
      material_id: values.material === null ? null : `material-${values.material ?? 'pla'}`,
      subtype_id: values.subtype ? `subtype-${values.subtype}` : null,
      colour_name: values.colour ?? null,
      rgba: values.rgba ?? null,
    },
    names: { brand: values.brand === null ? null : values.brand === 'elegoo' ? 'Elegoo' : 'Bambu Lab', material: values.material === 'petg' ? 'PETG' : 'PLA', subtype: values.subtype ?? null },
  }) as unknown as Spool

const colour = (name: string, values: Partial<Colour>): Colour =>
  ({ id: name, name, archived_at: null, manufacturer: 'Bambu Lab', rgba: '#000000FF', material_id: 'material-pla', material_name: null, ...values }) as Colour

describe('catalogKey (#8071)', () => {
  it('is the backend catalog_key: + as PLUS, letters and digits, upper case', () => {
    expect(catalogKey('Bambu Lab')).toBe('BAMBULAB')
    expect(catalogKey('dual-color')).toBe('DUALCOLOR')
    expect(catalogKey('PLA+')).toBe('PLAPLUS')
    expect(catalogKey('Weiß')).toBe('WEIß')
  })
})

describe('spoolLines (#8071)', () => {
  it('groups the unarchived spools by brand, material and subtype', () => {
    const lines = spoolLines([
      spool(1, { subtype: 'Basic', colour: 'Jade White' }),
      spool(2, { subtype: 'Basic', colour: 'Black' }),
      spool(3, { brand: 'elegoo', subtype: 'Silk' }),
      spool(4, { material: 'petg' }),
      spool(5, { subtype: 'Basic', archived: true }),
      spool(6, { brand: null }),
    ])
    expect(lines.map((line) => [line.name, line.spools.map((one) => one.number)])).toEqual([
      ['Bambu Lab PETG', [4]],
      ['Bambu Lab PLA Basic', [1, 2]],
      ['Elegoo PLA Silk', [3]],
    ])
    expect(lineMaterial(lines[1]!)).toBe('PLA Basic')
    expect(lineMaterial(lines[0]!)).toBe('PETG')
  })
})

describe('inLine and collection (#8071)', () => {
  const [basic] = spoolLines([spool(1, { subtype: 'Basic', colour: 'jade-white' }), spool(2, { subtype: 'Basic', colour: 'Mystery', rgba: '#F5547CFF' }), spool(7, { subtype: 'Basic', colour: 'Odd', rgba: '#123456FF' })]) as [Line]
  const keys = brandKeys({ name: 'Bambu Lab', aliases: ['Bambu'] })

  it("keeps the maker's colours of the line: by material name, or by material when it has none", () => {
    expect(inLine(colour('Jade White', { material_name: 'PLA Basic' }), basic, keys)).toBe(true)
    expect(inLine(colour('Alias maker', { manufacturer: 'BAMBU', material_name: 'PLA-Basic' }), basic, keys)).toBe(true)
    expect(inLine(colour('Hot Pink', {}), basic, keys)).toBe(false)
    expect(inLine(colour('Matte', { material_name: 'PLA Matte' }), basic, keys)).toBe(false)
    expect(inLine(colour('Other maker', { manufacturer: 'Elegoo', material_name: 'PLA Basic' }), basic, keys)).toBe(false)
    expect(inLine(colour('PETG', { material_id: 'material-petg' }), basic, keys)).toBe(false)
    expect(inLine(colour('Old', { material_name: 'PLA Basic', archived_at: '2026-11-01T00:00:00Z' }), basic, keys)).toBe(false)
  })

  it('splits the line into owned and missing colours, by name key or by hex with alpha ignored', () => {
    const jade = colour('Jade White', { material_name: 'PLA Basic', rgba: '#FFFFFFFF' })
    const pink = colour('Hot Pink', { material_name: 'PLA Basic', rgba: '#F5547C80' })
    const black = colour('Black', { material_name: 'PLA Basic', rgba: '#000000FF' })
    const matte = colour('Ivory', { material_name: 'PLA Matte' })
    const found = collection(basic, [black, jade, pink, matte], keys)
    // In name order; Hot Pink by its hex, Jade White by its name.
    expect(found.owned.map((one) => [one.colour.name, one.spools.map((s) => s.number)])).toEqual([
      ['Hot Pink', [2]],
      ['Jade White', [1]],
    ])
    expect(found.missing.map((one) => one.name)).toEqual(['Black'])
    expect(found.uncatalogued.map((one) => one.number)).toEqual([7])
  })

  it('accepts both word orders of the material name: "PLA Silk" and "Silk PLA"', () => {
    const [silk] = spoolLines([spool(1, { subtype: 'Silk+' })]) as [Line]
    expect(inLine(colour('Gold', { material_name: 'PLA Silk+' }), silk, keys)).toBe(true)
    expect(inLine(colour('Gold', { material_name: 'Silk PLA+' }), silk, keys)).toBe(false)
    expect(inLine(colour('Gold', { material_name: 'Silk+ PLA' }), silk, keys)).toBe(true)
    expect(inLine(colour('Gold', { material_name: 'PLA Matte' }), silk, keys)).toBe(false)
  })

  it('puts a colour with no material name only in the line with no subtype', () => {
    const [plain] = spoolLines([spool(1, {})]) as [Line]
    expect(inLine(colour('Hot Pink', {}), plain, keys)).toBe(true)
    expect(inLine(colour('Hot Pink', {}), basic, keys)).toBe(false)
    expect(inLine(colour('Hot Pink', { material_id: 'material-petg' }), plain, keys)).toBe(false)
  })

  it('lets each spool own at most one colour: a name match first, a hex match only for a spool no name matched', () => {
    const [line] = spoolLines([spool(1, { subtype: 'Basic', colour: 'Jade White', rgba: '#FFFFFFFF' })]) as [Line]
    const jade = colour('Jade White', { material_name: 'PLA Basic', rgba: '#FFFFFFFF' })
    const white = colour('White', { material_name: 'PLA Basic', rgba: '#FFFFFFFF' })
    // "White" sorts after "Jade White", and before it would not change the answer.
    const found = collection(line, [white, jade], keys)
    expect(found.owned.map((one) => one.colour.name)).toEqual(['Jade White'])
    expect(found.missing.map((one) => one.name)).toEqual(['White'])
    expect(found.uncatalogued).toEqual([])
  })

  it('gives a spool whose name matches one colour and whose hex matches another only the name match', () => {
    const [line] = spoolLines([spool(1, { subtype: 'Basic', colour: 'Jade White', rgba: '#000000FF' })]) as [Line]
    const jade = colour('Jade White', { material_name: 'PLA Basic', rgba: '#FFFFFFFF' })
    const black = colour('Black', { material_name: 'PLA Basic', rgba: '#000000FF' })
    const found = collection(line, [black, jade], keys)
    expect(found.owned.map((one) => one.colour.name)).toEqual(['Jade White'])
    expect(found.missing.map((one) => one.name)).toEqual(['Black'])
    expect(found.uncatalogued).toEqual([])
  })
})
