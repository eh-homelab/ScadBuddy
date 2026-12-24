import { alphaOf, CLEAR_MAX_ALPHA, parseRgba } from './rgba'

/**
 * #11628 — the one order the grids sort filament colours in, worked out from the hex alone:
 * the colour's family, then light to dark. One hex has one place, so rows of the same hex are
 * always together. No catalog holds a family; the families are the ones filamentcolors.xyz
 * uses (its README, "The API":
 * https://github.com/itsthejoker/filamentcolors.xyz/tree/c660d80a5ebb5902c2ecc1cebd2b47a5960e9b88).
 * The last three are for a filament that no one hex places.
 */
export const COLOUR_FAMILIES = [
  ['red', 'Red'],
  ['orange', 'Orange'],
  ['yellow', 'Yellow'],
  ['green', 'Green'],
  ['blue', 'Blue'],
  ['purple', 'Purple'],
  ['pink', 'Pink'],
  ['brown', 'Brown'],
  ['white', 'White'],
  ['grey', 'Grey'],
  ['black', 'Black'],
  ['multi', 'Several colours'],
  ['clear', 'Clear'],
  ['none', 'No colour'],
] as const
export type ColourFamily = (typeof COLOUR_FAMILIES)[number][0]

const RANK = new Map<ColourFamily, number>(COLOUR_FAMILIES.map(([family], at) => [family, at]))
const LABEL = new Map<ColourFamily, string>(COLOUR_FAMILIES)

export const familyLabel = (family: ColourFamily): string => LABEL.get(family)!
export const familyRank = (family: ColourFamily): number => RANK.get(family)!

/** What a row shows of its colour: its hex, and the other colours of a filament that has several. */
export interface ColourLook {
  rgba: string | null | undefined
  extra?: readonly string[] | null | undefined
}

/** Lightness 0-1, chroma and hue in degrees, in OKLCH (https://bottosson.github.io/posts/oklab/). */
function oklch(rgba: string): { l: number; c: number; h: number } {
  const [r, g, b] = [1, 3, 5].map((at) => {
    const s = Number.parseInt(rgba.slice(at, at + 2), 16) / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }) as [number, number, number]
  const long = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const medium = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const short = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  const l = 0.2104542553 * long + 0.793617785 * medium - 0.0040720468 * short
  const a = 1.9779984951 * long - 2.428592205 * medium + 0.4505937099 * short
  const o = 0.0259040371 * long + 0.7827717662 * medium - 0.808675766 * short
  return { l, c: Math.hypot(a, o), h: ((Math.atan2(o, a) * 180) / Math.PI + 360) % 360 }
}

/**
 * The family of one solid colour. The limits were set on Bambuddy's default colour catalog
 * (`backend/app/core/catalog_defaults.py` of https://github.com/maziggy/bambuddy, read
 * 2026-12-24): of the 520 colours whose name says one family ("Bambu Green"), this gives the
 * named family for 477. The rest sit on a border, such as a "Bone White" that is a light grey.
 */
function solidFamily({ l, c, h }: { l: number; c: number; h: number }): ColourFamily {
  if (l < 0.2 || (l < 0.38 && c < 0.03)) return 'black'
  if (c < 0.02 || (c < 0.03 && (h < 20 || h >= 75))) return l >= 0.88 ? 'white' : 'grey'
  if (l >= 0.93 && c < 0.045) return 'white'
  if (h >= 345 || h < 12) return l >= 0.57 ? 'pink' : 'red'
  if (h < 38) return l >= 0.72 || (h < 20 && l >= 0.64) ? 'pink' : c < 0.1 ? 'brown' : 'red'
  if (h < 75) return (l < 0.62 && c < 0.135) || c < 0.085 ? 'brown' : 'orange'
  if (h < 111) return l < 0.62 || (c < 0.075 && l < 0.85) ? 'brown' : 'yellow'
  if (h < 195) return 'green'
  if (h < 282) return 'blue'
  return h < 325 || l < 0.55 ? 'purple' : 'pink'
}

export interface ColourPlace {
  family: ColourFamily
  /** Rows with the same key have the same colour or colours: every hex the row shows, `#RRGGBBAA`. */
  key: string
  /** The row's hexes, its own first. */
  colours: string[]
  l: number
  h: number
}

/** Places seen, by hex text: a sort asks for each many times. */
const places = new Map<string, ColourPlace>()

/** Where a colour stands. A hex that cannot be read counts as none. */
export function colourPlace({ rgba, extra }: ColourLook): ColourPlace {
  const asked = [rgba ?? '', ...(extra ?? [])].join(' ')
  const seen = places.get(asked)
  if (seen) return seen
  const colours = [...new Set([rgba, ...(extra ?? [])].map((one) => (one ? parseRgba(one) : null)).filter((one) => one !== null))]
  const first = colours[0]
  const look = first === undefined ? { l: 0, c: 0, h: 0 } : oklch(first)
  const family: ColourFamily =
    first === undefined ? 'none' : colours.length > 1 ? 'multi' : alphaOf(first) <= CLEAR_MAX_ALPHA ? 'clear' : solidFamily(look)
  const place = { family, key: colours.join(' '), colours, l: look.l, h: look.h }
  places.set(asked, place)
  return place
}

export const colourFamily = (look: ColourLook): ColourFamily => colourPlace(look).family

/** Family, then light to dark, then hue; two hexes that still tie stand by their text, so equal hexes are together. */
export function comparePlaces(a: ColourPlace, b: ColourPlace): number {
  if (a.key === b.key) return 0
  return familyRank(a.family) - familyRank(b.family) || b.l - a.l || a.h - b.h || (a.key < b.key ? -1 : 1)
}

/**
 * The rows by colour, reversed when `descending`; a row with no colour is last either way.
 * Rows of one colour keep the order they came in.
 */
export function sortByColour<Row>(rows: readonly Row[], lookOf: (row: Row) => ColourLook, descending = false): Row[] {
  return rows
    .map((row) => ({ row, place: colourPlace(lookOf(row)) }))
    .sort((a, b) => {
      const none = Number(a.place.family === 'none') - Number(b.place.family === 'none')
      return none || (descending ? -1 : 1) * comparePlaces(a.place, b.place)
    })
    .map(({ row }) => row)
}

/** A hex as a person reads it: `#RRGGBB`, with the alpha only when it is not opaque. */
export const hexText = (rgba: string): string => (rgba.endsWith('FF') ? rgba.slice(0, 7) : rgba)
