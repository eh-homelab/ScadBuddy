import { useId, useRef, useState } from 'react'
import { newRequestId } from '../../../api/client'
import type { Spool } from '../../../api/filament'
import { amendInvoice, getNewLineCandidates, type CostChange, type InvoiceDetail, type InvoiceAmended, type LineCandidates, zeroCostRefusal } from '../../../api/purchasing'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { exactCost, formatCost, parseDecimal } from '../../../lib/decimal'
import { filamentLinks } from '../../../lib/filamentLinks'
import { inventoryPaths } from '../../../lib/inventoryLinks'
import { inventoryApi, type ItemKind, type Offer } from '../../../pages/inventory/api'
import { minorToMajor } from '../../../pages/inventory/format'
import { EntityLink } from '../../filament/EntityLink'
import { bodyOfLines, lineErrors, type LineDraft, type LineErrors, type LineItem } from './invoiceLines'
import { askedLines, useTypeFacts, zeroCostBody, zeroCostHints, type ZeroCostAsked, type ZeroCostText, type ZeroSource } from './zeroCost'
import { ZeroCostFields } from './ZeroCostFields'
import { Money } from './Money'
import { InvoiceLinesTable } from './InvoiceLinesTable'
import { message } from './priceFormat'

/**
 * A unit cost in minor units (`"1198.5"` cents) as the result list shows it, in the invoice's
 * currency: rounded to the minor unit, with every digit in `Money`'s tooltip (#9807), so a
 * change smaller than the minor unit still shows what changed.
 */
function MinorCost({ minor, currency, exponent }: { minor: string | null | undefined; currency: string; exponent: number }) {
  if (minor == null) return <>unknown</>
  const major = minorToMajor(minor, exponent)
  return <Money text={formatCost(major, currency, exponent)} exact={exactCost(major, currency, exponent)} />
}

/** A spool's cost per kg, in major units (Go's `CostChange` for a spool), with every digit as `MinorCost`. */
function KgCost({ perKg, currency, exponent }: { perKg: string | null | undefined; currency: string; exponent: number }) {
  if (perKg == null) return <>unknown</>
  return (
    <>
      <Money text={formatCost(perKg, currency, exponent)} exact={exactCost(perKg, currency, exponent)} />
      /kg
    </>
  )
}

function ChangedRow({ change, currency, exponent }: { change: CostChange; currency: string; exponent: number }) {
  const to = change.kind === 'spool' ? filamentLinks.spool(change.id) : change.kind === 'lot' ? inventoryPaths.lot(change.id) : inventoryPaths.unit(change.id)
  const name = change.kind === 'spool' ? 'Spool' : change.kind === 'lot' ? 'Lot' : 'Unit'
  return (
    <li>
      <EntityLink to={to}>{name}</EntityLink>:{' '}
      {change.kind === 'spool' ? (
        <>
          <KgCost perKg={change.old_unit_cost} currency={currency} exponent={exponent} /> to{' '}
          <KgCost perKg={change.new_unit_cost} currency={currency} exponent={exponent} />
        </>
      ) : (
        <>
          <MinorCost minor={change.old_unit_cost} currency={currency} exponent={exponent} /> to{' '}
          <MinorCost minor={change.new_unit_cost} currency={currency} exponent={exponent} /> each
        </>
      )}
    </li>
  )
}

/**
 * #9006 K3 — amend a confirmed invoice: add lines, re-enter the header's money, and choose
 * "Keep confirmed lines" (the new lines take what the confirmed ones do not hold) or
 * "Re-spread over all lines" (every line's cost is worked out again, and its stock re-costed).
 * The result lists what changed, with "Re-cost past uses" for each lot whose cost moved. A
 * 409 `zero_cost_line_needs_value` asks what each $0 line it names is worth (#9301).
 */
