import { ChevronLeftIcon, PlusIcon } from 'lucide-react'
import { useId, useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import { PropertyKeyTable } from '../../components/entities/PropertyKeyTable'
import { namedTwice, rowsOf, schemaOf, type KeyRow } from '../../components/entities/propertyKeys'
import { inventoryPaths } from '../../lib/inventoryLinks'
import { useAsync } from '../../lib/useAsync'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { inventoryApi, type ItemKind, type MoveKindInput, type MoveKindPatch, type StockMoveKind, type UnitStatusKind } from './api'
import { idFrom } from './moveKinds'
import { StillWorking } from './StillWorking'
import { activityHref, failed, usePress } from './usePress'

type Effect = 'in' | 'out'
type Track = 'lot' | 'unit'
const EFFECT_LABELS: Record<Effect, string> = { out: 'Takes stock out', in: 'Brings stock in' }
const TRACK_LABELS: Record<Track, string> = { lot: 'Lots', unit: 'Units' }
const NEW_STATUS = '__new'
/** The statuses of a unit still in stock, which an out kind never gives. */
const IN_STOCK_STATUSES = ['in_stock', 'in_service']

const trackingText = (tracking: Track[]) => tracking.map((one) => TRACK_LABELS[one].toLowerCase()).join(' and ')

/**
 * #7925 — `/inventory/move-kinds`: the kinds of stock move people record, as rows, never a
 * list in code. Each says whether it takes stock out or brings it in, what it is recorded on,
 * the item kinds it applies to, the status a unit takes, and the details a move asks for. The
 * kinds ScadBuddy writes itself (a receive, a use, a count) are listed, not edited.
 */
export function MoveKindsPage() {
  const [showArchived, setShowArchived] = useState(false)
  const list = useAsync(() => inventoryApi.moveKinds(showArchived), [showArchived])
  const itemKinds = useAsync(() => inventoryApi.kinds(true), [])
  const [adding, setAdding] = useState(false)
  const [editing, setEditing] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const archiving = usePress()
  const kinds = list.data?.kinds ?? []
  const recorded = kinds.filter((kind) => !kind.system)
  const system = kinds.filter((kind) => kind.system)
  const statuses = list.data?.statuses ?? []
  // Archived ones too: a kind of move that names one shows it, so it can be unticked (`KindForm`).
  const counted = (itemKinds.data ?? []).filter((kind) => kind.tracking === 'lot' || kind.tracking === 'unit')

  async function archive(kind: StockMoveKind) {
    setError(null)
    try {
      await archiving.press((o) => (kind.archived_at ? inventoryApi.restoreMoveKind(kind.id, o) : inventoryApi.archiveMoveKind(kind.id, o)), `${kind.archived_at ? 'restore' : 'archive'}:${kind.id}`)
      list.refresh()
    } catch (cause) {
      setError(failed(cause, 'The kind of move could not be changed. Try again.'))
    }
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-page px-4 py-6 text-[13px]">
        <Link to={inventoryPaths.list} className="mb-3 inline-flex items-center gap-1 text-muted-foreground hover:text-foreground">
          <ChevronLeftIcon className="size-3.5" /> Inventory
        </Link>
        <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
          <div>
            <h1 className="text-lg font-semibold tracking-tight">Kinds of move</h1>
            <p className="mt-0.5 text-muted-foreground">The moves you record by hand besides receive, use and count: stock sent back to its supplier, a replacement that came, or one of your own.</p>
          </div>
          <Button size="sm" aria-expanded={adding} onClick={() => setAdding((open) => !open)}>
            <PlusIcon /> Add kind of move
          </Button>
        </div>
        {adding && (
          <KindForm
            itemKinds={counted}
            statuses={statuses}
            onDone={() => {
              setAdding(false)
              list.refresh()
            }}
            onCancel={() => setAdding(false)}
          />
        )}
        <label className="mb-2 flex items-center gap-2 text-muted-foreground">
          <Checkbox checked={showArchived} aria-label="Show archived kinds of move" onCheckedChange={(next) => setShowArchived(next === true)} />
          Show archived
        </label>
        {archiving.running && <StillWorking id={archiving.running.id} href={activityHref(archiving.running.id)} />}
        {(error ?? list.error) && (
          <p role="alert" className="mb-2 text-warn">
            {error ?? `The kinds of move could not be loaded: ${list.error!.message}`}
          </p>
        )}
        {list.data && (
          <ul aria-label="Kinds of move" className="rounded-md border p-2">
            {recorded.length === 0 && <li className="px-2 py-1 text-muted-foreground">No kinds of move yet. Add one.</li>}
            {recorded.map((kind) => (
              <li key={kind.id} className="py-0.5">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md px-2 py-1 hover:bg-muted/40">
                  <span className="font-medium">{kind.label}</span>
                  <span className="font-mono text-[12px] text-muted-foreground">{kind.id}</span>
                  <span className="text-muted-foreground">{kind.effect ? EFFECT_LABELS[kind.effect] : ''}</span>
                  <span className="text-muted-foreground">on {trackingText(kind.tracking)}</span>
                  {kind.kind_ids && <span className="text-muted-foreground">for {kind.kind_ids.map((id) => itemKinds.data?.find((k) => k.id === id)?.name ?? id).join(', ')}</span>}
                  {kind.unit_status && <span className="text-muted-foreground">a unit becomes {statuses.find((s) => s.id === kind.unit_status)?.label ?? kind.unit_status}</span>}
                  {kind.archived_at && <span className="rounded-full bg-muted px-2 text-[12px] text-muted-foreground">Archived</span>}
                  <span className="ml-auto flex gap-1">
                    <Button size="xs" variant="ghost" aria-label={`Edit ${kind.label}`} aria-expanded={editing === kind.id} onClick={() => setEditing(editing === kind.id ? null : kind.id)}>
                      Edit
                    </Button>
                    <Button size="xs" variant="ghost" aria-label={`${kind.archived_at ? 'Restore' : 'Archive'} ${kind.label}`} onClick={() => void archive(kind)}>
                      {kind.archived_at ? 'Restore' : 'Archive'}
                    </Button>
                  </span>
                </div>
                {editing === kind.id && (
                  <KindForm
                    kind={kind}
                    itemKinds={counted}
                    statuses={statuses}
                    onDone={() => {
                      setEditing(null)
                      list.refresh()
                    }}
                    onCancel={() => setEditing(null)}
                  />
                )}
              </li>
            ))}
          </ul>
        )}
        {system.length > 0 && <p className="mt-3 text-muted-foreground">ScadBuddy writes these itself: {system.map((kind) => kind.label).join(', ')}.</p>}
      </div>
    </div>
  )
}

/** A new kind of move, or the change of one. Its effect is chosen once, when it is made. */
function KindForm({ kind, itemKinds, statuses, onDone, onCancel }: { kind?: StockMoveKind; itemKinds: ItemKind[]; statuses: UnitStatusKind[]; onDone: () => void; onCancel: () => void }) {
  const id = useId()
  const [label, setLabel] = useState(kind?.label ?? '')
  const [effect, setEffect] = useState<Effect>(kind?.effect ?? 'out')
  const [tracking, setTracking] = useState<Track[]>(kind?.tracking ?? ['lot', 'unit'])
  const [kindIds, setKindIds] = useState<string[]>(kind?.kind_ids ?? [])
  const [status, setStatus] = useState(kind?.unit_status ?? NEW_STATUS)
  const [statusLabel, setStatusLabel] = useState('')
  const [rows, setRows] = useState<KeyRow[]>(() => rowsOf(kind?.fields ?? {}))
  const { busy, running, press } = usePress()
  const [error, setError] = useState<string | null>(null)
  const asksStatus = effect === 'out' && tracking.includes('unit')
  const newId = idFrom(label)
  const typedStatus = asksStatus && status === NEW_STATUS ? idFrom(statusLabel || label) : ''
  // A typed status whose id a status has already is that status, kept as it is labelled.
  const existingStatus = statuses.find((one) => one.id === typedStatus && !IN_STOCK_STATUSES.includes(one.id))

  function toggle<T>(list: T[], one: T, on: boolean): T[] {
    return on ? [...list, one] : list.filter((x) => x !== one)
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!label.trim()) return setError('Give the kind of move a name.')
    if (!kind && !newId) return setError('Give the kind of move a name that starts with a letter, so it gets an id.')
    if (tracking.length === 0) return setError('Pick lots, units or both.')
    if (namedTwice(rows)) return setError('Each detail is named once.')
    const unitStatus = asksStatus ? (status === NEW_STATUS ? idFrom(statusLabel || label) : status) : undefined
    if (asksStatus && !unitStatus) return setError('Name the status a unit takes.')
    if (unitStatus && IN_STOCK_STATUSES.includes(unitStatus)) return setError('A unit that leaves stock is not in stock or in service. Name another status.')
    const shared = {
      label: label.trim(),
      tracking,
      kind_ids: kindIds.length ? kindIds : null,
      fields: schemaOf(kind?.fields ?? {}, rows),
      ...(unitStatus ? { unit_status: unitStatus } : {}),
      ...(typedStatus && !existingStatus ? { unit_status_label: (statusLabel || label).trim() } : {}),
    }
    setError(null)
    try {
      if (kind) {
        const body: MoveKindPatch = shared
        await press((o) => inventoryApi.patchMoveKind(kind.id, body, o), ['patchMoveKind', kind.id, body])
      } else {
        const body: MoveKindInput = { id: newId, effect, ...shared }
        await press((o) => inventoryApi.createMoveKind(body, o), ['createMoveKind', body])
      }
      onDone()
    } catch (cause) {
      setError(failed(cause, 'The kind of move could not be saved. Try again.'))
    }
  }

  const name = kind ? `Edit ${kind.label}` : 'Add a kind of move'
  return (
    <form aria-label={name} onSubmit={(event) => void submit(event)} className="my-2 flex flex-col gap-3 rounded-md border p-3">
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-label`}>Name</Label>
          <Input id={`${id}-label`} value={label} onChange={(e) => setLabel(e.target.value)} className="w-52" />
        </div>
        {kind ? (
          <p className="pb-1.5 text-muted-foreground">{kind.effect ? EFFECT_LABELS[kind.effect] : ''}</p>
        ) : (
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${id}-effect`}>It</Label>
            <Select value={effect} onValueChange={(next) => setEffect(next as Effect)}>
              <SelectTrigger id={`${id}-effect`} aria-label="It" className="w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper">
                {(['out', 'in'] as const).map((one) => (
                  <SelectItem key={one} value={one}>
                    {EFFECT_LABELS[one]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        <fieldset className="flex items-center gap-3 pb-1.5">
          <legend className="sr-only">Recorded on</legend>
          <span>On</span>
          {(['lot', 'unit'] as const).map((one) => (
            <label key={one} className="flex items-center gap-2">
              <Checkbox checked={tracking.includes(one)} aria-label={TRACK_LABELS[one]} onCheckedChange={(on) => setTracking((was) => toggle(was, one, on === true))} />
              {TRACK_LABELS[one]}
            </label>
          ))}
        </fieldset>
        {asksStatus && (
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${id}-status`}>A unit becomes</Label>
            <Select value={status} onValueChange={setStatus}>
              <SelectTrigger id={`${id}-status`} aria-label="A unit becomes" className="w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper">
                <SelectItem value={NEW_STATUS}>A new status</SelectItem>
                {statuses
                  .filter((one) => !IN_STOCK_STATUSES.includes(one.id))
                  .map((one) => (
                    <SelectItem key={one.id} value={one.id}>
                      {one.label}
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>
          </div>
        )}
        {asksStatus && status === NEW_STATUS && (
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${id}-status-label`}>New status</Label>
            <Input id={`${id}-status-label`} value={statusLabel} placeholder={label} onChange={(e) => setStatusLabel(e.target.value)} className="w-40" />
            {existingStatus && <p className="text-muted-foreground">A unit becomes the status {existingStatus.label}, which exists.</p>}
          </div>
        )}
      </div>
      {!kind && newId && <p className="text-muted-foreground">Its id is {newId}. It does not change.</p>}
      <fieldset className="flex flex-col gap-1">
        <legend className="mb-1 font-medium">Item kinds</legend>
        <p className="text-muted-foreground">None ticked: every kind. A kind takes in the kinds under it.</p>
        <div className="flex max-h-40 flex-wrap gap-x-4 gap-y-1 overflow-y-auto">
          {itemKinds
            .filter((one) => !one.archived_at || kind?.kind_ids?.includes(one.id))
            .map((one) => {
              const name = one.archived_at ? `${one.name} (archived)` : one.name
              return (
                <label key={one.id} className="flex items-center gap-2">
                  <Checkbox checked={kindIds.includes(one.id)} aria-label={name} onCheckedChange={(on) => setKindIds((was) => toggle(was, one.id, on === true))} />
                  {name}
                </label>
              )
            })}
        </div>
      </fieldset>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 font-medium">Details a move asks for</legend>
        <PropertyKeyTable label={`Details of ${label || 'the kind of move'}`} rows={rows} onChange={setRows} requirable />
      </fieldset>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={busy}>
          {kind ? 'Save kind of move' : 'Add kind of move'}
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
