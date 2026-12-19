import type { OfferPricePoint } from '../../../pages/inventory/api'
import { inventoryPaths } from '../../../lib/inventoryLinks'
import { EntityLink } from '../../filament/EntityLink'
import { Money } from './Money'
import type { ShopMoney } from './useMoney'

/** A price point: the pack price, then the price per kg (filament) or per unit, and the day it was seen, linked to its invoice line when an invoice set it (#6869). A dash for none. */
export function PriceCell({ point, money }: { point: Pick<OfferPricePoint, 'price' | 'currency' | 'on_date' | 'price_per_kg' | 'price_per_unit' | 'price_per_kg_rounded' | 'price_per_unit_rounded' | 'invoice_id' | 'invoice_line_id'> | null | undefined; money: ShopMoney }) {
  if (!point) return <span className="text-muted-foreground">—</span>
  const day = <time dateTime={point.on_date}>{new Date(`${point.on_date}T00:00`).toLocaleDateString(undefined, { dateStyle: 'medium' })}</time>
  return (
    <div className="flex flex-col items-end leading-tight">
      <span className="font-medium tabular-nums">
        <Money text={money.format(point.price, point.currency)} exact={money.exact(point.price, point.currency)} />
      </span>
      <span className="flex gap-2 text-[12px] text-muted-foreground tabular-nums">
        <span>
          {point.price_per_kg ? (
            <>
              <Money text={money.format(point.price_per_kg, point.currency)} exact={money.exact(point.price_per_kg, point.currency)} rounded={point.price_per_kg_rounded} />
              /kg
            </>
          ) : (
            <>
              <Money text={money.format(point.price_per_unit, point.currency)} exact={money.exact(point.price_per_unit, point.currency)} rounded={point.price_per_unit_rounded} /> each
            </>
          )}
        </span>
        {point.invoice_id && point.invoice_line_id ? (
          <EntityLink to={inventoryPaths.invoiceLine(point.invoice_id, point.invoice_line_id)} title="From this invoice" className="underline">
            {day}
          </EntityLink>
        ) : (
          day
        )}
      </span>
    </div>
  )
}
