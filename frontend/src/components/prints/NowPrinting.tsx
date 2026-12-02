import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import type { PrinterNow } from '../../api/types'
import { CameraIcon, LayersIcon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { HmsErrors } from '../printers/HmsErrors'
import { canShowCamera, PrinterCamera } from '../printers/PrinterCamera'
import { printerCardPath } from '../printers/printerCardPath'
import type { PrintersNowState } from '../printers/usePrintersNow'
import { JobLink, JobProgress } from './JobParts'
import { JobPicture } from './JobPicture'
import { ACTIVITY, lastSeen, PATH_LABEL, type NowCard } from './nowCards'
import { LanRunControls } from '../print/LanRunControls'
import { PlateWarning } from './PlateWarning'
import { QueuedFromScadBuddy } from './QueuedFromScadBuddy'

/**
 * #3745 — the per-printer status strip: what each printer is, not what it prints. Each
 * card says its activity, which link answered for it (the printer's own LAN report or
 * Bambuddy), a stale read, a failed status read, HMS errors, "clear the plate", a
 * native run's controls and the camera. The jobs are rows of the Prints list
 * (`PrintHistory`); the camera dialog still shows the job beside the image.
 */
export function PrinterStrip({ now }: { now: PrintersNowState }) {
  const { cards, error } = now
  /** #981 — the printer whose camera is open, by id, so its status stays current. */
  // The registry printer whose camera is open (#3823): a Bambuddy-linked one, or one with
  // the live view (#7330).
  const [watching, setWatching] = useState<string | null>(null)

  // #2752 review: a printer that drops out closes its camera for good; it does not
  // reopen on its own when the printer comes back. One whose card went stale has
  // dropped out as far as the camera is concerned.
  useEffect(() => {
    if (
      watching !== null &&
      cards !== null &&
      !cards.some((card) => card.printer.id === watching && card.stale === null)
    ) {
      setWatching(null)
    }
  }, [cards, watching])

  if (cards !== null && cards.length === 0 && error === null) return null
  // #3632 — a placeholder while the first read is out, so the strip is visibly coming
  // rather than absent: that read waits on Bambuddy for every printer.
  const loading = cards === null && error === null
  return (
    <section
      aria-labelledby="printers-now-heading"
      aria-busy={loading || undefined}
      className="mb-6"
      data-testid="now-printing"
    >
      <h2 id="printers-now-heading" className="mb-2 text-sm font-medium">
        Printers
      </h2>
      {loading && (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(18rem,100%),1fr))] gap-2" data-testid="now-printing-loading">
          <Skeleton className="h-[52px] rounded-xl" />
          <span className="sr-only">Reading the printers</span>
        </div>
      )}
      {error && (
        <p className="mb-2 text-xs text-muted-foreground" data-testid="now-printing-error">
          {error}
        </p>
      )}
      {cards && cards.length > 0 && (
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(18rem,100%),1fr))] gap-2" aria-label="Printers">
          {cards.map((card) => (
            <PrinterCard key={card.printer.id} card={card} onCamera={() => setWatching(card.printer.id)} />
          ))}
        </ul>
      )}
      <CameraDialog
        printer={cards?.find((card) => card.printer.id === watching)?.printer ?? null}
        onClose={() => setWatching(null)}
      />
    </section>
  )
}

const PATH_TITLE: Record<PrinterNow['path'], string> = {
  native: "From the printer's own report over the LAN",
  bambuddy: 'From Bambuddy',
  none: '',
}

