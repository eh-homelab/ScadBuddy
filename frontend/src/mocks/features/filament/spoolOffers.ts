import { HttpResponse, http } from 'msw'
import type { BoxOffer, SlotOffer, SpoolOffer } from '../../../api/spoolOffers'
import { H2C, spoolId } from './seed'
import { inventoryRows, seedDryBox, seedHomeReturn } from './index'
import { unknownTrayRefs } from './unknownTrays'
import { announceNeedsYou } from '../../realtime'

/**
 * #11554 — core's offers after a swap (`tools/go/core/internal/spooloffers`). The list is empty
 * until a test seeds one (`seedBoxOffer`, `seedSlotOffer`), because an offer adds one to every
 * "Needs you" count, which other tests pin. As core does, a read leaves out an offer that the
 * data has overtaken: the spool is in a place, the box holds a spool, or the unknown tray is gone.
 */

const BASE = '/api/v1/filament/spool-offers'

let offers: SpoolOffer[] = []

export function reset() {
  offers = []
}

const base = (n: number) => ({
  spool: { id: spoolId(n), code: `S-${n}` },
  came_from: { printer_name: H2C.printer_name, slot: 'AMS-A slot 1' },
  came_out_at: '2026-11-26T08:00:00.000000Z',
})

/** The dry box `seedBoxOffer` offers when no other is given; empty, and no spool's home. */
export const OFFERED_BOX = { id: '00000000-0000-4000-8000-0000000b0c09', name: 'Dry box 9' }

/** Offers S-`n` for `box`, which S-`leftBy` left. */
export function seedBoxOffer(n: number, leftBy: number, box: { id: string; name: string } = OFFERED_BOX): BoxOffer {
  seedDryBox(box.id, box.name)
  const offer: BoxOffer = {
    id: '00000000-0000-4000-8000-0000000b0f01',
    kind: 'box',
    ...base(n),
    box: { ...box, code: 'L-9', left_by: { id: spoolId(leftBy), code: `S-${leftBy}` } },
    tray: null,
  }
  offers = [...offers, offer]
  announceNeedsYou('spool_offers')
  return offer
}

/** Offers S-`n` as the unknown spool of the tray `seedUnknownTray` seeded. */
export function seedSlotOffer(n: number, tray: { id: string; slot: string }): SlotOffer {
  const offer: SlotOffer = {
    id: '00000000-0000-4000-8000-0000000b0f02',
    kind: 'slot',
    ...base(n),
    box: null,
    tray: { id: tray.id, printer_name: H2C.printer_name, slot: tray.slot },
  }
  offers = [...offers, offer]
  announceNeedsYou('spool_offers')
  return offer
}

const holds = (offer: SpoolOffer): boolean => {
  const spools = inventoryRows().map((row) => row.spool)
  if (!spools.some((one) => one.id === offer.spool.id && one.location_id == null)) return false
  return offer.kind === 'box' ? !spools.some((one) => one.location_id === offer.box.id) : unknownTrayRefs().some((one) => one.id === offer.tray.id)
}

export const handlers = [
  http.get(BASE, () => HttpResponse.json({ offers: offers.filter(holds) })),
  http.post(`${BASE}/:id/dismiss`, ({ params }) => {
    if (!offers.some((one) => one.id === params.id))
      return HttpResponse.json(
        { type: 'about:blank', title: 'Not Found', status: 404, detail: 'That offer is gone.', code: 'offer_gone' },
        { status: 404, headers: { 'Content-Type': 'application/problem+json' } },
      )
    offers = offers.filter((one) => one.id !== params.id)
    announceNeedsYou('spool_offers')
    return new HttpResponse(null, { status: 204 })
  }),
]

/**
 * A Playwright run or the dev preview puts the owner's case in before the page loads: `"1"` under
 * this `sessionStorage` key. S-11 came out of its slot, and S-7 left Dry box 9 for it.
 */
export const SPOOL_OFFER_SEED_KEY = 'scadbuddy.mock.spool-offer'
try {
  if (typeof sessionStorage !== 'undefined' && sessionStorage.getItem(SPOOL_OFFER_SEED_KEY) === '1') {
    seedHomeReturn({ empty: true })
    seedBoxOffer(11, 7)
  }
} catch {
  // Nothing seeded.
}
