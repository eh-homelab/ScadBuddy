import { PencilIcon, VideoIcon, VideoOffIcon } from 'lucide-react'
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link } from 'react-router'
import { api, ApiError } from '../../api/client'
import type { AmsUnitView, AmsView, NozzleView, SlotView } from '../../api/types'
import { filamentLinks } from '../../lib/filamentLinks'
import { ACTIVITY, lastSeen, PATH_LABEL, type NowCard } from '../prints/nowCards'
import { printerCardId } from './printerCardPath'
import { readCameraShown, storeCameraShown } from './cameraShown'
import { canShowCamera, PrinterCamera } from './PrinterCamera'
import { PrinterLiveState } from './PrinterLiveState'
import { DryingBadge, DryingNote, PrinterSensors, UnitClimate } from './PrinterSensors'
import { SIDE, isDrying } from './units'
import { RefillGroups } from './RefillGroups'
import { SlotSwatch } from './SlotSwatch'
import { usePrinterAms, type PrinterAms } from './usePrinterAms'
import { Said } from '../settings/usePrinterCommand'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'

/**
 * The slot a swatch opens: the printer, the AMS view it was read in, its unit and the slot, and
 * the card's read, which the slot dialog reads again and tells of a write.
 */
export interface SlotTarget {
  printerId: string
  printerName: string
  view: AmsView
  unit: AmsUnitView
  slot: SlotView
  ams: Pick<PrinterAms, 'refresh' | 'wrote'>
}

function nozzleText(nozzle: NozzleView, twoNozzles: boolean): string {
  const name = twoNozzles ? (SIDE[nozzle.extruder] ?? `Nozzle ${nozzle.extruder + 1}`) : 'Nozzle'
  return nozzle.diameter ? `${name} ${nozzle.diameter} mm` : name
}

/**
 * #8948 — one printer on the Printers page: its name, activity, link and model, its nozzles, and
 * each AMS unit and external holder with a swatch per slot, from `usePrinterAms`. A printer with
 * no LAN link shows no slots, only the reason and a link to Settings › Printers. A failed read
 * shows its detail in an alert, beside the last good slots when there are any. An AMS unit's
 * heading has a rename button: the label names the unit and its place in ScadBuddy.
 *
 * #9252 — each unit's heading also shows its humidity and temperature, and a drying unit is
 * outlined with a badge and a note under its heading, since it refuses slot settings (#9245). With
 * Advanced, the printer's other readings fold under the units (`PrinterSensors`).
 *
 * #9452 — under the units, the slots that back each other up when a spool runs out
 * (`RefillGroups`), and whether auto-refill is on, with a switch for it where the report shows
 * auto-refill.
 *
 * #10975 — the card leads with the printer's state and job. The camera is a Show camera button in
 * the header, a remembered choice (`cameraShown`), off at first; the printer's recordings are on
 * the recordings page, linked from the camera. The units sit two to a row on a wide card, or
 * beside the camera while it is shown. The page's Advanced switch (#313) adds the camera's feed
 * states, each slot's preset name and the printer's sensors fold.
 */
