import type { SlotNeed, SpoolOption } from '../../api/types'
import { materialFamily, tileGroups } from '../../lib/filaments'

/** How many matching spools a slot lists before "and N more". */
export const SPOOLS_SHOWN = 3

/**
 * #9876 — the spools on hand for `slot`, as the print dialog's picker puts them first:
 * its "Closest to the file" group (`tileGroups`, the server's order), or for a slot with
 * no colour the spools of its material family. A tray with no spool is no spool on hand.
 */
export function spoolsOnHand(slot: SlotNeed, spools: SpoolOption[], printerId: number | null | undefined): SpoolOption[] {
  const real = spools.filter((spool) => !spool.tray_only)
  if (slot.colour) return tileGroups(real, slot, printerId).find((group) => group.key === 'best')?.spools ?? []
  if (!slot.material) return []
  const family = materialFamily(slot.material)
  return real.filter((spool) => materialFamily(spool.material) === family)
}

/** #9876 — "navy, #000080": the slot's colour as a word and as hex. */
export function colourText(slot: Pick<SlotNeed, 'colour' | 'colour_word'>): string {
  if (!slot.colour) return 'No colour'
  const hex = slot.colour.toUpperCase()
  return slot.colour_word ? `${slot.colour_word}, ${hex}` : hex
}
