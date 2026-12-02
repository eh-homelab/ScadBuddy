import { ArrowLeftIcon, ExternalLinkIcon, SaveIcon } from 'lucide-react'
import { useEffect, useId, useMemo, useState } from 'react'
import { Link } from 'react-router'
import { ApiError } from '../../../../api/client'
import { getSpool, listTypes, type Spool } from '../../../../api/filament'
import { getInvoice, listInvoices, listSuppliers, putInvoiceLines, readLineInvoices, type Invoice, type InvoiceDetail } from '../../../../api/purchasing'
import { addMark, type Batch } from '../../../../lib/batchScan'
import { lineBody, linesFor, splitLine, type NewLine } from '../../../../lib/batchInvoice'
import { parseDecimal } from '../../../../lib/decimal'
import { inventoryPaths } from '../../../../lib/inventoryLinks'
import { useAsync } from '../../../../lib/useAsync'
import { bodyOfLines, draftOfLine } from '../../../inventory/purchasing/invoiceLines'
import { hasNewTags } from './batchSpools'
import { MakeSpools } from './MakeSpools'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'

/** "US-452318", or the invoice's date when it has no number. */
const invoiceName = (invoice: Pick<Invoice, 'number' | 'invoice_date'>) => invoice.number ?? `of ${invoice.invoice_date}`

/**
 * #9484 — Add to invoice: new tags in the selection become spools first (`MakeSpools`); then the
 * person picks an invoice, drafts first; then the lines it adds, one per spool type, with a
 * price for each or a split of one of the invoice's lines; Save sends the invoice's lines and
 * the new ones (`PUT …/lines` replaces the whole list).
 */
export function AddToInvoice({ batch, keys, onUpdate, onDone }: { batch: Batch; keys: string[]; onUpdate(fn: (batch: Batch) => Batch): void; onDone(): void }) {
  const [making, setMaking] = useState(() => hasNewTags(batch, keys))
  const [invoiceId, setInvoiceId] = useState<string | null>(null)
  if (making) return <MakeSpools batch={batch} keys={keys} onUpdate={onUpdate} onDone={() => setMaking(false)} doneLabel="Next: invoice" />
  return (
    <section aria-labelledby="add-to-invoice" className="flex flex-col gap-4">
      <h2 id="add-to-invoice" className="text-base font-medium">
        Add to invoice
      </h2>
      {invoiceId ? (
        <NewLines key={invoiceId} batch={batch} keys={keys} invoiceId={invoiceId} onUpdate={onUpdate} onBack={() => setInvoiceId(null)} />
      ) : (
        <InvoicePicker onPick={setInvoiceId} />
      )}
      <Button type="button" variant="ghost" className="h-11 self-start" onClick={onDone}>
        <ArrowLeftIcon /> Back to the batch
      </Button>
    </section>
  )
}