function PrinterCard({ card, onCamera }: { card: NowCard; onCamera: () => void }) {
  const { printer, stale } = card
  const activity = ACTIVITY[printer.activity]
  return (
    <li className="min-w-0" data-testid={`printer-now-${printer.printer_id ?? printer.id}`}>
      <Card
        size="sm"
        className={cn('h-full gap-0 px-3 text-[12.5px]', stale && 'border border-dashed ring-0')}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate font-medium">{printer.name}</span>
            {PATH_LABEL[printer.path] && (
              <span
                className="shrink-0 rounded border px-1 text-[10.5px] text-muted-foreground"
                title={PATH_TITLE[printer.path]}
              >
                {PATH_LABEL[printer.path]}
              </span>
            )}
          </span>
          <Badge variant="outline" className={cn('font-normal', activity.tone)}>
            {activity.label}
          </Badge>
        </div>
        {stale && (
          <p className="mt-0.5 text-[11.5px] text-muted-foreground" data-testid={`printer-now-stale-${printer.printer_id ?? printer.id}`}>
            {lastSeen(card)}
          </p>
        )}
        <PrinterState printer={printer} />
        {/* #4942, #4939 — a native run's prints still to start on this printer. */}
        {printer.lan_run && !stale && <LanRunControls control={printer.lan_run} printerName={printer.name} className="mt-2" />}
        <div className="mt-2 flex flex-wrap gap-2">
          {canShowCamera(card) && (
            <Button variant="outline" size="sm" onClick={onCamera} aria-label={`Camera of ${printer.name}`}>
              <CameraIcon aria-hidden="true" />
              Camera
            </Button>
          )}
          {/* #8948 — the printer's slots are on its card on the Printers page. */}
          <Button variant="outline" size="sm" asChild>
            <Link to={printerCardPath(printer.id)} aria-label={`Slots of ${printer.name}`}>
              <LayersIcon aria-hidden="true" />
              Slots
            </Link>
          </Button>
        </div>
      </Card>
    </li>
  )
}

/**
 * #3745 — a printer's own state on its strip card: a failed status read, "clear the
 * plate" and its HMS errors. Its job is a row of the list, not repeated here.
 */
function PrinterState({ printer }: { printer: PrinterNow }) {
  return (
    <>
      {printer.error && <p className="mt-1 text-xs text-muted-foreground">{printer.error}</p>}
      <PlateWarning printer={printer} testId={`printer-now-plate-${printer.printer_id ?? printer.id}`} />
      <HmsErrors printer={printer} testId={`printer-now-hms-${printer.printer_id ?? printer.id}`} />
    </>
  )
}

/** What the camera dialog shows beside the image: the job, its progress, and the printer's state. */
function JobStatus({ printer }: { printer: PrinterNow }) {
  const working = printer.activity === 'printing' || printer.activity === 'paused'
  return (
    <>
      {printer.error && <p className="mt-1 text-xs text-muted-foreground">{printer.error}</p>}
      {working && (
        <>
          {/* #3742 — ScadBuddy's picture of its own job, else Bambuddy's cover. */}
          <div className="mt-1 flex items-center gap-2">
            <JobPicture src={printer.picture} />
            <div className="min-w-0 flex-1 [&>p]:mt-0">
              <JobLink printer={printer} />
            </div>
          </div>
          {printer.scadbuddy && <QueuedFromScadBuddy job={printer.scadbuddy} className="mt-1 self-start" />}
          <JobProgress printer={printer} />
        </>
      )}
      <PlateWarning printer={printer} />
      <HmsErrors printer={printer} />
    </>
  )
}

/**
 * #981 — the printer's live camera, with what it is printing beside it. #7330 — a printer
 * with `camera_live` plays the live view ({@link LivePlayer}), with its feed states and
 * Reconnect beside it. Any other's stream is Bambuddy's MJPEG through ScadBuddy, open only while this dialog is: closing it drops
 * the image, which ends the request and so Bambuddy's stream. A stream that is refused
 * or fails falls back to a snapshot with Refresh. One that stalls mid-stream is ended
 * cleanly by the backend, which browsers do not report as an error, so it keeps its
 * last frame; Close and reopen to try again. Read only.
 */
function CameraDialog({ printer, onClose }: { printer: PrinterNow | null; onClose: () => void }) {
  return (
    <Dialog open={printer !== null} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        showCloseButton={false}
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-5xl"
      >
        <DialogHeader>
          <DialogTitle>{printer ? `${printer.name} camera` : 'Camera'}</DialogTitle>
          <DialogDescription className="sr-only">The printer's live camera and what it is printing.</DialogDescription>
        </DialogHeader>
        {printer && (
          <PrinterCamera
            printer={printer}
            aside={
              <>
                <Badge variant="outline" className={cn('font-normal', ACTIVITY[printer.activity].tone)}>
                  {ACTIVITY[printer.activity].label}
                </Badge>
                <JobStatus printer={printer} />
              </>
            }
          />
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

