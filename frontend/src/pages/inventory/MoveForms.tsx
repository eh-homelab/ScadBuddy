import { useId, useState, type FormEvent, type ReactNode } from 'react'
import { listSuppliers } from '../../api/purchasing'
import type { OperationAccepted } from '../../api/types'
import { DefinedFields } from '../../components/entities/DefinedFields'
import { propertiesOf, type Values } from '../../components/entities/definedProperties'
import type { ShopMoney } from '../../components/inventory/purchasing/useMoney'
import { parseDecimal } from '../../lib/decimal'
import { useAsync } from '../../lib/useAsync'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { inventoryApi, type Item, type Lot, type MoveIn, type MoveOut, type StockMoveKind, type Unit, type WriteOptions } from './api'
import { arrivedAt, dayText, dayValue, majorToMinor, qtyText } from './format'
import { PlaceSelect } from './PlaceSelect'
import type { Place } from './places'
import { StillWorking } from './StillWorking'
import { activityHref, failed, usePress } from './usePress'

/** The details a move sends: each defined key with a value, none when no key has one. */
function detailsOf(values: Values): Record<string, unknown> | undefined {
  const set = Object.entries(values).filter(([, value]) => value !== undefined && value !== '' && !(Array.isArray(value) && value.length === 0))
  return set.length ? Object.fromEntries(set) : undefined
}

/** A back-dated move's time: the start of the day picked, or none for now. */
const movedAt = (day: string): { at?: string } => {
  const { received_at } = arrivedAt(day)
  return received_at ? { at: received_at } : {}
}

function MoveForm({ name, onSubmit, children, error, running, onCancel, busy, submit }: { name: string; onSubmit: () => void; children: ReactNode; error: string | null; running: OperationAccepted | null; onCancel: () => void; busy: boolean; submit: string }) {
  return (
    <form
      aria-label={name}
      onSubmit={(event: FormEvent) => {
        event.preventDefault()
        onSubmit()
      }}
      className="flex flex-col gap-3 rounded-md border p-3 text-[13px]"
    >
      {children}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={busy}>
          {submit}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
      {running && <StillWorking id={running.id} href={activityHref(running.id)} />}
      {error && (
        <p role="alert" className="text-warn">
          {error}
        </p>
      )}
    </form>
  )
}

function Field({ label, id, children }: { label: string; id: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  )
}

