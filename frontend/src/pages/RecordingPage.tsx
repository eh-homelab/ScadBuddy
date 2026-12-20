import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronRightIcon, DownloadIcon, FilmIcon, Trash2Icon } from 'lucide-react'
import { Link, useNavigate, useParams } from 'react-router'
import { ApiError } from '../api/client'
import {
  deleteRecording,
  getRecording,
  produceVideo,
  recordingPlaylistUrl,
  videoDownload,
  type PrintRecording,
  type PrintRecordingLink,
} from '../api/printRecordings'
import { USER_ONLY } from '../agent/dom'
import { printerCardPath } from '../components/printers/printerCardPath'
import { HISTORY_PATH } from '../components/prints/prints'
import { RecordedPlayer } from '../components/prints/RecordedPlayer'
import { RecordingTimelapse } from '../components/recordings/RecordingTimelapse'
import { endText, recordingsPath, recordingTitle, runText } from '../components/recordings/recordingText'
import { Spinner } from '../components/ui/spinner'
import { downloadUrl } from '../lib/embed'
import { useSubscription } from '../lib/realtime'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'

function when(iso: string | null): string {
  return iso === null ? '' : new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'medium' })
}

function problemText(cause: unknown, fallback: string): string {
  return cause instanceof ApiError ? cause.detail || cause.problem.title || fallback : fallback
}

const LINK_TEXT: Record<PrintRecordingLink['kind'], string> = {
  print_run: 'ScadBuddy print run',
  order_attempt: 'Order attempt',
  archive: 'Bambuddy archive',
}

/**
 * #7329 — one print recording: the camera video of a job the printer ran, its facts, what it
 * was found to be, "Keep this video" (the produce: the video's bounds are frozen, so a later
 * change of the lead or tail setting leaves them), "Download video" (one MP4, #10490) and
 * Delete, and its timelapse (#7331, `RecordingTimelapse`). A deleted recording's footage is kept only as long as unused footage is. The page
 * scrolls in its own box, as the app's other pages do (`e2e/page-scroll.spec.ts`).
 */
export function RecordingPage() {
  return (
    <div className="h-full overflow-y-auto">
      <RecordingView />
    </div>
  )
}

