import { useCallback, useEffect, useRef, useState } from 'react'
import { listItemPrices, listSuppliers, type ItemPricePoint, type Supplier } from '../../../api/purchasing'
import { formatCost } from '../../../lib/decimal'
import { inventoryPaths } from '../../../lib/inventoryLinks'
import { inventoryApi, type Offer } from '../../../pages/inventory/api'
import { EntityLink } from '../../filament/EntityLink'
import { Button } from '@/components/ui/button'
import { TD, TH } from '../../filament/formClasses'
import { AddPriceForm } from './AddPriceForm'
import { AddProductSheet } from './AddProductSheet'
import { countText } from './invoiceLines'
import { Sparkline } from './Sparkline'
import { message } from './priceFormat'

const day = (iso: string) => new Date(`${iso}T00:00`).toLocaleDateString(undefined, { dateStyle: 'medium' })

interface Loaded {
  points: ItemPricePoint[]
  offers: Offer[]
  suppliers: Supplier[]
}

/** One offer the panel shows: from the item's live offers, or only from its price points (an archived one). */
interface Shown {
  id: string
  supplierId: string
  supplierName: string
  sku: string
  pack: string | null
  uom: string
  archived: boolean
}

export interface PricePanelProps {
  itemId: string
  /** A spool type's item: its prices are per kg, and "Use as default cost" gives the per-kg price. */
  filament?: boolean
  /** The shop's currency, `null` until it is read. */
  currency: string | null
  /** Its minor-unit digits. */
  exponent: number
  /** Puts the newest per-kg (filament) or per-unit price in the page's cost field as an unsaved edit; `from` names the offer. The panel never saves it. */
  onUseAsCost?: (price: string, from: string) => void
  /** Offers "Add supplier product"; off where the page has its own (the item page's Offers). */
  canAddOffer?: boolean
  /** Called after a price or a supplier product is added here, so the page can read its own copy again. */
  onPriceAdded?: () => void
}

/**
 * #6266, #9006 K3 — what an item of any kind costs to buy: each offer of it with its price
 * history (newest first, per pack and per kg or per unit) and a sparkline of that price over
 * time. "Use as default cost" hands the newest price to the page, which fills its cost field
 * and waits for Save (Decision 1). "Add price" is the supplier page's form.
 */