function KindSelect({ id, kinds, value, onChange }: { id: string; kinds: StockMoveKind[]; value: string; onChange: (id: string) => void }) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger id={id} aria-label="Kind of move" className="w-52">
        <SelectValue placeholder="Pick a kind" />
      </SelectTrigger>
      <SelectContent position="popper">
        {kinds.map((kind) => (
          <SelectItem key={kind.id} value={kind.id}>
            {kind.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/** The kind picked, its details and the shared fields of both forms. */
function useMoveDraft(kinds: StockMoveKind[]) {
  const [kindId, setKindId] = useState(kinds.length === 1 ? kinds[0]!.id : '')
  const [values, setValues] = useState<Values>({})
  const [note, setNote] = useState('')
  const [day, setDay] = useState('')
  const kind = kinds.find((one) => one.id === kindId)
  return {
    kind,
    kindId,
    pick(next: string) {
      setKindId(next)
      setValues({})
    },
    values,
    setValues,
    note,
    setNote,
    day,
    setDay,
    /** What every move sends besides its quantity. */
    common: () => ({ ...(note.trim() ? { note: note.trim() } : {}), ...movedAt(day), ...(detailsOf(values) ? { details: detailsOf(values) } : {}) }),
  }
}

function CommonFields({ id, draft, kinds, dayLabel }: { id: string; draft: ReturnType<typeof useMoveDraft>; kinds: StockMoveKind[]; dayLabel: string }) {
  return (
    <>
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Kind of move" id={`${id}-kind`}>
          <KindSelect id={`${id}-kind`} kinds={kinds} value={draft.kindId} onChange={draft.pick} />
        </Field>
        <Field label={dayLabel} id={`${id}-day`}>
          <Input id={`${id}-day`} type="date" className="w-40" max={dayValue(new Date())} value={draft.day} onChange={(e) => draft.setDay(e.target.value)} />
        </Field>
        <Field label="Note" id={`${id}-note`}>
          <Input id={`${id}-note`} className="w-56" value={draft.note} onChange={(e) => draft.setNote(e.target.value)} />
        </Field>
      </div>
      {draft.kind && <DefinedFields schema={withoutSupplier(draft.kind.fields)} values={draft.values} onChange={draft.setValues} />}
      {draft.kind && SUPPLIER_KEY in propertiesOf(draft.kind.fields) && (
        <Field label="Supplier" id={`${id}-supplier`}>
          <SupplierSelect id={`${id}-supplier`} value={typeof draft.values[SUPPLIER_KEY] === 'string' ? draft.values[SUPPLIER_KEY] : undefined} onChange={(next) => draft.setValues({ ...draft.values, [SUPPLIER_KEY]: next })} />
        </Field>
      )}
    </>
  )
}

/** A kind's detail that names a supplier by id (`returned`'s), picked from the suppliers. */
const SUPPLIER_KEY = 'supplier_id'

/** The schema with the supplier left out of its properties and its required keys: the select below asks for it. */
function withoutSupplier(schema: Record<string, unknown>): Record<string, unknown> {
  const { [SUPPLIER_KEY]: _, ...rest } = propertiesOf(schema)
  const required = Array.isArray(schema.required) ? schema.required.filter((key) => key !== SUPPLIER_KEY) : undefined
  return { ...schema, properties: rest, ...(required ? { required } : {}) }
}

function SupplierSelect({ id, value, onChange }: { id: string; value: string | undefined; onChange: (id: string | undefined) => void }) {
  const suppliers = useAsync(() => listSuppliers(), [])
  return (
    <Select value={value ?? NO_SUPPLIER} onValueChange={(next) => onChange(next === NO_SUPPLIER ? undefined : next)}>
      <SelectTrigger id={id} aria-label="Supplier" className="w-52">
        <SelectValue />
      </SelectTrigger>
      <SelectContent position="popper">
        <SelectItem value={NO_SUPPLIER}>None</SelectItem>
        {(suppliers.data ?? []).map((row) => (
          <SelectItem key={row.id} value={row.id}>
            {row.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

const NO_SUPPLIER = '__none'

type OutTarget = { lot: Lot; unit?: never } | { unit: Unit; lot?: never }

/**
 * #7925 — an out move of a configured kind on one lot or one unit in stock: a return to the
 * supplier, or a kind added on the Kinds of move page. A lot gives the quantity (all it has on hand when
 * empty); a unit leaves stock and takes the kind's status.
 */
export function OutMoveForm({ target, item, kinds, onDone, onCancel }: { target: OutTarget; item: Item; kinds: StockMoveKind[]; onDone: () => void; onCancel: () => void }) {
  const id = useId()
  const draft = useMoveDraft(kinds)
  const [qty, setQty] = useState('')
  const { busy, running, press } = usePress()
  const [error, setError] = useState<string | null>(null)
  const name = target.lot ? `Record a move of the lot received on ${dayText(target.lot.received_at)}` : `Record a move of ${target.unit!.code}`

  async function submit() {
    if (!draft.kind) return setError('Pick the kind of move.')
    let amount: { qty?: string } = {}
    if (target.lot && qty.trim()) {
      const parsed = parseDecimal(qty)
      if (parsed === null || Number(parsed) <= 0) return setError('Enter how much leaves, such as 2, or leave it empty for all on hand.')
      amount = { qty: parsed }
    }
    const body: MoveOut = { kind: draft.kind.id, ...amount, ...draft.common() }
    setError(null)
    try {
      await press((o: WriteOptions) => (target.lot ? inventoryApi.lotMove(target.lot.id, body, o) : inventoryApi.unitMove(target.unit!.id, body, o)), ['moveOut', target.lot?.id ?? target.unit!.id, body])
      onDone()
    } catch (cause) {
      setError(failed(cause, 'The move could not be saved. Try again.'))
    }
  }

  return (
    <MoveForm name={name} onSubmit={() => void submit()} error={error} running={running} onCancel={onCancel} busy={busy} submit="Record move">
      {target.lot && (
        <Field label={`Quantity (${qtyText(target.lot.on_hand, item.uom)} on hand)`} id={`${id}-qty`}>
          <Input id={`${id}-qty`} inputMode="decimal" className="w-24" placeholder="all" value={qty} onChange={(e) => setQty(e.target.value)} />
        </Field>
      )}
      <CommonFields id={id} draft={draft} kinds={kinds} dayLabel="On" />
      <p className="text-muted-foreground">{target.lot ? "It leaves at the lot's cost." : "The unit leaves stock at its cost and takes the kind's status."}</p>
    </MoveForm>
  )
}

/**
 * #7925 — an in move of a configured kind on an item: a replacement, or a kind added on
 * the Kinds of move page. A lot item takes a quantity and may name the lot it replaces; a unit item takes a
 * count, or the units it replaces (one new unit each). Stock it replaces gives its cost and
 * place; else the cost typed here, or unknown.
 */
export function InMoveForm({ item, tracking, kinds, lots, units, money, places, onDone, onCancel }: { item: Item; tracking: 'lot' | 'unit'; kinds: StockMoveKind[]; lots: Lot[]; units: Unit[]; money: ShopMoney; places: Place[]; onDone: () => void; onCancel: () => void }) {
  const id = useId()
  const draft = useMoveDraft(kinds)
  const [qty, setQty] = useState('')
  const [count, setCount] = useState('1')
  const [replacesLot, setReplacesLot] = useState('')
  const [replacesUnits, setReplacesUnits] = useState<string[]>([])
  const [cost, setCost] = useState('')
  const [place, setPlace] = useState<string | null>(null)
  const { busy, running, press } = usePress()
  const [error, setError] = useState<string | null>(null)
  // A unit that left stock is one a replacement can stand for.
  const gone = units.filter((unit) => unit.status !== 'in_stock')
  const replacing = tracking === 'lot' ? replacesLot !== '' : replacesUnits.length > 0

  async function submit() {
    if (!draft.kind) return setError('Pick the kind of move.')
    const body: MoveIn = { kind: draft.kind.id, ...draft.common() }
    if (tracking === 'lot') {
      const parsed = parseDecimal(qty)
      if (parsed === null || Number(parsed) <= 0) return setError('Enter how much came, such as 8.')
      body.qty = parsed
      if (replacesLot) body.replaces_lot_id = replacesLot
    } else if (replacesUnits.length > 0) {
      body.replaces_unit_ids = replacesUnits
    } else {
      const n = Number(count)
      if (!Number.isInteger(n) || n < 1 || n > 100) return setError('Enter how many came, 1 to 100.')
      body.count = n
    }
    if (!replacing && place) body.location_id = place
    if (!replacing && cost.trim() && money.currency) {
      const each = majorToMinor(cost, money.exponent)
      if (each === null) return setError(`Enter the cost of one unit, such as 1.25, with up to ${money.exponent} decimals, or leave it empty.`)
      body.unit_cost_minor = each
    }
    setError(null)
    try {
      await press((o: WriteOptions) => inventoryApi.itemMove(item.id, body, o), ['moveIn', item.id, body])
      onDone()
    } catch (cause) {
      setError(failed(cause, 'The move could not be saved. Try again.'))
    }
  }

  return (
    <MoveForm name="Bring stock in" onSubmit={() => void submit()} error={error} running={running} onCancel={onCancel} busy={busy} submit="Bring in">
      <div className="flex flex-wrap items-end gap-3">
        {tracking === 'lot' ? (
          <>
            <Field label="Quantity" id={`${id}-qty`}>
              <Input id={`${id}-qty`} inputMode="decimal" className="w-24" value={qty} onChange={(e) => setQty(e.target.value)} />
            </Field>
            <Field label="Replaces" id={`${id}-replaces`}>
              <Select value={replacesLot || NO_LOT} onValueChange={(next) => setReplacesLot(next === NO_LOT ? '' : next)}>
                <SelectTrigger id={`${id}-replaces`} aria-label="Replaces" className="w-56">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent position="popper">
                  <SelectItem value={NO_LOT}>Nothing: new stock</SelectItem>
                  {lots.map((lot) => (
                    <SelectItem key={lot.id} value={lot.id}>
                      The lot received on {dayText(lot.received_at)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          </>
        ) : (
          replacesUnits.length === 0 && (
            <Field label="Count" id={`${id}-count`}>
              <Input id={`${id}-count`} inputMode="numeric" className="w-20" value={count} onChange={(e) => setCount(e.target.value)} />
            </Field>
          )
        )}
        {!replacing && (
          <Field label={`Cost of one (${money.currency ?? 'shop currency'})`} id={`${id}-cost`}>
            <Input id={`${id}-cost`} inputMode="decimal" className="w-28 text-right tabular-nums" placeholder="unknown" value={cost} disabled={!money.currency} onChange={(e) => setCost(e.target.value)} />
          </Field>
        )}
        {!replacing && (
          <Field label="Place" id={`${id}-place`}>
            <PlaceSelect id={`${id}-place`} label="Place" places={places} value={place} onChange={setPlace} />
          </Field>
        )}
      </div>
      {tracking === 'unit' && gone.length > 0 && (
        <fieldset className="flex flex-col gap-1">
          <legend className="mb-1">Replaces (one new unit each)</legend>
          {gone.map((unit) => (
            <label key={unit.id} className="flex items-center gap-2">
              <Checkbox checked={replacesUnits.includes(unit.id)} onCheckedChange={(on) => setReplacesUnits((was) => (on === true ? [...was, unit.id] : was.filter((one) => one !== unit.id)))} />
              {unit.code} {unit.serial ? `(${unit.serial})` : ''}
            </label>
          ))}
        </fieldset>
      )}
      <CommonFields id={id} draft={draft} kinds={kinds} dayLabel="Arrived on" />
      {replacing && <p className="text-muted-foreground">The new stock takes the cost and place of what it replaces.</p>}
    </MoveForm>
  )
}

const NO_LOT = '__none'
