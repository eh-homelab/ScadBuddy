import { LanRunControls } from '../print/LanRunControls'
import { JobLink, JobProgress } from '../prints/JobParts'
import { JobPicture } from '../prints/JobPicture'
import type { NowCard } from '../prints/nowCards'
import { PlateWarning } from '../prints/PlateWarning'
import { QueuedFromScadBuddy } from '../prints/QueuedFromScadBuddy'
import { HmsErrors } from './HmsErrors'
import { canShowCamera, PrinterCamera } from './PrinterCamera'
import { LastJob } from './LastJob'

/**
 * A printer's live state on its card: a failed status read, its camera, the job it is
 * working (else its last job), the plate warning, its HMS errors and a native run's controls.
 */
export function PrinterLiveState({ card }: { card: NowCard }) {
  const { printer, stale } = card
  const key = printer.printer_id ?? printer.id
  const working = printer.activity === 'printing' || printer.activity === 'paused'
  return (
    <>
      {printer.error && <p className="mt-1 text-xs text-muted-foreground">{printer.error}</p>}
      {canShowCamera(card) && (
        <div className="mt-3">
          <PrinterCamera printer={printer} />
        </div>
      )}
      {working && (
        <>
          {/* #3742 — ScadBuddy's picture of its own job, else Bambuddy's cover. */}
          <div className="mt-2 flex items-center gap-2">
            <JobPicture src={printer.picture} />
            <div className="min-w-0 flex-1 [&>p]:mt-0">
              <JobLink printer={printer} />
            </div>
          </div>
          {printer.scadbuddy && <QueuedFromScadBuddy job={printer.scadbuddy} className="mt-1 self-start" />}
          <JobProgress printer={printer} />
        </>
      )}
      {!working && !stale && <LastJob printerId={printer.id} activity={printer.activity} />}
      <PlateWarning printer={printer} testId={`printer-plate-${key}`} />
      <HmsErrors printer={printer} testId={`printer-hms-${key}`} />
      {/* #4942, #4939 — a native run's prints still to start on this printer. */}
      {printer.lan_run && !stale && <LanRunControls control={printer.lan_run} printerName={printer.name} className="mt-2" />}
    </>
  )
}
