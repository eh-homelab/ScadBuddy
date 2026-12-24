import { ApiError, request } from './client'

/**
 * #11554 — the offers after a swap. Go serves them (`tools/go/core/internal/spooloffers`), so
 * `pnpm gen:api`, which exports Python's OpenAPI only, has no types for them. These types are
 * written by hand from the routes' JSON.
 */

/** A spool, as an offer names it. */
export interface OfferedSpool {
  id: string
  /** `S-<number>`. */
  code: string
}

interface OfferBase {
  id: string
  /** The spool that came out of an AMS slot. */
  spool: OfferedSpool
  came_from: { printer_name: string; slot: string }
  came_out_at: string
}

/** The spool may go into a dry box that `left_by` just left for a slot. */
export interface BoxOffer extends OfferBase {
  kind: 'box'
  box: { id: string; name: string; code: string; left_by: OfferedSpool }
  tray: null
}

/** The spool may be the unknown one that just appeared in a slot; `tray.id` is the unknown tray's. */
export interface SlotOffer extends OfferBase {
  kind: 'slot'
  box: null
  tray: { id: string; printer_name: string; slot: string }
}

export type SpoolOffer = BoxOffer | SlotOffer

const PATH = '/filament/spool-offers'

/** A 404 is no offers: the core that answers has no such route. */
export async function listSpoolOffers(): Promise<SpoolOffer[]> {
  try {
    return (await request<{ offers: SpoolOffer[] }>(PATH)).offers
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 404) return []
    throw cause
  }
}

/** Says no to the offer; one that is gone already is what the caller wanted. */
export async function dismissSpoolOffer(id: string): Promise<void> {
  try {
    await request<void>(`${PATH}/${encodeURIComponent(id)}/dismiss`, { method: 'POST' })
  } catch (cause) {
    if (!(cause instanceof ApiError && cause.status === 404)) throw cause
  }
}
