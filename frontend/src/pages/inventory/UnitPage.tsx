import { ChevronLeftIcon, PrinterIcon } from 'lucide-react'
import { useId, useState, type FormEvent, type ReactNode } from 'react'
import { Link, useParams } from 'react-router'
import { ApiError, api } from '../../api/client'
import type { PrinterRow } from '../../api/types'
import { AttachmentsPanel } from '../../components/entities/AttachmentsPanel'
import { LinksPanel } from '../../components/entities/LinksPanel'
import { PropertiesPanel } from '../../components/entities/PropertiesPanel'
import { useMoney } from '../../components/inventory/purchasing/useMoney'
import { Money } from '../../components/inventory/purchasing/Money'
import { filamentLinks } from '../../lib/filamentLinks'
import { inventoryPaths } from '../../lib/inventoryLinks'
import { useAsync } from '../../lib/useAsync'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { inventoryApi, type Item, type SettableStatus, type Unit } from './api'
import { dayStart, dayText, dayValue, isSettable, lifeText, minorShown, SETTABLE_STATUSES, STATUS_LABELS, statusText } from './format'
import { PlaceSelect, PlacesError } from './PlaceSelect'
import { placeName, usePlaces, type Place } from './places'
import { StillWorking } from './StillWorking'
import { OutMoveForm } from './MoveForms'
import { kindsFor, useMoveKinds } from './moveKinds'
import { activityHref, failed, usePress } from './usePress'
import { BoughtOn } from '../../components/inventory/purchasing/BoughtOn'
import { useLineInvoices } from '../../components/inventory/purchasing/useLineInvoices'

/**
 * #7067 — one unit at `/inventory/units/:id`: a nozzle, a build plate, a tool. Its status and
 * the change of it (leaving stock writes a move at the unit's cost; coming back a return), its
 * place, its cost, and its properties, files and links (entity `unit:<id>`).
 */
export function UnitPage() {
  const { id = '' } = useParams()
  const money = useMoney()
  const unit = useAsync(() => inventoryApi.unit(id), [id])
  const itemId = unit.data?.item_id
  const item = useAsync(() => (itemId ? inventoryApi.item(itemId) : Promise.resolve(null)), [itemId])
  const places = usePlaces()
  const lineId = unit.data?.invoice_line_id
  const bought = useLineInvoices(lineId ? [lineId] : [])
  const printerUnit = isPrinterUnit(unit.data ?? null, item.data?.kind_path ?? [])
  const printers = useAsync(() => (printerUnit ? api.listPrinters() : Promise.resolve(null)), [printerUnit])
  const moveKinds = useMoveKinds()

  if (!unit.data) {
    const missing = unit.error instanceof ApiError && unit.error.status === 404
    return (
      <Shell itemId={null}>
        <h1 className="text-lg font-semibold tracking-tight">Unit</h1>
        {unit.error ? (
          <p role="alert" className="mt-2 text-[13px] text-warn">
            {missing ? 'No such unit.' : `The unit could not be loaded: ${unit.error.message}`}
          </p>
        ) : (
          <p className="mt-2 text-[13px] text-muted-foreground">Loading the unit…</p>
        )}
      </Shell>
    )
  }

  const shown = unit.data
  const name = shown.serial || shown.name || 'Unit'
  return (
    <Shell itemId={shown.item_id}>
      <header className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="min-w-0 break-words text-lg font-semibold tracking-tight">{item.data ? `${item.data.name} ${name}` : name}</h1>
            <span className="font-mono text-[12px] text-muted-foreground" title="The unit's code">
              {shown.code}
            </span>
          </div>
          {item.data && (
            <p className="text-[13px] text-muted-foreground">
              A unit of{' '}
              <Link to={inventoryPaths.item(item.data.id)} className="underline underline-offset-4">
                {item.data.name}
              </Link>
              {shown.name && shown.serial ? `, named ${shown.name}` : ''}
            </p>
          )}
        </div>
        {/* #8419: a spool's unit has its spool's code and label, so it offers none of its own. */}
        {shown.code.startsWith('U-') && (
          <Button asChild size="sm" variant="outline">
            <Link to={filamentLinks.unitLabel(shown.id)}>
              <PrinterIcon />
              Print label
            </Link>
          </Button>
        )}
      </header>
      <dl className="my-5 grid grid-cols-2 gap-x-6 gap-y-2 text-[13px] sm:grid-cols-4">
        <div>
          <dt className="text-muted-foreground">Status</dt>
          <dd data-testid="unit-status">{statusText(shown.status, moveKinds.statuses)}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Cost</dt>
          <dd className="tabular-nums">
            <Money {...minorShown(shown.cost_minor, money, shown.cost_unknown)} />
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Received</dt>
          <dd>{dayText(shown.received_at)}</dd>
        </div>
        {shown.invoice_line_id && (
          <div>
            <dt className="text-muted-foreground">Bought on</dt>
            <dd>
              <BoughtOn lineId={shown.invoice_line_id} invoices={bought} />
            </dd>
          </div>
        )}
        <div>
          <dt className="text-muted-foreground">Place</dt>
          <dd>
            {shown.location_id ? (
              <Link to={filamentLinks.location(shown.location_id)} className="underline underline-offset-4">
                {placeName(places.data, shown.location_id)}
              </Link>
            ) : (
              'none'
            )}
          </dd>
        </div>
        {printerUnit && (
          <div>
            <dt className="text-muted-foreground">Printer</dt>
            <dd data-testid="unit-printer">
              {shown.printer_id ? (
                <Link to={`/printers/${shown.printer_id}`} className="underline underline-offset-4">
                  {printerName(printers.data, shown.printer_id)}
                </Link>
              ) : (
                'none'
              )}
            </dd>
          </div>
        )}
        <div>
          <dt className="text-muted-foreground">Service life</dt>
          <dd>{lifeText(shown.life_hours, shown.life_months)}</dd>
        </div>
        {shown.in_service_at && (
          <div>
            <dt className="text-muted-foreground">In service since</dt>
            <dd>{dayText(shown.in_service_at)}</dd>
          </div>
        )}
        {shown.retired_at && (
          <div>
            <dt className="text-muted-foreground">Out of use since</dt>
            <dd>{dayText(shown.retired_at)}</dd>
          </div>
        )}
      </dl>
      <div className="flex flex-col gap-4">
        <PlacesError error={places.error} />
        {printerUnit && printers.error && (
          <p role="alert" className="text-[13px] text-warn">
            The printers could not be loaded: {printers.error.message}
          </p>
        )}
        <DetailsForm
          key={shown.id}
          unit={shown}
          places={places.data ?? []}
          printers={printerUnit ? (printers.data ?? []) : null}
          onChanged={(next) => unit.setData(next, { supersede: true })} />
        <StatusForm unit={shown} onChanged={(next) => unit.setData(next, { supersede: true })} />
        {item.data && shown.status === 'in_stock' && <RecordMove unit={shown} item={item.data} onDone={unit.refresh} />}
      </div>
      <section aria-label="Files, links and properties" className="mt-8 flex flex-col gap-2">
        <h2 className="text-sm font-semibold tracking-tight">Files, links and properties</h2>
        <PropertiesPanel entity={`unit:${shown.id}`} />
        <div className="grid gap-6 lg:grid-cols-2">
          <AttachmentsPanel entity={`unit:${shown.id}`} />
          <LinksPanel entity={`unit:${shown.id}`} />
        </div>
      </section>
    </Shell>
  )
}

