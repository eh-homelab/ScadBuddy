import { describe, expect, it } from 'vitest'
import type { CatalogRows } from '../../api/filament'
import { EMPTY_FILTERS, USE_PRESETS, filterMaterials, inUsualUnit, presetOf, type MaterialFilters } from './materialFilters'

type Material = CatalogRows['materials']

const material = (id: string, values: Partial<Material> = {}): Material =>
  ({ id, name: id.toUpperCase(), sort_order: 0, archived_at: null, created_at: '', updated_at: '', aliases: [], flexible: false, ...values }) as Material

const PLA = material('pla')
const ASA = material('asa')
const TPU = material('tpu', { flexible: true })
const PACF = material('pacf')
const OLD = material('old', { archived_at: '2026-11-01T00:00:00Z' })

const VALUES = {
  pla: { heat_deflection_temp: 55, tensile_strength: 48, food_contact: true },
  asa: { heat_deflection_temp: 95, tensile_strength: 40, uv_resistant: true },
  pacf: { heat_deflection_temp: 180, tensile_strength: 'strong', fibre_reinforced: true },
  old: { heat_deflection_temp: 200 },
}

const ids = (filters: MaterialFilters) => filterMaterials([PLA, ASA, TPU, PACF, OLD], VALUES, filters)

describe('filterMaterials (#8071)', () => {
  it('lists every unarchived material when nothing is filtered', () => {
    expect(ids(EMPTY_FILTERS)).toEqual({ matches: [PLA, ASA, TPU, PACF], unknown: 0 })
  })

  it('keeps a material whose flag is true; the flexible flag is the catalog column', () => {
    expect(ids({ ...EMPTY_FILTERS, flags: ['uv_resistant'] }).matches).toEqual([ASA])
    expect(ids({ ...EMPTY_FILTERS, flags: ['flexible'] }).matches).toEqual([TPU])
    expect(ids({ ...EMPTY_FILTERS, flags: ['fibre_reinforced'] }).matches).toEqual([PACF])
  })

  it('keeps a number at or above the lowest value, and only a number', () => {
    expect(ids({ ...EMPTY_FILTERS, minimums: { heat_deflection_temp: 95 } }).matches).toEqual([ASA, PACF])
    // PA-CF's tensile strength is text, so it counts as no value.
    expect(ids({ ...EMPTY_FILTERS, minimums: { tensile_strength: 45 } })).toEqual({ matches: [PLA], unknown: 2 })
  })

  it('counts the materials left out only for a missing value', () => {
    // PLA is known to be too low; PA-CF has no UV value and TPU has neither value.
    expect(ids({ ...EMPTY_FILTERS, flags: ['uv_resistant'], minimums: { heat_deflection_temp: 60 } })).toEqual({ matches: [ASA], unknown: 2 })
  })

  it('counts no material that a known value fails, even when an earlier filter has no value', () => {
    // PLA has no UV value but fails the heat minimum, so it is left out and not counted.
    expect(ids({ ...EMPTY_FILTERS, flags: ['uv_resistant'], minimums: { heat_deflection_temp: 100 } })).toEqual({ matches: [], unknown: 2 })
  })
})

describe('filterMaterials and units (#8071)', () => {
  it("counts a value in another unit than the key's usual one as unknown, as the compare does", () => {
    const details = {
      asa: { heat_deflection_temp: { unit: '°F' } },
      pla: { heat_deflection_temp: { unit: '°C', basis: 'datasheet' as const } },
    }
    // ASA's 95 is °F, so it is not known in °C; PLA's 55 °C is too low; PA-CF has no unit, read as °C.
    expect(filterMaterials([PLA, ASA, PACF], VALUES, { ...EMPTY_FILTERS, minimums: { heat_deflection_temp: 60 } }, details)).toEqual({ matches: [PACF], unknown: 1 })
  })

  it('reads a value with no unit in the usual unit', () => {
    expect(inUsualUnit(undefined, '°C')).toBe(true)
    expect(inUsualUnit(null, '°C')).toBe(true)
    expect(inUsualUnit('°C', '°C')).toBe(true)
    expect(inUsualUnit('°F', '°C')).toBe(false)
  })
})

describe('USE_PRESETS (#8071)', () => {
  const preset = (id: string) => USE_PRESETS.find((one) => one.id === id)!.filters

  it('sets the filters of each use', () => {
    expect(preset('outdoor')).toEqual({ flags: ['uv_resistant'], minimums: { heat_deflection_temp: 60 } })
    expect(preset('car-interior')).toEqual({ flags: [], minimums: { heat_deflection_temp: 90 } })
    expect(preset('strong')).toEqual({ flags: [], minimums: { tensile_strength: 60 } })
    expect(preset('flexible')).toEqual({ flags: ['flexible'], minimums: {} })
    expect(preset('food-contact')).toEqual({ flags: ['food_contact'], minimums: {} })
    expect(ids(preset('car-interior')).matches).toEqual([ASA, PACF])
    expect(ids(preset('food-contact')).matches).toEqual([PLA])
  })

  it('names the preset the filters are, in any order, and none once they change', () => {
    expect(presetOf({ flags: ['uv_resistant'], minimums: { heat_deflection_temp: 60 } })).toBe('outdoor')
    expect(presetOf({ flags: ['uv_resistant'], minimums: { heat_deflection_temp: 70 } })).toBeNull()
    expect(presetOf(EMPTY_FILTERS)).toBeNull()
  })
})
