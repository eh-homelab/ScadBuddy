import { ArchiveIcon, ArchiveRestoreIcon, ChevronLeftIcon, LogOutIcon, PlusIcon, PrinterIcon } from 'lucide-react'
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { ApiError, api } from '../../api/client'
import { getLocation, listCatalog, listLocations, upsertLocation, type Location, type LocationDetail, type LocationNode, type LocationPatch } from '../../api/filament'
import { ByCode } from '../../components/filament/ByCode'
import { AttachmentsPanel } from '../../components/entities/AttachmentsPanel'
import { LinksPanel } from '../../components/entities/LinksPanel'
import { RgbaSwatch } from '../../components/filament/RgbaSwatch'
import { SpoolLink } from '../../components/filament/SpoolLink'
import { UnknownSpoolButton } from '../../components/filament/UnknownSpoolButton'
import { filamentLinks } from '../../lib/filamentLinks'
import { useUnknownTrayList } from '../../lib/unknownSpools'
import { useAsync } from '../../lib/useAsync'
import { PlaceSelect, PlacesError } from '../inventory/PlaceSelect'
import type { Place as PlaceChoice } from '../inventory/places'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'

/** #6955 — a place's page: what `/x/L-12` opens. Its path, what is inside it, and the link to its label. */
export function LocationPage() {
  return (
    <ByCode kind="location" frame={(body) => <Frame>{body}</Frame>}>
      <Place />
    </ByCode>
  )
}

function Frame({ children }: { children: ReactNode }) {
  return (
    <div className="h-full overflow-y-auto" data-testid="location-page">
      <div className="mx-auto flex w-full max-w-2xl min-w-0 flex-col gap-4 p-4 text-[13px]">
        <Link to={filamentLinks.locations} className="inline-flex items-center gap-1 text-muted-foreground hover:underline">
          <ChevronLeftIcon className="size-3.5" /> Locations
        </Link>
        {children}
      </div>
    </div>
  )
}

