import type { Quote, RequotePrice } from '../../api/types'

/** Where the stored price policy is set: Settings › Shop › Orders. */
export const REQUOTE_PRICE_SETTING_PATH = '/settings/shop/orders#orders'

/** The customer's side of the order page, where the shop sends the order link and mail. */
export const CUSTOMER_CONTACT_ANCHOR = 'customer-contact'

/**
 * The item's charge under `policy`, the cost the new quote books and that charge's thin
 * margin against `thinPercent`, as `orders/history.py` `warns` judges one: the unrounded
 * percent of the charge left over the cost. Null with no charge or no threshold.
 */
export function requoteMargin(
  agreed: Pick<Quote, 'total_minor'> | null,
  quote: Pick<Quote, 'total_minor' | 'unit_cost_minor' | 'quantity'>,
  policy: RequotePrice,
  thinPercent: string | null,
): { charged: number; cost: number; percent: number | null; thin: boolean; belowCost: boolean } {
  const charged = policy === 'absorb' && agreed ? agreed.total_minor : quote.total_minor
  const cost = quote.unit_cost_minor * quote.quantity
  if (charged <= 0) return { charged, cost, percent: null, thin: cost > 0, belowCost: cost > 0 }
  const percent = ((charged - cost) * 100) / charged
  const threshold = thinPercent === null ? null : Number(thinPercent)
  return {
    charged,
    cost,
    percent,
    thin: threshold !== null && Number.isFinite(threshold) && percent < threshold,
    belowCost: charged < cost,
  }
}
