import { InfoIcon, TriangleAlertIcon } from 'lucide-react'
import type { PrinterNow } from '../../api/types'
import { formatDuration } from '../../lib/format'
import type { PrintRoute } from '../../lib/printRoute'
import { printerNowView } from './printerNow'
import { PlateWarning } from '../prints/PlateWarning'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { cn } from '@/lib/utils'

/** The job's progress, layer and time left, as the Printers page's card says them. */
function Progress({ printer }: { printer: PrinterNow }) {
  const progress = printer.progress == null ? null : Math.max(0, Math.min(100, printer.progress))
  const layers = printer.layer != null && printer.total_layers ? `Layer ${printer.layer} of ${printer.total_layers}` : null
  const left = printer.remaining_minutes != null && printer.remaining_minutes > 0 ? `${formatDuration(printer.remaining_minutes * 60)} left` : null
  if (progress === null && layers === null && left === null) return null
  return (
    <div className="col-start-2 mt-1" data-testid="printer-now-progress">
      {progress !== null && (
        <div
          role="progressbar"
          aria-label={`${printer.name} progress`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress)}
          className="h-1.5 overflow-hidden rounded-full bg-foreground/10"
        >
          <div className="h-full rounded-full bg-primary transition-[width] motion-reduce:transition-none" style={{ width: `${progress}%` }} />
        </div>
      )}
      <p className="sb-num mt-1 flex flex-wrap gap-x-3 text-xs text-muted-foreground">
        {progress !== null && <span>{Math.round(progress)}%</span>}
        {layers && <span>{layers}</span>}
        {left && <span>{left}</span>}
      </p>
    </div>
  )
}

/**
 * #10314 — the chosen printer's live state in the print dialog, where the next print is
 * started: what it does now, how far its job is, and what Print does meanwhile
 * (`printerNowView`). A plate that waits to be cleared is the Printers page's own
 * warning (#3632), shown when nothing else covers it. No live role: the state is read
 * again while the dialog is open, and the footer names a hold.
 */
export function PrinterNowNotice({ route, printer }: { route: PrintRoute | null; printer: PrinterNow | undefined }) {
  if (!printer) return null
  const view = printerNowView(route, printer)
  if (view === null) return <PlateWarning printer={printer} className="" testId="print-plate-warning" />
  const Icon = view.tone === 'warn' ? TriangleAlertIcon : InfoIcon
  return (
    <Alert
      role={undefined}
      className={cn(view.tone === 'warn' ? 'border-warn/40 bg-warn/10' : 'border-primary/30 bg-muted')}
      data-testid="printer-now"
      data-activity={printer.activity}
      data-holds={view.holds ? 'true' : 'false'}
    >
      <Icon aria-hidden="true" className={view.tone === 'warn' ? 'text-warn' : undefined} />
      <AlertTitle className={cn('text-[12.5px] leading-snug', view.tone === 'warn' && 'text-warn')} data-testid="printer-now-title">
        {view.title}
      </AlertTitle>
      {view.working && <Progress printer={printer} />}
      <AlertDescription className="col-start-2 text-xs text-foreground/80" data-testid="printer-now-says">
        {view.says}
      </AlertDescription>
    </Alert>
  )
}
