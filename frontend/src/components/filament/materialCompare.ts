import type { EntityProperty, PropertyDetail, PropertyValue } from '../entities/api'
import type { Material } from './materialFilters'

/**
 * #8071 — two materials side by side, the better value of each row marked (plan
 * `docs/superpowers/plans/2026-12-02-material-filters.md`, Rulings 6 and 7). A row reads a
 * catalog column when the material row has one, else the material's property, with the unit
 * and the basis the property's detail gives (#8070).
 */

type Basis = NonNullable<PropertyDetail['basis']>
/** Which value is better: the higher number, `true`, `false`, or neither (it describes, it does not rank). */
type Better = 'higher' | 'true' | 'false' | null

/** Each compared key, in the order the table shows them, with its usual unit. */
export const COMPARED: readonly { key: string; label: string; better: Better; unit?: string }[] = [
  { key: 'tensile_strength', label: 'Tensile strength', better: 'higher', unit: 'MPa' },
  { key: 'elongation_at_break', label: 'Elongation at break', better: 'higher', unit: '%' },
  { key: 'flexural_strength', label: 'Flexural strength', better: 'higher', unit: 'MPa' },
  { key: 'flexural_modulus', label: 'Flexural modulus', better: 'higher', unit: 'MPa' },
  { key: 'heat_deflection_temp', label: 'Heat deflection temperature', better: 'higher', unit: '°C' },
  { key: 'impact_strength', label: 'Impact strength', better: 'higher', unit: 'kJ/m²' },
  { key: 'density_g_cm3', label: 'Density', better: null, unit: 'g/cm³' },
  { key: 'nozzle_temp_min', label: 'Nozzle min', better: null, unit: '°C' },
  { key: 'nozzle_temp_max', label: 'Nozzle max', better: null, unit: '°C' },
  { key: 'bed_temp_min', label: 'Bed min', better: null, unit: '°C' },
  { key: 'bed_temp_max', label: 'Bed max', better: null, unit: '°C' },
  { key: 'drying_temp_c', label: 'Drying temperature', better: null, unit: '°C' },
  { key: 'drying_hours', label: 'Drying time', better: null, unit: 'h' },
  { key: 'max_hours_outside_dry', label: 'Most hours outside dry storage', better: 'higher', unit: 'h' },
  { key: 'flame_retardant', label: 'Flame retardant', better: 'true' },
  { key: 'esd_safe', label: 'ESD safe', better: 'true' },
  { key: 'uv_resistant', label: 'UV resistant', better: 'true' },
  { key: 'food_contact', label: 'Food contact', better: 'true' },
  { key: 'needs_enclosure', label: 'Needs an enclosure', better: 'false' },
  { key: 'abrasive', label: 'Abrasive', better: 'false' },
  { key: 'hygroscopic', label: 'Hygroscopic', better: 'false' },
  { key: 'hardened_nozzle', label: 'Needs a hardened nozzle', better: 'false' },
  { key: 'fibre_reinforced', label: 'Fibre-reinforced', better: null },
  { key: 'soluble', label: 'Soluble', better: null },
  { key: 'flexible', label: 'Flexible', better: null },
]

export interface Side {
  value: PropertyValue | undefined
  /** The value's own unit, else the key's usual unit. */
  unit: string | null
  basis: Basis | null
}

export interface CompareRow {
  key: string
  label: string
  a: Side
  b: Side
  better: 'a' | 'b' | null
}

/** A catalog column's value: a decimal column comes as text (`"1.24"`). */
function columnOf(material: Material, key: string): PropertyValue | undefined {
  const have = (material as Record<string, unknown>)[key]
  if (typeof have === 'boolean' || typeof have === 'number') return have
  if (typeof have === 'string' && have.trim() !== '' && Number.isFinite(Number(have))) return Number(have)
  return undefined
}

function side(material: Material, properties: readonly EntityProperty[], key: string, unit: string | undefined): Side {
  if (key in material) return { value: columnOf(material, key), unit: unit ?? null, basis: null }
  const found = properties.find((one) => one.key === key)
  return { value: found?.value ?? undefined, unit: found?.unit ?? unit ?? null, basis: found?.basis ?? null }
}

function better(rule: Better, a: Side, b: Side): 'a' | 'b' | null {
  if (rule === 'higher') {
    if (typeof a.value !== 'number' || typeof b.value !== 'number' || a.unit !== b.unit || a.value === b.value) return null
    return a.value > b.value ? 'a' : 'b'
  }
  if (rule === 'true' || rule === 'false') {
    if (typeof a.value !== 'boolean' || typeof b.value !== 'boolean' || a.value === b.value) return null
    return String(a.value) === rule ? 'a' : 'b'
  }
  return null
}

const said = (value: PropertyValue | undefined) => value !== undefined && value !== null

/**
 * The rows of the compare: each compared key that either material has. A flag `false` on
 * both sides says nothing, so it is not a row.
 */
export function compareRows(a: Material, b: Material, aProperties: readonly EntityProperty[], bProperties: readonly EntityProperty[]): CompareRow[] {
  const rows: CompareRow[] = []
  for (const { key, label, better: rule, unit } of COMPARED) {
    const left = side(a, aProperties, key, unit)
    const right = side(b, bProperties, key, unit)
    if (!said(left.value) && !said(right.value)) continue
    if (left.value === false && right.value === false) continue
    rows.push({ key, label, a: left, b: right, better: better(rule, left, right) })
  }
  return rows
}
