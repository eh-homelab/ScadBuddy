import { ArrowDownIcon, ArrowUpIcon } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router'
import { ApiError } from '../../api/client'
import type { WaitingPrint } from '../../api/types'
import { editPath } from '../../lib/deeplink'
import type { PrintsView } from '../../lib/printsQuery'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { LanRunControls } from '../print/LanRunControls'
import { printerCardPath } from '../printers/printerCardPath'
import { JobPicture } from './JobPicture'
import type { MoveWaiting } from './useWaitingPrints'

/** What the row calls the print: its own name, else the file's id. */
export function waitingName(print: Pick<WaitingPrint, 'name' | 'library_file_id'>): string {
  if (print.name) return print.name
  return print.library_file_id !== null ? `Library file ${print.library_file_id}` : 'Print'
}

/** What the print waits for, in words. Its details are the row's {@link LanRunControls}. */
export function waitingLabel({ control }: Pick<WaitingPrint, 'control'>): string {
  const spools = control.awaiting_spools?.length ?? 0
  if (spools > 0) return spools === 1 ? 'Waiting for a spool' : `Waiting for ${spools} spools`
  if (control.awaiting_supports) return 'Waiting for your answer about supports'
  if (control.clear_said) return 'Starting'
  if (control.waiting_for_trays) return 'Waiting to read the trays'
  if (control.awaiting_clear) return 'Waiting for a clear plate'
  if (control.queued) return control.queue_place == null ? 'Queued' : `Queued · position ${control.queue_place}`
  return 'Waiting for the print before it'
}

/**
 * #11777 — a print ScadBuddy has still to start, as a row of History's Happening part: the
 * print, its printer, what it waits for, and the run's controls ({@link LanRunControls}), which
 * stop the prints not started yet. The name is a plain link: a stretched one would cover the
 * controls. #11779 — `order` offers to start it before or after its printer's next one.
 */
function WaitingPrintItem({ print, view, order }: { print: WaitingPrint; view: PrintsView; order?: OrderProps }) {
  const cards = view === 'cards'
  const name = waitingName(print)
  const to =
    print.output_id !== null
      ? editPath(print.output_id)
      : print.library_file_id !== null
        ? `/library?file=${print.library_file_id}`
        : null
  const link = 'underline-offset-2 hover:underline'
  return (
    <li data-testid={`waiting-print-${print.control.run_id}`} className="min-w-0">
      <Card className={`relative h-full gap-0 py-0 ${cards ? 'flex-col' : 'flex-row items-start gap-3 p-2.5'}`}>
        <div className={cards ? 'p-3 pb-0' : 'w-24 shrink-0 sm:w-28'}>
          <JobPicture src={print.picture} className="aspect-[4/3] size-auto w-full rounded-lg border-0" />
        </div>
        <div className={`min-w-0 flex-1 ${cards ? 'px-3 pt-2.5 pb-3' : ''}`}>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h2 className="min-w-0 truncate text-sm font-medium">
              {to === null ? (
                name
              ) : (
                <Link to={to} className={link}>
                  {name}
                </Link>
              )}
            </h2>
            <Badge variant="outline" className="h-auto max-w-full shrink font-normal whitespace-normal text-muted-foreground">
              {waitingLabel(print)}
            </Badge>
          </div>
          {print.printer !== null && (
            <p className="mt-1 text-xs">
              <Link to={printerCardPath(print.printer)} className={link}>
                On {print.printer_name ?? 'its printer'}
              </Link>
            </p>
          )}
          <LanRunControls control={print.control} printerName={print.printer_name} className="mt-1.5" />
          {order && <OrderButtons {...order} name={name} />}
        </div>
      </Card>
    </li>
  )
}

interface OrderProps {
  first: boolean
  last: boolean
  /** A move is on its way: another one's order would be built from the list before it. */
  moving: boolean
  move: (by: -1 | 1) => Promise<void>
}

/** #11779 — one place earlier or later among the prints that wait on the same printer. */
function OrderButtons({ first, last, moving, move, name }: OrderProps & { name: string }) {
  const [error, setError] = useState<string | null>(null)
  const send = (by: -1 | 1) => {
    setError(null)
    move(by).catch((cause: unknown) => setError(cause instanceof ApiError ? cause.detail : 'the request failed'))
  }
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
      <Button size="sm" variant="outline" disabled={moving || first} aria-label={`Start ${name} earlier`} onClick={() => send(-1)}>
        <ArrowUpIcon aria-hidden /> Earlier
      </Button>
      <Button size="sm" variant="outline" disabled={moving || last} aria-label={`Start ${name} later`} onClick={() => send(1)}>
        <ArrowDownIcon aria-hidden /> Later
      </Button>
      {error !== null && (
        <p role="alert" className="text-xs text-destructive">
          Could not change the order: {error}
        </p>
      )}
    </div>
  )
}

/**
 * ScadBuddy's waiting prints as rows, in the order the server gives: by printer, in the order a
 * person set, then the oldest first. With `move` (#11779) a print whose printer has others waiting can change place;
 * a list that leaves some out passes none, because a step past a hidden print shows nothing.
 * One change at a time: each sends its printer's whole order, so a second one sent before the
 * first is answered would undo it (#11924).
 */
export function WaitingPrintItems({ prints, view, move }: { prints: readonly WaitingPrint[]; view: PrintsView; move?: MoveWaiting }) {
  const [moving, setMoving] = useState(false)
  const send = (print: WaitingPrint, by: -1 | 1, how: MoveWaiting) => {
    setMoving(true)
    return how(print, by).finally(() => setMoving(false))
  }
  return prints.map((print) => {
    const mates = print.printer === null ? [] : prints.filter((one) => one.printer === print.printer)
    const at = mates.indexOf(print)
    return (
      <WaitingPrintItem
        key={print.control.run_id}
        print={print}
        view={view}
        order={
          move && mates.length > 1
            ? { first: at === 0, last: at === mates.length - 1, moving, move: (by) => send(print, by, move) }
            : undefined
        }
      />
    )
  })
}