/** The invoices, drafts first and newest first; a search by number or supplier. Only a draft takes lines. */
function InvoicePicker({ onPick }: { onPick(id: string): void }) {
  const invoices = useAsync(() => listInvoices(), [])
  const suppliers = useAsync(() => listSuppliers({ includeArchived: true }), [])
  const [search, setSearch] = useState('')
  const supplierOf = useMemo(() => new Map((suppliers.data ?? []).map((one) => [one.id, one.name])), [suppliers.data])
  const words = search.trim().toLowerCase()
  const shown = [...(invoices.data ?? [])]
    .sort((a, b) => (a.status === b.status ? b.invoice_date.localeCompare(a.invoice_date) : a.status === 'draft' ? -1 : 1))
    .filter((one) => !words || `${one.number ?? ''} ${supplierOf.get(one.supplier_id) ?? ''}`.toLowerCase().includes(words))
  return (
    <div className="flex flex-col gap-2">
      <Input type="search" aria-label="Find an invoice" placeholder="Number or supplier" className="h-11" value={search} onChange={(event) => setSearch(event.target.value)} />
      {invoices.error && <p role="alert" className="text-warn">The invoices could not be read: {invoices.error.message}</p>}
      {invoices.loading && <p className="text-muted-foreground">Reading the invoices…</p>}
      <ul aria-label="Invoices" className="flex flex-col divide-y divide-border rounded-lg border border-border">
        {shown.map((invoice) => (
          <li key={invoice.id}>
            <button
              type="button"
              disabled={invoice.status !== 'draft'}
              onClick={() => onPick(invoice.id)}
              className="grid min-h-12 w-full grid-cols-[1fr_auto] items-center gap-3 px-3 py-2 text-left hover:bg-muted disabled:opacity-60 disabled:hover:bg-transparent"
            >
              <span className="min-w-0">
                <span className="block font-medium">{invoiceName(invoice)}</span>
                <span className="block text-muted-foreground">
                  {supplierOf.get(invoice.supplier_id) ?? 'A supplier'}, {invoice.invoice_date}
                </span>
              </span>
              <span className={invoice.status === 'draft' ? 'text-foreground' : 'text-muted-foreground'}>{invoice.status === 'draft' ? 'Draft' : 'Confirmed'}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** A selected spool, and where an invoice holds it already. */
type Held = { spool: Spool; key: string; draft: InvoiceDetail | null; confirmed: string | null }

/** What the lines step reads: the invoice, the selected spools, where invoices hold them, and the type names. */
async function readLines(batch: Batch, keys: string[], invoiceId: string) {
  const rows = batch.rows.filter((row) => keys.includes(row.key) && row.spoolId)
  const [invoice, drafts, spools, types] = await Promise.all([
    getInvoice(invoiceId),
    listInvoices({ status: 'draft' }).then((list) => Promise.all(list.map((one) => getInvoice(one.id)))),
    Promise.all(rows.map((row) => getSpool(row.spoolId!).then((spool) => ({ spool: spool as Spool, key: row.key })))),
    listTypes({ includeArchived: true }),
  ])
  const draftOf = new Map(drafts.flatMap((draft) => draft.lines.flatMap((line) => line.adopt_ids.map((id) => [id, draft] as const))))
  const lineIds = spools.flatMap(({ spool }) => (spool.invoice_line_id && !draftOf.has(spool.id) ? [spool.invoice_line_id] : []))
  const lineInvoices = await readLineInvoices(lineIds)
  const held: Held[] = spools.map(({ spool, key }) => {
    const draft = draftOf.get(spool.id) ?? null
    const on = !draft && spool.invoice_line_id ? (lineInvoices.get(spool.invoice_line_id) ?? null) : null
    return { spool, key, draft, confirmed: on && on.status === 'confirmed' ? invoiceName(on) : null }
  })
  const typeName = new Map(types.map((type) => [type.id, [type.code, type.colour_name].filter(Boolean).join(' ')]))
  return { invoice, held, typeName }
}

/** The lines the invoice gets, the spools other invoices hold, the split, and Save. */
function NewLines({ batch, keys, invoiceId, onUpdate, onBack }: { batch: Batch; keys: string[]; invoiceId: string; onUpdate(fn: (batch: Batch) => Batch): void; onBack(): void }) {
  const read = useAsync(() => readLines(batch, keys, invoiceId), [invoiceId])
  // The spools on another draft that the person ticked back in.
  const [ticked, setTicked] = useState<Set<string>>(() => new Set())
  const [prices, setPrices] = useState<Record<string, string>>({})
  const [splitId, setSplitId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const splitLabel = useId()
  useEffect(() => setPrices({}), [splitId])

  if (read.loading || !read.data) {
    return read.error ? (
      <p role="alert" className="text-warn">
        The invoice could not be read: {read.error.message}
      </p>
    ) : (
      <p className="text-muted-foreground">Reading the invoice…</p>
    )
  }
  const { invoice, held, typeName } = read.data
  const name = invoiceName(invoice)
  const elsewhere = held.filter((one) => one.draft || one.confirmed)
  const untyped = held.filter((one) => !one.spool.type_id && !one.confirmed)
  const going = held.filter((one) => one.spool.type_id && !one.confirmed && (!one.draft || ticked.has(one.spool.id)))
  // A spool type's item has the type's id (filament_spool_types.item_id; the K3 migration and Go's type create make it so).
  const base = linesFor(
    going.map((one) => ({ id: one.spool.id, typeId: one.spool.type_id!, typeName: typeName.get(one.spool.type_id!) ?? `Spool type ${one.spool.type_id}` })),
    new Map(going.map((one) => [one.spool.type_id!, one.spool.type_id!])),
  )
  const split = invoice.lines.find((line) => line.id === splitId) ?? null
  const shared = split ? splitLine(split.line_subtotal, split.tax_basis === 'line' ? split.line_tax : null, base) : base
  const lines: NewLine[] = shared.map((line) => (prices[line.typeId] !== undefined ? { ...line, unitPrice: prices[line.typeId]!, lineSubtotal: null } : line))
  const ready = lines.length > 0 && lines.every((line) => parseDecimal(line.unitPrice) !== null)

  async function save() {
    setBusy(true)
    setError(null)
    try {
      const kept = bodyOfLines(invoice.lines.filter((line) => line.id !== splitId).map(draftOfLine))
      await putInvoiceLines(invoice.id, [...kept, ...lines.map((line) => lineBody({ ...line, unitPrice: parseDecimal(line.unitPrice)! }))])
      const done = going.map((one) => one.key)
      onUpdate((now) => addMark(now, done, { kind: 'invoiced', text: `On invoice ${name}`, at: new Date().toISOString() }))
      setSaved(true)
    } catch (cause) {
      setError(`The invoice was not saved: ${cause instanceof ApiError ? cause.detail : 'try again'}.`)
    } finally {
      setBusy(false)
    }
  }

  if (saved) {
    return (
      <div className="flex flex-col gap-2">
        <p role="status">The lines are on invoice {name}. Check it and confirm it on the invoice page.</p>
        <Link to={inventoryPaths.invoice(invoice.id)} className="inline-flex items-center gap-1 self-start font-medium text-primary underline underline-offset-4">
          <ExternalLinkIcon className="size-4" aria-hidden="true" />
          Open invoice {name}
        </Link>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-4">
      <p>
        Invoice <span className="font-medium">{name}</span>.{' '}
        <button type="button" className="text-primary underline underline-offset-4" onClick={onBack}>
          Pick another
        </button>
      </p>
      {lines.length === 0 ? (
        <p className="text-muted-foreground">No selected spool can go on this invoice.</p>
      ) : (
        <div className="-mx-1 overflow-x-auto px-1">
          <table aria-label="New lines" className="w-full border-collapse text-left">
            <thead className="text-muted-foreground">
              <tr>
                <th className="py-1 pr-2 font-normal">Line</th>
                <th className="py-1 pr-2 text-right font-normal">Qty</th>
                <th className="py-1 font-normal">Unit price</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((line) => (
                <tr key={line.typeId} className="border-t border-border align-top">
                  <td className="py-2 pr-2">
                    <span className="block font-medium break-words">{line.description}</span>
                    <span className="block text-muted-foreground">
                      {going
                        .filter((one) => line.adoptIds.includes(one.spool.id))
                        .map((one) => `S-${one.spool.number}`)
                        .join(', ')}
                    </span>
                  </td>
                  <td className="py-2 pr-2 text-right tabular-nums">{line.quantity}</td>
                  <td className="w-28 py-2">
                    <Input
                      inputMode="decimal"
                      aria-label={`Unit price, ${line.description}`}
                      className="h-10 tabular-nums"
                      value={line.unitPrice}
                      onChange={(event) => setPrices((now) => ({ ...now, [line.typeId]: event.target.value }))}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {invoice.lines.length > 0 && lines.length > 0 && (
        <div className="flex flex-col gap-1">
          <label id={splitLabel} htmlFor={`${splitLabel}-select`} className="font-medium">
            Split a line
          </label>
          <select
            id={`${splitLabel}-select`}
            aria-labelledby={splitLabel}
            value={splitId}
            onChange={(event) => setSplitId(event.target.value)}
            className="h-11 rounded-md border border-input bg-background px-2"
          >
            <option value="">No line</option>
            {invoice.lines.map((line) => (
              <option key={line.id} value={line.id}>
                {line.description} ({line.line_subtotal})
              </option>
            ))}
          </select>
          <p className="text-muted-foreground">Its amount is shared over the new lines by spool count, and the line comes off the invoice.</p>
        </div>
      )}
      {(elsewhere.length > 0 || untyped.length > 0) && (
        <div role="group" aria-label="Spools on other invoices" className="flex flex-col gap-2 rounded-lg border border-border p-3">
          {elsewhere.map((one) =>
            one.confirmed ? (
              <p key={one.spool.id} className="text-muted-foreground">
                S-{one.spool.number} is on confirmed invoice {one.confirmed}; it is left out.
              </p>
            ) : (
              <label key={one.spool.id} className="flex items-start gap-3">
                <Checkbox
                  className="mt-0.5"
                  aria-label={`S-${one.spool.number}`}
                  checked={ticked.has(one.spool.id)}
                  onCheckedChange={(on) =>
                    setTicked((now) => {
                      const next = new Set(now)
                      if (on === true) next.add(one.spool.id)
                      else next.delete(one.spool.id)
                      return next
                    })
                  }
                />
                <span>
                  S-{one.spool.number} is on a draft, {one.draft!.id === invoice.id ? 'this invoice' : `invoice ${invoiceName(one.draft!)}`}. Tick it to add it here too.
                </span>
              </label>
            ),
          )}
          {untyped.map((one) => (
            <p key={one.spool.id} className="text-muted-foreground">
              S-{one.spool.number} has no spool type, so no line can take it.
            </p>
          ))}
        </div>
      )}
      {error && (
        <p role="alert" className="text-warn">
          {error}
        </p>
      )}
      <Button type="button" className="h-11 self-start" disabled={!ready || busy} onClick={() => void save()}>
        <SaveIcon /> Save
      </Button>
    </div>
  )
}
