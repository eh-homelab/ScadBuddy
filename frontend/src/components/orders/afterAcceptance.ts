import { api } from '../../api/client'
import type { Fulfilment, Order, OrderItem, OrderItemCreate, OrderPatch, Quote, Revision, RevisionCreate } from '../../api/types'

/**
 * #5349 — the backend's rules for adding an item (`orders/lifecycle.py` `_takes_item`,
 * `item_open`), which the order page, `AddItemDialog` and `AddToOrderDialog` follow.
 * #5351 — the charges follow the same states (`replace_charges_after_acceptance`):
 * `ChargesEditor` reads `addMode` for them too.
 * #5350 — an accepted item's new design (`add_revision` with `after_acceptance`,
 * `requote_open`): `RevisionsPanel`, `AddItemDialog` and the item drawer follow `reviseMode`
 * and `priceOpen`.
 */

/** The states an order's items and prices change in freely. */
export const OPEN_FOR_EDITS: ReadonlySet<string> = new Set(['draft', 'quoted'])
/** The states past acceptance an order still takes a new item in. */
export const TAKES_ITEMS: ReadonlySet<string> = new Set(['accepted', 'in_production', 'ready'])

/** How an item is added to the order now: on its plain route, after acceptance, or not at all
 * (shipped, ended, or on hold past `quoted`). */
export type AddMode = 'open' | 'after_acceptance'

/** #5282: a storefront visitor's cart, not yet submitted. Nobody quotes, accepts, holds, cancels or prints it. */
export function isCart(order: Pick<Order, 'source' | 'submitted_at'>): boolean {
  return order.source === 'storefront' && order.submitted_at == null
}

export function addMode(order: Pick<Order, 'status' | 'on_hold'>): AddMode | null {
  if (OPEN_FOR_EDITS.has(order.status)) return 'open'
  if (TAKES_ITEMS.has(order.status) && !order.on_hold) return 'after_acceptance'
  return null
}

/** Whether the item's design, quantity and price still change: on an open order, or, past
 * `quoted`, while the item has no accepted quote (one added after acceptance). */
export function itemOpen(order: Pick<Order, 'status'>, quotes: readonly Pick<Quote, 'accepted'>[]): boolean {
  if (OPEN_FOR_EDITS.has(order.status)) return true
  return TAKES_ITEMS.has(order.status) && !quotes.some((quote) => quote.accepted)
}

/** Whether the item takes a quote and a quote's acceptance (#5350, `lifecycle.py`
 * `requote_open`): while `itemOpen`, and past `quoted` while it was revised after acceptance.
 * Its old accepted quote stands until then. Its quantity stays pinned (`itemOpen`). */
export function priceOpen(
  order: Pick<Order, 'status'>,
  item: Pick<OrderItem, 'revised_after_acceptance'>,
  quotes: readonly Pick<Quote, 'accepted'>[],
): boolean {
  if (itemOpen(order, quotes)) return true
  return TAKES_ITEMS.has(order.status) && item.revised_after_acceptance
}

/** Whether a production attempt of the item is accepted (#5592): its units are real goods of
 * the agreed design, so `_revisable_after_acceptance` refuses a new design
 * (`item_partly_fulfilled`). */
export function partlyFulfilled(attempts: readonly Pick<Fulfilment, 'purpose' | 'accepted_at'>[]): boolean {
  return attempts.some((attempt) => attempt.purpose === 'production' && attempt.accepted_at != null)
}

/** Whether an accepted item takes a slice quote of other slicer settings, and that quote's
 * acceptance (#9091, `lifecycle.py` `settings_requote_open`): any kind of item with an accepted
 * quote, `approved` or `failed`, on an accepted, in-production or ready order, while no
 * production attempt is accepted (`partlyFulfilled`). Its accepted quote stands until then.
 * The page offers it only off hold, as an accept needs. */
export function settingsRequoteOpen(
  order: Pick<Order, 'status' | 'on_hold'>,
  item: Pick<OrderItem, 'status'>,
  quotes: readonly Pick<Quote, 'accepted'>[],
  attempts: readonly Pick<Fulfilment, 'purpose' | 'accepted_at'>[],
): boolean {
  return (
    TAKES_ITEMS.has(order.status) &&
    !order.on_hold &&
    (item.status === 'approved' || item.status === 'failed') &&
    quotes.some((quote) => quote.accepted) &&
    !partlyFulfilled(attempts)
  )
}

