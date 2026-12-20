import { ArchiveIcon, ArchiveRestoreIcon, ChevronLeftIcon, LogOutIcon, NfcIcon, PlusIcon, PrinterIcon } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import { ApiError, api } from '../../api/client'
import { getLocation, listCatalog, listLocations, upsertLocation, type LocationDetail } from '../../api/filament'
import { ByCode } from '../../components/filament/ByCode'
import { LocationEditor } from '../../components/filament/LocationEditor'
import { editsOf, roleOf } from '../../components/filament/locationRules'
import { AttachmentsPanel } from '../../components/entities/AttachmentsPanel'
import { LinksPanel } from '../../components/entities/LinksPanel'
import { RgbaSwatch } from '../../components/filament/RgbaSwatch'
import { SpoolLink } from '../../components/filament/SpoolLink'
import { UnknownSpoolButton } from '../../components/filament/UnknownSpoolButton'
import { WritePlaceTag } from '../../components/filament/WritePlaceTag'
import { filamentLinks } from '../../lib/filamentLinks'
import { useUnknownTrayList } from '../../lib/unknownSpools'
import { NfcSession, nfcSupport } from '../../lib/webNfc'
import { useAsync } from '../../lib/useAsync'
import { PlacesError } from '../inventory/PlaceSelect'
import { Button } from '@/components/ui/button'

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
  /** #10365 — "Write tag" (`WritePlaceTag`, as the Swap wizard's), opened at once by `?write=tag`. */
  const [searchParams, setSearchParams] = useSearchParams()
  const [nfc] = useState(nfcSupport)
  const [session] = useState(() => (nfc === 'ok' ? new NfcSession() : null))
  const writingTag = searchParams.get('write') === 'tag'
  useEffect(() => () => session?.stop(), [session])

  function setWritingTag(open: boolean) {
    setSearchParams(
      (params) => {
        const next = new URLSearchParams(params)
        if (open) next.set('write', 'tag')
        else next.delete('write')
        return next
      },
      { replace: true },
    )
  }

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
          {place.station && <span className="rounded-full bg-muted px-2 text-[12px] text-muted-foreground">Station</span>}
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
          {session && !writingTag && (
            <button type="button" className="inline-flex items-center gap-1 underline" aria-label={`Write tag for ${place.name}`} onClick={() => setWritingTag(true)}>
              <NfcIcon className="size-3.5" /> Write tag
            </button>
          )}
          {place.printer_root && place.printer_id && (
            <Link to={filamentLinks.printerLabels(place.printer_id)} className="inline-flex items-center gap-1 underline">
              <PrinterIcon className="size-3.5" /> Print this printer's labels
            </Link>
          )}
          <Link to={filamentLinks.locationSpools(place.id)} className="underline">
            View spools
          </Link>
          {place.station && (
            <Link to={`/station/${encodeURIComponent(place.id)}`} className="underline">
              Open the station
            </Link>
          )}
          {place.printer_root && (
            <Link to={filamentLinks.printers} className="underline">
              Printer settings
            </Link>
          )}
        </div>
        {writingTag &&
          (session ? (
            <WritePlaceTag session={session} place={place} onClose={() => setWritingTag(false)} />
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <p role="status" className="text-muted-foreground">
                {nfc === 'embedded'
                  ? 'Open this page in its own tab to write the tag: a page inside Bambuddy cannot use NFC.'
                  : 'Writing a tag needs NFC in the browser: open this page in Chrome on an Android phone.'}
              </p>
              <Button type="button" variant="ghost" size="sm" onClick={() => setWritingTag(false)}>
                Close
              </Button>
            </div>
          ))}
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

/** #9827 — the place's own fields, edited in place as an item's and a unit's are (`ItemPage`, `UnitPage`), in the editor the Locations tab shares. */
function DetailsForm({ place, onSaved, onCancel }: { place: LocationDetail; onSaved: () => Promise<void>; onCancel: () => void }) {
  const fields = editsOf(place)
  const kinds = useAsync(() => (fields.includes('kind_id') ? listCatalog('location-kinds') : Promise.resolve([])), [fields])
  const tree = useAsync(() => (fields.includes('parent_id') ? listLocations() : Promise.resolve([])), [fields])
  return (
    <LocationEditor
      place={place}
      kinds={kinds.data}
      nodes={tree.data}
      parentPath={place.path.map((step) => step.name).join(' / ')}
      kindName={place.kind_name}
      label="Place details"
      submitText="Save details"
      onSave={async (change) => {
        if (change.id !== null) await upsertLocation(change.patch, change.id)
        await onSaved()
      }}
      onCancel={onCancel}
      problems={
        <>
          <PlacesError error={tree.error} />
          {kinds.error && (
            <p role="alert" className="text-warn">
              The kinds could not be loaded: {kinds.error.message}
            </p>
          )}
        </>
      }
    />
  )
}
