import type { PriceSheetRow } from '../../../api/purchasing'
import type { SpoolType } from '../../../api/filament'
import { filamentLinks } from '../../../lib/filamentLinks'
import { inventoryPaths } from '../../../lib/inventoryLinks'
import { EntityLink } from '../../filament/EntityLink'
import { TD, TH } from '../../filament/formClasses'
import { RgbaSwatch } from '../../filament/RgbaSwatch'
import { PriceCell } from './PriceCell'
import { changeLabel } from './priceFormat'
import type { ShopMoney } from './useMoney'


/** A rise in price is a cost going up (warn); a fall is good news (ok); no change is neutral. */
function changeTone(pct: string): string {
  if (pct.startsWith('-')) return 'text-ok'
  return /^[0.]+$/.test(pct) ? 'text-muted-foreground' : 'text-warn'
}

export function ChangeChip({ pct }: { pct: string | null }) {
  if (pct === null) return <span className="text-muted-foreground" aria-label="No change to show">—</span>
  return <span className={`rounded-full border px-2 py-0.5 text-[12px] font-medium tabular-nums ${changeTone(pct)}`}>{changeLabel(pct)}</span>
}

/**
 * #6266, #9006 K3 — a supplier's price sheet for every offer: each one's newest price per pack,
 * the one before it, and how the price moved between them (per kg for filament, per unit for
 * the rest). An offer with one point has no change.
 */
export function PriceSheet({ rows, types, money }: { rows: PriceSheetRow[]; types: Map<string, SpoolType>; money: ShopMoney }) {
  if (rows.length === 0) return <p className="text-[13px] text-muted-foreground">No products yet. Add one above, then its prices.</p>
  return (
    <div className="relative overflow-x-auto rounded-md border">
      <table aria-label="Price sheet" className="w-full text-left text-[13px]">
        <thead className="bg-muted/50 text-muted-foreground">
          <tr>
            <th scope="col" className={TH}>Item</th>
            <th scope="col" className={TH}>SKU</th>
            <th scope="col" className={`${TH} text-right`}>Newest</th>
            <th scope="col" className={`${TH} text-right`}>Previous</th>
            <th scope="col" className={`${TH} text-right`}>Change</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const type = row.offer.type_id ? types.get(row.offer.type_id) : undefined
            return (
              <tr key={row.offer.id} data-product={row.offer.id} className="border-t align-top">
                <td className={TD}>
                  <EntityLink to={row.offer.type_id ? filamentLinks.type(row.offer.type_id) : inventoryPaths.offer(row.offer.item_id, row.offer.id)} className="inline-flex items-center gap-2">
                    {type && <RgbaSwatch rgba={type.rgba ?? '#FFFFFFFF'} size="sm" />}
                    <span className="font-medium">{row.type_code ?? row.item_name}</span>
                  </EntityLink>
                </td>
                <td className={`${TD} font-mono text-[12px]`}>
                  <EntityLink to={inventoryPaths.supplierOffer(row.offer.supplier_id, row.offer.id)}>{row.offer.sku}</EntityLink>
                </td>
                <td className={`${TD} text-right`}>
                  <PriceCell point={row.newest} money={money} />
                </td>
                <td className={`${TD} text-right`}>
                  <PriceCell point={row.previous} money={money} />
                </td>
                <td className={`${TD} text-right`}>
                  <ChangeChip pct={row.change_pct} />
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