function Place() {
  const { id = '' } = useParams()
  const [place, setPlace] = useState<LocationDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const navigate = useNavigate()
  const { trays: unknownTrays, reload: reloadUnknown } = useUnknownTrayList()
  const here = place?.printer_id
    ? unknownTrays.find((tray) => tray.printer_id === place.printer_id && tray.ams_id === place.ams_id && tray.tray_id === place.tray_id)
    : undefined
  /** #7150 — one `Idempotency-Key` per opened place: a second click makes no second spool. */
  const [slotKey, setSlotKey] = useState(() => crypto.randomUUID())
  const [making, setMaking] = useState(false)
  const [slotError, setSlotError] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [archiving, setArchiving] = useState(false)
  const [archiveError, setArchiveError] = useState<string | null>(null)
  const shownId = useRef(id)

  /** The place read again after a change, the page staying up meanwhile. */
  async function reread() {
    const found = await getLocation(id)
    if (shownId.current === id) setPlace(found)
  }

  /** #9827 — `archived` on the place itself: it leaves the tree and frees its name, or comes back. */
  async function archive(next: boolean) {
    setArchiving(true)
    setArchiveError(null)
    try {
      await upsertLocation({ archived: next }, id)
      await reread()
    } catch (cause) {
      setArchiveError(cause instanceof ApiError ? cause.detail : 'The place could not be changed. Try again.')
    } finally {
      setArchiving(false)
    }
  }

  /** Create from slot: a spool from what the printer last reported in this tray, placed in it. */
  async function fromSlot(printerId: string, amsId: number, trayId: number) {
    setMaking(true)
    setSlotError(null)
    try {
      const made = await api.newTraySpool(printerId, amsId, trayId, slotKey)
      void navigate(filamentLinks.spool(made.id))
    } catch (cause) {
      setSlotError(cause instanceof ApiError ? cause.detail : 'ScadBuddy could not make the spool. Try again.')
    } finally {
      setMaking(false)
    }
  }

  /** #7151 — unassign: the tray's spool moves to no place, then the place is read again. */
  async function unassign(printerId: string, amsId: number, trayId: number) {
    setMaking(true)
    setSlotError(null)
    try {
      await api.unlinkTraySpool(printerId, amsId, trayId)
      setPlace(await getLocation(id))
    } catch (cause) {
      setSlotError(cause instanceof ApiError ? cause.detail : 'ScadBuddy could not take the spool out. Try again.')
    } finally {
      setMaking(false)
    }
  }

  useEffect(() => {
    let live = true
    shownId.current = id
    setPlace(null)
    setError(null)
    // React Router keeps this page when only `:id` changes: one tray's error and key are not the next one's.
    setSlotError(null)
    setMaking(false)
    setSlotKey(crypto.randomUUID())
    setEditing(false)
    setArchiveError(null)
    getLocation(id).then(
      (found) => live && setPlace(found),
      (cause: unknown) => {
        if (live) setError(cause instanceof ApiError && cause.status === 404 ? 'No such location' : 'The location could not be loaded. Try again.')
      },
    )
    return () => {
      live = false
    }
  }, [id])

  return (
    <Frame>
    {error && (
      <p role="alert" className="text-warn">
        {error}
      </p>
    )}
    {!place && !error && <p className="text-muted-foreground">Loading…</p>}
    {place && (
      <>
        {place.path.length > 0 && (
          <nav aria-label="Path" className="flex flex-wrap items-center gap-x-1 text-muted-foreground">
            {place.path.map((step) => (
              <span key={step.id} className="flex items-center gap-1">
                <Link to={filamentLinks.location(step.id)} className="break-words hover:underline">
                  {step.name}
                </Link>
                <span aria-hidden="true">/</span>
              </span>
            ))}
          </nav>
        )}
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h1 className="min-w-0 break-words text-lg font-semibold tracking-tight">{place.name}</h1>
          <span className="tabular-nums text-muted-foreground">{place.code}</span>
          <span className="text-muted-foreground">{place.kind_name}</span>
          {place.archived_at && <span className="rounded-full bg-muted px-2 text-[12px] text-muted-foreground">Archived</span>}
          {roleOf(place) !== 'tray' && (
            <span className="ml-auto flex flex-wrap gap-2">
              <Button type="button" size="sm" variant="outline" aria-expanded={editing} onClick={() => setEditing((open) => !open)}>
                Edit details
              </Button>
              {roleOf(place) === 'place' && (
                <Button type="button" size="sm" variant="outline" disabled={archiving} onClick={() => void archive(!place.archived_at)}>
                  {place.archived_at ? <ArchiveRestoreIcon /> : <ArchiveIcon />}
                  {place.archived_at ? 'Restore' : 'Archive'}
                </Button>
              )}
            </span>
          )}
        </div>
        {roleOf(place) === 'tray' && <p className="text-muted-foreground">A printer&apos;s tray: the printer names it, so it is not edited here.</p>}
        {archiveError && (
          <p role="alert" className="text-warn">
            {archiveError}
          </p>
        )}
        {editing && (
          <DetailsForm
            key={`${place.id}:${place.updated_at}`}
            place={place}
            onSaved={async () => {
              setEditing(false)
              await reread()
            }}
            onCancel={() => setEditing(false)}
          />
        )}
        <div className="flex flex-wrap gap-3">
          <Link to={filamentLinks.locationLabel(place.id)} className="inline-flex items-center gap-1 underline">
            <PrinterIcon className="size-3.5" /> Print label
          </Link>
          {place.printer_root && place.printer_id && (
            <Link to={filamentLinks.printerLabels(place.printer_id)} className="inline-flex items-center gap-1 underline">
              <PrinterIcon className="size-3.5" /> Print this printer's labels
            </Link>
          )}
          <Link to={filamentLinks.locationSpools(place.id)} className="underline">
            View spools
          </Link>
          {place.printer_root && (
            <Link to={filamentLinks.printers} className="underline">
              Printer settings
            </Link>
          )}
        </div>
        {place.children.length > 0 && (
          <section aria-label={place.printer_root ? 'Units' : 'Inside'} className="flex flex-col gap-1">
            <h2 className="font-medium">{place.printer_root ? 'Units' : 'Inside'}</h2>
            <ul className="flex flex-col gap-1">
              {place.children.map((child) => (
                <li key={child.id} className="min-w-0">
                  <Link to={filamentLinks.location(child.id)} className="break-words hover:underline">
                    {child.name}
                  </Link>{' '}
                  <span className="text-muted-foreground">{child.code}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
        {here && (
          <div className="flex flex-col items-start gap-2 rounded-lg border border-primary/50 bg-primary/10 px-3 py-2">
            <p>An unknown spool is loaded here. Prints to this printer wait until you link it.</p>
            <UnknownSpoolButton
              trayId={here.id}
              onResolved={() => {
                reloadUnknown()
                void getLocation(id).then(setPlace, () => {})
              }}
            />
          </div>
        )}
        <section aria-label="Spools" className="flex flex-col gap-1">
          <h2 className="font-medium">Spools</h2>
          {place.spools.length === 0 ? (
            place.printer_id && place.ams_id != null && place.tray_id != null ? (
              <div className="flex flex-col items-start gap-2">
                <p className="text-muted-foreground">No spool is linked to this tray. ScadBuddy can make one from what the printer reports in it: its material, colour and tag.</p>
                <Button type="button" size="sm" variant="outline" disabled={making} onClick={() => void fromSlot(place.printer_id!, place.ams_id!, place.tray_id!)}>
                  <PlusIcon /> New spool from this tray
                </Button>
                {slotError && (
                  <p role="alert" className="text-warn">
                    {slotError}
                  </p>
                )}
              </div>
            ) : (
              <p className="text-muted-foreground">Nothing is here.</p>
            )
          ) : (
            <>
            <ul className="flex flex-col gap-1">
              {place.spools.map((spool) => (
                <li key={spool.id} className="min-w-0">
                  <SpoolLink spool={spool} className="inline-flex items-center gap-2 hover:underline">
                    {spool.colour_rgba && <RgbaSwatch rgba={spool.colour_rgba} />}
                    <span className="break-words">
                      {spool.code}
                      {spool.material ? ` ${spool.material}` : ''}
                    </span>
                    {spool.grams_left != null && <span className="tabular-nums text-muted-foreground">{Number(spool.grams_left.toFixed(1))} g</span>}
                  </SpoolLink>
                </li>
              ))}
            </ul>
            {place.printer_id && place.ams_id != null && place.tray_id != null && (
              <div className="flex flex-col items-start gap-2 pt-1">
                <Button type="button" size="sm" variant="outline" disabled={making} onClick={() => void unassign(place.printer_id!, place.ams_id!, place.tray_id!)}>
                  <LogOutIcon /> Take the spool out of this tray
                </Button>
                <p className="text-muted-foreground">The spool stays in the list with no place, until you link it or move it again.</p>
                {slotError && (
                  <p role="alert" className="text-warn">
                    {slotError}
                  </p>
                )}
              </div>
            )}
            </>
          )}
        </section>
        <section aria-label="Files and links" className="flex flex-col gap-2">
          <h2 className="font-medium">Files and links</h2>
          <AttachmentsPanel entity={`location:${place.id}`} />
          <LinksPanel entity={`location:${place.id}`} />
        </section>
      </>
    )}
    </Frame>
  )
}

/**
 * What a place is to the printer, as the Locations tab reads it (`LocationTree.tsx`): a person's
 * own `place`, a printer's own place (`printer_root`), an AMS `unit` (not the external holder,
 * AMS 255) or a `tray`, which the printer's reports name and place.
 */
type Role = 'place' | 'printer' | 'unit' | 'tray'

function roleOf(place: Location): Role {
  if (place.printer_id == null) return 'place'
  if (place.printer_root) return 'printer'
  if (place.ams_id != null && place.ams_id !== 255 && place.tray_id == null) return 'unit'
  return 'tray'
}

type Field = 'name' | 'kind_id' | 'parent_id' | 'identifier' | 'capacity' | 'note' | 'station'

/**
 * #9827 — the `LocationPatch` fields a person changes on each role. A printer's place takes its
 * name from the printer and its kind from capture, so only where it stands and its note change;
 * capture hangs a unit under its printer, so a unit keeps its parent and takes a name and a note.
 */
const EDITS: Record<Exclude<Role, 'tray'>, readonly Field[]> = {
  place: ['name', 'kind_id', 'parent_id', 'identifier', 'capacity', 'note', 'station'],
  printer: ['parent_id', 'note'],
  unit: ['name', 'note'],
}

/**
 * The places `self` can go into, by path: not itself or a place under it (the API's 409 loop),
 * not an archived one, and not a printer's (a tray or a unit holds spools, not places).
 */
function parentChoices(nodes: LocationNode[], self: string, trail: string[] = []): PlaceChoice[] {
  return nodes.flatMap((node) => {
    if (node.id === self || node.archived_at) return []
    const path = [...trail, node.name]
    return [...(node.printer_id == null ? [{ id: node.id, name: path.join(' / ') }] : []), ...parentChoices(node.children ?? [], self, path)]
  })
}

interface Draft {
  name: string
  kind_id: string
  parent_id: string | null
  identifier: string
  capacity: string
  note: string
  station: boolean
}

const draftOf = (place: Location): Draft => ({
  name: place.name,
  kind_id: place.kind_id,
  parent_id: place.parent_id,
  identifier: place.identifier ?? '',
  capacity: place.capacity == null ? '' : String(place.capacity),
  note: place.note ?? '',
  station: place.station,
})

/** #9827 — the place's own fields, edited in place as an item's and a unit's are (`ItemPage`, `UnitPage`). */
function DetailsForm({ place, onSaved, onCancel }: { place: LocationDetail; onSaved: () => Promise<void>; onCancel: () => void }) {
  const id = useId()
  const fields = EDITS[roleOf(place) as Exclude<Role, 'tray'>]
  const shows = (field: Field) => fields.includes(field)
  const kinds = useAsync(() => (fields.includes('kind_id') ? listCatalog('location-kinds') : Promise.resolve([])), [fields])
  const tree = useAsync(() => (fields.includes('parent_id') ? listLocations() : Promise.resolve([])), [fields])
  const [draft, setDraft] = useState(() => draftOf(place))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const set = (change: Partial<Draft>) => setDraft((was) => ({ ...was, ...change }))

  const choices = parentChoices(tree.data ?? [], place.id)
  // A parent the picker leaves out (a printer's place) is still shown as the one it has.
  if (place.parent_id && !choices.some((choice) => choice.id === place.parent_id)) {
    choices.unshift({ id: place.parent_id, name: place.path.map((step) => step.name).join(' / ') })
  }
  const dryKind = (kinds.data ?? []).some((kind) => kind.id === draft.kind_id && kind.dry_storage)

  async function submit(event: FormEvent) {
    event.preventDefault()
    const capacity = draft.capacity.trim()
    if (shows('capacity') && capacity && !(/^\d+$/.test(capacity) && Number(capacity) >= 1)) return setError('Capacity is a whole number of spools, 1 or more, or empty.')
    const values: Record<Field, unknown> = {
      name: draft.name.trim(),
      kind_id: draft.kind_id,
      parent_id: draft.parent_id,
      identifier: draft.identifier.trim() || null,
      capacity: capacity ? Number(capacity) : null,
      note: draft.note.trim() || null,
      station: draft.station,
    }
    // A stored blank identifier or note counts as none, as the draft's does.
    const stored = (field: (typeof fields)[number]) => {
      const value = place[field]
      return (field === 'identifier' || field === 'note') && typeof value === 'string' ? value.trim() || null : (value ?? null)
    }
    // Only what changed: a field sent as it was would still count as an edit of it.
    const patch: LocationPatch = Object.fromEntries(fields.filter((field) => values[field] !== stored(field)).map((field) => [field, values[field]]))
    setError(null)
    if (Object.keys(patch).length === 0) return onCancel()
    setBusy(true)
    try {
      await upsertLocation(patch, place.id)
      await onSaved()
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.detail : 'The place could not be saved. Try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <form aria-label="Place details" onSubmit={(event) => void submit(event)} className="flex flex-col gap-3 rounded-md border p-3">
      <div className="flex flex-wrap items-end gap-3">
        {shows('name') && (
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${id}-name`}>Name</Label>
            <Input id={`${id}-name`} value={draft.name} required onChange={(e) => set({ name: e.target.value })} className="w-56 max-w-full" />
          </div>
        )}
        {shows('kind_id') && (
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${id}-kind`}>Kind</Label>
            <Select value={draft.kind_id} onValueChange={(next) => set({ kind_id: next })}>
              <SelectTrigger id={`${id}-kind`} aria-label="Kind" className="w-40 max-w-full">
                <SelectValue placeholder={place.kind_name} />
              </SelectTrigger>
              <SelectContent position="popper">
                {(kinds.data ?? []).map((kind) => (
                  <SelectItem key={kind.id} value={kind.id}>
                    {kind.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        {shows('parent_id') && (
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${id}-inside`}>Inside</Label>
            <PlaceSelect id={`${id}-inside`} label="Inside" none="Nowhere (top level)" places={choices} value={draft.parent_id} onChange={(next) => set({ parent_id: next })} />
          </div>
        )}
        {shows('identifier') && (
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${id}-label`}>Label</Label>
            <Input id={`${id}-label`} value={draft.identifier} onChange={(e) => set({ identifier: e.target.value })} className="w-32 max-w-full" />
          </div>
        )}
        {shows('capacity') && (
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${id}-capacity`}>Capacity (spools)</Label>
            <Input id={`${id}-capacity`} inputMode="numeric" value={draft.capacity} onChange={(e) => set({ capacity: e.target.value })} className="w-24" />
          </div>
        )}
      </div>
      {/* #7167: a dry box is a dry-storage place of capacity 1. */}
      {shows('capacity') && dryKind && (
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <Switch id={`${id}-dry-box`} checked={draft.capacity.trim() === '1'} onCheckedChange={(on) => set({ capacity: on ? '1' : '' })} />
            <Label htmlFor={`${id}-dry-box`}>Dry box</Label>
          </div>
          <p className="text-muted-foreground">Holds one spool. When that spool comes out of a printer, ScadBuddy asks which spool goes back in.</p>
        </div>
      )}
      {shows('station') && (
        <div className="flex items-center gap-2">
          <Switch id={`${id}-station`} checked={draft.station} onCheckedChange={(on) => set({ station: on })} />
          <Label htmlFor={`${id}-station`}>Station for flow tasks</Label>
        </div>
      )}
      {shows('note') && (
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-note`}>Note</Label>
          <textarea id={`${id}-note`} rows={2} value={draft.note} onChange={(e) => set({ note: e.target.value })} className="w-full max-w-xl rounded-md border bg-transparent px-2 py-1" />
        </div>
      )}
      <PlacesError error={tree.error} />
      {kinds.error && (
        <p role="alert" className="text-warn">
          The kinds could not be loaded: {kinds.error.message}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={busy}>
          Save details
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-warn">
          {error}
        </p>
      )}
    </form>
  )
}
