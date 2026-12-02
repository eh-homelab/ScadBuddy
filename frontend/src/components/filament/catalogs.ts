import type { CatalogKind, CatalogRows } from '../../api/filament'

type FieldKind = 'text' | 'int' | 'decimal' | 'bool' | 'ref' | 'rgba' | 'rgbalist' | 'hex' | 'choice'

export interface Field {
  name: string
  label: string
  kind: FieldKind
  /** A `ref` field's catalog. */
  ref?: CatalogKind
  /** The route refuses a row without it. */
  required?: boolean
  /** A `choice` field's values and their words; the first is a new row's. */
  choices?: readonly { value: string; label: string }[]
}

/** #8070 — how a catalog colour's hex is known (`filament/models.py` `ColourBasis`). */
export type ColourBasis = CatalogRows['colours']['rgba_basis']

/** Each basis in words. `official`, `measured` and `corrected` are exact. */
export const COLOUR_BASES: readonly { value: ColourBasis; label: string }[] = [
  { value: 'approximate', label: 'Approximate' },
  { value: 'official', label: "Exact: the maker's own hex" },
  { value: 'measured', label: 'Exact: measured from a printed sample' },
  { value: 'corrected', label: "Exact: corrected, the maker's hex is wrong" },
]

export const basisLabel = (basis: unknown): string | null => COLOUR_BASES.find((one) => one.value === basis)?.label ?? null

const text = (name: string, label: string): Field => ({ name, label, kind: 'text' })
const int = (name: string, label: string, required = false): Field => ({ name, label, kind: 'int', required })
const decimal = (name: string, label: string): Field => ({ name, label, kind: 'decimal' })
const bool = (name: string, label: string): Field => ({ name, label, kind: 'bool' })
const ref = (name: string, label: string, to: CatalogKind): Field => ({ name, label, kind: 'ref', ref: to })

const TEMPS = [
  decimal('density_g_cm3', 'Density (g/cm³)'),
  int('nozzle_temp_min', 'Nozzle min (°C)'),
  int('nozzle_temp_max', 'Nozzle max (°C)'),
  int('bed_temp_min', 'Bed min (°C)'),
  int('bed_temp_max', 'Bed max (°C)'),
  int('drying_temp_c', 'Drying (°C)'),
  decimal('drying_hours', 'Drying (hours)'),
]

/**
 * The catalogs (`backend/scadbuddy/filament/catalog.py` `CATALOGS`), in the order the tab
 * lists them, with the value columns each takes beyond `name` and `sort_order`
 * (`filament/models.py`'s `*Create` models). A key outside them is a 422. `entity` is the
 * kind its rows' files, links and properties hang off (`backend/scadbuddy/entities/registry.py` `KINDS`).
 */
export const CATALOGS: { kind: CatalogKind; title: string; entity: string; fields: Field[] }[] = [
  {
    kind: 'materials',
    title: 'Materials',
    entity: 'material',
    fields: [
      text('family', 'Family'),
      ...TEMPS,
      bool('needs_enclosure', 'Needs an enclosure'),
      bool('abrasive', 'Abrasive'),
      bool('hygroscopic', 'Hygroscopic'),
      decimal('max_hours_outside_dry', 'Most hours outside dry storage'),
      bool('flexible', 'Flexible'),
      bool('hardened_nozzle', 'Needs a hardened nozzle'),
      text('note', 'Note'),
    ],
  },
  { kind: 'subtypes', title: 'Subtypes', entity: 'subtype', fields: [ref('material_id', 'Material', 'materials'), ...TEMPS] },
  { kind: 'brands', title: 'Brands', entity: 'brand', fields: [] },
  { kind: 'categories', title: 'Categories', entity: 'category', fields: [] },
  { kind: 'effects', title: 'Effects', entity: 'effect', fields: [] },
  { kind: 'insert-types', title: 'Insert types', entity: 'insert_type', fields: [int('empty_weight_g', 'Empty weight (g)', true), ref('insert_material_id', 'Insert material', 'insert-materials'), text('note', 'Note')] },
  { kind: 'insert-materials', title: 'Insert materials', entity: 'insert_material', fields: [] },
  {
    kind: 'location-kinds',
    title: 'Location kinds',
    entity: 'location_kind',
    fields: [bool('dry_storage', 'Dry storage'), bool('ams', 'AMS tray')],
  },
  {
    kind: 'colours',
    title: 'Colours',
    entity: 'colour',
    fields: [
      text('manufacturer', 'Manufacturer'),
      { name: 'rgba', label: 'Colour', kind: 'rgba', required: true },
      { name: 'rgba_basis', label: 'How the colour is known', kind: 'choice', choices: COLOUR_BASES },
      { name: 'vendor_rgba', label: "The maker's wrong hex", kind: 'hex' },
      { name: 'extra_colours', label: 'Extra colours', kind: 'rgbalist' }, ref('material_id', 'Material', 'materials'), text('material_name', 'Material as the maker names it'), ref('effect_id', 'Effect', 'effects')],
  },
]
