import type { Filament, SpoolOption } from '../api/types'
import { parseRgba, withAlpha } from './rgba'

const key = (...parts: (string | null | undefined)[]) => parts.map((part) => (part ?? '').trim().toUpperCase()).join('|')

/** A record's colour with its alpha, `#RRGGBBAA`, as `orders/spools.py` `record_rgba` spells it. */
export const recordRgba = (filament: Filament) => withAlpha(filament.colour, filament.alpha ?? 255)

/**
 * The price-book filament a spool is of, by the identity the book keys records by
 * (material, subtype and brand, upper-cased, and `#RRGGBBAA`): `null` when the book holds
 * none. Like the backend's own test (`orders/spools.py` `_of`), a spool with no `rgba` is of
 * no record. `_of` also reads the import's link to a record's spools, by `spool_ids` and by
 * `spool_colour`, which the book does not send. So a record whose colour was changed by hand
 * after the import, and a clear spool on an alpha-255 stand-in record, are not found here and
 * the slot asks for a choice.
 */
export function spoolFilament(spool: SpoolOption | undefined, filaments: Filament[]): Filament | null {
  if (!spool) return null
  const rgba = parseRgba(spool.rgba ?? '')
  if (!rgba) return null
  const identity = key(spool.sb_material ?? spool.material, spool.sb_subtype ?? spool.subtype, spool.brand)
  return (
    filaments.find(
      (filament) => !filament.archived_at && key(filament.material, filament.subtype, filament.brand) === identity && recordRgba(filament) === rgba,
    ) ?? null
  )
}
