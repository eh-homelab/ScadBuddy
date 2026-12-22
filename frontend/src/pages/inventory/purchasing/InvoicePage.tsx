import { ChevronDownIcon, ChevronLeftIcon } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { ApiError } from '../../../api/client'
import { listSpools, type Spool } from '../../../api/filament'
import {
  confirmInvoice,
  deleteInvoice,
  getCandidates,
  getInvoice,
  patchInvoice,
  listSuppliers,
  putInvoiceLines,
  type InvoiceDetail,
  type InvoiceLine,
  type InvoicePatch,
  type LineCandidates,
  type ZeroCostValue,
  type Supplier,
  zeroCostRefusal,
} from '../../../api/purchasing'
import { ZeroCostFields } from '../../../components/inventory/purchasing/ZeroCostFields'
import { useTypeFacts, zeroCostBody, zeroCostHints, zeroLines, type ZeroCostAsked, type ZeroCostText } from '../../../components/inventory/purchasing/zeroCost'
import { AmendDialog } from '../../../components/inventory/purchasing/AmendDialog'
import { InvoiceFile } from '../../../components/inventory/purchasing/InvoiceFile'
import { InvoiceFlowImport } from '../../../components/inventory/purchasing/InvoiceFlowImport'
import { InvoiceHeaderForm } from '../../../components/inventory/purchasing/InvoiceHeaderForm'
import { InvoiceLinesTable } from '../../../components/inventory/purchasing/InvoiceLinesTable'
import type { SpoolsRead } from '../../../components/inventory/purchasing/MakeStockDialog'
import { bodyOfLines, confirmCounts, draftOfLine, hasItem, lineErrors, taxBasisOf, type LineDraft, type LineErrors, type LineItem } from '../../../components/inventory/purchasing/invoiceLines'
import { InvoiceTotals } from '../../../components/inventory/purchasing/InvoiceTotals'
import { useMoney } from '../../../components/inventory/purchasing/useMoney'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { addDecimals, formatCost } from '../../../lib/decimal'
import { useLatest } from '../../../lib/useLatest'
import { useLeaveGuard } from '../../../lib/useLeaveGuard'
import { message } from '../../../components/inventory/purchasing/priceFormat'
import { inventoryPaths } from '../../../lib/inventoryLinks'
import { inventoryApi, type ItemKind, type Offer } from '../api'

/** The most items the page reads for the item picker (the items route's own cap). */
const ITEMS_MAX = 5000

/** How long after a field is left the lines are saved, so a tab through three fields is one save. */
const SAVE_DELAY_MS = 400

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

function Shell({ children }: { children: ReactNode }) {
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-page px-4 py-6">
        <Link to={inventoryPaths.invoices} className="mb-3 inline-flex items-center gap-1 text-[13px] text-muted-foreground hover:text-foreground">
          <ChevronLeftIcon className="size-3.5" /> Invoices
        </Link>
        {children}
      </div>
    </div>
  )
}

/**
 * #6266, #9006 K3 — one invoice at `/inventory/invoices/:id`, for items of every kind: its file
 * beside the receipt typed in. A draft is edited (the header saves on blur, the lines as they
 * are left, debounced) until it reconciles and every line names an item, proposes one, or is
 * an expense or a personal line; "Confirm" then receives its stock. A confirmed invoice keeps
 * its note, its file and its lines' links, marks an expense line personal and back (#9290);
 * "Amend" adds lines and re-enters its amounts.
 */
