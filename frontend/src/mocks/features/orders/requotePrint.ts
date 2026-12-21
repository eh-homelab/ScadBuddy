import { HttpResponse, http } from 'msw'
import type { RequotePrintRequest } from '../../../api/types'
import { acceptQuote, checkSettingsRequote, itemOf, lock, notEnded, notOnHold, priceRequote, refused, requotePolicy, startItemPrint } from './orders'
import { problem, Refused, state } from './state'

/**
 * #9090 — `POST …/items/{item}/quotes/{quote}/print` (`api/orders.py` `print_requoted_item`):
 * the settings re-quote is checked as its accept checks it, accepted with the price policy
 * (the body's, else the stored `order_requote_price`), then printed as `POST …/print` prints.
 * A quote the item accepted already prints as it is.
 */
export const handlers = [
  http.post('/api/v1/orders/:id/items/:item/quotes/:quote/print', async ({ request, params }) => {
    if (!request.headers.get('Idempotency-Key')) {
      return problem(request, 428, 'This request needs an Idempotency-Key header', 'https://scadbuddy.dev/problems/idempotency-key-required')
    }
    const body = (await request.json()) as RequotePrintRequest
    try {
      const order = lock(String(params.id))
      notEnded(order)
      notOnHold(order)
      const found = itemOf(order, String(params.item))
      const quote = state.quotes.find((q) => q.id === params.quote && q.order_item_id === found.id)
      if (!quote) throw new Refused('quote_not_found', `no quote ${String(params.quote)} of item ${found.id}`, [], true)
      if (!quote.accepted) {
        if (quote.source !== 'slice') throw new Refused('price_not_requote', `quote ${quote.id} is a ${quote.source} quote, no settings re-quote`, [found.id])
        checkSettingsRequote(order, found, quote, false)
        const agreed = state.quotes.find((q) => q.order_item_id === found.id && q.accepted)
        acceptQuote(order, found, quote)
        priceRequote(order, found, quote, agreed, requotePolicy(body.price_policy))
      }
      return HttpResponse.json(startItemPrint(request, order.id, found.id, body))
    } catch (error) {
      return refused(request, error)
    }
  }),
]
