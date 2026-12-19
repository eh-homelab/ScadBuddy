import { useEffect, useMemo, useState } from 'react'
import type { SlicePreview, SlotChoice } from '../api/types'
import { priceFilamentUses, USES_MAX, type FilamentUse, type FilamentUseCosts } from '../api/useCosts'

/** What the footer shows of a slice's filament cost. */
export interface SliceCost {
  /** The priced slots' cost, 4 places. */
  total: string
  currency: string
  exponent: number
  /** The slots with grams that have no price: a tray chosen for itself, no spool, or a spool with no cost. */
  unpriced: number
}

/**
 * #10757 — each slot of the slice that used filament, at the spool the plan names for it. A
 * positive `spool_id` is an SB spool's number (`FilamentPlan.ids` `sb`); a negative one is a
 * tray chosen for itself, which has no spool to price, and so is a slot with no choice.
 */
export function sliceUses(estimate: SlicePreview | null, plan: SlotChoice[]): { uses: FilamentUse[]; unplanned: number } {
  const uses: FilamentUse[] = []
  let unplanned = 0
  for (const slot of estimate?.slots ?? []) {
    if (slot.grams == null || slot.grams <= 0) continue
    const spool = plan.find((choice) => choice.slot_id === slot.slot_id)?.spool_id
    if (spool !== undefined && spool > 0) uses.push({ spool, grams: slot.grams.toFixed(3) })
    else unplanned += 1
  }
  return { uses, unplanned }
}

/**
 * The slice's filament cost at the plan's spools (Go core's `POST /filament/use-costs`),
 * read again when the slots' grams or the plan's spools change. Null while it is read, when
 * no slot is priced, when core does not serve the route, and when the read fails: the footer
 * then shows no cost.
 */
export function useSliceCost(estimate: SlicePreview | null, plan: SlotChoice[]): SliceCost | null {
  const { uses, unplanned } = useMemo(() => sliceUses(estimate, plan), [estimate, plan])
  const key = uses.length > 0 && uses.length <= USES_MAX ? JSON.stringify(uses) : null
  const [read, setRead] = useState<{ key: string; costs: FilamentUseCosts | null } | null>(null)
  useEffect(() => {
    if (key === null) return
    const controller = new AbortController()
    priceFilamentUses(JSON.parse(key) as FilamentUse[], controller.signal).then(
      (costs) => setRead({ key, costs }),
      () => {
        if (!controller.signal.aborted) setRead({ key, costs: null })
      },
    )
    return () => controller.abort()
  }, [key])
  const costs = read !== null && read.key === key ? read.costs : null
  if (costs === null || costs.total === null) return null
  return {
    total: costs.total,
    currency: costs.currency,
    exponent: costs.minor_exponent,
    unpriced: costs.unpriced + unplanned,
  }
}
