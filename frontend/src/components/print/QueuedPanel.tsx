import { Link } from 'react-router'
import { HISTORY_PATH } from '../prints/prints'
import type { OutputPlate, PrintProgress, PrintRunResult } from '../../api/types'
import { plateLabel } from '../../lib/plate'
import { Badge } from '@/components/ui/badge'
import { WarningList } from '../FilamentPicker'
import { PrintProgressPanel } from '../PrintProgressPanel'
import { LanRunControls } from './LanRunControls'

type Props = {
  result: PrintRunResult
  printerName: string | null
  progress: PrintProgress | null
  polling: boolean
  /** #986 — the source's plates, so a plate is named by what it holds. */
  plates?: readonly OutputPlate[]
}

/** #9494 — where Bambuddy keeps a file its virtual printer took, by the virtual printer's mode. */
function handedNote(mode: string | null | undefined): string {
  if (mode === 'archive') return 'Bambuddy archived it. Nothing prints until it is printed from there.'
  if (mode === 'review') return 'It waits in Bambuddy for someone to review it.'
  return "It is in Bambuddy's print queue."
}

/**
 * #9638 — names the Bambuddy page `bambuddy_url` opens for a hand-over. It reads the page from the URL,
 * which the backend chose by mode (`print_run.py` `HANDED_OVER_PATHS`), so the label and the link agree.
 * `bambuddy_url` is a free-form setting (#9912): a URL with no scheme is read against this page's, and
 * one that still does not parse is named as the queue, so a bad setting costs the label, never the panel.
 */
function handedLink(url: string): string {
  let path: string
  try {
    path = new URL(url, window.location.href).pathname
  } catch {
    return "Open Bambuddy's queue"
  }
  return path.replace(/\/+$/, '').endsWith('/archives') ? "Open Bambuddy's archives" : "Open Bambuddy's queue"
}

