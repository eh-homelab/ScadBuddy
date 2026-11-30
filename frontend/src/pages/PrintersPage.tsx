import { useCallback, useEffect, useRef } from 'react'
import { Link, useLocation } from 'react-router'
import { PrinterCard } from '../components/printers/PrinterCard'
import { usePrintersNow } from '../components/prints/NowPrinting'
import { filamentLinks } from '../lib/filamentLinks'
import { Skeleton } from '@/components/ui/skeleton'

/**
 * #8948 — every printer (`usePrintersNow`, the read the `/prints` strip makes), each with its
 * nozzles and the filament in each slot (`PrinterCard`). An address with `#printer-<id>` (the
 * strip's "Slots" link) scrolls that printer's card into view once the card is drawn.
 */
export function PrintersPage() {
  const { cards, error } = usePrintersNow()
  const { hash } = useLocation()
  /** The hash already scrolled to, so a later read does not scroll the page again. */
  const scrolled = useRef<string | null>(null)
  useEffect(() => {
    if (!hash || scrolled.current === hash || cards === null) return
    const target = document.getElementById(decodeURIComponent(hash.slice(1)))
    if (!target) return
    scrolled.current = hash
    target.scrollIntoView?.({ block: 'start' })
  }, [hash, cards])
  const openSlot = useCallback(() => undefined, [])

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
                <PrinterCard card={card} onSlot={openSlot} />
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