export function AmendDialog({
  invoice,
  items,
  kinds,
  offers,
  spools,
  money,
  onAmended,
  onClose,
}: {
  invoice: InvoiceDetail
  items: readonly LineItem[]
  kinds: readonly Pick<ItemKind, 'id' | 'name' | 'tracking' | 'archived_at'>[]
  offers: Offer[]
  spools: Spool[]
  money: (amount: string) => string
  onAmended: (amended: InvoiceAmended) => void
  onClose: () => void
}) {
  const id = useId()
  const [header, setHeader] = useState({ subtotal: invoice.subtotal, tax: invoice.tax, shipping: invoice.shipping, total: invoice.total })
  const [rows, setRows] = useState<LineDraft[]>([])
  // The table calls onChange then onCommit in one tick, so the check reads the rows it was just
  // given. onChange is the only writer of `rows`.
  const latestRows = useRef(rows)
  const [errors, setErrors] = useState<LineErrors>({})
  const [respread, setRespread] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<InvoiceAmended | null>(null)
  const [recost, setRecost] = useState<'idle' | 'running' | 'done' | string>('idle')
  // The $0 lines a refused amend named, and the person's values for them (#9301).
  const [zeroAsked, setZeroAsked] = useState<ZeroCostAsked | null>(null)
  const [zeroTexts, setZeroTexts] = useState<Record<number, ZeroCostText>>({})
  // The last attempt's body and key: "Try again" with the same body sends the same key.
  const attempt = useRef<{ body: string; key: string } | null>(null)
  // The lots already re-costed: a retry after a failure goes on from the lot that failed.
  const recosted = useRef(new Set<string>())
  // The new rows' candidates (#9277): the stock each could adopt, by the position the amend gives it.
  const firstNewPosition = (invoice.lines.at(-1)?.position ?? 0) + 1
  const [candidates, setCandidates] = useState<ReadonlyMap<number, LineCandidates>>(new Map())
  const candidatesAsked = useRef(0)

  /** Asks for the rows' candidates; only the newest answer lands, and a failed read leaves them as they were. */
  function readCandidates(next: LineDraft[]) {
    const asked = ++candidatesAsked.current
    const lines = next.map((row) => ({
      description: row.description.trim(),
      sku: row.sku.trim() || null,
      colour_code: row.colourCode.trim() || null,
      item_id: row.itemId || null,
      proposed_item: row.itemId ? null : row.proposedItem,
    }))
    getNewLineCandidates(invoice.id, lines).then(
      (found) => asked === candidatesAsked.current && setCandidates(new Map(found.map((one) => [one.position, one]))),
      () => undefined,
    )
  }

  // The lines the amend sends, by position: the confirmed ones, then the new rows.
  const sentLines: ZeroSource[] = [
    ...invoice.lines,
    ...rows.map((row, at) => ({
      position: invoice.lines.length + at + 1,
      description: row.description,
      line_total: '0',
      item_id: row.itemId || null,
      proposed_item: row.itemId ? null : row.proposedItem,
      offer_id: row.offerId || null,
      pack_size: row.packSize.trim() || '1',
    })),
  ]
  const free = zeroAsked ? askedLines(sentLines, [...items], offers, zeroAsked, invoice.minor_exponent) : []
  const typeFacts = useTypeFacts(free)
  const zeroHints = zeroCostHints(free, zeroTexts, typeFacts, invoice.minor_exponent)
  const zeroCost = zeroCostBody(free, zeroTexts, typeFacts, invoice.minor_exponent)
  /** A change to what the amend sends asks about its $0 lines afresh. */
  const unask = () => setZeroAsked(null)

  async function submit() {
    if (!zeroCost) return
    const found = lineErrors(rows)
    setErrors(found)
    if (Object.keys(found).length) return setError('Fix the lines first.')
    const money = Object.fromEntries(Object.entries(header).map(([key, value]) => [key, parseDecimal(value)]))
    if (Object.values(money).some((value) => value === null)) return setError('Enter each amount as a number, such as 12.50.')
    setBusy(true)
    setError(null)
    try {
      const body = { subtotal: money.subtotal!, tax: money.tax!, shipping: money.shipping!, total: money.total!, lines: bodyOfLines(rows), respread, ...(zeroCost.length ? { zero_cost: zeroCost } : {}) }
      const text = JSON.stringify(body)
      if (attempt.current?.body !== text) attempt.current = { body: text, key: newRequestId() }
      const amended = await amendInvoice(invoice.id, body, attempt.current.key)
      setResult(amended)
      onAmended(amended)
    } catch (cause) {
      const asked = zeroCostRefusal(cause)
      if (asked) setZeroAsked(asked)
      setError(asked ? 'Some lines cost nothing: say what each is worth below.' : message(cause, 'The invoice was not amended. Try again.'))
    } finally {
      setBusy(false)
    }
  }

  async function recostPastUses(changes: CostChange[]) {
    setRecost('running')
    try {
      for (const lot of changes.filter((change) => change.kind === 'lot' && !recosted.current.has(change.id))) {
        await inventoryApi.recostLot(lot.id)
        recosted.current.add(lot.id)
      }
      setRecost('done')
    } catch (cause) {
      setRecost(message(cause, 'The past uses were not re-costed. Try again.'))
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-6xl">
        <DialogHeader>
          <DialogTitle>{result ? 'Invoice amended' : 'Amend this invoice'}</DialogTitle>
          <DialogDescription>{result ? 'What changed:' : `Add the lines the confirm missed and enter the receipt’s amounts again. New lines are received on ${invoice.invoice_date}, the invoice’s date.`}</DialogDescription>
        </DialogHeader>
        {result ? (
          <div className="flex flex-col gap-3 text-[13px]">
            <ul className="flex flex-col gap-0.5">
              {result.allocations.map((row) => (
                <li key={row.line_id}>
                  Line {row.position}: {row.old == null ? `new, ${money(row.new)}` : row.old === row.new ? `kept, ${money(row.new)}` : `${money(row.old)} to ${money(row.new)}`}
                </li>
              ))}
            </ul>
            {result.changed.length > 0 ? (
              <>
                <h3 className="font-medium">Stock re-costed</h3>
                <ul className="flex flex-col gap-0.5">
                  {result.changed.map((change) => (
                    <ChangedRow key={`${change.kind}-${change.id}`} change={change} currency={invoice.currency} exponent={invoice.minor_exponent} />
                  ))}
                </ul>
                {result.changed.some((change) => change.kind === 'lot') && (
                  <div className="flex items-center gap-2">
                    <Button type="button" variant="outline" size="sm" disabled={recost === 'running' || recost === 'done'} onClick={() => void recostPastUses(result.changed)}>
                      Re-cost past uses
                    </Button>
                    {recost === 'done' && <span className="text-muted-foreground">Past uses re-costed.</span>}
                    {recost !== 'idle' && recost !== 'running' && recost !== 'done' && (
                      <span role="alert" className="text-warn">
                        {recost}
                      </span>
                    )}
                  </div>
                )}
                {result.changed.some((change) => change.kind !== 'lot') && (
                  <p className="text-muted-foreground">Re-cost past uses works on lots only. A unit or a spool keeps its new cost, and its past uses are not re-costed.</p>
                )}
              </>
            ) : (
              <p className="text-muted-foreground">No stock changed its cost.</p>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-4 text-[13px]">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {(['subtotal', 'tax', 'shipping', 'total'] as const).map((field) => (
                <div key={field} className="flex flex-col gap-1">
                  <Label htmlFor={`${id}-${field}`} className="capitalize">
                    {field}
                  </Label>
                  <Input id={`${id}-${field}`} inputMode="decimal" value={header[field]} onChange={(e) => {
                      unask()
                      setHeader({ ...header, [field]: e.target.value })
                    }}
                  />
                </div>
              ))}
            </div>
            <InvoiceLinesTable
              editable
              rows={rows}
              computed={new Map()}
              errors={errors}
              offers={offers}
              items={items}
              kinds={kinds}
              candidates={candidates}
              firstNewPosition={firstNewPosition}
              spools={spools}
              money={money}
              onChange={(next) => {
                // A removed row shifts the rows below it up: the candidates, by position, are no longer theirs.
                if (next.length < latestRows.current.length) setCandidates(new Map())
                latestRows.current = next
                unask()
                setRows(next)
              }}
              onCommit={() => {
                setErrors(lineErrors(latestRows.current))
                readCandidates(latestRows.current)
              }}
            />
            <RadioGroup value={respread ? 'respread' : 'keep'} onValueChange={(value) => {
                unask()
                setRespread(value === 'respread')
              }} aria-label="How the cost is spread">
              <div className="flex items-start gap-2">
                <RadioGroupItem value="keep" id={`${id}-keep`} />
                <Label htmlFor={`${id}-keep`} className="flex flex-col items-start gap-0.5 font-normal">
                  <span className="font-medium">Keep confirmed lines</span>
                  <span className="text-muted-foreground">The confirmed lines keep their cost. The new lines take the rest of the total.</span>
                </Label>
              </div>
              <div className="flex items-start gap-2">
                <RadioGroupItem value="respread" id={`${id}-respread`} />
                <Label htmlFor={`${id}-respread`} className="flex flex-col items-start gap-0.5 font-normal">
                  <span className="font-medium">Re-spread over all lines</span>
                  <span className="text-muted-foreground">Tax and shipping are spread over every line again, and the stock they made takes its new cost.</span>
                </Label>
              </div>
            </RadioGroup>
            {free.length > 0 && <ZeroCostFields lines={free} texts={zeroTexts} facts={typeFacts} hints={zeroHints} currency={invoice.currency} disabled={busy} onChange={setZeroTexts} />}
            {error && (
              <p role="alert" className="text-warn">
                {error}
              </p>
            )}
          </div>
        )}
        <DialogFooter>
          {result ? (
            <Button type="button" onClick={onClose}>
              Done
            </Button>
          ) : (
            <>
              <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
                Cancel
              </Button>
              <Button type="button" disabled={busy || zeroCost === null} onClick={() => void submit()}>
                Amend invoice
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
