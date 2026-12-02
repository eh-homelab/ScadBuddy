import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link } from 'react-router'
import { settled } from '../../api/client'
import type { OperationAccepted } from '../../api/types'
import type { ShopMoney } from '../../components/inventory/purchasing/useMoney'
import { DataTable, type Column } from '../../components/records/DataTable'
import { cmpDecimals, parseDecimal } from '../../lib/decimal'
import { inventoryAnchors, inventoryPaths } from '../../lib/inventoryLinks'
import { useAsync } from '../../lib/useAsync'
import { useHashTarget } from '../../lib/useHashTarget'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { inventoryApi, type Item, type ItemNewestPrice, type Lot, type Move, type Offer, type RecostResult, type Unit, type SettableStatus, type WriteOptions } from './api'
import { PlaceSelect, PlacesError } from './PlaceSelect'
import { StillWorking } from './StillWorking'
import { BoughtOn } from '../../components/inventory/purchasing/BoughtOn'
import { useLineInvoices } from '../../components/inventory/purchasing/useLineInvoices'
import { activityHref, failed, usePress } from './usePress'
import { placeName, usePlaces, type Place } from './places'
import { dayText, dec, foreignCostText, majorToMinor, minorText, minorToMajor, qtyText, SETTABLE_STATUSES, STATUS_LABELS, unitLabel, valueText } from './format'


/** A unit cost may keep four places past the currency's own, as `formatUnitCost` shows it. */
const UNIT_COST_PLACES = 4


/** One form of the stock actions, under the buttons; `name` is its accessible name. */
function ActionForm({ name, onSubmit, children, error, running }: { name: string; onSubmit: () => void; children: ReactNode; error: string | null; running: OperationAccepted | null }) {
  return (
    <form
      aria-label={name}
      onSubmit={(event: FormEvent) => {
        event.preventDefault()
        onSubmit()
      }}
      className="flex flex-col gap-2 rounded-md border p-3 text-[13px]"
    >
      <div className="flex flex-wrap items-end gap-3">{children}</div>
      {running && <StillWorking id={running.id} href={activityHref(running.id)} />}
      {error && (
        <p role="alert" className="text-warn">
          {error}
        </p>
      )}
    </form>
  )
}

function Field({ label, children, id }: { label: string; children: ReactNode; id: string }) {
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  )
}

/**
 * Runs a write, keeping its failure to show. The button waits only until the server answers
 * or accepts the write; while an accepted write runs, `running` shows it, and a second press
 * attaches to it (`usePress`).
 */
function useWrite(onDone: () => void) {
  const { busy, running, press } = usePress()
  const [error, setError] = useState<string | null>(null)
  return {
    busy,
    running,
    error,
    fail: setError,
    /** `what` is the write's body: the same body pressed again while it runs attaches. */
    async run(write: (options: WriteOptions) => Promise<unknown>, fallback: string, what: unknown) {
      setError(null)
      try {
        await press(write, what)
        onDone()
      } catch (cause) {
        setError(failed(cause, fallback))
      }
    },
  }
}

type Open = 'receive' | 'use' | 'count' | null

/** Reads again in the background each time the page's `version` moves (after every change it makes). */
function useRefreshOn(version: number, refresh: () => void) {
  const seen = useRef(version)
  useEffect(() => {
    if (seen.current === version) return
    seen.current = version
    refresh()
  }, [version, refresh])
}

/** The anchor id's lot, or null. */
const lotAnchored = (hashId: string | null) => (hashId?.startsWith('lot-') ? hashId.slice('lot-'.length) : null)

/** A lot something has taken from or put back: its stock moved past the receive, or a listed move names it. */
const hasUses = (lot: Lot, moved: ReadonlySet<string>) => moved.has(lot.id) || dec(lot.on_hand) !== dec(lot.received_qty)

