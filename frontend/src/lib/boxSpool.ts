import { colourDistance } from '../storefront/closestColour'
import type { ApiError } from '../api/client'
import { moveSpool, staleOf, type LocationDetail, type Spool } from '../api/filament'
import type { DoneStep } from './undo'
import { problemCode, type UnknownSpoolTray } from '../api/unknownTrays'

/**
 * #11547 — what happened to the spool that a dry box's record holds, when the person puts another
 * spool in. The person says it, and only `used_up` archives the spool.
 * When a slot fits the spool (`recommendedTray`), that answer is the default, which they can change.
 */
export type BoxAnswer =
  /** It is in an AMS slot that no spool is linked to. */
  | { kind: 'tray'; tray: UnknownSpoolTray }
  /** It is in another place; null until the person names one. */
  | { kind: 'place'; place: LocationDetail | null }
  /** Its reel is empty, or it is gone. */
  | { kind: 'used_up' }
  | { kind: 'unknown' }
  | { kind: 'still' }

/** The box's spool, as the box's own page lists it. */
export type BoxSpool = LocationDetail['spools'][number]

/** `backend/scadbuddy/bambuddy/trays.py` `CLOSE_COLOUR`: the CIEDE2000 distance up to which two colours may be one filament. */
const CLOSE_COLOUR = 20

/** `backend/scadbuddy/filament/catalog.py` `catalog_key`: "PLA+" is "PLAPLUS", never "PLA". */
const materialKey = (name: string | null | undefined) => (name ?? '').replaceAll('+', 'PLUS').replace(/[^\p{L}\p{N}]/gu, '').toUpperCase()

/** How far the tray is from what is known of the spool: infinite for another material, or no colour to compare. */
function misfit(tray: UnknownSpoolTray, held: Pick<BoxSpool, 'material' | 'colour_rgba'>): number {
  const material = materialKey(held.material)
  if (material === '' || materialKey(tray.material) !== material || !held.colour_rgba || !tray.colour_rgba) return Number.POSITIVE_INFINITY
  // The colours only: a printer's alpha says nothing of the filament.
  return colourDistance({ hex: held.colour_rgba, name: null, alpha: 255 }, { hex: tray.colour_rgba, name: null, alpha: 255 })
}

/** The unknown trays, the ones that fit the box's spool best first. */
export function likelyTrays(trays: readonly UnknownSpoolTray[], held: Pick<BoxSpool, 'material' | 'colour_rgba'>): UnknownSpoolTray[] {
  return trays
    .map((tray) => ({ tray, off: misfit(tray, held) }))
    .sort((a, b) => (a.off === b.off ? 0 : a.off - b.off))
    .map((one) => one.tray)
}

/** The slot the box's spool is likely in: the nearest one of its material and a close colour, or null. */
export function recommendedTray(trays: readonly UnknownSpoolTray[], held: Pick<BoxSpool, 'material' | 'colour_rgba'>): UnknownSpoolTray | null {
  const first = likelyTrays(trays, held)[0]
  return first && misfit(first, held) <= CLOSE_COLOUR ? first : null
}

/** The box's spool did not leave the box, and why, in words for the person. Nothing went in. */
export class NotTakenOutError extends Error {}

/**
 * Moves the box's spool out of `box`, to `to` (null: no place), with its grams. When `to` is a dry
 * box that holds `chosen` (the two spools change boxes), `chosen` comes out first: it goes into
 * `box` next. Each move that went through is added to `done`. A spool that already left the box is `NotTakenOutError`, as is a full place.
 */
export async function takeOut(held: BoxSpool, box: LocationDetail, to: LocationDetail | null, chosen: Spool | null, done: DoneStep[]): Promise<void> {
  const out = async () => {
    await moveSpool(held.id, to?.id ?? null, { ifOccupied: 'refuse', expectedLocationId: box.id })
    done.push({ kind: 'move', spoolId: held.id, from: box.id, to: to?.id ?? null })
  }
  try {
    try {
      await out()
    } catch (cause) {
      if (!chosen || problemCode(cause) !== 'box_full' || (cause as ApiError).problem.occupant_id !== chosen.id) throw cause
      await moveSpool(chosen.id, null, { ifOccupied: 'refuse', expectedLocationId: to!.id })
      done.push({ kind: 'move', spoolId: chosen.id, from: to!.id, to: null })
      await out()
    }
  } catch (cause) {
    if (staleOf(cause)) throw new NotTakenOutError(`${held.code} is not in ${box.name} any more. Check what happens, then try again.`)
    if (problemCode(cause) === 'box_full') throw new NotTakenOutError(`${to!.name} holds another spool. Choose another place for ${held.code}.`)
    throw cause
  }
}
