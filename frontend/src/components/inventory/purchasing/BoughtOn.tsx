import { Link } from 'react-router'
import { ApiError } from '../../../api/client'
import { getLineInvoice, type Invoice, type InvoiceDetail, type InvoiceLine } from '../../../api/purchasing'
import { formatCost } from '../../../lib/decimal'
import { inventoryPaths } from '../../../lib/inventoryLinks'
import { useAsync } from '../../../lib/useAsync'

interface FoundLine {
  invoice: Invoice
  line: InvoiceLine
}

/** How long a read invoice serves every "Bought on" of its lines. */
const KEPT_MS = 30_000

/** Each line's invoice read, by line id; one read fills every line of its invoice. */
const reads = new Map<string, { at: number; invoice: Promise<InvoiceDetail | null> }>()

function lineInvoice(lineId: string): Promise<InvoiceDetail | null> {
  const kept = reads.get(lineId)
  if (kept && Date.now() - kept.at <= KEPT_MS) return kept.invoice
  const at = Date.now()
  const invoice = getLineInvoice(lineId).then(
    (found) => {
      for (const line of found.lines) if (!reads.has(line.id) || reads.get(line.id)!.at < at) reads.set(line.id, { at, invoice: Promise.resolve(found) })
      return found
    },
    (error: unknown) => {
      reads.delete(lineId)
      if (error instanceof ApiError && error.status === 404) return null
      throw error
    },
  )
  reads.set(lineId, { at, invoice })
  return invoice
}

/** The invoice that holds the line (`GET …/invoice-lines/{id}/invoice`, kept for `KEPT_MS`), or `null` for no such line. */
async function findInvoiceLine(lineId: string): Promise<FoundLine | null> {
  const invoice = await lineInvoice(lineId)
  const line = invoice?.lines.find((one) => one.id === lineId)
  return invoice && line ? { invoice, line } : null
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