export function PricePanel({ itemId, filament = false, currency, exponent, onUseAsCost, canAddOffer = true, onPriceAdded }: PricePanelProps) {
  const [data, setData] = useState<Loaded | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [adding, setAdding] = useState<string | null>(null)
  const [sheet, setSheet] = useState(false)

  /** Each load takes a number; only the newest one's answer is used. */
  const latest = useRef(0)
  const load = useCallback(async () => {
    const mine = ++latest.current
    try {
      const [points, offers, suppliers] = await Promise.all([listItemPrices(itemId), inventoryApi.itemOffers(itemId), listSuppliers({ includeArchived: true })])
      if (mine !== latest.current) return
      setData({ points, offers, suppliers })
      setError(null)
    } catch (cause) {
      if (mine === latest.current) setError(message(cause, 'The prices could not be loaded. Try again.'))
    }
  }, [itemId])

  useEffect(() => {
    void load()
  }, [load])

  const money = (amount: string, code: string) => formatCost(amount, code, code === currency ? exponent : 2)
  const per = filament ? 'Per kg' : 'Per unit'
  const perOf = (point: ItemPricePoint) => (filament ? (point.price_per_kg ?? null) : point.price_per_unit)

  const shown: Shown[] = []
  if (data) {
    for (const offer of data.offers) {
      const supplier = data.suppliers.find((one) => one.id === offer.supplier_id)
      shown.push({ id: offer.id, supplierId: offer.supplier_id, supplierName: offer.supplier_name, sku: offer.sku, pack: offer.pack_size, uom: offer.pack_uom, archived: !!offer.archived_at || !!supplier?.archived_at })
    }
    for (const point of data.points) {
      if (shown.some((one) => one.id === point.offer_id)) continue
      shown.push({ id: point.offer_id, supplierId: point.supplier_id, supplierName: point.supplier_name, sku: point.sku, pack: null, uom: '', archived: true })
    }
  }

  return (
    <section aria-label="Prices" className="mt-6 flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold tracking-tight">Prices</h2>
        {canAddOffer && (
          <Button type="button" variant="outline" size="sm" onClick={() => setSheet(true)} disabled={!data}>
            Add supplier product
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-[13px] text-warn">
          {error}
        </p>
      )}
      {!data && !error && <p className="text-[13px] text-muted-foreground">Loading prices…</p>}
      {data && data.points.length === 0 && (
        <p className="text-[13px] text-muted-foreground">No prices yet. {shown.length === 0 ? 'Add a supplier product, then its first price.' : 'Add a price to a product below.'}</p>
      )}
      {shown.map((offer) => {
        const history = data!.points.filter((point) => point.offer_id === offer.id)
        const newest = history[0]
        const newestPer = newest ? perOf(newest) : null
        const series = history.map(perOf).filter((value): value is string => !!value).reverse()
        const name = `${offer.supplierName || 'Supplier'} ${offer.sku}`
        return (
          <article key={offer.id} data-product={offer.id} aria-label={name} className={`rounded-md border ${offer.archived ? 'text-muted-foreground' : ''}`}>
            <header className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b bg-muted/40 px-3 py-2">
              <div className="min-w-0 flex-1">
                <p className="text-[13px] font-medium">
                  <EntityLink to={inventoryPaths.supplier(offer.supplierId)}>{offer.supplierName || 'Supplier'}</EntityLink>
                  <EntityLink to={inventoryPaths.supplierOffer(offer.supplierId, offer.id)} className="ml-2 font-mono text-[12px] font-normal">
                    {offer.sku}
                  </EntityLink>
                  {offer.archived && <span className="ml-2 text-[12px] font-normal">Archived</span>}
                </p>
                {offer.pack && (
                  <p className="text-[12px] text-muted-foreground">
                    Pack of {countText(offer.pack)} {offer.uom}
                  </p>
                )}
              </div>
              <Sparkline values={series} label={`Price ${per.toLowerCase()} of ${name} over time`} />
              <div className="flex gap-1">
                {!offer.archived && (
                  <Button type="button" variant="ghost" size="sm" aria-label={`Add price for ${name}`} onClick={() => setAdding(adding === offer.id ? null : offer.id)}>
                    Add price
                  </Button>
                )}
                {onUseAsCost && newest && newestPer && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={`Use as default cost from ${name}`}
                    disabled={currency !== null && newest.currency !== currency}
                    title={currency !== null && newest.currency !== currency ? `This price is in ${newest.currency}; the shop's currency is ${currency}` : undefined}
                    onClick={() => onUseAsCost(newestPer, name)}
                  >
                    Use as default cost
                  </Button>
                )}
              </div>
            </header>
            {adding === offer.id && (
              <div className="border-b bg-muted/30 px-3 py-2">
                <AddPriceForm
                  offerId={offer.id}
                  currency={currency}
                  label={name}
                  onAdded={() => {
                    setAdding(null)
                    void load()
                    onPriceAdded?.()
                  }}
                />
              </div>
            )}
            <div className="relative overflow-x-auto">
              <table aria-label={`Price history of ${name}`} className="w-full text-left text-[13px]">
                <thead className="text-muted-foreground">
                  <tr>
                    <th scope="col" className={TH}>Date</th>
                    <th scope="col" className={`${TH} text-right`}>Per pack</th>
                    <th scope="col" className={`${TH} text-right`}>{per}</th>
                    <th scope="col" className={TH}>Source</th>
                  </tr>
                </thead>
                <tbody>
                  {history.map((point) => {
                    const value = perOf(point)
                    return (
                      <tr key={point.id} className="border-t">
                        <td className={TD}>
                          <time dateTime={point.on_date}>{day(point.on_date)}</time>
                        </td>
                        <td className={`${TD} text-right tabular-nums`}>{money(point.price, point.currency)}</td>
                        <td className={`${TD} text-right tabular-nums`}>{value ? money(value, point.currency) : <span className="text-muted-foreground">No weight</span>}</td>
                        <td className={TD}>
                          {point.source !== 'invoice' ? (
                            'Added by hand'
                          ) : point.invoice_id && point.invoice_line_id ? (
                            <EntityLink to={inventoryPaths.invoiceLine(point.invoice_id, point.invoice_line_id)} className="underline">
                              Invoice
                            </EntityLink>
                          ) : (
                            'Invoice'
                          )}
                        </td>
                      </tr>
                    )
                  })}
                  {history.length === 0 && (
                    <tr className="border-t">
                      <td colSpan={4} className={`${TD} text-muted-foreground`}>
                        No prices for this product yet.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </article>
        )
      })}
      {sheet && data && (
        <AddProductSheet
          title="Add supplier product"
          fixed={{ itemId }}
          pick={{ label: 'Supplier', options: data.suppliers.filter((supplier) => !supplier.archived_at).map((supplier) => ({ id: supplier.id, label: supplier.name })) }}
          onClose={() => setSheet(false)}
          onAdded={() => {
            setSheet(false)
            void load()
            onPriceAdded?.()
          }}
        />
      )}
    </section>
  )
}