/** What the drawer says in place of "New revision" on a partly fulfilled item (#5592). */
export const PARTLY_FULFILLED_TEXT = 'Some units of this design are accepted as made. To change the design, cancel the item and add one with the new design.'

/** How the item takes a new revision now (#5350): on its plain route, after acceptance (an
 * accepted item on an accepted, in-production or ready order not on hold, with no print
 * running and no attempt accepted, #5592), or not at all. The caller checks that the item is
 * not settled. `attempts` is read only through `partlyFulfilled`: `RevisionsPanel` shows its
 * partly-fulfilled hint when the answer with `[]` differs from the answer with the attempts
 * (#5598), so a new check here that reads the attempts must change that hint too. */
export function reviseMode(
  order: Pick<Order, 'status' | 'on_hold'>,
  item: Pick<OrderItem, 'status' | 'revised_after_acceptance'>,
  quotes: readonly Pick<Quote, 'accepted'>[],
  attempts: readonly Pick<Fulfilment, 'purpose' | 'accepted_at'>[],
): AddMode | null {
  if (priceOpen(order, item, quotes)) return 'open'
  if (!TAKES_ITEMS.has(order.status) || order.on_hold) return null
  if (item.status === 'queued' || item.status === 'printing') return null
  return partlyFulfilled(attempts) ? null : 'after_acceptance'
}

/** How the confirm names each status that takes an item after acceptance. */
const STATUS_TEXT: Record<string, string> = { accepted: 'accepted', in_production: 'in production', ready: 'ready' }

/** What the confirm says before an item is added to an accepted order: the order's own
 * status, and for a `ready` order that it goes back to production (`derive`). */
export function afterAcceptanceWarning(order: Pick<Order, 'number' | 'status'>): string {
  const back = order.status === 'ready' ? 'The order goes back to in production until the new item is made. ' : ''
  return (
    `${order.number} is ${STATUS_TEXT[order.status] ?? order.status}. Adding an item changes what the customer gets. ` +
    back +
    'The new item needs its own quote, and the customer must accept that quote before it is made. ' +
    'The accepted prices and charges do not change.'
  )
}

/** Adds the item on the route `mode` names. After acceptance a custom item's price is never
 * accepted as it is saved. */
export function addItem(orderId: string, body: OrderItemCreate, mode: AddMode): Promise<OrderItem> {
  if (mode === 'open') return api.addOrderItem(orderId, body)
  return api.addOrderItemAfterAcceptance(orderId, body.kind === 'custom' ? { ...body, accept: false } : body)
}

/** Several items in one request (#4777), on the route `mode` names, as `addItem`. */
export function addItems(orderId: string, items: OrderItemCreate[], mode: AddMode): Promise<OrderItem[]> {
  if (mode === 'open') return api.addOrderItems(orderId, items)
  return api.addOrderItemsAfterAcceptance(
    orderId,
    items.map((body) => (body.kind === 'custom' ? { ...body, accept: false } : body)),
  )
}

/** What the confirm says before the charges of an accepted order change (#5351): the
 * order's own status, as `afterAcceptanceWarning` names it. */
export function chargesWarning(order: Pick<Order, 'number' | 'status'>): string {
  return (
    `${order.number} is ${STATUS_TEXT[order.status] ?? order.status}. Changing the charges changes what the customer pays. ` +
    'The customer accepted the old total. Tell the customer about the new total.'
  )
}

/** What the confirm says before an accepted item's design changes (#5350). */
export function reviseWarning(order: Pick<Order, 'number' | 'status'>): string {
  return (
    `${order.number} is ${STATUS_TEXT[order.status] ?? order.status}. A new design changes what the customer gets. ` +
    'The item needs a new quote, and the customer must accept that quote before the item is made. ' +
    'Until then the accepted price stays.'
  )
}

/** Records the revision on the route `mode` names. */
export function addRevision(orderId: string, itemId: string, body: RevisionCreate, mode: AddMode): Promise<Revision> {
  if (mode === 'open') return api.addOrderItemRevision(orderId, itemId, body)
  return api.addOrderItemRevisionAfterAcceptance(orderId, itemId, body)
}

/** Replaces the charges on the route `mode` names. */
export function saveCharges(orderId: string, charges: NonNullable<OrderPatch['charges']>, mode: AddMode): Promise<Order> {
  if (mode === 'open') return api.updateOrder(orderId, { charges })
  return api.replaceChargesAfterAcceptance(orderId, charges)
}
