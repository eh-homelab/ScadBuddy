import { describe, expect, it } from 'vitest'
import type { CatalogRows } from '../../api/filament'
import type { EntityProperty } from '../entities/api'
import { compareRows } from './materialCompare'

type Material = CatalogRows['materials']

const material = (id: string, values: Partial<Material> = {}): Material =>
  ({
    id,
    name: id.toUpperCase(),
    sort_order: 0,
    archived_at: null,
    created_at: '',
    updated_at: '',
    aliases: [],
    family: null,
    density_g_cm3: null,
    max_hours_outside_dry: null,
    needs_enclosure: false,
    abrasive: false,
    hygroscopic: false,
    flexible: false,
    hardened_nozzle: false,
    ...values,
  }) as Material

const property = (key: string, value: EntityProperty['value'], detail: Partial<EntityProperty> = {}): EntityProperty =>
  ({ key, value, source: 'manual', updated_at: '', updated_by: { kind: 'browser' }, unit: null, method: null, basis: null, ...detail }) as EntityProperty

const PLA = material('pla', { density_g_cm3: '1.24' })
const PETG = material('petg', { density_g_cm3: '1.27', hygroscopic: true, max_hours_outside_dry: '48' })

const row = (rows: ReturnType<typeof compareRows>, key: string) => rows.find((one) => one.key === key)

describe('compareRows (#8071)', () => {
  it('marks the higher strength and heat deflection, in the unit each value gives', () => {
    const rows = compareRows(
      PLA,
      PETG,
      [property('tensile_strength', 48, { unit: 'MPa', basis: 'datasheet' }), property('heat_deflection_temp', 55)],
      [property('tensile_strength', 50, { unit: 'MPa', basis: 'approximate' }), property('heat_deflection_temp', 70)],
    )
    expect(row(rows, 'tensile_strength')).toMatchObject({ label: 'Tensile strength', a: { value: 48, unit: 'MPa', basis: 'datasheet' }, b: { value: 50, basis: 'approximate' }, better: 'b' })
    // No unit given: the key's usual unit.
    expect(row(rows, 'heat_deflection_temp')).toMatchObject({ a: { value: 55, unit: '°C', basis: null }, better: 'b' })
  })

  it('marks no row whose values are equal, missing on one side, or in units that differ', () => {
    const rows = compareRows(
      PLA,
      PETG,
      [property('tensile_strength', 48), property('impact_strength', 5), property('flexural_modulus', 2.6, { unit: 'GPa' })],
      [property('tensile_strength', 48), property('flexural_modulus', 2000, { unit: 'MPa' })],
    )
    expect(row(rows, 'tensile_strength')?.better).toBeNull()
    expect(row(rows, 'impact_strength')).toMatchObject({ a: { value: 5 }, b: { value: undefined }, better: null })
    expect(row(rows, 'flexural_modulus')?.better).toBeNull()
    // A key neither material has is not a row.
    expect(row(rows, 'elongation_at_break')).toBeUndefined()
  })

  it('marks the flag that helps, and none for a flag that only describes', () => {
    const rows = compareRows(PLA, PETG, [property('food_contact', true), property('soluble', true)], [property('food_contact', false)])
    expect(row(rows, 'food_contact')?.better).toBe('a')
    // Hygroscopic is a catalog column; false is better.
    expect(row(rows, 'hygroscopic')).toMatchObject({ a: { value: false }, b: { value: true }, better: 'a' })
    expect(row(rows, 'soluble')?.better).toBeNull()
    // A column flag false on both sides says nothing, so it is not a row.
    expect(row(rows, 'abrasive')).toBeUndefined()
  })

  it('reads the decimal columns as numbers; density is not ranked, hours outside dry are', () => {
    const rows = compareRows(PLA, PETG, [], [])
    expect(row(rows, 'density_g_cm3')).toMatchObject({ a: { value: 1.24, unit: 'g/cm³' }, b: { value: 1.27 }, better: null })
    expect(row(rows, 'max_hours_outside_dry')).toMatchObject({ a: { value: undefined }, b: { value: 48 }, better: null })
    expect(row(rows, 'nozzle_temp_min')).toBeUndefined()
  })
})
