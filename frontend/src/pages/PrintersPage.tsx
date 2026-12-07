import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, Navigate, useLocation, useParams } from 'react-router'
import { api } from '../api/client'
import { HotendUsagePanel } from '../components/printers/HotendUsagePanel'
import { PrinterCard, type SlotTarget } from '../components/printers/PrinterCard'
import { PrinterList, needsAttention } from '../components/printers/PrinterList'
import type { WrittenView } from '../components/printers/usePrinterAms'
import { printerCardId, printerCardPath } from '../components/printers/printerCardPath'
import { SlotDialog } from '../components/printers/SlotDialog'
import { usePrintersNow } from '../components/printers/usePrintersNow'
import { filamentLinks } from '../lib/filamentLinks'
import { useAsync } from '../lib/useAsync'
import { NARROW_QUERY, useMediaQuery } from '../lib/useMediaQuery'
import type { AmsView, BambuddyTargets } from '../api/types'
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

/** The hotend usage section's id, and the hash that scrolls to it. */
const HOTEND_USAGE = 'hotend-usage'

/** The registry id a `#printer-<id>` address names; `null` with no such hash or one that does not decode. */
function legacyTarget(hash: string): string | null {
  const element = hashTarget(hash)
  const prefix = printerCardId('')
  return element !== null && element.length > prefix.length && element.startsWith(prefix) ? element.slice(prefix.length) : null
}

/**
 * #8948 — the printers (`usePrintersNow`) as a list, and the selected printer's card beside
 * it: its camera, state, HMS errors, run controls, nozzles and the filament in each slot
 * (`PrinterCard`). The address `/printers/<id>` selects a printer; with none, a wide screen
 * goes to the first printer that needs attention, else the first (written to the address, so
 * later reads do not move it), and a narrow one shows the list alone. Only the selected card is drawn, so only its camera plays. A `#printer-<id>`
 * address goes to `/printers/<id>`. A swatch opens the slot's dialog (`SlotDialog`).
 *
 * Below, each rack hotend's use (`HotendUsagePanel`), read from Bambuddy's printers; with no
 * printer linked to Bambuddy (the page then asks Bambuddy nothing), or no rack, the section
 * does not show. `#hotend-usage` scrolls to it once it
 * draws, and again once the selected card's slots are read, as the card above it grows then.
 * Once the person scrolls, clicks or presses a key, the page scrolls no more until the next
 * navigation, one to the same address included.
 */
export function PrintersPage() {
  const { cards, error } = usePrintersNow()
  // Bambuddy's targets are read only for a shown printer it knows: a LAN-only page makes no Bambuddy call.
  // A failed printers read lists none, so it asks as well: Bambuddy may still answer.
  const bambuddyLinked = cards === null ? error !== null : cards.some((card) => card.printer.printer_id !== null)
  const targets = useAsync(
    () => (bambuddyLinked ? api.getBambuddyTargets().catch(() => null) : Promise.resolve(null)),
    [bambuddyLinked],
  )
  const { hash, key } = useLocation()
  const { printerId: addressed } = useParams()
  const narrow = useMediaQuery(NARROW_QUERY)
  const legacy = addressed === undefined ? legacyTarget(hash) : null
  const toHotend = hashTarget(hash) === HOTEND_USAGE
  /** Whether the hotend usage has drawn, so a card that grows after it scrolls to it again. */
  const hotendDrawn = useRef(false)
  /** Whether the person has scrolled, clicked or pressed a key since the last navigation. */
  const moved = useRef(false)
  // Each navigation (`key`) starts over, so a second link to the same address scrolls again.
  useEffect(() => {
    moved.current = false
  }, [key])
  useEffect(() => {
    const move = () => {
      moved.current = true
    }
    const events = ['wheel', 'touchmove', 'keydown', 'pointerdown'] as const
    for (const name of events) window.addEventListener(name, move, { capture: true, passive: true })
    return () => {
      for (const name of events) window.removeEventListener(name, move, { capture: true })
    }
  }, [])
  const scrollToHotend = useCallback(() => {
    if (!toHotend || moved.current) return
    document.getElementById(HOTEND_USAGE)?.scrollIntoView?.({ block: 'start' })
  }, [toHotend])
  useEffect(() => {
    if (hotendDrawn.current) scrollToHotend()
  }, [key, scrollToHotend])
  // The card grows when its slots come in, so the page scrolls to the hotend usage again then.
  const settled = useCallback(() => {
    if (hotendDrawn.current) scrollToHotend()
  }, [scrollToHotend])
  const hotendShown = useCallback(() => {
    hotendDrawn.current = true
    scrollToHotend()
  }, [scrollToHotend])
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
  const wroteSlot = useCallback((written: WrittenView) => opened?.ams.wrote(written), [opened])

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
  // The first choice goes into the address, so the shown printer stays put as the reads change.
  if (addressed === undefined && selected) return <Navigate replace to={{ pathname: printerCardPath(selected.printer.id), hash }} />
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
              Add one in Settings › Printers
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
              {selected && <PrinterCard key={selected.printer.id} card={selected} onSlot={setOpened} onSettled={settled} onView={viewed} />}
              {addressed !== undefined && !selected && (
                <p className="text-[13px] text-muted-foreground">No printer {addressed} is listed.</p>
              )}
            </div>
          </div>
        )}
        <HotendUsageSection targets={targets.data} onDrawn={hotendShown} />
      </div>
      <SlotDialog target={slot} onClose={closeSlot} onWrote={wroteSlot} />
    </div>
  )
}

/** The hotend usage under its own heading, hidden until the panel draws a rack or its failed note. */
function HotendUsageSection({
  targets,
  onDrawn,
}: {
  targets: BambuddyTargets | null | undefined
  onDrawn: () => void
}) {
  const [drawn, setDrawn] = useState(false)
  const panelDrawn = useCallback(() => setDrawn(true), [])
  // The page scrolls to the section only once it shows.
  useEffect(() => {
    if (drawn) onDrawn()
  }, [drawn, onDrawn])
  return (
    <section id={HOTEND_USAGE} aria-labelledby="hotend-usage-title" className="mt-8 scroll-mt-4" hidden={!drawn}>
      <h2 id="hotend-usage-title" className="mb-3 text-base font-semibold tracking-tight">
        Hotend usage
      </h2>
      <HotendUsagePanel targets={targets} onDrawn={panelDrawn} />
    </section>
  )
}