export function PrinterCard({
  card,
  onSlot,
  onSettled,
  onView,
  advanced = false,
}: {
  card: NowCard
  /** #313 — the page's Advanced switch: the feed states, preset names and the sensors fold. */
  advanced?: boolean
  onSlot: (target: SlotTarget) => void
  /** Called once, when the first read of the slots leaves `loading`. */
  onSettled?: (printerId: string) => void
  /** Called with each view of the slots the card shows, so an open slot dialog follows it. */
  onView?: (printerId: string, view: AmsView) => void
}) {
  const { printer } = card
  const { read, refresh, wrote } = usePrinterAms(printer.id)
  const settled = useRef(false)
  useEffect(() => {
    if (read.state === 'loading' || settled.current) return
    settled.current = true
    onSettled?.(printer.id)
  }, [read.state, onSettled, printer.id])
  const id = printerCardId(printer.id)
  // Not `${id}-name`: a registry id may hold a space, which aria-labelledby reads as two ids.
  const headingId = useId()
  const activity = ACTIVITY[printer.activity]
  const view = read.state === 'ready' || read.state === 'failed' ? read.view : undefined
  useEffect(() => {
    if (view) onView?.(printer.id, view)
  }, [view, onView, printer.id])
  const twoNozzles = (view?.nozzles.length ?? 0) > 1
  const [cameraChosen, setCameraChosen] = useState(readCameraShown)
  const camera = canShowCamera(card)
  const cameraShown = camera && cameraChosen
  const cameraId = useId()
  const toggleCamera = () => {
    storeCameraShown(!cameraChosen)
    setCameraChosen(!cameraChosen)
  }
  return (
    <section
      id={id}
      aria-labelledby={headingId}
      aria-busy={read.state === 'loading' || undefined}
      className={cn(
        'scroll-mt-4 rounded-xl bg-card p-4 text-card-foreground ring-1 ring-foreground/10',
        card.stale && 'border border-dashed ring-0',
      )}
    >
      <header className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-1.5">
            <h2 id={headingId} className="truncate text-[15px] font-semibold tracking-tight">
              {printer.name}
            </h2>
            {PATH_LABEL[printer.path] && (
              <span className="shrink-0 rounded border px-1 text-[10.5px] text-muted-foreground">
                {PATH_LABEL[printer.path]}
              </span>
            )}
          </div>
          {view && (view.printer_model || view.nozzles.length > 0) && (
            <p className="mt-0.5 flex flex-wrap gap-x-3 text-[12.5px] text-muted-foreground">
              {view.printer_model && <span className="font-medium text-foreground">{view.printer_model}</span>}
              {view.nozzles.map((nozzle) => (
                <span key={nozzle.extruder}>{nozzleText(nozzle, twoNozzles)}</span>
              ))}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {camera && (
            <Button variant="outline" size="sm" aria-expanded={cameraChosen} aria-controls={cameraId} onClick={toggleCamera}>
              {cameraChosen ? <VideoOffIcon aria-hidden="true" /> : <VideoIcon aria-hidden="true" />}
              {cameraChosen ? 'Hide camera' : 'Show camera'}
            </Button>
          )}
          <Badge variant="outline" className={cn('font-normal', activity.tone)}>
            {activity.label}
          </Badge>
        </div>
      </header>
      {card.stale && <p className="mt-1 text-[11.5px] text-muted-foreground">{lastSeen(card)}</p>}
      {/* With the camera shown, a wide card puts the slots beside it, not under it. */}
      <div className={cn(cameraShown && 'xl:grid xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] xl:items-start xl:gap-x-6')}>
        <div className="min-w-0">
          <PrinterLiveState card={card} />
          {camera && (
            <div id={cameraId} hidden={!cameraChosen} className="mt-3">
              {cameraChosen && <PrinterCamera printer={printer} advanced={advanced} />}
            </div>
          )}
        </div>
        <div className="min-w-0">

      {read.state === 'loading' && (
        <div className="mt-4 grid grid-cols-2 gap-2 min-[420px]:grid-cols-4">
          {[0, 1, 2, 3].map((n) => (
            <Skeleton key={n} className="h-16 rounded-lg" />
          ))}
          <span className="sr-only">Reading the slots</span>
        </div>
      )}
      {read.state === 'no-lan' && (
        <p className="mt-3 text-[12.5px] text-muted-foreground">
          ScadBuddy has no LAN link to this printer, so it cannot read its slots.{' '}
          <Link to={filamentLinks.printers} className="font-medium text-primary underline-offset-4 hover:underline">
            Link it in Settings › Printers
          </Link>
        </p>
      )}
      {read.state === 'failed' && (
        <p role="alert" className="mt-3 text-[12.5px] text-warn">
          {read.detail}
        </p>
      )}
      {view && (
        <div
          className={cn(
            'mt-4 grid gap-x-6 gap-y-3 border-t pt-3',
            cameraShown ? 'xl:mt-3 xl:border-t-0 xl:pt-0' : 'xl:grid-cols-2',
          )}
        >
          {view.units.map((unit) => {
            const name = unit.label ?? unit.unit
            const unitId = `${id}-unit-${unit.ams_id}`
            return (
              <div
                key={unit.ams_id}
                role="group"
                aria-labelledby={unitId}
                className={cn(isDrying(unit) && '-mx-1 rounded-lg px-1 pb-1 ring-1 ring-primary/40')}
              >
                <UnitHeading
                  printerId={printer.id}
                  unit={unit}
                  headingId={unitId}
                  onSaved={refresh}
                  aside={
                    <>
                      <DryingBadge unit={unit} />
                      <UnitClimate unit={unit} />
                    </>
                  }
                >
                  {name}
                  {unit.label && unit.label !== unit.unit && (
                    <>
                      {' '}
                      <span className="font-normal">({unit.unit})</span>
                    </>
                  )}
                </UnitHeading>
                <DryingNote unit={unit} />
                <ul className="grid grid-cols-2 gap-1 min-[420px]:grid-cols-4">
                  {unit.slots.map((slot) => (
                    <li key={slot.tray_id} className="min-w-0">
                      <SlotSwatch
                        slot={slot}
                        nozzleLabel={twoNozzles && slot.extruder != null ? (SIDE[slot.extruder] ?? null) : null}
                        advanced={advanced}
                        onOpen={() =>
                          onSlot({ printerId: printer.id, printerName: printer.name, view, unit, slot, ams: { refresh, wrote } })
                        }
                      />
                    </li>
                  ))}
                </ul>
              </div>
            )
          })}
        </div>
      )}
      {view && <RefillGroups printerId={printer.id} view={view} />}
      {view && advanced && <PrinterSensors view={view} />}
        </div>
      </div>
    </section>
  )
}

/** Why a saved label named no place, as the label route answers it; empty when it did. */
function placeText(problem: string | null | undefined): string {
  if (problem === 'no_ams_kind') return ' Its place was not named: no location kind is marked AMS.'
  if (problem === 'no_printer') return ' Its place was not named: the printer was deleted meanwhile.'
  return ''
}

/**
 * An AMS unit's heading and its rename. The field opens in place; Save sends the label, and an
 * empty field clears it (`api.setAmsLabel`, `api.clearAmsLabel`). The external holder has no
 * label to set.
 */
function UnitHeading({
  printerId,
  unit,
  headingId,
  onSaved,
  aside,
  children,
}: {
  printerId: string
  unit: AmsUnitView
  headingId: string
  onSaved: () => void
  /** Shown after the heading and its rename button: the unit's readings. */
  aside?: ReactNode
  children: ReactNode
}) {
  const fieldId = useId()
  const [renaming, setRenaming] = useState(false)
  const [label, setLabel] = useState('')
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<{ text: string; warn: boolean } | null>(null)
  const renamable = unit.ams_id !== 255
  const renameButton = useRef<HTMLButtonElement | null>(null)
  /** The field closed: the rename button takes the focus back once it is drawn again. */
  const [refocus, setRefocus] = useState(false)
  useEffect(() => {
    if (!refocus) return
    renameButton.current?.focus()
    setRefocus(false)
  }, [refocus])

  function close() {
    setRenaming(false)
    setRefocus(true)
  }

  async function save(event: FormEvent) {
    event.preventDefault()
    const next = label.trim()
    const clear = next === ''
    // An empty field on a unit with no label changes nothing.
    if (clear && !unit.label) {
      close()
      return
    }
    setSaving(true)
    setMessage(null)
    try {
      const saved = clear ? await api.clearAmsLabel(printerId, unit.ams_id) : await api.setAmsLabel(printerId, unit.ams_id, next)
      const place = placeText(saved.place_problem)
      setMessage({ text: clear ? `Cleared the label of ${unit.unit}.${place}` : `Labelled ${unit.unit} “${next}”.${place}`, warn: place !== '' })
      close()
      onSaved()
    } catch (cause) {
      setMessage({ text: cause instanceof ApiError ? cause.detail : 'Could not save the label.', warn: true })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="mb-1 px-1.5">
      <div className="flex min-h-6 flex-wrap items-center gap-1">
        <h3 id={headingId} className="text-xs font-medium text-muted-foreground">
          {children}
        </h3>
        {renamable && !renaming && (
          <Button
            ref={renameButton}
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={`Rename ${unit.unit}`}
            className="text-muted-foreground"
            onClick={() => {
              setLabel(unit.label ?? '')
              setMessage(null)
              setRenaming(true)
            }}
          >
            <PencilIcon />
          </Button>
        )}
        {aside}
      </div>
      {renaming && (
        <form onSubmit={(event) => void save(event)} aria-label={`Rename ${unit.unit}`} className="mt-1 flex flex-wrap items-center gap-1.5">
          <label htmlFor={fieldId} className="sr-only">
            Label for {unit.unit}
          </label>
          <Input
            id={fieldId}
            // The field opens on a press of the rename button, so it takes the focus.
            autoFocus
            value={label}
            maxLength={100}
            placeholder={unit.unit}
            onChange={(event) => setLabel(event.target.value)}
            onKeyDown={(event) => event.key === 'Escape' && close()}
            className="h-7 w-48 text-xs"
          />
          <Button type="submit" size="xs" disabled={saving}>
            Save
          </Button>
          <Button type="button" size="xs" variant="ghost" disabled={saving} onClick={close}>
            Cancel
          </Button>
          <p className="basis-full text-[11.5px] text-muted-foreground">
            The label also names this unit’s place in ScadBuddy. An empty label clears it.
          </p>
        </form>
      )}
      <Said message={message} />
    </div>
  )
}
