import { useMemo, useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router'
import { api } from '../api/client'
import type { WaitingPrint } from '../api/types'
import { ImportPrintDialog } from '../components/prints/ImportPrintDialog'
import { LiveJobItem } from '../components/prints/LiveJobItem'
import { liveJobs, queueTail, startedOn, type LiveJob } from '../components/prints/liveJobs'
import { usePrintersNow } from '../components/printers/usePrintersNow'
import { QueueNotes, usePrintQueue } from '../components/prints/PrintQueue'
import { PrintHistory, PrintsPart, PrintsParts } from '../components/prints/PrintHistory'
import { type MoveWaiting, useWaitingPrints } from '../components/prints/useWaitingPrints'
import { WaitingPrintItems } from '../components/prints/WaitingPrintItem'
import { LanPrintsNote } from '../components/prints/LanPrintsNote'
import { UnsortedImports } from '../components/prints/UnsortedImports'
import { recordingsPath } from '../components/recordings/recordingText'
import { isNativeFileId } from '../lib/associations'
import { modelPath } from '../lib/deeplink'
import { nativeBackends } from '../lib/printerRegistry'
import { isFiltered, parsePrintsQuery, readStoredPrintsView } from '../lib/printsQuery'
import { useAsync } from '../lib/useAsync'
import { Button } from '@/components/ui/button'

/**
 * #310 — every print of every template (History, `/history`, plan §2.7), and (#3745) every print
 * with no outcome yet, in one list: each print once, its row going from queued to
 * printing to finished in place (`liveJobs`, `historyParts`). The printers' own state
 * (camera, HMS errors, plate, run controls) is on `/printers`; a printing row links to
 * its printer there. The page makes the reads it made before: the printers
 * (`usePrintersNow`), Bambuddy's queue (`usePrintQueue`) and the history's pages.
 *
 * On the hot path's backends (#3818 tier A, `nativeBackends`) Bambuddy's queue is read
 * only once asked for (#4629): opening the page asks Bambuddy nothing, and the printers
 * and their jobs are the LAN reports' (`get_printers_now`). The print list asks for
 * ScadBuddy's own records only (#10142, `PrintHistory` `recordsOnly`): where core serves
 * it, it shows at once. Python's route reads Bambuddy's archives, so it answers that read
 * 404, and then the list too waits for the button, as the queue does. Until Settings
 * answer nothing is read, so a native page never asks first; a failed Settings read reads
 * all of it, as before.
 *
 * ScadBuddy's own prints that wait to start (#11777, `useWaitingPrints`) follow the working
 * jobs under Happening. That read asks Bambuddy nothing, so it never waits for the button.
 *
 * "Import print" (#4698) links a Bambuddy archive ScadBuddy did not print to a model
 * (`ImportPrintDialog`); it reads Bambuddy, so it shows with Bambuddy's queue.
 *
 * "Unsorted imports" (#4699) is the print watcher's inbox (`UnsortedImports`). It reads
 * ScadBuddy only, so it shows at once, on every backend; an import from it reads the
 * history again, as "Import print" does.
 */
export function PrintsPage() {
  const settings = useAsync(() => api.getSettings(), [])
  const settled = settings.data !== undefined || settings.error !== undefined
  const lazy = nativeBackends(settings.data)
  const [asked, setAsked] = useState(false)
  // #10142 — false once the records-only list read answers 404 (Python's route).
  const [listServed, setListServed] = useState(true)
  const [importing, setImporting] = useState(false)
  // #4698: an import adds a print to the history, which reads again for it.
  const [imports, setImports] = useState(0)
  const bambuddy = settled && (!lazy || asked)
  const recordsOnly = lazy && listServed
  const list = settled && (bambuddy || recordsOnly)
  const now = usePrintersNow()
  const waiting = useWaitingPrints()
  const working = useMemo(() => (now.cards === null ? null : liveJobs(now.cards, [])), [now.cards])
  const queue = usePrintQueue(
    bambuddy,
    useMemo(
      () => working?.flatMap((job) => (job.kind === 'working' ? [startedOn(job.card.printer.id, job.key)] : [])) ?? null,
      [working],
    ),
  )
  const jobs = useMemo(() => liveJobs(now.cards ?? [], queue.items ?? []), [now.cards, queue.items])
  // A filtered list shows no queued row (`historyParts`), so it says nothing of the queue.
  const [params] = useSearchParams()
  const query = parsePrintsQuery(params)
  const filtered = isFiltered(query)
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-page px-4 py-6">
        <div className="mb-5 flex items-start justify-between gap-3">
          <div>
            <h1 className="text-lg font-semibold tracking-tight">History</h1>
            <p className="mt-0.5 text-[13px] text-subtle">
              What prints now and what waits to print, then every print that has finished, newest first. The camera
              video of each print is in{' '}
              <Link to={recordingsPath()} className="font-medium text-primary underline-offset-4 hover:underline">
                Recordings
              </Link>
              .
            </p>
          </div>
          {bambuddy && (
            <Button variant="outline" size="sm" onClick={() => setImporting(true)} data-testid="import-print">
              Import print
            </Button>
          )}
          {list && !bambuddy && (
            <Button variant="outline" size="sm" onClick={() => setAsked(true)} data-testid="print-bambuddy-lists">
              Show Bambuddy's queue
            </Button>
          )}
        </div>
        <ImportPrintDialog open={importing} onOpenChange={setImporting} onImported={() => setImports((n) => n + 1)} />
        <UnsortedImports version={imports} onImported={() => setImports((n) => n + 1)} />
        <PrintersReadError error={now.error} />
        <WaitingReadError error={waiting.error} />
        {isNativeFileId(Number(query.file)) && <LanPrintsNote of={{ fileId: Number(query.file) }} />}
        {settled &&
          (list ? (
            <>
              {bambuddy && <QueueNotes queue={queue} tail={queueTail(queue.items ?? [])} filtered={filtered} />}
              <PrintHistory
                key={imports}
                live={jobs}
                waiting={waiting.prints}
                onMoveWaiting={waiting.move}
                recordsOnly={recordsOnly}
                onNotServed={() => setListServed(false)}
              />
            </>
          ) : (
            <>
              <WorkingOnly jobs={jobs} waiting={waiting.prints} move={waiting.move} />
              <Button variant="outline" onClick={() => setAsked(true)} data-testid="print-bambuddy-lists">
                Show Bambuddy's queue and print history
              </Button>
            </>
          ))}
      </div>
    </div>
  )
}

