import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router'
import { api } from '../api/client'
import { HotendUsagePanel } from '../components/printers/HotendUsagePanel'
import { PrinterCard, type SlotTarget } from '../components/printers/PrinterCard'
import type { WrittenView } from '../components/printers/usePrinterAms'
import { printerCardId } from '../components/printers/printerCardPath'
import { SlotDialog } from '../components/printers/SlotDialog'
import { usePrintersNow } from '../components/prints/NowPrinting'
import { filamentLinks } from '../lib/filamentLinks'
import { useAsync } from '../lib/useAsync'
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

/**
 * #8948 — every printer (`usePrintersNow`, the read the `/prints` strip makes), each with its
 * nozzles and the filament in each slot (`PrinterCard`). An address with `#printer-<id>` (the
 * strip's "Slots" link) scrolls that printer's card into view once the card is drawn, and again
 * once its slots are read. `#hotend-usage` scrolls to the hotend usage once it draws, and again
 * as each card's slots are read, as the cards above it grow then. Once the person scrolls, clicks
 * or presses a key, the page scrolls no more until the next navigation, one to the same address
 * included. A swatch opens the slot's dialog (`SlotDialog`). Below the cards, each rack hotend's use (`HotendUsagePanel`), read from
 * Bambuddy's printers; with no Bambuddy, or no rack, the section does not show.
 */
export function PrintersPage() {
  const { cards, error } = usePrintersNow()
  const targets = useAsync(() => api.getBambuddyTargets().catch(() => null), [])
  const { hash, key } = useLocation()
  const target = hashTarget(hash)
  /** The target already scrolled to once its card was drawn, and once its slots were read. */
  const drawnFor = useRef<string | null>(null)
  const settledFor = useRef<string | null>(null)
  /** Whether the hotend usage has drawn, so a card that grows after it scrolls to it again. */
  const hotendDrawn = useRef(false)
  /** Whether the person has scrolled, clicked or pressed a key since the last navigation. */
  const moved = useRef(false)
  // Each navigation (`key`) starts over, so a second link to the same target scrolls again.
  useEffect(() => {
    moved.current = false
    drawnFor.current = null
    settledFor.current = null
  }, [target, key])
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
  const scrollTo = useCallback((id: string) => {
    if (moved.current) return
    document.getElementById(id)?.scrollIntoView?.({ block: 'start' })
  }, [])
  useEffect(() => {
    if (target === null || drawnFor.current === target) return
    if (target === HOTEND_USAGE ? !hotendDrawn.current : cards === null || !document.getElementById(target)) return
    drawnFor.current = target
    scrollTo(target)
  }, [target, key, cards, scrollTo])
  // The card grows when its slots come in, so the page scrolls to it again then.
  const settled = useCallback(
    (printerId: string) => {
      if (target === HOTEND_USAGE) {
        if (hotendDrawn.current) scrollTo(HOTEND_USAGE)
        return
      }
      if (target !== printerCardId(printerId) || settledFor.current === target) return
      settledFor.current = target
      scrollTo(target)
    },
    [target, scrollTo],
  )
  const hotendShown = useCallback(() => {
    hotendDrawn.current = true
    if (target !== HOTEND_USAGE) return
    drawnFor.current = HOTEND_USAGE
    scrollTo(HOTEND_USAGE)
  }, [target, scrollTo])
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
  const closeSlot = useCallback(() => setOpened(null), [])
  const wroteSlot = useCallback((written: WrittenView) => opened?.ams.wrote(written), [opened])

  const loading = cards === null && error === null
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-page px-4 py-6">
        <div className="mb-5">
          <h1 className="text-lg font-semibold tracking-tight">Printers</h1>
          <p className="mt-0.5 text-[13px] text-subtle">
            Each printer, its nozzles, and the filament in each slot, from the printer's own report over the LAN.
          </p>
        </div>
        {loading && (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(28rem,100%),1fr))] gap-4" aria-busy="true">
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
        {cards && cards.length > 0 && (
          <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(28rem,100%),1fr))] items-start gap-4" aria-label="Printers">
            {cards.map((card) => (
              <li key={card.printer.id} className="min-w-0">
                <PrinterCard card={card} onSlot={setOpened} onSettled={settled} onView={viewed} />
              </li>
            ))}
          </ul>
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
