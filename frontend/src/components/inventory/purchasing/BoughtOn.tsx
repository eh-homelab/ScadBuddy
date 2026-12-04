import { Link } from 'react-router'
import type { LineInvoices } from '../../../api/purchasing'
import { exactCost, formatCost } from '../../../lib/decimal'
import { inventoryPaths } from '../../../lib/inventoryLinks'
import type { AsyncState } from '../../../lib/useAsync'
import { Money } from './Money'

/**
 * #9006 K3 — "Bought on" for a lot or a unit an invoice line received or adopted: the invoice's
 * number and date, linked to its line, and the line's unit cost. `invoices` is the batch read
 * (`useLineInvoices`) that holds the line: "…" while it runs, "an invoice line" when it failed or
 * no invoice holds the line.
 */
export function BoughtOn({ lineId, invoices }: { lineId: string; invoices: AsyncState<LineInvoices> }) {
  if (invoices.error) return <span className="text-muted-foreground">an invoice line</span>
  if (!invoices.data) return <span className="text-muted-foreground">…</span>
  const invoice = invoices.data.get(lineId)
  const line = invoice?.lines.find((one) => one.id === lineId)
  if (!invoice || !line) return <span className="text-muted-foreground">an invoice line</span>
  return (
    <span>
      <Link to={inventoryPaths.invoiceLine(invoice.id, line.id)} className="underline underline-offset-4">
        {invoice.number ?? 'Invoice'}, line {line.position}
      </Link>{' '}
      on {invoice.invoice_date}
      {line.unit_cost && (
        <span className="text-muted-foreground">
          , <Money text={formatCost(line.unit_cost, invoice.currency, invoice.minor_exponent)} exact={exactCost(line.unit_cost, invoice.currency, invoice.minor_exponent)} /> each
        </span>
      )}
    </span>
  )
}
