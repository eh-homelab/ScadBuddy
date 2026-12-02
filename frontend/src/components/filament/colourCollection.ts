import type { CatalogRows, Spool } from '../../api/filament'

/**
 * #8071 — my collection: for one line (a brand, a material and a subtype), the catalog
 * colours that a spool holds and the ones that no spool holds (plan
 * `docs/superpowers/plans/2026-12-02-material-filters.md`, Rulings 8 to 11).
 */

type Colour = CatalogRows['colours']

/**
 * A name's key, as `backend/scadbuddy/filament/catalog.py` `catalog_key` makes it: `+` read
 * as `PLUS`, then its letters and digits, upper case. A character that upper-cases to two
 * (`ß`) stays as it is.
 */
export function catalogKey(name: string): string {
  let key = ''
  for (const char of name.replaceAll('+', 'PLUS')) {
    if (!/[\p{L}\p{N}]/u.test(char)) continue
    const upper = char.toUpperCase()
    key += upper.length === 1 ? upper : char
  }
  return key
}

export interface Line {
  /** The brand, material and subtype ids, joined. */
  key: string
  brandId: string
  materialId: string
  subtypeId: string | null
  brand: string
  material: string
  subtype: string | null
  /** "Brand Material Subtype". */
  name: string
  /** The line's unarchived spools, by number. */
  spools: Spool[]
}

/** Ruling 8: the lines of the unarchived spools, by name. A spool with no brand or no material is in none. */
export function spoolLines(spools: readonly Spool[]): Line[] {
  const lines = new Map<string, Line>()
  for (const spool of spools) {
    if (spool.archived_at) continue
    const { brand_id: brandId, material_id: materialId, subtype_id: subtypeId = null } = spool.effective ?? {}
    if (!brandId || !materialId) continue
    const key = [brandId, materialId, subtypeId ?? ''].join('|')
    let line = lines.get(key)
    if (!line) {
      const brand = spool.names?.brand ?? ''
      const material = spool.names?.material ?? ''
      const subtype = subtypeId ? (spool.names?.subtype ?? null) : null
      line = { key, brandId, materialId, subtypeId: subtypeId ?? null, brand, material, subtype, name: [brand, material, subtype].filter(Boolean).join(' '), spools: [] }
      lines.set(key, line)
    }
    line.spools.push(spool)
  }
  for (const line of lines.values()) line.spools.sort((a, b) => a.number - b.number)
  return [...lines.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** The line's material as a maker names it: "material subtype", or the material alone. */
export const lineMaterial = (line: Line): string => [line.material, line.subtype].filter(Boolean).join(' ')

/** The keys a colour's maker may have to be the brand: its name's and each alias's. */
export function brandKeys(brand: { name: string; aliases?: readonly string[] | null }): Set<string> {
  return new Set([brand.name, ...(brand.aliases ?? [])].map(catalogKey).filter(Boolean))
}

/**
 * Ruling 9: a colour of the line. Its maker is the brand, and either its maker's material
 * name is the line's "material subtype" (the material alone without a subtype), or it has
 * no material name and its material is the line's.
 */
export function inLine(colour: Colour, line: Line, brands: ReadonlySet<string>): boolean {
  if (colour.archived_at) return false
  if (!colour.manufacturer || !brands.has(catalogKey(colour.manufacturer))) return false
  if (colour.material_name) return catalogKey(colour.material_name) === catalogKey(lineMaterial(line))
  return colour.material_id === line.materialId
}

const rgbOf = (rgba: string | null | undefined) => (rgba ? rgba.slice(0, 7).toUpperCase() : null)

/** Ruling 11: whether a spool is that colour, by its name's key or by its hex with alpha ignored. */
function holds(spool: Spool, colour: Colour): boolean {
  const name = spool.effective?.colour_name
  if (name && catalogKey(name) !== '' && catalogKey(name) === catalogKey(colour.name)) return true
  const rgb = rgbOf(spool.effective?.rgba)
  return rgb !== null && rgb === rgbOf(colour.rgba)
}

export interface Collection {
  /** The line's colours a spool holds, with those spools, by name. */
  owned: { colour: Colour; spools: Spool[] }[]
  /** The line's colours no spool holds, by name. */
  missing: Colour[]
  /** The line's spools whose colour is no catalog colour of the line. */
  uncatalogued: Spool[]
}

export function collection(line: Line, colours: readonly Colour[], brands: ReadonlySet<string>): Collection {
  const ours = colours.filter((colour) => inLine(colour, line, brands)).sort((a, b) => a.name.localeCompare(b.name))
  const owned: Collection['owned'] = []
  const missing: Colour[] = []
  const matched = new Set<string>()
  for (const colour of ours) {
    const spools = line.spools.filter((spool) => holds(spool, colour))
    if (spools.length === 0) missing.push(colour)
    else owned.push({ colour, spools })
    for (const spool of spools) matched.add(spool.id)
  }
  return { owned, missing, uncatalogued: line.spools.filter((spool) => !matched.has(spool.id)) }
}
