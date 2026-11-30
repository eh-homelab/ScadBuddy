import { Link } from 'react-router'
import { getInvoice, listInvoices, type Invoice, type InvoiceLine } from '../../../api/purchasing'
import { formatCost } from '../../../lib/decimal'
import { inventoryPaths } from '../../../lib/inventoryLinks'
import { useAsync } from '../../../lib/useAsync'

interface FoundLine {
  invoice: Invoice
  line: InvoiceLine
}

/** How long one read of the confirmed invoices serves every "Bought on" of a page. */
const SHARED_MS = 30_000

let shared: { at: number; invoices: Promise<Invoice[]>; details: Map<string, ReturnType<typeof getInvoice>> } | null = null

/** The read every "Bought on" of the page shares: the confirmed invoices, and each one's detail. */
function sharedReads() {
  if (!shared || Date.now() - shared.at > SHARED_MS) {
    const invoices = listInvoices({ status: 'confirmed' })
    invoices.catch(() => (shared = null))
    shared = { at: Date.now(), invoices, details: new Map() }
  }
  return shared
}

function detailOf(reads: NonNullable<typeof shared>, id: string) {
  let detail = reads.details.get(id)
  if (!detail) {
    detail = getInvoice(id)
    detail.catch(() => reads.details.delete(id))
    reads.details.set(id, detail)
  }
  return detail
}

/**
 * The confirmed invoice that holds the line, or `null`. No route reads a line by its id, so
 * this reads the confirmed invoices, newest first, one at a time until one holds it. Every
 * "Bought on" on the page shares the list and the details it reads (`sharedReads`), so a page
 * of lots reads each invoice once; a line the shared list misses reads the list again once.
 */
async function findInvoiceLine(lineId: string): Promise<FoundLine | null> {
  const started = Date.now()
  let reads = sharedReads()
  for (;;) {
    for (const invoice of await reads.invoices) {
      const line = (await detailOf(reads, invoice.id)).lines.find((one) => one.id === lineId)
      if (line) return { invoice, line }
    }
    // A list read before this call may miss an invoice confirmed since: read it once more.
    if (reads.at >= started) return null
    if (shared === reads) shared = null
    reads = sharedReads()
  }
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
