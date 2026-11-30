import { Link } from 'react-router'
import { getInvoice, listInvoices, type Invoice, type InvoiceLine } from '../../../api/purchasing'
import { formatCost } from '../../../lib/decimal'
import { inventoryPaths } from '../../../lib/inventoryLinks'
import { useAsync } from '../../../lib/useAsync'

interface FoundLine {
  invoice: Invoice
  line: InvoiceLine
}

/**
 * The confirmed invoice that holds the line, or `null`. No route reads a line by its id, so
 * this reads the confirmed invoices, newest first, one at a time until one holds it.
 */
async function findInvoiceLine(lineId: string): Promise<FoundLine | null> {
  for (const invoice of await listInvoices({ status: 'confirmed' })) {
    const line = (await getInvoice(invoice.id)).lines.find((one) => one.id === lineId)
    if (line) return { invoice, line }
  }
  return null
}

/**
 * #9006 K3 — "Bought on" for a lot or a unit an invoice line received or adopted: the invoice's
 * number and date, linked to its line, and the line's unit cost.
 */
export function BoughtOn({ lineId }: { lineId: string }) {
  const found = useAsync(() => findInvoiceLine(lineId), [lineId])
  if (found.error) return <span className="text-muted-foreground">an invoice line</span>
  if (!found.data) return <span className="text-muted-foreground">{found.data === null ? 'an invoice line' : '…'}</span>
  const { invoice, line } = found.data
  return (
    <span>
      <Link to={inventoryPaths.invoiceLine(invoice.id, line.id)} className="underline underline-offset-4">
        {invoice.number ?? 'Invoice'}, line {line.position}
      </Link>{' '}
      on {invoice.invoice_date}
      {line.unit_cost && <span className="text-muted-foreground">, {formatCost(line.unit_cost, invoice.currency, invoice.minor_exponent)} each</span>}
    </span>
  )
}
