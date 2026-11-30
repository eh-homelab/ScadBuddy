import { Fragment, useState } from 'react'
import { filamentLinks } from '../../../lib/filamentLinks'
import { inventoryAnchors, inventoryPaths } from '../../../lib/inventoryLinks'
import { useHashTarget } from '../../../lib/useHashTarget'
import { cn } from '@/lib/utils'
import { inventoryApi, type Offer } from '../../../pages/inventory/api'
import { Button } from '@/components/ui/button'
import { EntityLink } from '../../filament/EntityLink'
import { TD, TH } from '../../filament/formClasses'
import { AddPriceForm } from './AddPriceForm'
import { countText } from './invoiceLines'
import { PriceCell } from './PriceCell'
import { message } from './priceFormat'
import { SafeLink } from './SafeLink'
import type { ShopMoney } from './useMoney'

/**
 * #6266, #9006 K3 — a supplier's offers of every kind: SKU, the item each one is (a spool
 * type's opens its type page), its pack, its page and its newest price. "Add price" opens a
 * row under the offer with the shared `AddPriceForm`. `onChanged` runs after a price is added
 * or an offer archived, so the page reads again.
 */
export function ProductsTable({ offers, filamentItems, money, onChanged }: { offers: Offer[]; filamentItems: ReadonlySet<string>; money: ShopMoney; onChanged: () => void }) {
  const [adding, setAdding] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // A link to one offer (`inventoryPaths.supplierOffer`) scrolls to its row and marks it (#6869).
  const target = useHashTarget(offers.length > 0)

  async function archive(offer: Offer) {
    setError(null)
    try {
      await inventoryApi.archiveOffer(offer.id)
      onChanged()
    } catch (cause) {
      setError(message(cause, 'The offer could not be archived. Try again.'))
    }
  }

  if (offers.length === 0) return <p className="text-[13px] text-muted-foreground">No products yet. Add the first one to start its price history.</p>

  return (
    <div className="flex flex-col gap-2">
      {error && (
        <p role="alert" className="text-[13px] text-warn">
          {error}
        </p>
      )}
      <div className="relative overflow-x-auto rounded-md border">
        <table aria-label="Products" className="w-full text-left text-[13px]">
          <thead className="bg-muted/50 text-muted-foreground">
            <tr>
              <th scope="col" className={TH}>SKU</th>
              <th scope="col" className={TH}>Item</th>
              <th scope="col" className={`${TH} text-right`}>Pack</th>
              <th scope="col" className={TH}>Product page</th>
              <th scope="col" className={`${TH} text-right`}>Newest price</th>
              <th scope="col" className={TH}>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {offers.map((offer) => {
              const open = adding === offer.id
              const anchor = inventoryAnchors.supplierOffer(offer.id)
              return (
                <Fragment key={offer.id}>
                  <tr
                    id={anchor}
                    data-product={offer.id}
                    aria-current={target === anchor ? 'location' : undefined}
                    className={cn('scroll-mt-24 border-t align-top aria-[current=location]:bg-secondary/60', offer.archived_at && 'text-muted-foreground')}
                  >
                    <td className={`${TD} font-mono text-[12px]`}>{offer.sku}</td>
                    <td className={TD}>
                      <EntityLink to={filamentItems.has(offer.item_id) ? filamentLinks.type(offer.item_id) : inventoryPaths.offer(offer.item_id, offer.id)}>{offer.item_name}</EntityLink>
                      {offer.archived_at && <span className="ml-2 text-[12px]">Archived</span>}
                    </td>
                    <td className={`${TD} text-right tabular-nums`}>
                      {countText(offer.pack_size)} {offer.pack_uom}
                    </td>
                    <td className={TD}>
                      <SafeLink url={offer.url} />
                    </td>
                    <td className={`${TD} text-right`}>
                      <PriceCell point={offer.latest_price} money={money} />
                    </td>
                    <td className={`${TD} whitespace-nowrap text-right`}>
                      {!open && !offer.archived_at && (
                        <>
                          <Button type="button" variant="ghost" size="sm" aria-label={`Add price for ${offer.sku}`} onClick={() => setAdding(offer.id)}>
                            Add price
                          </Button>
                          <Button type="button" variant="ghost" size="sm" aria-label={`Archive ${offer.sku}`} onClick={() => void archive(offer)}>
                            Archive
                          </Button>
                        </>
                      )}
                    </td>
                  </tr>
                  {open && (
                    <tr className="bg-muted/30">
                      <td colSpan={6} className={TD}>
                        <div className="flex flex-wrap items-end gap-2">
                          <AddPriceForm
                            offerId={offer.id}
                            currency={money.currency}
                            label={offer.sku}
                            onAdded={() => {
                              setAdding(null)
                              onChanged()
                              // The form is gone: focus goes back to the button that opened it.
                              requestAnimationFrame(() => [...document.querySelectorAll('button')].find((one) => one.getAttribute('aria-label') === `Add price for ${offer.sku}`)?.focus())
                            }}
                          />
                          <Button type="button" variant="ghost" size="sm" onClick={() => setAdding(null)}>
                            Cancel
                          </Button>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}
