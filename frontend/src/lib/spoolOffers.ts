import { useCallback, useEffect, useRef, useState } from 'react'
import { listSpoolOffers, type BoxOffer, type SlotOffer, type SpoolOffer } from '../api/spoolOffers'
import { needsYouTopic, useFollowedRead } from './followedRead'

/**
 * #11554 — what core's event rules offer after a swap (`GET /filament/spool-offers`): the spool
 * that came out of an AMS slot, for the dry box that just emptied or as the unknown spool that
 * just appeared. An offer moves nothing: the windows open with it filled in, and the person
 * decides.
 */

/** Where the spool came out of: "3DP-31B-598 AMS-C slot 2". */
const cameFrom = (offer: SpoolOffer) => `${offer.came_from.printer_name} ${offer.came_from.slot}`

/** Why the box is offered: the two moves that fit. */
export const boxOfferReason = (offer: BoxOffer): string =>
  `${offer.spool.code} came out of ${cameFrom(offer)}, and ${offer.box.left_by.code} went from ${offer.box.name} into the AMS at about the same time.`

/** What the list, the toast and the notice call a box offer. */
export const boxOfferTitle = (offer: BoxOffer): string => `Does ${offer.spool.code} go into ${offer.box.name}?`

/** Why the slot's unknown spool may be this one. */
export const slotOfferReason = (offer: SlotOffer): string =>
  `${offer.spool.code} came out of ${cameFrom(offer)} shortly before a spool showed in ${offer.tray.slot}, so it may be that one.`

const TOPICS = [needsYouTopic('spool_offers')]

/**
 * The offers: read at once and on each `needs_you.changed` of the list, which core publishes when
 * a match comes or stops holding (`useFollowedRead`). A failed read keeps the last answer; null
 * until one answered.
 */
export function useSpoolOffers(): { offers: SpoolOffer[] | null; refresh: () => void } {
  const [offers, setOffers] = useState<SpoolOffer[] | null>(null)
  const inflight = useRef(false)
  const again = useRef(false)
  const live = useRef(true)

  const refresh = useCallback(function read() {
    if (inflight.current) {
      again.current = true
      return
    }
    inflight.current = true
    again.current = false
    listSpoolOffers()
      .then(
        (next) => {
          if (live.current) setOffers(next)
        },
        () => {},
      )
      .finally(() => {
        inflight.current = false
        if (again.current && live.current) read()
      })
  }, [])

  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])
  useFollowedRead(refresh, TOPICS)

  return { offers, refresh }
}
