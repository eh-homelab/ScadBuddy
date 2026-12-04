import type { CatalogRows } from '../../api/filament'
import type { PropertyDetail, PropertyValue } from '../entities/api'

/**
 * #8071 — the material filters and the use presets (plan
 * `docs/superpowers/plans/2026-12-02-material-filters.md`, Rulings 2 to 5). A flag is a
 * boolean property of the `material` entity (`20261202T0832Z_material_use_keys.sql`), except
 * `flexible`, which is the catalog column. A lowest value reads a number property
 * (`20261202T0412Z_catalog_value_basis.sql`).
 */

export type Material = CatalogRows['materials']
/** Each material's property values, by the material's id (`GET /entity-kinds/material/properties`). */
export type MaterialValues = Record<string, Record<string, PropertyValue>>
/** Each material's value details, by the material's id and key (the same read with `?detail=true`). */
export type MaterialDetails = Record<string, Record<string, PropertyDetail>>

/**
 * Whether a value is in the key's usual unit: a value with no unit is read in it. The filters
 * count a value in another unit as unknown, and the compare marks no row whose units differ
 * (`materialCompare.ts`), so neither compares numbers in two units.
 */
export const inUsualUnit = (unit: string | null | undefined, usual: string): boolean => unit == null || unit === usual

export type FlagKey = 'fibre_reinforced' | 'flame_retardant' | 'esd_safe' | 'soluble' | 'flexible' | 'food_contact' | 'uv_resistant'
export type MinimumKey = 'heat_deflection_temp' | 'tensile_strength'

export interface MaterialFilters {
  /** Each flag must be true. */
  flags: FlagKey[]
  /** Each value must be a number at or above this one. */
  minimums: Partial<Record<MinimumKey, number>>
}

export const EMPTY_FILTERS: MaterialFilters = { flags: [], minimums: {} }

export const FLAGS: readonly { key: FlagKey; label: string }[] = [
  { key: 'fibre_reinforced', label: 'Fibre-reinforced' },
  { key: 'flame_retardant', label: 'Flame retardant' },
  { key: 'esd_safe', label: 'ESD safe' },
  { key: 'soluble', label: 'Soluble' },
  { key: 'flexible', label: 'Flexible' },
  { key: 'food_contact', label: 'Food contact' },
  { key: 'uv_resistant', label: 'UV resistant' },
]

export const MINIMUMS: readonly { key: MinimumKey; label: string; unit: string }[] = [
  { key: 'heat_deflection_temp', label: 'Lowest heat deflection', unit: '°C' },
  { key: 'tensile_strength', label: 'Lowest tensile strength', unit: 'MPa' },
]

/** Ruling 5: ScadBuddy's own starting points, which the person can change after. */
export const USE_PRESETS: readonly { id: string; label: string; filters: MaterialFilters }[] = [
  { id: 'outdoor', label: 'Outdoor', filters: { flags: ['uv_resistant'], minimums: { heat_deflection_temp: 60 } } },
  { id: 'car-interior', label: 'Car interior', filters: { flags: [], minimums: { heat_deflection_temp: 90 } } },
  { id: 'strong', label: 'Strong', filters: { flags: [], minimums: { tensile_strength: 60 } } },
  { id: 'flexible', label: 'Flexible', filters: { flags: ['flexible'], minimums: {} } },
  { id: 'food-contact', label: 'Food contact', filters: { flags: ['food_contact'], minimums: {} } },
]

/** A material's value of `key`: a catalog column when the row has it, else its property. */
export function valueOf(material: Material, values: MaterialValues, key: string): PropertyValue | undefined {
  const column = (material as Record<string, unknown>)[key]
  if (typeof column === 'boolean' || typeof column === 'number') return column
  return values[material.id]?.[key]
}

type Verdict = 'pass' | 'fail' | 'unknown'

const usualUnit = (key: string) => MINIMUMS.find((one) => one.key === key)?.unit

function verdict(material: Material, values: MaterialValues, filters: MaterialFilters, details: MaterialDetails): Verdict {
  let unknown = false
  for (const flag of filters.flags) {
    const have = valueOf(material, values, flag)
    if (typeof have !== 'boolean') unknown = true
    else if (!have) return 'fail'
  }
  for (const [key, lowest] of Object.entries(filters.minimums)) {
    if (lowest === undefined) continue
    const have = valueOf(material, values, key)
    const usual = usualUnit(key)
    if (typeof have !== 'number' || (usual !== undefined && !inUsualUnit(details[material.id]?.[key]?.unit, usual))) unknown = true
    else if (have < lowest) return 'fail'
  }
  return unknown ? 'unknown' : 'pass'
}

/**
 * Ruling 4: the unarchived materials that meet every filter. A missing value never passes, nor
 * does a value in another unit than the key's usual one (`inUsualUnit`); `unknown` counts the
 * materials left out only for such a value.
 */
export function filterMaterials(
  materials: readonly Material[],
  values: MaterialValues,
  filters: MaterialFilters,
  details: MaterialDetails = {},
): { matches: Material[]; unknown: number } {
  const matches: Material[] = []
  let unknown = 0
  for (const material of materials) {
    if (material.archived_at) continue
    const found = verdict(material, values, filters, details)
    if (found === 'pass') matches.push(material)
    else if (found === 'unknown') unknown += 1
  }
  return { matches, unknown }
}

const same = (a: MaterialFilters, b: MaterialFilters) =>
  a.flags.length === b.flags.length &&
  a.flags.every((flag) => b.flags.includes(flag)) &&
  MINIMUMS.every(({ key }) => a.minimums[key] === b.minimums[key])

/** The id of the preset whose filters these are, or `null`. */
export function presetOf(filters: MaterialFilters): string | null {
  return USE_PRESETS.find((preset) => same(preset.filters, filters))?.id ?? null
}
