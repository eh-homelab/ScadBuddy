import { useCallback, useState } from 'react'
import { Link, Navigate, useLocation, useParams } from 'react-router'
import { PrinterCard, type SlotTarget } from '../components/printers/PrinterCard'
import { PrinterList, needsAttention } from '../components/printers/PrinterList'
import { printerCardId, printerCardPath } from '../components/printers/printerCardPath'
import { SlotDialog } from '../components/printers/SlotDialog'
import { usePrintersNow } from '../components/printers/usePrintersNow'
import { filamentLinks } from '../lib/filamentLinks'
import { NARROW_QUERY, useMediaQuery } from '../lib/useMediaQuery'
import type { AmsView } from '../api/types'
import { Skeleton } from '@/components/ui/skeleton'

/** The element id the address's hash names; `null` with no hash or one that does not decode. */
function hashTarget(hash: string): string | null {
  if (hash.length < 2) return null
  try {
    return decodeURIComponent(hash.slice(1))
  } catch {
    return null
  }
}

/** `opened` with the card's newest view of its unit and slot; as opened when that view lacks them. */
function liveTarget(opened: SlotTarget, view: AmsView | undefined): SlotTarget {
  const unit = view?.units.find((one) => one.ams_id === opened.unit.ams_id)
  const slot = unit?.slots.find((one) => one.tray_id === opened.slot.tray_id)
  return view && unit && slot ? { ...opened, view, unit, slot } : opened
}

/** The registry id an old `#printer-<id>` address names; `null` with no such hash or one that does not decode. */
function legacyTarget(hash: string): string | null {
  const element = hashTarget(hash)
  const prefix = printerCardId('')
  return element !== null && element.length > prefix.length && element.startsWith(prefix) ? element.slice(prefix.length) : null
}

/**
 * #8948 — the printers (`usePrintersNow`, the read the `/prints` strip makes) as a list, and
 * the selected printer's card beside it: its camera, state, HMS errors, run controls, nozzles
 * and the filament in each slot (`PrinterCard`). The address `/printers/<id>` selects a
 * printer; with none, a wide screen shows the first printer that needs attention, else the
 * first, and a narrow one shows the list alone. Only the selected card is drawn, so only its
 * camera plays. An old `#printer-<id>` address (the strip's "Slots" link) goes to
 * `/printers/<id>`. A swatch opens the slot's dialog (`SlotDialog`).
 */
export function PrintersPage() {
  const { cards, error } = usePrintersNow()
  const { hash } = useLocation()
  const { printerId: addressed } = useParams()
  const narrow = useMediaQuery(NARROW_QUERY)
  const legacy = addressed === undefined ? legacyTarget(hash) : null
  /** The slot a swatch opened, and each card's newest view, which the open dialog follows. */
  const [opened, setOpened] = useState<SlotTarget | null>(null)
  const [views, setViews] = useState<Record<string, AmsView>>({})
  const viewed = useCallback((printerId: string, view: AmsView) => setViews((was) => ({ ...was, [printerId]: view })), [])
  // A printer that leaves the list takes its view and its open dialog with it, while this
  // render runs, so neither comes back with the printer. No cards yet: nothing has left.
  const listed = cards === null ? null : new Set(cards.map((card) => card.printer.id))
  if (listed !== null) {
    if (opened !== null && !listed.has(opened.printerId)) setOpened(null)
    const gone = Object.keys(views).filter((id) => !listed.has(id))
    if (gone.length > 0) setViews((was) => Object.fromEntries(Object.entries(was).filter(([id]) => listed.has(id))))
  }
  const shown = opened !== null && (listed === null || listed.has(opened.printerId)) ? opened : null
  const slot = shown && liveTarget(shown, views[shown.printerId])
  const closeSlot = useCallback(() => setOpened(null), [setOpened])
  const wroteSlot = useCallback((view: AmsView) => opened?.ams.wrote(view), [opened])

  const selected =
    cards === null
      ? undefined
      : addressed !== undefined
        ? cards.find((card) => card.printer.id === addressed)
        : narrow
          ? undefined
          : (cards.find(needsAttention) ?? cards[0])
  const loading = cards === null && error === null
  const showList = cards !== null && cards.length > 0 && !(narrow && addressed !== undefined)
  if (legacy !== null) return <Navigate replace to={printerCardPath(legacy)} />
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-page px-4 py-6">
        <div className="mb-5">
          <h1 className="text-lg font-semibold tracking-tight">Printers</h1>
          <p className="mt-0.5 text-[13px] text-subtle">
            Each printer, its camera, its nozzles, and the filament in each slot, from the printer's own report over the LAN.
          </p>
        </div>
        {loading && (
          <div aria-busy="true">
            <Skeleton className="h-56 rounded-xl" />
            <span className="sr-only">Reading the printers</span>
          </div>
        )}
        {error && <p className="mb-3 text-xs text-muted-foreground">{error}</p>}
        {cards !== null && cards.length === 0 && (
          <p className="text-[13px] text-muted-foreground">
            ScadBuddy knows no printers yet.{' '}
            <Link to={filamentLinks.printers} className="font-medium text-primary underline-offset-4 hover:underline">
              Add one in Settings → Printers
            </Link>
          </p>
        )}
        {cards !== null && cards.length > 0 && (
          <div className="grid items-start gap-4 md:grid-cols-[18rem_minmax(0,1fr)]">
            {showList && <PrinterList cards={cards} selectedId={selected?.printer.id ?? null} />}
            <div className="min-w-0">
              {narrow && addressed !== undefined && (
                <Link
                  to="/printers"
                  className="mb-3 inline-block text-[13px] font-medium text-primary underline-offset-4 hover:underline"
                >
                  All printers
                </Link>
              )}
              {selected && <PrinterCard key={selected.printer.id} card={selected} onSlot={setOpened} onView={viewed} />}
              {addressed !== undefined && !selected && (
                <p className="text-[13px] text-muted-foreground">No printer {addressed} is listed.</p>
              )}
            </div>
          </div>
        )}
      </div>
      <SlotDialog target={slot} onClose={closeSlot} onWrote={wroteSlot} />
    </div>
  )
}
