import { Link } from 'react-router'
import type { PrinterNow } from '../../api/types'
import { ACTIVITY, lastSeen, type NowCard } from '../prints/nowCards'
import { plateWarningShown } from '../prints/PlateWarning'
import { cn } from '@/lib/utils'
import { printerCardPath } from './printerCardPath'

/** Whether a printer wants a look: HMS errors, a pause, a plate to clear, a failed read or a stale card. */
export function needsAttention(card: NowCard): boolean {
  const { printer } = card
  return (
    (printer.hms?.length ?? 0) > 0 ||
    printer.activity === 'paused' ||
    plateWarningShown(printer) ||
    Boolean(printer.error) ||
    Boolean(card.stale)
  )
}

const DOT: Record<PrinterNow['activity'], string> = {
  printing: 'bg-primary',
  paused: 'bg-warn',
  idle: 'bg-muted-foreground',
  finished: 'bg-ok',
  failed: 'bg-warn',
  offline: 'bg-muted-foreground/40',
  unknown: 'bg-muted-foreground/40',
}

/**
 * The printers as links to their own address, the selected one marked current. `row` lays them
 * out side by side over the card (#10975), wrapping when they do not fit; else one under another.
 */
export function PrinterList({
  cards,
  selectedId,
  row = false,
}: {
  cards: NowCard[]
  selectedId: string | null
  row?: boolean
}) {
  return (
    <nav aria-label="Printers">
      <ul className={row ? 'flex flex-wrap gap-2' : 'space-y-1.5'}>
        {cards.map((card) => {
          const { printer } = card
          const activity = ACTIVITY[printer.activity]
          const selected = printer.id === selectedId
          const errors = printer.hms?.length ?? 0
          const working = printer.activity === 'printing' || printer.activity === 'paused'
          return (
            <li key={printer.id} className={row ? 'min-w-0' : undefined}>
              <Link
                to={printerCardPath(printer.id)}
                data-testid={`printer-row-${printer.id}`}
                aria-current={selected ? 'page' : undefined}
                className={cn(
                  'block rounded-lg px-3 py-2 ring-1 ring-foreground/10 hover:bg-muted',
                  row && 'min-w-44',
                  selected && 'bg-muted ring-primary/40',
                  card.stale && 'border border-dashed ring-0',
                )}
              >
                <span className="block truncate text-[13.5px] font-medium">{printer.name}</span>
                <span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[12px] text-muted-foreground">
                  <span className="flex items-center gap-1">
                    <span aria-hidden="true" className={cn('size-2 rounded-full', DOT[printer.activity])} />
                    {activity.label}
                  </span>
                  {working && printer.progress != null && <span>{Math.round(printer.progress)}%</span>}
                  {errors > 0 && <span className="text-warn">{errors === 1 ? '1 error' : `${errors} errors`}</span>}
                  {plateWarningShown(printer) && <span className="text-warn">Clear the plate</span>}
                </span>
                {card.stale && <span className="mt-0.5 block text-[11.5px] text-muted-foreground">{lastSeen(card)}</span>}
              </Link>
            </li>
          )
        })}
      </ul>
    </nav>
  )
}