/**
 * #4629, #3745 — the list before Bambuddy's queue and history are asked for: the
 * printers' working jobs, from the read the page already made, and ScadBuddy's own waiting
 * prints (#11777), under Happening.
 */
function WorkingOnly({ jobs, waiting, move }: { jobs: LiveJob[]; waiting: WaitingPrint[]; move: MoveWaiting }) {
  const [params] = useSearchParams()
  const view = params.has('view') ? parsePrintsQuery(params).view : (readStoredPrintsView() ?? 'cards')
  if (jobs.length === 0 && waiting.length === 0) return null
  return (
    <div className="mb-4">
      <PrintsParts view={view}>
        <PrintsPart title="Happening" view={view}>
          {jobs.map((job) => (
            <LiveJobItem key={job.key} job={job} view={view} />
          ))}
          <WaitingPrintItems prints={waiting} view={view} move={move} />
        </PrintsPart>
      </PrintsParts>
    </div>
  )
}

/**
 * #310 — a template's Prints tab (`/m/:slug/prints`): the same list, for this template.
 * #9561 — its Happening part holds the printers' working jobs of this template
 * (`scadbuddy.slug`, or a print its history lists, #10013); it does not read Bambuddy's queue.
 */
export function TemplatePrintsPage() {
  const { slug = '' } = useParams()
  const model = useAsync(() => api.getModel(slug), [slug])
  const now = usePrintersNow()
  const waiting = useWaitingPrints()
  // A job ScadBuddy started for another template is never this template's, so it neither
  // shows here nor reloads the history when it ends. `PrintHistory` keeps the rest that are
  // this template's (`historyParts` `slug`).
  const live = useMemo(
    () =>
      liveJobs(now.cards ?? [], []).filter(
        (job) => job.kind !== 'working' || (job.card.printer.scadbuddy?.slug ?? slug) === slug,
      ),
    [now.cards, slug],
  )
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-page px-4 py-6">
        <div className="mb-5 flex items-baseline gap-2">
          <Link to="/" className="text-[12px] text-subtle hover:text-ink">
            Models
          </Link>
          <span className="text-faint">/</span>
          <Link to={modelPath(slug)} className="text-[12px] text-subtle hover:text-ink">
            {model.data?.name ?? slug}
          </Link>
          <span className="text-faint">/</span>
          <h1 className="text-[13px] font-medium">Prints</h1>
        </div>
        <PrintersReadError error={now.error} />
        <WaitingReadError error={waiting.error} />
        <LanPrintsNote of={{ slug }} />
        <PrintHistory key={slug} fixedSlug={slug} live={live} waiting={waiting.prints} />
      </div>
    </div>
  )
}

/** #11777 — the waiting prints could not be read, so Happening may lack one: say why. */
function WaitingReadError({ error }: { error: string | null }) {
  if (error === null) return null
  return (
    <p role="status" className="mb-3 text-[13px] text-subtle" data-testid="waiting-prints-error">
      Could not read the prints that wait to start, so some may be out of date or missing: {error}
    </p>
  )
}

/** #10005 — the printers read failed, so Happening may lack a working job: say why. */
function PrintersReadError({ error }: { error: string | null }) {
  if (error === null) return null
  return (
    <p role="status" className="mb-3 text-[13px] text-subtle" data-testid="now-printing-error">
      Could not read the printers, so jobs printing now may be out of date or missing: {error}
    </p>
  )
}