/**
 * #7067 — a lot item's stock: its lots in FIFO order, "Receive", "Use" and "Count", a lot's
 * cost and "Re-cost past uses" (on every lot with uses). A use past the stock on hand goes
 * below 0 and is flagged for review; stock never blocks (spec §6.6). `offers` is null until
 * they are read (or when the read failed: the page says so). `#lot-<id>` scrolls once the
 * lots have rendered.
 */
export function LotStock({ item, offers, money, moved, version, onChanged }: { item: Item; offers: Offer[] | null; money: ShopMoney; moved: ReadonlySet<string>; version: number; onChanged: () => void }) {
  const lots = useAsync(() => inventoryApi.lots(item.id), [item.id])
  useRefreshOn(version, lots.refresh)
  // One read for the "Bought on" of every lot.
  const bought = useLineInvoices(lots.data?.flatMap((lot) => (lot.invoice_line_id ? [lot.invoice_line_id] : [])) ?? [])
  useRefreshOn(version, bought.refresh)
  const named = lotAnchored(useHashTarget(!!lots.data))
  const places = usePlaces()
  const [placing, setPlacing] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState<Open>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const [costed, setCosted] = useState<string | null>(null)
  const [recost, setRecost] = useState<RecostResult | null>(null)
  const [recosting, setRecosting] = useState<string | null>(null)
  const [recostRunning, setRecostRunning] = useState<string | null>(null)
  // Ends the follow of a re-cost's 202 when the page goes.
  const leaving = useRef(new AbortController())
  useEffect(() => {
    const controller = new AbortController()
    leaving.current = controller
    return () => controller.abort()
  }, [])
  // Go's newest offer price of the item in the shop's currency (Ruling 4's prefill); the offer it came from names the supplier and pack.
  const newest = useAsync(() => (money.currency ? inventoryApi.newestPrices([item.id], money.currency).then((found) => found[0] ?? null) : Promise.resolve(null)), [item.id, money.currency])
  useRefreshOn(version, newest.refresh)
  const priced = newest.data ? offers?.find((offer) => offer.id === newest.data!.offer_id) : undefined

  async function recostLot(lotId: string) {
    if (recosting) return
    setRecosting(lotId)
    setError(null)
    try {
      // A 202: the `RecostLot` workflow runs on (#6949 K1 Task 16). The same request, with
      // its key, goes again until it answers with what the re-cost changed.
      const key = crypto.randomUUID()
      const answer = await settled(() => inventoryApi.recostLot(lotId, key), (running) => setRecostRunning(running.workflow_id), leaving.current.signal)
      setRecost(answer)
      onChanged()
    } catch (cause) {
      if (!leaving.current.signal.aborted) setError(failed(cause, 'The past uses could not be re-costed. Try again.'))
    } finally {
      setRecosting(null)
      setRecostRunning(null)
    }
  }

  function done() {
    setOpen(null)
    onChanged()
  }

  const columns: Column<Lot>[] = [
    { key: 'received', header: 'Received', cell: (lot) => dayText(lot.received_at) },
    { key: 'qty', header: 'Quantity', className: 'sb-num', cell: (lot) => qtyText(lot.received_qty, item.uom) },
    { key: 'on_hand', header: 'On hand', className: 'sb-num', cell: (lot) => <span className={Number(dec(lot.on_hand)) < 0 ? 'text-warn' : undefined}>{qtyText(lot.on_hand, item.uom)}</span> },
    {
      key: 'cost',
      header: 'Unit cost',
      className: 'sb-num',
      cell: (lot) =>
        editing === lot.id ? (
          <LotCostEditor
            lot={lot}
            money={money}
            onCancel={() => setEditing(null)}
            onSaved={() => {
              setEditing(null)
              setCosted(lot.id)
              setRecost(null)
              onChanged()
            }}
          />
        ) : (
          <span>
            {minorText(lot.unit_cost_minor, money, lot.cost_unknown)}
            {lot.cost_currency && lot.foreign_unit_cost_minor && (
              <span className="block text-[12px] text-muted-foreground">bought at {foreignCostText(lot.foreign_unit_cost_minor, lot.cost_currency, money)} a unit</span>
            )}
          </span>
        ),
    },
    {
      key: 'bought',
      header: 'Bought on',
      className: 'break-words',
      cell: (lot) => (lot.invoice_line_id ? <BoughtOn lineId={lot.invoice_line_id} invoices={bought} /> : <span className="text-muted-foreground">—</span>),
    },
    {
      key: 'place',
      header: 'Place',
      className: 'break-words',
      cell: (lot) =>
        placing === lot.id ? (
          <LotPlaceEditor
            lot={lot}
            places={places.data ?? []}
            onCancel={() => setPlacing(null)}
            onSaved={() => {
              setPlacing(null)
              onChanged()
            }}
          />
        ) : (
          <span className="flex flex-wrap items-center gap-1">
            {placeName(places.data, lot.location_id)}
            <Button size="xs" variant="ghost" onClick={() => setPlacing(lot.id)}>
              Edit place
            </Button>
          </span>
        ),
    },
    { key: 'note', header: 'Note', className: 'break-words text-muted-foreground', cell: (lot) => lot.note || (lot.origin === 'adjustment' ? 'Opened by a count or a shortfall' : '') },
    {
      key: 'actions',
      header: <span className="sr-only">Actions</span>,
      cell: (lot) =>
        editing === lot.id ? null : (
          <span className="flex flex-wrap gap-1">
            <Button size="xs" variant="ghost" disabled={!money.currency} onClick={() => setEditing(lot.id)}>
              Edit cost
            </Button>
            {hasUses(lot, moved) && (
              <Button size="xs" variant={costed === lot.id ? 'outline' : 'ghost'} disabled={recosting !== null} aria-busy={recosting === lot.id} onClick={() => void recostLot(lot.id)}>
                {recosting === lot.id ? 'Re-costing…' : 'Re-cost past uses'}
              </Button>
            )}
          </span>
        ),
    },
  ]

  return (
    <section aria-label="Stock" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="mr-auto text-sm font-semibold tracking-tight">Stock</h2>
        {(['receive', 'use', 'count'] as const).map((action) => (
          <Button key={action} size="sm" variant={action === 'receive' ? 'default' : 'outline'} aria-expanded={open === action} onClick={() => setOpen(open === action ? null : action)}>
            {action === 'receive' ? 'Receive' : action === 'use' ? 'Use' : 'Count'}
          </Button>
        ))}
      </div>
      {offers && newest.data !== undefined && !priced && money.currency && <p className="text-[13px] text-muted-foreground">No supplier offer gives a price in {money.currency ?? 'the shop currency'}: enter what a lot cost when you receive it, or leave it empty and set the cost later.</p>}
      {open === 'receive' && <ReceiveLotForm item={item} offer={priced} point={priced ? newest.data! : undefined} money={money} places={places.data ?? []} onDone={done} />}
      {open === 'use' && <UseForm item={item} onDone={done} />}
      {open === 'count' && <CountForm item={item} onDone={done} />}
      {costed && !recost && <p className="text-[13px] text-muted-foreground">Past uses keep the cost they were taken at. "Re-cost past uses" gives them this lot's cost now, and changes the parts cost of the orders that used them.</p>}
      {recost && <RecostSummary result={recost} money={money} />}
      {recostRunning && <StillWorking id={recostRunning} />}
      <PlacesError error={places.error} />
      {(error ?? lots.error) && (
        <p role="alert" className="text-[13px] text-warn">
          {error ?? `The lots could not be loaded: ${lots.error!.message}`}
        </p>
      )}
      {lots.data && (
        <DataTable
          label="Lots"
          columns={columns}
          rows={lots.data}
          rowKey={(lot) => lot.id}
          rowId={(lot) => inventoryAnchors.lot(lot.id)}
          rowTestId={(lot) => `lot-row-${lot.id}`}
          selected={named}
          empty="No lots yet. Receive one when it arrives."
        />
      )}
    </section>
  )
}

function LotCostEditor({ lot, money, onCancel, onSaved }: { lot: Lot; money: ShopMoney; onCancel: () => void; onSaved: () => void }) {
  const id = useId()
  const [cost, setCost] = useState(lot.cost_unknown ? '' : minorToMajor(dec(lot.unit_cost_minor), money.exponent))
  const write = useWrite(onSaved)

  function save() {
    if (!money.currency) return
    const minor = majorToMinor(cost, money.exponent, money.exponent + UNIT_COST_PLACES)
    if (minor === null) return write.fail(`Enter the cost of one unit, such as 0.25, with up to ${money.exponent + UNIT_COST_PLACES} decimals.`)
    const body = { unit_cost_minor: minor }
    void write.run((o) => inventoryApi.patchLot(lot.id, body, o), 'The cost could not be saved. Try again.', ['patchLot', lot.id, body])
  }

  return (
    <span className="flex flex-wrap items-center justify-end gap-1">
      <label htmlFor={`${id}-cost`} className="sr-only">
        Unit cost
      </label>
      <Input id={`${id}-cost`} inputMode="decimal" className="h-7 w-24 text-right tabular-nums" value={cost} disabled={!money.currency} onChange={(e) => setCost(e.target.value)} />
      <Button size="xs" disabled={write.busy || !money.currency} onClick={save}>
        Save cost
      </Button>
      <Button size="xs" variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
      {write.running && <StillWorking id={write.running.id} href={activityHref(write.running.id)} />}
      {write.error && (
        <span role="alert" className="w-full text-left text-warn">
          {write.error}
        </span>
      )}
    </span>
  )
}

/** R-P2-38 — a lot's place (`PATCH /inventory/lots/{id}` `location_id`; null clears it). */
function LotPlaceEditor({ lot, places, onCancel, onSaved }: { lot: Lot; places: Place[]; onCancel: () => void; onSaved: () => void }) {
  const [place, setPlace] = useState<string | null>(lot.location_id)
  const write = useWrite(onSaved)
  return (
    <span className="flex flex-wrap items-center gap-1">
      <PlaceSelect label="Place of the lot" places={places} value={place} onChange={setPlace} />
      <Button size="xs" disabled={write.busy} onClick={() => void write.run((o) => inventoryApi.patchLot(lot.id, { location_id: place }, o), 'The place could not be saved. Try again.', ['patchLot', lot.id, place])}>
        Save place
      </Button>
      <Button size="xs" variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
      {write.running && <StillWorking id={write.running.id} href={activityHref(write.running.id)} />}
      {write.error && (
        <span role="alert" className="w-full text-warn">
          {write.error}
        </span>
      )}
    </span>
  )
}

/** What "Re-cost past uses" changed: the moves, and each order item's parts cost before and after. */
function RecostSummary({ result, money }: { result: RecostResult; money: ShopMoney }) {
  return (
    <section aria-label="Re-cost result" className="flex flex-col gap-1 rounded-md border p-3 text-[13px]">
      <p>
        {result.moves} {result.moves === 1 ? 'move' : 'moves'} now at {minorText(result.unit_cost_minor, money, result.cost_unknown)} a unit.
        {result.orders.length === 0 && ' No order changed.'}
      </p>
      {result.orders.length > 0 && (
        <ul className="flex flex-col gap-1">
          {result.orders.map((row) => (
            <li key={row.order_item_id}>
              {row.order_id ? (
                <Link to={`/orders/${encodeURIComponent(row.order_id)}`} className="underline underline-offset-4">
                  Order {row.order_id.slice(0, 8)}
                </Link>
              ) : (
                <span>An order that is gone</span>
              )}
              : parts {valueText(row.before_minor, row.before_unknown, money)} before, {valueText(row.after_minor, row.after_unknown, money)} now
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

/** What the Receive form's cost is: one unit's, or the whole lot's (the server divides it by the quantity). */
type CostBasis = 'unit' | 'lot'

function ReceiveLotForm({ item, offer, point, money, places, onDone }: { item: Item; offer: Offer | undefined; point: ItemNewestPrice | undefined; money: ShopMoney; places: Place[]; onDone: () => void }) {
  const id = useId()
  const [place, setPlace] = useState<string | null>(null)
  const [qty, setQty] = useState(offer ? offer.pack_size : '')
  const [basis, setBasis] = useState<CostBasis>('unit')
  const [cost, setCost] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const write = useWrite(onDone)
  const parsedQty = parseDecimal(qty)
  // A lot of exactly one pack costs the newest point's price; any other quantity has no prefill.
  const onePack = offer !== undefined && parsedQty !== null && cmpDecimals(parsedQty, offer.pack_size) === 0
  // Until the person types a cost: Go's price per unit, or for one pack the pack's price.
  const prefill = basis === 'unit' ? point?.price_per_unit : onePack ? point?.price : undefined
  const shown = cost ?? (money.currency ? (prefill ?? '') : '')

  function choose(next: string) {
    if (next !== 'unit' && next !== 'lot') return
    setBasis(next)
    // A cost typed for one unit is not the lot's, nor the other way round.
    setCost(null)
  }

  function submit() {
    if (parsedQty === null || Number(parsedQty) <= 0) return write.fail('Enter how many arrived, such as 100.')
    let minor: string | null = null
    if (shown.trim() && money.currency) {
      if (basis === 'unit') {
        minor = majorToMinor(shown, money.exponent, money.exponent + UNIT_COST_PLACES)
        if (minor === null) return write.fail(`Enter the cost of one unit, such as 0.25, with up to ${money.exponent + UNIT_COST_PLACES} decimals, or leave it empty.`)
      } else {
        // Go's pack price has 4 places ("5.9900"), and Go keeps up to 6 minor places (`store/decimal.go` `six`).
        minor = majorToMinor(shown, money.exponent, money.exponent + UNIT_COST_PLACES)
        if (minor === null) return write.fail(`Enter what the whole lot cost, such as 12.50, with up to ${money.exponent + UNIT_COST_PLACES} decimals, or leave it empty.`)
      }
    }
    const costField = minor === null ? {} : basis === 'unit' ? { unit_cost_minor: minor } : { total_cost_minor: minor }
    const body = { qty: parsedQty, ...costField, ...(place ? { location_id: place } : {}), note: note.trim() }
    void write.run((o) => inventoryApi.receiveLot(item.id, body, o), 'The lot could not be received. Try again.', ['receiveLot', item.id, body])
  }

  const currency = money.currency ?? 'shop currency'
  // Go's pack price in the shop currency, as the money formatter writes it ("$5.99"); Go's own text when it has more places than a cost keeps.
  const packMinor = point ? majorToMinor(point.price, money.exponent, money.exponent + UNIT_COST_PLACES) : null
  const packPrice = point ? (packMinor === null ? point.price : minorText(packMinor, money)) : ''
  return (
    <ActionForm name="Receive a lot" onSubmit={submit} error={write.error} running={write.running}>
      <Field label="Quantity" id={`${id}-qty`}>
        <Input id={`${id}-qty`} inputMode="decimal" className="w-24" value={qty} onChange={(e) => setQty(e.target.value)} />
      </Field>
      <div className="flex flex-col gap-1">
        <Label htmlFor={`${id}-cost`}>{basis === 'unit' ? `Unit cost (${currency})` : `Total cost (${currency})`}</Label>
        <div className="flex items-center gap-2">
          <Input id={`${id}-cost`} inputMode="decimal" className="w-28 text-right tabular-nums" value={shown} placeholder="unknown" disabled={!money.currency} onChange={(e) => setCost(e.target.value)} />
          <ToggleGroup type="single" variant="outline" size="sm" aria-label="The cost is" value={basis} onValueChange={choose} disabled={!money.currency}>
            <ToggleGroupItem value="unit">Per unit</ToggleGroupItem>
            <ToggleGroupItem value="lot">For the whole lot</ToggleGroupItem>
          </ToggleGroup>
        </div>
      </div>
      <Field label="Place" id={`${id}-place`}>
        <PlaceSelect id={`${id}-place`} label="Place" places={places} value={place} onChange={setPlace} />
      </Field>
      <Field label="Note" id={`${id}-note`}>
        <Input id={`${id}-note`} className="w-56" value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      <Button type="submit" size="sm" disabled={write.busy}>
        Receive lot
      </Button>
      {offer && point && (
        <p className="w-full text-muted-foreground">
          {basis === 'unit'
            ? `Starts at ${offer.supplier_name}'s newest price per unit (${packPrice} for ${offer.pack_size} ${offer.pack_uom}). Change it to what you paid.`
            : onePack
              ? `Starts at ${offer.supplier_name}'s newest price for ${offer.pack_size} ${offer.pack_uom}. Change it to what you paid.`
              : `Type what the whole lot cost. ${offer.supplier_name}'s newest price is ${packPrice} for ${offer.pack_size} ${offer.pack_uom}.`}
        </p>
      )}
    </ActionForm>
  )
}

function UseForm({ item, onDone }: { item: Item; onDone: () => void }) {
  const id = useId()
  const [qty, setQty] = useState('')
  const [reason, setReason] = useState('')
  const write = useWrite(onDone)

  function submit() {
    const parsed = parseDecimal(qty)
    if (parsed === null || Number(parsed) <= 0) return write.fail('Enter how many you used, such as 2.')
    const body = { qty: parsed, reason: reason.trim() }
    void write.run((o) => inventoryApi.use(item.id, body, o), 'The use could not be saved. Try again.', ['use', item.id, body])
  }

  return (
    <ActionForm name="Use some" onSubmit={submit} error={write.error} running={write.running}>
      <Field label="Quantity" id={`${id}-qty`}>
        <Input id={`${id}-qty`} inputMode="decimal" className="w-24" value={qty} onChange={(e) => setQty(e.target.value)} />
      </Field>
      <Field label="Reason" id={`${id}-reason`}>
        <Input id={`${id}-reason`} className="w-56" value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
      <Button type="submit" size="sm" disabled={write.busy}>
        Use
      </Button>
      <p className="w-full text-muted-foreground">Taken from the oldest lot first. A use past what is on hand goes below 0 and is marked for review.</p>
    </ActionForm>
  )
}

function CountForm({ item, onDone }: { item: Item; onDone: () => void }) {
  const id = useId()
  const [count, setCount] = useState('')
  const [note, setNote] = useState('')
  const write = useWrite(onDone)

  function submit() {
    const parsed = parseDecimal(count)
    if (parsed === null) return write.fail('Enter the count on the shelf, 0 or more.')
    if (!note.trim()) return write.fail('Say why the count changed.')
    const body = { on_hand: parsed, note: note.trim() }
    void write.run((o) => inventoryApi.count(item.id, body, o), 'The count could not be saved. Try again.', ['count', item.id, body])
  }

  return (
    <ActionForm name="Count the item" onSubmit={submit} error={write.error} running={write.running}>
      <Field label="Count on hand" id={`${id}-count`}>
        <Input id={`${id}-count`} inputMode="decimal" className="w-24" value={count} onChange={(e) => setCount(e.target.value)} />
      </Field>
      <Field label="Why it changed" id={`${id}-note`}>
        <Input id={`${id}-note`} className="w-56" value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      <Button type="submit" size="sm" disabled={write.busy}>
        Save count
      </Button>
    </ActionForm>
  )
}

/** #7067 — a unit item's stock: one row per unit, with its status; "Receive units". */
export function UnitStock({ item, money, version, onChanged }: { item: Item; money: ShopMoney; version: number; onChanged: () => void }) {
  const units = useAsync(() => inventoryApi.units(item.id), [item.id])
  useRefreshOn(version, units.refresh)
  const places = usePlaces()
  const [error, setError] = useState<string | null>(null)
  const [receiving, setReceiving] = useState(false)

  const rows = units.data ?? []
  const columns: Column<Unit>[] = [
    {
      key: 'unit',
      header: 'Unit',
      className: 'break-words',
      cell: (unit) => (
        <Link to={inventoryPaths.unit(unit.id)} className="font-medium underline-offset-4 hover:underline">
          {unitLabel(unit, rows.indexOf(unit))}
        </Link>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      cell: (unit) => (
        <UnitStatusCell
          unit={unit}
          label={unitLabel(unit, rows.indexOf(unit))}
          onChanged={() => {
            setError(null)
            onChanged()
          }}
          onError={setError}
        />
      ),
    },
    { key: 'place', header: 'Place', className: 'break-words', cell: (unit) => placeName(places.data, unit.location_id) },
    { key: 'cost', header: 'Cost', className: 'sb-num', cell: (unit) => minorText(unit.cost_minor, money, unit.cost_unknown) },
    { key: 'received', header: 'Received', cell: (unit) => dayText(unit.received_at) },
  ]

  return (
    <section aria-label="Stock" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="mr-auto text-sm font-semibold tracking-tight">Units</h2>
        <Button size="sm" aria-expanded={receiving} onClick={() => setReceiving((open) => !open)}>
          Receive
        </Button>
      </div>
      {receiving && (
        <ReceiveUnitsForm
          item={item}
          money={money}
          places={places.data ?? []}
          onDone={() => {
            setReceiving(false)
            onChanged()
          }}
        />
      )}
      <PlacesError error={places.error} />
      {(error ?? units.error) && (
        <p role="alert" className="text-[13px] text-warn">
          {error ?? `The units could not be loaded: ${units.error!.message}`}
        </p>
      )}
      {units.data && <DataTable label="Units" columns={columns} rows={rows} rowKey={(unit) => unit.id} empty="No units yet. Receive them when they arrive." />}
    </section>
  )
}

/** One unit's status select: each row keeps its own write, so one slow change shows in its row. */
function UnitStatusCell({ unit, label, onChanged, onError }: { unit: Unit; label: string; onChanged: () => void; onError: (message: string) => void }) {
  const { running, press } = usePress()

  async function status(next: SettableStatus) {
    const body = { status: next }
    try {
      await press((o) => inventoryApi.setUnitStatus(unit.id, body, o), [unit.id, body])
      onChanged()
    } catch (cause) {
      onError(failed(cause, 'The status could not be changed. Try again.'))
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <Select value={unit.status} onValueChange={(next) => void status(next as SettableStatus)}>
        <SelectTrigger size="sm" aria-label={`Status of ${label}`} className="w-36">
          <SelectValue />
        </SelectTrigger>
        <SelectContent position="popper">
          {SETTABLE_STATUSES.map((value) => (
            <SelectItem key={value} value={value}>
              {STATUS_LABELS[value]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {running && <StillWorking id={running.id} href={activityHref(running.id)} />}
    </div>
  )
}

function ReceiveUnitsForm({ item, money, places, onDone }: { item: Item; money: ShopMoney; places: Place[]; onDone: () => void }) {
  const id = useId()
  const [place, setPlace] = useState<string | null>(null)
  const [count, setCount] = useState('1')
  const [cost, setCost] = useState('')
  const [serials, setSerials] = useState('')
  const write = useWrite(onDone)

  function submit() {
    const n = Number(count)
    if (!Number.isInteger(n) || n < 1 || n > 100) return write.fail('Enter how many arrived, 1 to 100.')
    let each: string | null = null
    if (cost.trim() && money.currency) {
      each = majorToMinor(cost, money.exponent)
      if (each === null) return write.fail(`Enter the cost of one unit, such as 19.99, with up to ${money.exponent} decimals, or leave it empty.`)
    }
    const listed = serials.split('\n').map((line) => line.trim())
    const named = listed.some((line) => line !== '')
    if (named && listed.length !== n) return write.fail(`Give one serial a line for each of the ${n} units, or none.`)
    const body = { count: n, ...(each !== null ? { cost_minor: each } : {}), ...(named ? { serials: listed } : {}), ...(place ? { location_id: place } : {}) }
    void write.run((o) => inventoryApi.receiveUnits(item.id, body, o), 'The units could not be received. Try again.', ['receiveUnits', item.id, body])
  }

  return (
    <ActionForm name="Receive units" onSubmit={submit} error={write.error} running={write.running}>
      <Field label="Count" id={`${id}-count`}>
        <Input id={`${id}-count`} inputMode="numeric" className="w-20" value={count} onChange={(e) => setCount(e.target.value)} />
      </Field>
      <Field label={`Cost of one (${money.currency ?? 'shop currency'})`} id={`${id}-cost`}>
        <Input id={`${id}-cost`} inputMode="decimal" className="w-28 text-right tabular-nums" placeholder="unknown" value={cost} disabled={!money.currency} onChange={(e) => setCost(e.target.value)} />
      </Field>
      <Field label="Serials, one a line" id={`${id}-serials`}>
        <textarea id={`${id}-serials`} rows={Math.min(Math.max(Number(count) || 1, 1), 6)} className="w-48 rounded-md border bg-transparent px-2 py-1" value={serials} onChange={(e) => setSerials(e.target.value)} />
      </Field>
      <Field label="Place" id={`${id}-place`}>
        <PlaceSelect id={`${id}-place`} label="Place" places={places} value={place} onChange={setPlace} />
      </Field>
      <Button type="submit" size="sm" disabled={write.busy}>
        Receive units
      </Button>
    </ActionForm>
  )
}

const MOVE_LABELS: Record<Move['kind'], string> = {
  receive: 'Received',
  use: 'Used',
  return: 'Returned',
  adjust: 'Counted',
  produce: 'Made',
  transfer: 'Moved',
  sell: 'Sold',
  retire: 'Retired',
  scrap: 'Scrapped',
}

/** The item's newest stock moves, each with the cost it was written at (a snapshot, D14). */
export function MovesTable({ moves, uom, money }: { moves: Move[]; uom: string; money: ShopMoney }) {
  const columns: Column<Move>[] = [
    { key: 'at', header: 'When', cell: (m) => dayText(m.at) },
    {
      key: 'kind',
      header: 'Move',
      cell: (m) => (
        <span className="flex flex-wrap items-center gap-1">
          {MOVE_LABELS[m.kind]}
          {m.needs_review && <Badge variant="destructive">Check</Badge>}
        </span>
      ),
    },
    { key: 'qty', header: 'Quantity', className: 'sb-num', cell: (m) => qtyText(m.qty, uom) },
    { key: 'cost', header: 'Unit cost', className: 'sb-num', cell: (m) => minorText(m.unit_cost_minor, money, m.cost_unknown) },
    { key: 'amount', header: 'Amount', className: 'sb-num', cell: (m) => minorText(m.amount_minor, money, m.cost_unknown) },
    {
      key: 'why',
      header: 'Why',
      className: 'break-words text-muted-foreground',
      cell: (m) =>
        m.order_id ? (
          <Link to={`/orders/${encodeURIComponent(m.order_id)}`} className="underline underline-offset-4">
            Order {m.order_id.slice(0, 8)}
          </Link>
        ) : (
          m.reason
        ),
    },
  ]
  return (
    <section aria-label="Stock moves" className="flex flex-col gap-2">
      <h2 className="text-sm font-semibold tracking-tight">Stock moves</h2>
      <p className="text-[12px] text-muted-foreground">Each move keeps the cost it was taken at. "Check" marks a use past what was on hand.</p>
      <DataTable label="Moves" columns={columns} rows={moves} rowKey={(m) => m.id} empty="No moves yet." />
    </section>
  )
}
