import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link } from 'react-router'
import { settled } from '../../api/client'
import type { OperationAccepted } from '../../api/types'
import type { ShopMoney } from '../../components/inventory/purchasing/useMoney'
import { DataTable, type Column } from '../../components/records/DataTable'
import { cmpDecimals, parseDecimal, subDecimals } from '../../lib/decimal'
import { inventoryAnchors, inventoryPaths } from '../../lib/inventoryLinks'
import { useAsync } from '../../lib/useAsync'
import { useHashTarget } from '../../lib/useHashTarget'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { inventoryApi, type Item, type Lot, type Move, type Offer, type RecostResult, type Unit, type SettableStatus, type WriteOptions } from './api'
import { PlaceSelect, PlacesError } from './PlaceSelect'
import { StillWorking } from './StillWorking'
import { InMoveForm, OutMoveForm } from './MoveForms'
import { kindsFor, useMoveKinds } from './moveKinds'
import { BoughtOn } from '../../components/inventory/purchasing/BoughtOn'
import { Money } from '../../components/inventory/purchasing/Money'
import { useLineInvoices } from '../../components/inventory/purchasing/useLineInvoices'
import { activityHref, failed, usePress } from './usePress'
import { placeName, usePlaces, type Place } from './places'
import { arrivedAt, dayStart, dayText, dayValue, dec, foreignCostShown, majorToMinor, minorShown, minorToMajor, packCost, pricedOffer, qtyText, idText, isSettable, SETTABLE_STATUSES, STATUS_LABELS, statusText, unitLabel, valueText } from './format'


/** A typed unit cost may keep four places past the currency's own. */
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