function RecordingView() {
  const { recordingId = '' } = useParams()
  const navigate = useNavigate()
  const [recording, setRecording] = useState<PrintRecording | null>(null)
  const [readError, setReadError] = useState<string | null>(null)
  const [generation, setGeneration] = useState(0)
  const [busy, setBusy] = useState<'produce' | 'delete' | 'download' | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [confirming, setConfirming] = useState(false)

  useSubscription(`print-recording:${recordingId}`, () => setGeneration((count) => count + 1))

  useEffect(() => {
    let live = true
    getRecording(recordingId)
      .then((answer) => {
        if (!live) return
        setRecording(answer)
        setReadError(null)
      })
      .catch((cause: unknown) => {
        if (live) setReadError(problemText(cause, 'The recording could not be read.'))
      })
    return () => {
      live = false
    }
  }, [recordingId, generation])

  const produce = useCallback(() => {
    setBusy('produce')
    setActionError(null)
    produceVideo(recordingId)
      .then(setRecording)
      .catch((cause: unknown) => setActionError(problemText(cause, 'The video could not be kept.')))
      .finally(() => setBusy(null))
  }, [recordingId])

  // The window opens at the click, before the file exists: the recorders may take minutes to
  // copy a long print's video, and only a click may open one (`lib/embed.ts` `downloadUrl`).
  const downloading = useRef<AbortController | null>(null)
  useEffect(() => () => downloading.current?.abort(), [])
  const download = () => {
    setBusy('download')
    setActionError(null)
    const stop = new AbortController()
    downloading.current = stop
    downloadUrl(async () => (await videoDownload(recordingId, { signal: stop.signal })).url)
      .catch((cause: unknown) =>
        setActionError(problemText(cause, cause instanceof Error ? cause.message : 'The video could not be downloaded.')),
      )
      .finally(() => setBusy(null))
  }

  const remove = () => {
    if (!recording) return
    setBusy('delete')
    setActionError(null)
    deleteRecording(recordingId)
      .then(() => navigate(printerCardPath(recording.printer_id)))
      .catch((cause: unknown) => {
        setActionError(problemText(cause, 'The recording could not be deleted.'))
        setConfirming(false)
      })
      .finally(() => setBusy(null))
  }

  if (readError) {
    return (
      <div className="mx-auto max-w-4xl p-4">
        <h1 className="text-lg font-semibold">Print recording</h1>
        <p className="mt-2 text-sm text-muted-foreground">{readError}</p>
      </div>
    )
  }
  if (!recording) {
    return (
      <div className="mx-auto max-w-4xl space-y-3 p-4" role="status">
        <Skeleton className="h-6 w-64" />
        <Skeleton className="aspect-video w-full rounded-lg" />
        <span className="sr-only">Reading the recording</span>
      </div>
    )
  }

  const printing = recording.ended_at === null
  return (
    <div className="mx-auto max-w-4xl p-4" data-testid="recording-page">
      <nav aria-label="Breadcrumb" className="mb-1 flex items-center gap-1 text-xs text-muted-foreground">
        <Link to={printerCardPath(recording.printer_id)} className="hover:text-foreground hover:underline">
          {recording.printer_name}
        </Link>
        <ChevronRightIcon aria-hidden="true" className="size-3" />
        <Link to={recordingsPath(recording.printer_id)} className="hover:text-foreground hover:underline">
          Recordings
        </Link>
      </nav>
      <header className="mb-3 flex flex-wrap items-start gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h1 className="truncate text-lg font-semibold tracking-tight">{recordingTitle(recording)}</h1>
          <p className="sb-num text-xs text-muted-foreground">
            {when(recording.started_at)}
            {printing ? ', printing now' : ''}
          </p>
        </div>
        <div className="ml-auto flex flex-wrap gap-2">
          <Button
            variant="outline"
            onClick={produce}
            disabled={busy !== null || printing || recording.frozen_at !== null}
            title={printing ? 'The video can be kept once the print has ended.' : undefined}
            {...USER_ONLY}
          >
            {busy === 'produce' ? <Spinner /> : <FilmIcon aria-hidden="true" />}
            {recording.frozen_at ? 'Video kept' : 'Keep this video'}
          </Button>
          <Button
            variant="outline"
            onClick={download}
            disabled={busy !== null || printing}
            title={printing ? 'The video can be downloaded once the print has ended.' : undefined}
            {...USER_ONLY}
          >
            {busy === 'download' ? <Spinner /> : <DownloadIcon aria-hidden="true" />}
            {busy === 'download' ? 'Making the video file' : 'Download video'}
          </Button>
          <Button variant="outline" onClick={() => setConfirming(true)} disabled={busy !== null} {...USER_ONLY}>
            <Trash2Icon aria-hidden="true" />
            Delete
          </Button>
        </div>
      </header>
      {actionError && (
        <p role="alert" className="mb-3 text-sm text-warn">
          {actionError}
        </p>
      )}

      <RecordedPlayer
        key={`${recording.id}-${recording.frozen_at ?? ''}`}
        src={recordingPlaylistUrl(recording.id)}
        live={printing}
        label={`Camera video of ${recordingTitle(recording)}`}
      />

      <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-2 text-[13px] sm:grid-cols-3">
        <Fact label="Printer">{recording.printer_name}</Fact>
        <Fact label="Started">{when(recording.started_at)}</Fact>
        <Fact label="Ended">{printing ? 'Still printing' : when(recording.ended_at)}</Fact>
        <Fact label="Ran for">{runText(recording)}</Fact>
        <Fact label="Outcome">{endText(recording)}</Fact>
        <Fact label="Layer changes">{String(recording.layers)}</Fact>
        {recording.frozen_at && (
          <Fact label="Video">
            {when(recording.video_from)} to {when(recording.video_to)}
          </Fact>
        )}
        {recording.source === 'backfill' && (
          <Fact label="Found by">The print records from before recordings were kept</Fact>
        )}
      </dl>

      <div className="mt-5">
        <RecordingTimelapse recording={recording} />
      </div>

      {recording.links.length > 0 && (
        <section aria-labelledby="recording-links" className="mt-4">
          <h2 id="recording-links" className="mb-1 text-sm font-medium">
            This print is
          </h2>
          <ul className="space-y-1 text-[13px]">
            {recording.links.map((link) => (
              <li key={`${link.kind}:${link.ref}`}>
                {link.kind === 'archive' ? (
                  <Link to={`${HISTORY_PATH}/${encodeURIComponent(link.ref)}`} className="text-primary underline-offset-4 hover:underline">
                    {LINK_TEXT[link.kind]} #{link.ref}
                  </Link>
                ) : (
                  <span>
                    {LINK_TEXT[link.kind]} <span className="sb-num text-muted-foreground">{link.ref}</span>
                  </span>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      <AlertDialog open={confirming} onOpenChange={(open) => !open && setConfirming(false)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this print recording?</AlertDialogTitle>
            <AlertDialogDescription>
              The print leaves the list, and its camera footage is then kept only as long as footage of
              no print is. The printer&apos;s own records are not changed.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy === 'delete'}>Cancel</AlertDialogCancel>
            <Button variant="destructive" onClick={remove} disabled={busy === 'delete'} {...USER_ONLY}>
              {busy === 'delete' ? <Spinner /> : 'Delete recording'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="sb-num break-words">{children}</dd>
    </div>
  )
}
