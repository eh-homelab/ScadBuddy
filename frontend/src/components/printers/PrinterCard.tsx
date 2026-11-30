import { useEffect, useRef } from 'react'
import { Link } from 'react-router'
import type { AmsUnitView, AmsView, NozzleView, SlotView } from '../../api/types'
import { filamentLinks } from '../../lib/filamentLinks'
import { ACTIVITY, lastSeen, PATH_LABEL, type NowCard } from '../prints/nowCards'
import { printerCardId } from './printerCardPath'
import { SlotSwatch } from './SlotSwatch'
import { usePrinterAms, type PrinterAms } from './usePrinterAms'
import { Badge } from '@/components/ui/badge'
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

/** Extruder 0 is the right nozzle, extruder 1 the left (`bambuddy/extruders.py` `RIGHT`, `LEFT`). */
const SIDE: Record<number, string> = { 0: 'Right', 1: 'Left' }

function nozzleText(nozzle: NozzleView, twoNozzles: boolean): string {
  const name = twoNozzles ? (SIDE[nozzle.extruder] ?? `Nozzle ${nozzle.extruder + 1}`) : 'Nozzle'
  return nozzle.diameter ? `${name} ${nozzle.diameter} mm` : name
}

/**
 * #8948 — one printer on the Printers page: its name, activity, link and model, its nozzles, and
 * each AMS unit and external holder with a swatch per slot, from `usePrinterAms`. A printer with
 * no LAN link shows no slots, only the reason and a link to Settings → Printers. A failed read
 * shows its detail in an alert, beside the last good slots when there are any.
 */
export function PrinterCard({
  card,
  onSlot,
  onSettled,
  onView,
}: {
  card: NowCard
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
  const headingId = `${id}-name`
  const activity = ACTIVITY[printer.activity]
  const view = read.state === 'ready' || read.state === 'failed' ? read.view : undefined
  useEffect(() => {
    if (view) onView?.(printer.id, view)
  }, [view, onView, printer.id])
  const twoNozzles = (view?.nozzles.length ?? 0) > 1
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
        <Badge variant="outline" className={cn('shrink-0 font-normal', activity.tone)}>
          {activity.label}
        </Badge>
      </header>
      {card.stale && <p className="mt-1 text-[11.5px] text-muted-foreground">{lastSeen(card)}</p>}

      {read.state === 'loading' && (
        <div className="mt-4 grid grid-cols-2 gap-2 min-[420px]:grid-cols-4">
          {[0, 1, 2, 3].map((n) => (
            <Skeleton key={n} className="h-24 rounded-lg" />
          ))}
          <span className="sr-only">Reading the slots</span>
        </div>
      )}
      {read.state === 'no-lan' && (
        <p className="mt-3 text-[12.5px] text-muted-foreground">
          ScadBuddy has no LAN link to this printer, so it cannot read its slots.{' '}
          <Link to={filamentLinks.printers} className="font-medium text-primary underline-offset-4 hover:underline">
            Link it in Settings → Printers
          </Link>
        </p>
      )}
      {read.state === 'failed' && (
        <p role="alert" className="mt-3 text-[12.5px] text-warn">
          {read.detail}
        </p>
      )}
      {view && (
        <div className="mt-3 space-y-3">
          {view.units.map((unit) => {
            const name = unit.label ?? unit.unit
            const unitId = `${id}-unit-${unit.ams_id}`
            return (
              <div key={unit.ams_id} role="group" aria-labelledby={unitId}>
                <h3 id={unitId} className="mb-1 px-1.5 text-xs font-medium text-muted-foreground">
                  {name}
                  {unit.label && unit.label !== unit.unit && <span className="font-normal"> ({unit.unit})</span>}
                </h3>
                <ul className="grid grid-cols-2 gap-1 min-[420px]:grid-cols-4">
                  {unit.slots.map((slot) => (
                    <li key={slot.tray_id} className="min-w-0">
                      <SlotSwatch
                        slot={slot}
                        nozzleLabel={twoNozzles && slot.extruder != null ? (SIDE[slot.extruder] ?? null) : null}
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
    </section>
  )
}