/** #7915 — the day the stock came; empty is today, at the receive's own time. No later day than today. */
function ArrivedField({ id, value, onChange }: { id: string; value: string; onChange: (day: string) => void }) {
  return (
    <Field label="Arrived on" id={id}>
      <Input id={id} type="date" className="w-40" max={dayValue(new Date())} value={value} onChange={(e) => onChange(e.target.value)} />
    </Field>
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

type Open = 'receive' | 'use' | 'count' | 'in' | null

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
 * cost, its own count (#8586, `POST /inventory/lots/{id}/adjust`) and "Re-cost past uses" (on
 * every lot with uses). A use past the stock on hand goes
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
  const [dating, setDating] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState<Open>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const [costed, setCosted] = useState<string | null>(null)
  const [recost, setRecost] = useState<RecostResult | null>(null)
  const [recosting, setRecosting] = useState<string | null>(null)
  const [recostRunning, setRecostRunning] = useState<string | null>(null)
  const [counting, setCounting] = useState<string | null>(null)
  const [lotCount, setLotCount] = useState<LotCounted | null>(null)
  // Moves at each clear of the lot count's summary, so a count that answers after one shows no line (#11260).
  const lotCountClears = useRef(0)
  // Moves at each open and close of a lot's Count form, so a count that answers after the form
  // was closed and opened again leaves the new form open (#11272).
  const lotCountOpens = useRef(0)
  const [moving, setMoving] = useState<string | null>(null)
  const moveKinds = useMoveKinds()
  const outKinds = kindsFor(moveKinds.kinds, 'out', 'lot', item)
  const inKinds = kindsFor(moveKinds.kinds, 'in', 'lot', item)
  const movedLot = moving ? lots.data?.find((lot) => lot.id === moving) : undefined
  // Ends the follow of a re-cost's 202 when the page goes.
  const leaving = useRef(new AbortController())
  useEffect(() => {
    const controller = new AbortController()
    leaving.current = controller
    return () => controller.abort()
  }, [])
  const priced = offers ? pricedOffer(offers, money.currency) : undefined
  const countedLot = counting ? lots.data?.find((lot) => lot.id === counting) : undefined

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

  function showLotCount(lotId: string | null) {
    lotCountOpens.current += 1
    setCounting(lotId)
  }

  function dropLotCount() {
    lotCountClears.current += 1
    setLotCount(null)
  }

  function done() {
    setOpen(null)
    dropLotCount()
    onChanged()
  }

  // A lot count's summary says what that count changed; another stock form opened after it
  // may change the lot again, so the summary goes (#11241), also when the count answers later (#11260).
  function openForm(action: Open) {
    dropLotCount()
    setOpen(action)
  }

  // Called as a lot's count is sent: its answer closes the form it was sent from, unless that
  // form was closed meanwhile, and shows the summary only when nothing cleared it meanwhile.
  function startLotCount() {
    const clears = lotCountClears.current
    const opens = lotCountOpens.current
    return (result: LotCounted) => {
      if (lotCountOpens.current === opens) showLotCount(null)
      if (lotCountClears.current === clears) setLotCount(result)
      onChanged()
    }
  }

  const columns: Column<Lot>[] = [
    {
      key: 'received',
      header: 'Received',
      cell: (lot) =>
        dating === lot.id ? (
          <LotReceivedEditor
            lot={lot}
            onCancel={() => setDating(null)}
            onSaved={() => {
              setDating(null)
              onChanged()
            }}
          />
        ) : (
          <span className="flex flex-wrap items-center gap-1">
            {dayText(lot.received_at)}
            <Button size="xs" variant="ghost" onClick={() => setDating(lot.id)}>
              Edit date
            </Button>
          </span>
        ),
    },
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
            <Money {...minorShown(lot.unit_cost_minor, money, lot.cost_unknown)} />
            {lot.cost_currency && lot.foreign_unit_cost_minor && (
              <span className="block text-[12px] text-muted-foreground">bought at <Money {...foreignCostShown(lot.foreign_unit_cost_minor, lot.cost_currency, money)} /> a unit</span>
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
    { key: 'note', header: 'Note', className: 'break-words text-muted-foreground', cell: (lot) => lot.note || LOT_NOTES[lot.origin] || '' },
    {
      key: 'actions',
      header: <span className="sr-only">Actions</span>,
      cell: (lot) =>
        editing === lot.id ? null : (
          <span className="flex flex-wrap gap-1">
            <Button size="xs" variant="ghost" disabled={!money.currency} onClick={() => {
                dropLotCount()
                setEditing(lot.id)
              }}>
              Edit cost
            </Button>
            <Button size="xs" variant={counting === lot.id ? 'outline' : 'ghost'} aria-label={`Count the lot received on ${dayText(lot.received_at)}`} aria-expanded={counting === lot.id} onClick={() => {
                dropLotCount()
                showLotCount(counting === lot.id ? null : lot.id)
              }}>
              Count
            </Button>
            {/* Core refuses a move out of a lot with nothing on hand (`lot_empty`). */}
            {outKinds.length > 0 && Number(dec(lot.on_hand)) > 0 && (
              <Button size="xs" variant={moving === lot.id ? 'outline' : 'ghost'} aria-label={`Record a move of the lot received on ${dayText(lot.received_at)}`} aria-expanded={moving === lot.id} onClick={() => {
                  dropLotCount()
                  setMoving(moving === lot.id ? null : lot.id)
                }}>
                Record a move
              </Button>
            )}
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
          <Button key={action} size="sm" variant={action === 'receive' ? 'default' : 'outline'} aria-expanded={open === action} onClick={() => openForm(open === action ? null : action)}>
            {action === 'receive' ? 'Receive' : action === 'use' ? 'Use' : 'Count'}
          </Button>
        ))}
        {inKinds.length > 0 && (
          <Button size="sm" variant="outline" aria-expanded={open === 'in'} onClick={() => openForm(open === 'in' ? null : 'in')}>
            Bring in
          </Button>
        )}
      </div>
      {offers && !priced && money.currency && <p className="text-[13px] text-muted-foreground">No supplier offer gives a price in {money.currency ?? 'the shop currency'}: enter what a lot cost when you receive it, or leave it empty and set the cost later.</p>}
      {open === 'receive' && <ReceiveLotForm item={item} offer={priced} money={money} places={places.data ?? []} onDone={done} />}
      {open === 'use' && <UseForm item={item} onDone={done} />}
      {open === 'count' && <CountForm item={item} onDone={done} />}
      {open === 'in' && <InMoveForm item={item} tracking="lot" kinds={inKinds} lots={lots.data ?? []} units={[]} money={money} places={places.data ?? []} onDone={done} onCancel={() => setOpen(null)} />}
      {movedLot && (
        <OutMoveForm
          key={movedLot.id}
          target={{ lot: movedLot }}
          item={item}
          kinds={outKinds}
          onCancel={() => setMoving(null)}
          onDone={() => {
            setMoving(null)
            dropLotCount()
            onChanged()
          }}
        />
      )}
      {countedLot && (
        <LotCountForm
          key={countedLot.id}
          item={item}
          lot={countedLot}
          onCancel={() => showLotCount(null)}
          onStart={startLotCount}
        />
      )}
      {lotCount && <LotCountSummary result={lotCount} uom={item.uom} />}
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

/**
 * #7915 — a lot's received date (`PATCH /inventory/lots/{id}` `received_at`, the start of the
 * day picked). Its `receive` move moves with it; a day after the lot's first use is refused.
 */
function LotReceivedEditor({ lot, onCancel, onSaved }: { lot: Lot; onCancel: () => void; onSaved: () => void }) {
  const id = useId()
  const [day, setDay] = useState(dayValue(lot.received_at))
  const write = useWrite(onSaved)

  function save() {
    if (day === dayValue(lot.received_at)) return onCancel()
    const at = dayStart(day)
    if (at === null) return write.fail('Pick the day the lot came.')
    const body = { received_at: at }
    void write.run((o) => inventoryApi.patchLot(lot.id, body, o), 'The received date could not be saved. Try again.', ['patchLot', lot.id, body])
  }

  return (
    <span className="flex flex-wrap items-center gap-1">
      <label htmlFor={`${id}-day`} className="sr-only">
        Received on
      </label>
      <Input id={`${id}-day`} type="date" className="h-7 w-36" max={dayValue(new Date())} value={day} onChange={(e) => setDay(e.target.value)} />
      <Button size="xs" disabled={write.busy} onClick={save}>
        Save date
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
        {result.moves} {result.moves === 1 ? 'move' : 'moves'} now at <Money {...minorShown(result.unit_cost_minor, money, result.cost_unknown)} /> a unit.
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

function ReceiveLotForm({ item, offer, money, places, onDone }: { item: Item; offer: Offer | undefined; money: ShopMoney; places: Place[]; onDone: () => void }) {
  const id = useId()
  const [place, setPlace] = useState<string | null>(null)
  const [qty, setQty] = useState(offer ? offer.pack_size : '')
  const [cost, setCost] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [arrived, setArrived] = useState('')
  const write = useWrite(onDone)
  // Until the person types a cost, it follows the quantity: the newest pack price × qty / pack size.
  const parsedQty = parseDecimal(qty)
  const prefill = offer && parsedQty && money.currency ? packCost(offer.latest_price!.price, parsedQty, offer.pack_size, money.exponent) : ''
  const shown = cost ?? prefill

  function submit() {
    if (parsedQty === null || Number(parsedQty) <= 0) return write.fail('Enter how many arrived, such as 100.')
    let total: string | null = null
    if (shown.trim() && money.currency) {
      total = majorToMinor(shown, money.exponent)
      if (total === null) return write.fail(`Enter the total cost, such as 12.50, with up to ${money.exponent} decimals, or leave it empty.`)
    }
    const body = { qty: parsedQty, ...(total !== null ? { total_cost_minor: total } : {}), ...(place ? { location_id: place } : {}), ...arrivedAt(arrived), note: note.trim() }
    void write.run((o) => inventoryApi.receiveLot(item.id, body, o), 'The lot could not be received. Try again.', ['receiveLot', item.id, body])
  }

  return (
    <ActionForm name="Receive a lot" onSubmit={submit} error={write.error} running={write.running}>
      <Field label="Quantity" id={`${id}-qty`}>
        <Input id={`${id}-qty`} inputMode="decimal" className="w-24" value={qty} onChange={(e) => setQty(e.target.value)} />
      </Field>
      <Field label={`Total cost (${money.currency ?? 'shop currency'})`} id={`${id}-cost`}>
        <Input id={`${id}-cost`} inputMode="decimal" className="w-28 text-right tabular-nums" value={shown} placeholder="unknown" disabled={!money.currency} onChange={(e) => setCost(e.target.value)} />
      </Field>
      <ArrivedField id={`${id}-arrived`} value={arrived} onChange={setArrived} />
      <Field label="Place" id={`${id}-place`}>
        <PlaceSelect id={`${id}-place`} label="Place" places={places} value={place} onChange={setPlace} />
      </Field>
      <Field label="Note" id={`${id}-note`}>
        <Input id={`${id}-note`} className="w-56" value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      <Button type="submit" size="sm" disabled={write.busy}>
        Receive lot
      </Button>
      {offer && (
        <p className="w-full text-muted-foreground">
          The cost starts at {offer.supplier_name}'s newest price for {offer.pack_size} {offer.pack_uom}. Change it to what you paid.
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

/** A lot's count as the server answered it: on hand before and after. */
interface LotCounted {
  received_at: string
  before: string
  after: string
}

/**
 * #8586 — one lot's count (`POST /inventory/lots/{id}/adjust`): its on hand becomes the count,
 * with one `adjust` move of the difference at the lot's cost, and none when the count matches.
 */
function LotCountForm({ item, lot, onCancel, onStart }: { item: Item; lot: Lot; onCancel: () => void; onStart: () => (result: LotCounted) => void }) {
  const id = useId()
  const [count, setCount] = useState('')
  const [note, setNote] = useState('')
  const { busy, running, press } = usePress()
  const [error, setError] = useState<string | null>(null)

  async function submit() {
    const parsed = parseDecimal(count)
    if (parsed === null) return setError('Enter the count of this lot, 0 or more.')
    if (!note.trim()) return setError('Say why the count changed.')
    const body = { on_hand: parsed, note: note.trim() }
    setError(null)
    const onCounted = onStart()
    try {
      const answer = await press((o) => inventoryApi.adjustLot(lot.id, body, o), ['adjustLot', lot.id, body])
      onCounted({ received_at: lot.received_at, before: dec(lot.on_hand), after: dec(answer.on_hand) })
    } catch (cause) {
      setError(failed(cause, 'The count could not be saved. Try again.'))
    }
  }

  return (
    <ActionForm name={`Count the lot received on ${dayText(lot.received_at)}`} onSubmit={() => void submit()} error={error} running={running}>
      <Field label={`Count of this lot (${qtyText(lot.on_hand, item.uom)} on hand)`} id={`${id}-count`}>
        <Input id={`${id}-count`} inputMode="decimal" className="w-24" value={count} onChange={(e) => setCount(e.target.value)} />
      </Field>
      <Field label="Why it changed" id={`${id}-note`}>
        <Input id={`${id}-note`} className="w-56" value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      <Button type="submit" size="sm" disabled={busy}>
        Save count
      </Button>
      <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
      <p className="w-full text-muted-foreground">The difference is one adjust move at this lot's cost. The other lots keep their stock.</p>
    </ActionForm>
  )
}

/** What a lot's count changed: its on hand before and after, and the adjust move. */
function LotCountSummary({ result, uom }: { result: LotCounted; uom: string }) {
  const change = subDecimals(result.after, result.before)
  const sign = cmpDecimals(change, '0')
  return (
    <p role="status" className="text-[13px]">
      {sign === 0
        ? `The count of the lot received on ${dayText(result.received_at)} matched: ${qtyText(result.before, uom)} on hand, no move.`
        : `The lot received on ${dayText(result.received_at)} went from ${qtyText(result.before, uom)} to ${qtyText(result.after, uom)} on hand: an adjust move of ${sign > 0 ? '+' : ''}${qtyText(change, uom)}.`}
    </p>
  )
}

/** #7067 — a unit item's stock: one row per unit, with its status; "Receive units". */
export function UnitStock({ item, money, version, onChanged }: { item: Item; money: ShopMoney; version: number; onChanged: () => void }) {
  const units = useAsync(() => inventoryApi.units(item.id), [item.id])
  useRefreshOn(version, units.refresh)
  const places = usePlaces()
  const [error, setError] = useState<string | null>(null)
  const [receiving, setReceiving] = useState(false)
  const [bringing, setBringing] = useState(false)
  const moveKinds = useMoveKinds()
  const inKinds = kindsFor(moveKinds.kinds, 'in', 'unit', item)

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
          labels={moveKinds.statuses}
          onChanged={() => {
            setError(null)
            onChanged()
          }}
          onError={setError}
        />
      ),
    },
    { key: 'place', header: 'Place', className: 'break-words', cell: (unit) => placeName(places.data, unit.location_id) },
    { key: 'cost', header: 'Cost', className: 'sb-num', cell: (unit) => <Money {...minorShown(unit.cost_minor, money, unit.cost_unknown)} /> },
    { key: 'received', header: 'Received', cell: (unit) => dayText(unit.received_at) },
  ]

  return (
    <section aria-label="Stock" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="mr-auto text-sm font-semibold tracking-tight">Units</h2>
        <Button size="sm" aria-expanded={receiving} onClick={() => setReceiving((open) => !open)}>
          Receive
        </Button>
        {inKinds.length > 0 && (
          <Button size="sm" variant="outline" aria-expanded={bringing} onClick={() => setBringing((open) => !open)}>
            Bring in
          </Button>
        )}
      </div>
      {bringing && (
        <InMoveForm
          item={item}
          tracking="unit"
          kinds={inKinds}
          lots={[]}
          units={rows}
          money={money}
          places={places.data ?? []}
          onCancel={() => setBringing(false)}
          onDone={() => {
            setBringing(false)
            onChanged()
          }}
        />
      )}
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
function UnitStatusCell({ unit, label, labels, onChanged, onError }: { unit: Unit; label: string; labels: ReadonlyMap<string, string>; onChanged: () => void; onError: (message: string) => void }) {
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
      <Select value={isSettable(unit.status) ? unit.status : ''} onValueChange={(next) => void status(next as SettableStatus)}>
        <SelectTrigger size="sm" aria-label={`Status of ${label}`} className="w-36">
          <SelectValue placeholder={statusText(unit.status, labels)} />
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
  const [arrived, setArrived] = useState('')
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
    const body = { count: n, ...(each !== null ? { cost_minor: each } : {}), ...(named ? { serials: listed } : {}), ...(place ? { location_id: place } : {}), ...arrivedAt(arrived) }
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
      <ArrivedField id={`${id}-arrived`} value={arrived} onChange={setArrived} />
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

/** The note a lot with none shows, by where it came from. */
const LOT_NOTES: Partial<Record<Lot['origin'], string>> = {
  adjustment: 'Opened by a count or a shortfall',
  break_down: 'From a broken-down lot',
  move: 'Brought in by a move',
}

/** The built-in kinds' labels; a kind people added reads by its id (#7925). */
const MOVE_LABELS: Record<string, string> = {
  receive: 'Received',
  use: 'Used',
  return: 'Returned',
  adjust: 'Counted',
  produce: 'Made',
  transfer: 'Moved',
  sell: 'Sold',
  retire: 'Retired',
  scrap: 'Scrapped',
  break_down: 'Broken down',
  returned: 'Returned to supplier',
  replaced: 'Replacement received',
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
          {MOVE_LABELS[m.kind] ?? idText(m.kind)}
          {m.needs_review && <Badge variant="destructive">Check</Badge>}
        </span>
      ),
    },
    { key: 'qty', header: 'Quantity', className: 'sb-num', cell: (m) => qtyText(m.qty, uom) },
    { key: 'cost', header: 'Unit cost', className: 'sb-num', cell: (m) => <Money {...minorShown(m.unit_cost_minor, money, m.cost_unknown)} /> },
    { key: 'amount', header: 'Amount', className: 'sb-num', cell: (m) => <Money {...minorShown(m.amount_minor, money, m.cost_unknown)} /> },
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