export function InvoicePage() {
  const { id = '' } = useParams()
  const navigate = useNavigate()
  const money = useMoney()
  const [invoice, setInvoice] = useState<InvoiceDetail | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [rows, setRows] = useState<LineDraft[]>([])
  const [errors, setErrors] = useState<LineErrors>({})
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  // The last lines save failed: the lines stay unsaved until a retry or a later edit saves them.
  const [failed, setFailed] = useState(false)
  // The keys of the rows the invoice's lines answer, by position: a row keeps its server figures (cost, tax) by key.
  const [savedKeys, setSavedKeys] = useState<string[]>([])
  const [items, setItems] = useState<LineItem[]>([])
  const [itemsCut, setItemsCut] = useState(false)
  const [kinds, setKinds] = useState<ItemKind[]>([])
  const [offers, setOffers] = useState<Offer[]>([])
  const [candidates, setCandidates] = useState<ReadonlyMap<number, LineCandidates>>(new Map())
  // Counts the lines saves the server took, so the candidates are read again after each.
  const [linesSaved, setLinesSaved] = useState(0)
  const [amending, setAmending] = useState(false)
  const [spools, setSpools] = useState<Spool[]>([])
  /** The spool list read after the last confirm; until then a missing spool is unknown, not deleted (R-6869-5). */
  const [spoolsCurrent, setSpoolsCurrent] = useState(false)
  /** Where the newest spool read is: "Make it stock" offers a filament item's spools only once it is `ready`. */
  const [spoolsRead, setSpoolsRead] = useState<SpoolsRead>('loading')
  const spoolRead = useRef(0)
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [asking, setAsking] = useState<'confirm' | 'delete' | null>(null)
  const [busy, setBusy] = useState(false)
  const [refusal, setRefusal] = useState<string | null>(null)
  // The $0 lines' values the confirm sends (#9301), and the lines a refused confirm named.
  const [zeroTexts, setZeroTexts] = useState<Record<number, ZeroCostText>>({})
  const [zeroAsked, setZeroAsked] = useState<ZeroCostAsked | null>(null)
  // On a phone the file starts folded, so the form leads; from `lg` it stands beside the form.
  const [fileOpen, setFileOpen] = useState(() => typeof matchMedia !== 'function' || matchMedia('(min-width: 1024px)').matches)

  const rowsRef = useRef<LineDraft[]>([])
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const version = useRef(0)
  const running = useRef(false)
  const again = useRef(false)
  // The page the answers belong to, and the newest save (header or lines) sent for it: an
  // answer that is not the newest would bring back a header the newer save has changed.
  const here = useLatest(id)
  const sent = useRef(0)
  // Saves in flight, and whether the newest one to finish failed: the server then holds what
  // the page cannot know, so the invoice is read again once nothing is in flight.
  const inflight = useRef(0)
  // Edits no save has taken yet: a field left with nothing changed sends nothing.
  const unsent = useRef(false)
  const stale = useRef(false)
  // The row key each line id of the invoice answers.
  const keyOfLine = useRef(new Map<string, string>())
  // Header saves in flight (state, so Confirm waits for them).
  const [headerSaves, setHeaderSaves] = useState(0)
  const heading = useRef<HTMLHeadingElement>(null)
  const focusHeading = useRef(false)

  const guard = useLeaveGuard(dirty)
  const free = invoice?.status === 'draft' ? zeroLines(invoice.lines, items, offers, zeroAsked, invoice.minor_exponent) : []
  const typeFacts = useTypeFacts(free)

  useEffect(() => {
    let live = true
    setInvoice(null)
    setLoadError(null)
    setFailed(false)
    setSaveError(null)
    setZeroTexts({})
    setZeroAsked(null)
    sent.current += 1
    getInvoice(id).then(
      (found) => {
        if (!live) return
        const next = found.lines.map(draftOfLine)
        rowsRef.current = next
        version.current = 0
        setSavedKeys(next.map((row) => row.key))
        remember(found, next.map((row) => row.key))
        unsent.current = false
        setRows(next)
        setErrors({})
        setDirty(false)
        setInvoice(found)
      },
      (cause) => live && setLoadError(cause instanceof ApiError && cause.status === 404 ? 'That invoice is gone. Pick another from the Invoices tab.' : message(cause, 'The invoice could not be loaded. Try again.')),
    )
    return () => {
      live = false
      if (timer.current) clearTimeout(timer.current)
    }
  }, [id])

  const supplierId = invoice?.supplier_id
  useEffect(() => {
    if (!supplierId) return
    let live = true
    inventoryApi.supplierOffers(supplierId, true).then(
      (rows) => live && setOffers(rows),
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [supplierId])

  // The server's candidates for each saved line of a draft: an item matched by SKU or name, and the stock it may adopt.
  // A lines save leaves the invoice's updated_at as it was, so each lines save the page takes reads them again (#9271).
  const draftVersion = invoice?.status === 'draft' ? invoice.updated_at : null
  useEffect(() => {
    if (!draftVersion) return
    let live = true
    getCandidates(id).then(
      (rows) => live && setCandidates(new Map(rows.map((row) => [row.position, row]))),
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [id, draftVersion, linesSaved])

  const readSpools = useCallback(() => {
    const read = ++spoolRead.current
    setSpoolsRead('loading')
    listSpools({ includeArchived: true }).then(
      (rows) => {
        if (read !== spoolRead.current) return
        setSpools(rows)
        setSpoolsCurrent(true)
        setSpoolsRead('ready')
      },
      () => {
        if (read === spoolRead.current) setSpoolsRead('failed')
      },
    )
  }, [])
  // A line whose item is past the list's cut still shows its item's name.
  const lineItemIds = invoice?.lines.map((line) => line.item_id).filter((id): id is string => id !== null).join(',') ?? ''
  // Each id read once: a failed read is not tried again on every change to `items`.
  const triedItems = useRef(new Set<string>())
  useEffect(() => {
    if (!itemsCut || lineItemIds === '') return
    let live = true
    const known = new Set(items.map((item) => item.id))
    for (const id of new Set(lineItemIds.split(','))) {
      if (known.has(id) || triedItems.current.has(id)) continue
      triedItems.current.add(id)
      inventoryApi.item(id).then(
        (item) => live && setItems((rows) => (rows.some((row) => row.id === item.id) ? rows : [...rows, item])),
        () => undefined,
      )
    }
    return () => {
      live = false
    }
  }, [itemsCut, lineItemIds, items])
  useEffect(() => {
    let live = true
    inventoryApi.items({ archived: true, limit: ITEMS_MAX }).then(
      (rows) => {
        if (!live) return
        setItems(rows)
        setItemsCut(rows.length >= ITEMS_MAX)
      },
      () => undefined,
    )
    inventoryApi.kinds(true).then(
      (rows) => live && setKinds(rows),
      () => undefined,
    )
    listSuppliers({ includeArchived: true }).then(
      (rows) => live && setSuppliers(rows),
      () => undefined,
    )
    readSpools()
    return () => {
      live = false
    }
  }, [readSpools])

  function edit(next: LineDraft[]) {
    rowsRef.current = next
    version.current += 1
    unsent.current = true
    setRows(next)
    setDirty(true)
  }

  /** Remember which row each line of `found` answers (by line id), for the rows' server figures. */
  function remember(found: InvoiceDetail, keys: string[]) {
    keyOfLine.current = new Map(found.lines.map((line, at) => [line.id, keys[at]!]))
  }

  /**
   * The invoice as the server holds it, unless a save was sent since. With a save in flight
   * the read could be answered before that save commits: it waits for the save (`settle`).
   */
  function refetch(page: string) {
    if (inflight.current > 0) {
      stale.current = true
      return
    }
    const seq = ++sent.current
    getInvoice(page).then(
      (found) => {
        if (here.current !== page || seq !== sent.current) return
        setInvoice(found)
        // By line id, not position: rows swapped, added or removed in unsent edits keep their own figures.
        const keys = found.lines.map((line) => keyOfLine.current.get(line.id))
        if (keys.every((key): key is string => key !== undefined)) {
          remember(found, keys)
          setSavedKeys(keys)
        } else {
          keyOfLine.current = new Map()
          setSavedKeys([])
        }
      },
      () => undefined,
    )
  }

  /** A save is over: when it was the last in flight after a failure, read the invoice again. */
  function settle(page: string) {
    inflight.current -= 1
    if (inflight.current === 0 && stale.current) {
      stale.current = false
      if (here.current === page) refetch(page)
    }
  }

  async function saveOnce() {
    const at = version.current
    const sending = rowsRef.current
    if (!unsent.current || Object.keys(lineErrors(sending)).length > 0) return
    unsent.current = false
    const page = id
    const seq = ++sent.current
    inflight.current += 1
    setSaving(true)
    setSaveError(null)
    setFailed(false)
    try {
      const saved = await putInvoiceLines(page, bodyOfLines(sending))
      if (here.current !== page) return
      // An older answer is dropped: the newer save's answer is the truth.
      // The line ids are learnt from every lines answer: a header save sent after this one
      // carries no row keys, so a later refetch needs this map to place the server figures.
      remember(saved, sending.map((row) => row.key))
      // A refused confirm named the lines as they were: the saved lines are asked about afresh.
      setZeroAsked(null)
      setLinesSaved((n) => n + 1)
      if (seq === sent.current) {
        setInvoice(saved)
        setSavedKeys(sending.map((row) => row.key))
      } else {
        // The newer answer may predate these lines (the server took this save after it): read again once every save is over.
        stale.current = true
      }
      // An edit made while this was in flight is saved by the commit that follows it.
      if (version.current === at) setDirty(false)
    } catch (cause) {
      if (here.current !== page) return
      unsent.current = true
      if (seq === sent.current) stale.current = true
      setFailed(true)
      setSaveError(message(cause, 'The lines could not be saved. Try again.'))
    } finally {
      settle(page)
      if (here.current === page) setSaving(false)
    }
  }

  /** One header change (the form sends them): its answer replaces the invoice only if no later save was sent. */
  async function saveHeader(patch: InvoicePatch) {
    const page = id
    // A move drops the old supplier's offers from the lines, here before any save can send them.
    const before = rowsRef.current
    if (patch.supplier_id && before.some((row) => row.offerId)) {
      const next = before.map((row) => ({ ...row, offerId: '' }))
      rowsRef.current = next
      setRows(next)
    }
    const seq = ++sent.current
    inflight.current += 1
    setHeaderSaves((n) => n + 1)
    try {
      const saved = await patchInvoice(page, patch)
      if (here.current !== page) return
      // A lines save sent before this one may reach the server after it, so this answer can lack those lines; that save then marks the page stale and it is read again once every save is over.
      if (seq === sent.current) {
        setInvoice(saved)
      }
    } catch (cause) {
      if (here.current === page) {
        if (seq === sent.current) stale.current = true
        // Refused: the lines keep the offers they had. A row whose offer was picked
        // while the request was out keeps that pick.
        if (patch.supplier_id && before !== rowsRef.current) {
          const next = rowsRef.current.map((row) => (row.offerId === '' ? { ...row, offerId: before.find((one) => one.key === row.key)?.offerId ?? '' } : row))
          rowsRef.current = next
          setRows(next)
        }
      }
      throw cause
    } finally {
      settle(page)
      setHeaderSaves((n) => n - 1)
    }
  }

  async function flush() {
    timer.current = null
    if (running.current) {
      again.current = true
      return
    }
    running.current = true
    try {
      do {
        again.current = false
        await saveOnce()
      } while (again.current)
    } finally {
      running.current = false
    }
  }

  /** A field was left: say what is wrong now, and save soon if nothing is. */
  function commit() {
    const found = lineErrors(rowsRef.current)
    setErrors(found)
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    if (Object.keys(found).length === 0) timer.current = setTimeout(() => void flush(), SAVE_DELAY_MS)
  }

  async function confirm(zeroCost: ZeroCostValue[]) {
    setBusy(true)
    setRefusal(null)
    const page = id
    try {
      const made = await confirmInvoice(page, zeroCost)
      if (here.current !== page) return
      setZeroTexts({})
      setZeroAsked(null)
      setSpoolsCurrent(false)
      setInvoice(made)
      setDirty(false)
      focusHeading.current = true
      setAsking(null)
      readSpools()
    } catch (cause) {
      if (here.current !== page) return
      const asked = zeroCostRefusal(cause)
      if (asked) setZeroAsked(asked)
      setRefusal(asked ? 'Some lines cost nothing: say what each is worth below.' : message(cause, 'The invoice could not be confirmed. Try again.'))
    } finally {
      if (here.current === page) setBusy(false)
    }
  }

  async function remove() {
    setBusy(true)
    setRefusal(null)
    const page = id
    try {
      await deleteInvoice(page)
      if (here.current !== page) return
      setDirty(false)
      navigate(inventoryPaths.invoices)
    } catch (cause) {
      if (here.current !== page) return
      setRefusal(message(cause, 'The draft could not be deleted. Try again.'))
      setBusy(false)
    }
  }

  const reload = () => refetch(id)

  if (loadError) {
    return (
      <Shell>
        <h1 className="text-lg font-semibold tracking-tight">Invoice</h1>
        <p role="alert" className="mt-2 text-[13px] text-warn">
          {loadError}
        </p>
      </Shell>
    )
  }
  if (!invoice) {
    return (
      <Shell>
        <h1 className="text-lg font-semibold tracking-tight">Loading the invoice…</h1>
      </Shell>
    )
  }

  const draft = invoice.status === 'draft'
  const computed = new Map<string, InvoiceLine>()
  if (savedKeys.length === invoice.lines.length) savedKeys.forEach((key, at) => computed.set(key, invoice.lines[at]!))
  const format = (amount: string) => formatCost(amount, invoice.currency, invoice.minor_exponent)
  const lineSum = invoice.lines.map((line) => line.line_total).reduce(addDecimals, '0')

  const firstBad = rows.findIndex((row) => errors[row.key])
  const untyped = rows.findIndex((row) => !hasItem(row))
  const reason = !draft
    ? null
    : rows.length === 0
      ? 'Add at least one line'
      : firstBad >= 0
        ? `Fix line ${firstBad + 1} first`
        : untyped >= 0
          ? `Line ${untyped + 1} names no item`
          : failed
            ? 'The lines are not saved'
            : dirty
              ? 'Saving the lines…'
              : headerSaves > 0
                ? 'Saving the header…'
                : money.currency === null
                ? "Reading the shop's currency…"
                : invoice.currency !== money.currency
                  ? `The invoice is in ${invoice.currency} but the shop's currency is ${money.currency}. Change the currency above.`
                  : invoice.reconciles !== true
                    ? `The total is ${format(invoice.difference ?? '0')} off the lines and shipping. Fix a price, the tax or the shipping.`
                    : null
  const counts = confirmCounts(rows)
  const zeroHints = zeroCostHints(free, zeroTexts, typeFacts, invoice.minor_exponent)
  const zeroCost = zeroCostBody(free, zeroTexts, typeFacts, invoice.minor_exponent)

  return (
    <Shell>
      <header className="mb-5 flex flex-wrap items-center gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <h1 ref={heading} tabIndex={-1} className="truncate text-lg font-semibold tracking-tight outline-none">
            Invoice {invoice.number ?? '(no number)'}
          </h1>
          <Badge variant={draft ? 'outline' : 'secondary'}>{draft ? 'Draft' : 'Confirmed'}</Badge>
        </div>
        {/* Outside the draft's buttons, so a receive run's end stays on screen once its confirm lands. */}
        <InvoiceFlowImport key={invoice.id} invoice={invoice} onChanged={reload} unsaved={draft && (dirty || headerSaves > 0)} />
        {draft && (
          <>
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setAsking('delete')}>
              Delete draft
            </Button>
            <Button type="button" size="sm" disabled={reason !== null || busy} aria-describedby="confirm-reason" onClick={() => setAsking('confirm')}>
              Confirm
            </Button>
          </>
        )}
        {!draft && (
          <Button type="button" variant="outline" size="sm" onClick={() => setAmending(true)}>
            Amend
          </Button>
        )}
      </header>
      <div className="mb-4 min-h-5 text-[13px]" aria-live="polite">
        {draft && reason && (
          <p id="confirm-reason" className="flex items-center gap-2 text-muted-foreground">
            {reason}
            {failed && !saving && (
              <Button type="button" variant="outline" size="xs" onClick={() => void flush()}>
                Retry
              </Button>
            )}
          </p>
        )}
        {draft && !reason && saving && <span className="text-muted-foreground">Saving…</span>}
      </div>
      {saveError && (
        <p role="alert" className="mb-3 text-[13px] text-warn">
          {saveError}
        </p>
      )}
      {refusal && asking === null && (
        <p role="alert" className="mb-3 text-[13px] text-warn">
          {refusal}
        </p>
      )}

      <div className="grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <Collapsible open={fileOpen} onOpenChange={setFileOpen} className="min-w-0 lg:sticky lg:top-4 lg:self-start">
          <CollapsibleTrigger asChild>
            <Button type="button" variant="outline" size="sm" className="mb-2 w-full justify-between lg:hidden">
              {fileOpen ? 'Hide the file' : 'Show the file'}
              <ChevronDownIcon aria-hidden className={fileOpen ? 'rotate-180' : ''} />
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent forceMount className="lg:data-[state=closed]:block">
            <InvoiceFile invoiceId={invoice.id} file={invoice.file} draft={draft} onChanged={reload} />
          </CollapsibleContent>
        </Collapsible>
        <div className="flex min-w-0 flex-col gap-6">
          <InvoiceHeaderForm invoice={invoice} suppliers={suppliers} editable={draft} onSave={saveHeader} />
          <section aria-labelledby="invoice-lines-heading" className="flex min-w-0 flex-col gap-2">
            <h2 id="invoice-lines-heading" className="text-sm font-semibold tracking-tight">
              Lines
            </h2>
            {draft && itemsCut && <p className="text-[12px] text-muted-foreground">The item picker lists the first {ITEMS_MAX.toLocaleString()} items only.</p>}
            {draft ? (
              <InvoiceLinesTable
                editable
                pending={dirty}
                rows={rows}
                computed={computed}
                errors={errors}
                offers={offers}
                items={items}
                kinds={kinds}
                candidates={candidates}
                spools={spools}
                money={format}
                onChange={edit}
                onCommit={commit}
              />
            ) : (
              <InvoiceLinesTable editable={false} lines={invoice.lines} supplierId={invoice.supplier_id} invoiceId={invoice.id} items={items} spools={spools} spoolsCurrent={spoolsCurrent} spoolsRead={spoolsRead} onReadSpools={readSpools} money={format} onLinksChanged={reload} onKindChanged={reload} kinds={kinds} />
            )}
          </section>
          <InvoiceTotals
            currency={invoice.currency}
            exponent={invoice.minor_exponent}
            subtotal={invoice.subtotal}
            tax={invoice.tax}
            taxBasis={taxBasisOf(invoice.lines)}
            shipping={invoice.shipping}
            lineSum={lineSum}
            total={invoice.total}
            difference={invoice.difference ?? '0'}
            reconciles={invoice.reconciles === true}
          />
        </div>
      </div>

      <AlertDialog open={asking === 'confirm'} onOpenChange={(open) => !open && !busy && setAsking(null)}>
        <AlertDialogContent
          onCloseAutoFocus={(event) => {
            // The Confirm button is gone once the invoice is confirmed: focus goes to the heading.
            if (!focusHeading.current) return
            focusHeading.current = false
            event.preventDefault()
            heading.current?.focus()
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Confirm this invoice?</AlertDialogTitle>
            <AlertDialogDescription>
              {plural(counts.stock, 'line receives', 'lines receive')} stock ({plural(counts.adopted, 'row', 'rows')} adopted), {plural(counts.proposed, 'new item', 'new items')}, {plural(counts.prices, 'price point', 'price points')}. After this the lines are frozen; the note, the file and the links can change, and Amend adds lines.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {free.length > 0 && <ZeroCostFields lines={free} texts={zeroTexts} facts={typeFacts} hints={zeroHints} currency={invoice.currency} disabled={busy} onChange={setZeroTexts} />}
          {refusal && (
            <p role="alert" className="text-[13px] text-warn">
              {refusal}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy || zeroCost === null}
              onClick={(event) => {
                event.preventDefault()
                if (zeroCost) void confirm(zeroCost)
              }}
            >
              Confirm invoice
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={asking === 'delete'} onOpenChange={(open) => !open && !busy && setAsking(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this draft?</AlertDialogTitle>
            <AlertDialogDescription>The draft and its lines are removed. Its file goes with it. No spool is touched.</AlertDialogDescription>
          </AlertDialogHeader>
          {refusal && (
            <p role="alert" className="text-[13px] text-warn">
              {refusal}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Keep it</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={busy}
              onClick={(event) => {
                event.preventDefault()
                void remove()
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {amending && (
        <AmendDialog
          invoice={invoice}
          items={items}
          kinds={kinds}
          offers={offers}
          spools={spools}
          money={format}
          onAmended={(amended) => {
            setInvoice(amended)
            setSpoolsCurrent(false)
            readSpools()
          }}
          onClose={() => setAmending(false)}
        />
      )}

      <AlertDialog open={guard.pending !== null} onOpenChange={(next) => !next && guard.stay()}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Leave without saving?</AlertDialogTitle>
            <AlertDialogDescription>Some line changes have not been saved, and will be lost.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Stay</AlertDialogCancel>
            <Button type="button" variant="destructive" onClick={guard.leave}>
              Leave without saving
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Shell>
  )
}
