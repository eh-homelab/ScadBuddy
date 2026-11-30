import type { Spool } from '../../../api/filament'
import { spoolCode } from '../../../lib/homeReturns'

/** "640 of 1000 g left", or less when a weight is not known. */
export function gramsOfLabel(grams: number | null | undefined, label: number | null | undefined): string {
  if (grams == null) return 'grams not known'
  const left = Number(grams.toFixed(1))
  return label != null ? `${left} of ${Number(label.toFixed(1))} g left` : `${left} g left`
}

export const productOf = (spool: Spool) => [spool.names?.brand, spool.names?.material, spool.names?.subtype].filter(Boolean).join(' ')

/** What every picker style shows of a spool (#8704): the List, the Tiles and the Palette. */
export function spoolFacts(spool: Spool) {
  const label = spool.effective?.label_weight_g ?? spool.label_weight_g
  const product = productOf(spool)
  const colour = spool.effective?.colour_name ?? spool.colour_name
  return {
    code: spoolCode(spool),
    rgba: spool.effective?.rgba ?? spool.rgba,
    label,
    product,
    colour,
    /** The row's name: the colour, else the product. */
    name: colour || product || 'No colour yet',
    /** The product shows on its own only when the colour names the row. */
    shownProduct: colour ? product : '',
    place: spool.names?.location ?? 'No place yet',
    grams: gramsOfLabel(spool.grams_left, label),
  }
}

/**
 * The full name of a tile or a palette row, whose control covers it with no text of its own:
 * "S-6 Teal, Generic PLA, 500 of 1000 g left, Shelf A". It starts with the code, as a List row's name does.
 */
export function spoolSentence(spool: Spool): string {
  const facts = spoolFacts(spool)
  return [`${facts.code} ${facts.name}`, facts.shownProduct, facts.grams, facts.place, spool.archived_at ? 'Archived' : null].filter(Boolean).join(', ')
}
