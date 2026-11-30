import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router'
import { PrinterCard, type SlotTarget } from '../components/printers/PrinterCard'
import { printerCardId } from '../components/printers/printerCardPath'
import { SlotDialog } from '../components/printers/SlotDialog'
import { usePrintersNow } from '../components/prints/NowPrinting'
import { filamentLinks } from '../lib/filamentLinks'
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

/**
 * #8948 — every printer (`usePrintersNow`, the read the `/prints` strip makes), each with its
 * nozzles and the filament in each slot (`PrinterCard`). An address with `#printer-<id>` (the
 * strip's "Slots" link) scrolls that printer's card into view once the card is drawn, and again
 * once its slots are read. A swatch opens the slot's dialog (`SlotDialog`).
 */
export function PrintersPage() {
  const { cards, error } = usePrintersNow()
  const { hash } = useLocation()
  const target = hashTarget(hash)
  /** The target already scrolled to once its card was drawn, and once its slots were read. */
  const drawnFor = useRef<string | null>(null)
  const settledFor = useRef<string | null>(null)
  useEffect(() => {
    if (target === null || drawnFor.current === target || cards === null) return
    const card = document.getElementById(target)
    if (!card) return
    drawnFor.current = target
    card.scrollIntoView?.({ block: 'start' })
  }, [target, cards])
  // The card grows when its slots come in, so the page scrolls to it again then.
  const settled = useCallback(
    (printerId: string) => {
      if (target !== printerCardId(printerId) || settledFor.current === target) return
      settledFor.current = target
      document.getElementById(target)?.scrollIntoView?.({ block: 'start' })
    },
    [target],
  )
  const [slot, setSlot] = useState<SlotTarget | null>(null)
  const closeSlot = useCallback(() => setSlot(null), [])
  const wroteSlot = useCallback((view: AmsView) => slot?.ams.wrote(view), [slot])

  const loading = cards === null && error === null
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-5xl px-4 py-6">
        <div className="mb-5">
          <h1 className="text-lg font-semibold tracking-tight">Printers</h1>
          <p className="mt-0.5 text-[13px] text-subtle">
            Each printer, its nozzles, and the filament in each slot, from the printer's own report over the LAN.
          </p>
        </div>
        {loading && (
          <div className="grid gap-4 lg:grid-cols-2" aria-busy="true">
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
        {cards && cards.length > 0 && (
          <ul className="grid items-start gap-4 lg:grid-cols-2" aria-label="Printers">
            {cards.map((card) => (
              <li key={card.printer.id} className="min-w-0">
                <PrinterCard card={card} onSlot={setSlot} onSettled={settled} />
              </li>
            ))}
          </ul>
        )}
      </div>
      <SlotDialog target={slot} onClose={closeSlot} onWrote={wroteSlot} />
    </div>
  )
}