/** What a started print shows in place of the steps: what was queued, and its progress (#89). */
export function QueuedPanel({ result, printerName, progress, polling, plates = [] }: Props) {
  // #3818 — the path the run reports it took: over the LAN there is no queue to name (§6.3).
  const native = result.path === 'native'
  const items = result.queue_item_ids ?? []
  /** #836 — the rack position each sliced group went out with; positions only, never a serial. */
  const picks = result.rack_picks ?? []
  const manyPlates = new Set(picks.map((pick) => pick.plate_id)).size > 1
  /** #4541 — the plate copies a LAN run starts later, one at a time. */
  const stopped = native ? (result.lan_stopped ?? null) : null
  // The result is the run as it succeeded; a LAN progress read says whether any still wait.
  const settledWaits = progress?.route === 'lan' && !progress.lan_run
  const waiting = native && stopped === null && !settledWaits ? (result.lan_waiting ?? []).length : 0
  /** Every print the run makes: each plate's copies, where `copies` is per plate. */
  const prints = (result.lan ?? []).length + waiting
  /** #6871 — the printer was busy, so nothing was sent: the run waits in ScadBuddy's queue. */
  const queued = native && stopped === null ? (result.lan_queued ?? null) : null
  /** Whether it waits for a print still running: the live read once the progress has one. */
  const forPrint = progress?.lan_run ? progress.lan_run.queued_for_print : Boolean(queued?.job)
  /** The printer reads idle (a restart, say): the plate may still hold the print before. */
  const idle = progress?.lan_run?.printer_idle ?? false
  /**
   * #8908 — the run's place in the queue, counted when the progress was read: an older run that
   * starts, stops or goes back into the queue moves it. Before the first progress read, the run's
   * own answer, which `GET /print/runs/{id}` counts the same way.
   */
  const place = progress?.lan_run ? (progress.lan_run.queue_place ?? null) : (queued?.place ?? null)
  const printer = printerName ?? 'the printer you chose'
  /** #9494 — the copies handed to a Bambuddy virtual printer: Bambuddy has them now. */
  const handed = result.handed_over ?? []
  const firstHanded = handed[0]
  return (
    <div className="space-y-2 text-[13px] text-foreground">
      <div data-testid="queued-items">
        {queued !== null ? (
          <>
          <p>
            Queued for {printer}:{' '}
            {forPrint
              ? 'it is busy with another print, so nothing was sent to it yet.'
              : idle
                ? 'it reads idle, but its plate may still hold the print before, so nothing was sent to it yet. Clear it if so.'
                : 'its plate must be cleared first, so nothing was sent to it yet.'}{' '}
            ScadBuddy sends it once the printer has finished and someone says the plate is clear.
            <span className="mt-1 block text-[12px] text-muted-foreground">
              {place !== null && (
                <span data-testid="lan-queued-place">
                  {place <= 1 ? (
                    <>No earlier ScadBuddy run waits for {printer}.</>
                  ) : (
                    <>
                      <span className="sb-num">{place - 1}</span> earlier{' '}
                      {place === 2 ? 'run waits' : 'runs wait'} for {printer}. The run whose plate is said
                      clear first starts first.
                    </>
                  )}{' '}
                </span>
              )}
              <Link to={HISTORY_PATH} className="underline underline-offset-2 hover:text-foreground">
                Open the queue
              </Link>
            </span>
          </p>
          {progress?.lan_run && <LanRunControls control={progress.lan_run} printerName={printerName} className="mt-1.5" />}
          </>
        ) : firstHanded ? (
          <p data-testid="handed-over">
            Sliced and sent to {firstHanded.name} — <span className="sb-num">{handed.length}</span>{' '}
            {handed.length === 1 ? 'copy' : 'copies'}.
            <span className="block text-[12px] text-muted-foreground">
              {handedNote(firstHanded.mode)}
              {result.bambuddy_url && (
                <>
                  {' '}
                  <a
                    href={result.bambuddy_url}
                    target="_blank"
                    rel="noreferrer"
                    className="underline underline-offset-2 hover:text-foreground"
                  >
                    {handedLink(result.bambuddy_url)}
                  </a>
                </>
              )}
            </span>
          </p>
        ) : native ? (
          <>
          <p>
            Sliced and sent to {printerName ?? 'the printer you chose'} over the LAN —{' '}
            <span className="sb-num">{result.copies}</span> {result.copies === 1 ? 'copy' : 'copies'}.
            {waiting > 0 && (
              <span data-testid="lan-waiting" className="block text-[12px] text-muted-foreground">
                The printer has no queue: ScadBuddy starts the other <span className="sb-num">{waiting}</span> of{' '}
                <span className="sb-num">{prints}</span> prints one at a time, each once the printer has finished
                the one before.
              </span>
            )}
            {stopped !== null && (
              <span data-testid="lan-stopped" className="block text-[12px] text-muted-foreground">
                {stopped.message}
              </span>
            )}
          </p>
          {/* #4942, #4939 — read from the progress, which follows the run as it is now. */}
          {progress?.lan_run && <LanRunControls control={progress.lan_run} printerName={printerName} className="mt-1.5" />}
          </>
        ) : (
        <p>
          Sliced and queued for {printerName ?? 'the printer you chose'} —{' '}
          <span className="sb-num">{result.copies}</span>{' '}
          {result.copies === 1 ? 'copy' : 'copies'} in{' '}
          <span className="sb-num">{items.length}</span> {items.length === 1 ? 'item' : 'items'}.
        </p>
        )}
        {items.length > 0 && (
          <ul className="mt-1.5 flex flex-wrap gap-1.5">
            {items.map((itemId) => (
              <li key={itemId}>
                <Badge variant="outline" className="font-normal text-muted-foreground">
                  Queue <span className="sb-num text-foreground">#{itemId}</span>
                </Badge>
              </li>
            ))}
          </ul>
        )}
        {result.slice_job_id !== null && result.slice_job_id !== undefined && (
          <p className="mt-1 text-[12px] text-faint">
            Slice job <span className="sb-num">#{result.slice_job_id}</span>.
          </p>
        )}
      </div>
      {picks.length > 0 && (
        <ul data-testid="rack-picks" className="space-y-0.5 text-[12px] text-muted-foreground">
          {picks.map((pick) => (
            <li key={`${pick.plate_id}:${pick.group_id}`} data-testid="rack-pick">
              {manyPlates
                ? `${plateLabel(plates, pick.plate_id)}: rack nozzle position ${pick.position}`
                : `Rack nozzle: position ${pick.position}`}
            </li>
          ))}
        </ul>
      )}
      <WarningList warnings={result.warnings ?? []} testId="run-warnings" />
      <PrintProgressPanel progress={progress} polling={polling} plates={plates} />
    </div>
  )
}