/**
 * #10937 — a unit that is a printer: one of a kind under `printer`, or one already linked to a
 * registry printer. Only such a unit shows the Printer field.
 */
function isPrinterUnit(unit: Unit | null, kindPath: string[]): boolean {
  return Boolean(unit?.printer_id) || kindPath.includes('printer')
}

function printerName(printers: PrinterRow[] | null | undefined, id: string): string {
  return printers?.find((printer) => printer.id === id)?.name ?? 'A printer'
}

const NO_PRINTER = 'none'

/**
 * R-P2-38 — a unit's name, serial and place after it was received, and its received date
 * (#7915), sent only when the day changed (`PATCH /inventory/units/{id}`). For a printer unit
 * (`printers` not null), the registry printer it is (#10937), sent only when it changed.
 */
function DetailsForm({
  unit,
  places,
  printers,
  onChanged,
}: {
  unit: Unit
  places: Place[]
  printers: PrinterRow[] | null
  onChanged: (unit: Unit) => void
}) {
  const id = useId()
  const [name, setName] = useState(unit.name)
  const [serial, setSerial] = useState(unit.serial ?? '')
  const [place, setPlace] = useState<string | null>(unit.location_id)
  const [day, setDay] = useState(dayValue(unit.received_at))
  const [printer, setPrinter] = useState<string | null>(unit.printer_id)
  const { busy, running, press } = usePress()
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    setError(null)
    setSaved(false)
    const received = day === dayValue(unit.received_at) ? null : dayStart(day)
    if (day !== dayValue(unit.received_at) && received === null) return setError('Pick the day the unit came.')
    try {
      const body = {
        name: name.trim(),
        serial: serial.trim() || null,
        location_id: place,
        ...(received ? { received_at: received } : {}),
        ...(printers && printer !== unit.printer_id ? { printer_id: printer } : {}),
      }
      onChanged(await press((o) => inventoryApi.patchUnit(unit.id, body, o), body))
      setSaved(true)
    } catch (cause) {
      setError(failed(cause, 'The unit could not be saved. Try again.'))
    }
  }

  return (
    <form aria-label="Unit details" onSubmit={(event) => void submit(event)} className="flex flex-col gap-2 rounded-md border p-3 text-[13px]">
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-name`}>Name</Label>
          <Input id={`${id}-name`} value={name} onChange={(e) => setName(e.target.value)} className="w-48" />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-serial`}>Serial</Label>
          <Input id={`${id}-serial`} value={serial} onChange={(e) => setSerial(e.target.value)} className="w-40" />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-place`}>Place</Label>
          <PlaceSelect id={`${id}-place`} label="Place" places={places} value={place} onChange={setPlace} />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-received`}>Received on</Label>
          <Input id={`${id}-received`} type="date" className="w-40" max={dayValue(new Date())} value={day} onChange={(e) => setDay(e.target.value)} />
        </div>
        {printers && (
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${id}-printer`}>Printer</Label>
            <Select value={printer ?? NO_PRINTER} onValueChange={(next) => setPrinter(next === NO_PRINTER ? null : next)}>
              <SelectTrigger id={`${id}-printer`} aria-label="Printer" className="w-48">
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper">
                <SelectItem value={NO_PRINTER}>None</SelectItem>
                {printer && !printers.some((row) => row.id === printer) && <SelectItem value={printer}>{printerName(printers, printer)}</SelectItem>}
                {printers.map((row) => (
                  <SelectItem key={row.id} value={row.id}>
                    {row.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        <Button type="submit" size="sm" disabled={busy}>
          Save unit
        </Button>
        {saved && (
          <span role="status" className="text-muted-foreground">
            Saved.
          </span>
        )}
      </div>
      <p className="text-muted-foreground">
        A serial is unique within the item. A new received date moves the unit's receive with it; no other stock moves.
        {printers && ' Printer names the printer this unit is, not one it is fitted in.'}
      </p>
      {running && <StillWorking id={running.id} href={activityHref(running.id)} />}
      {error && (
        <p role="alert" className="text-warn">
          {error}
        </p>
      )}
    </form>
  )
}

function StatusForm({ unit, onChanged }: { unit: Unit; onChanged: (unit: Unit) => void }) {
  const id = useId()
  const [status, setStatus] = useState<SettableStatus | null>(isSettable(unit.status) ? unit.status : null)
  const [note, setNote] = useState('')
  const { busy, running, press } = usePress()
  const [error, setError] = useState<string | null>(null)

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!status) return
    setError(null)
    try {
      const body = { status, ...(note.trim() ? { note: note.trim() } : {}) }
      onChanged(await press((o) => inventoryApi.setUnitStatus(unit.id, body, o), body))
      setNote('')
    } catch (cause) {
      setError(failed(cause, 'The status could not be changed. Try again.'))
    }
  }

  return (
    <form aria-label="Change status" onSubmit={(event) => void submit(event)} className="flex flex-col gap-2 rounded-md border p-3 text-[13px]">
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-status`}>New status</Label>
          <Select value={status ?? undefined} onValueChange={(next) => setStatus(next as SettableStatus)}>
            <SelectTrigger id={`${id}-status`} aria-label="New status" className="w-40">
              <SelectValue placeholder="Pick a status" />
            </SelectTrigger>
            <SelectContent position="popper">
              {SETTABLE_STATUSES.map((value) => (
                <SelectItem key={value} value={value}>
                  {STATUS_LABELS[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-note`}>Note</Label>
          <Input id={`${id}-note`} value={note} onChange={(e) => setNote(e.target.value)} className="w-64" />
        </div>
        <Button type="submit" size="sm" disabled={busy || !status || status === unit.status}>
          Change status
        </Button>
      </div>
      <p className="text-muted-foreground">Leaving stock takes the unit out at its cost; coming back to stock puts it back.</p>
      {running && <StillWorking id={running.id} href={activityHref(running.id)} />}
      {error && (
        <p role="alert" className="text-warn">
          {error}
        </p>
      )}
    </form>
  )
}

function Shell({ itemId, children }: { itemId: string | null; children: ReactNode }) {
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-page px-4 py-6">
        <Link to={itemId ? inventoryPaths.item(itemId) : inventoryPaths.list} className="mb-3 inline-flex items-center gap-1 text-[13px] text-muted-foreground hover:text-foreground">
          <ChevronLeftIcon className="size-3.5" /> {itemId ? 'Item' : 'Inventory'}
        </Link>
        {children}
      </div>
    </div>
  )
}

/** #7925 — "Record a move": the unit leaves stock by a kind added on the Kinds of move page, or a return to the supplier. */
function RecordMove({ unit, item, onDone }: { unit: Unit; item: Item; onDone: () => void }) {
  const kinds = kindsFor(useMoveKinds().kinds, 'out', 'unit', item)
  const [open, setOpen] = useState(false)
  if (kinds.length === 0) return null
  return open ? (
    <OutMoveForm
      target={{ unit }}
      item={item}
      kinds={kinds}
      onCancel={() => setOpen(false)}
      onDone={() => {
        setOpen(false)
        onDone()
      }}
    />
  ) : (
    <div>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        Record a move
      </Button>
    </div>
  )
}
