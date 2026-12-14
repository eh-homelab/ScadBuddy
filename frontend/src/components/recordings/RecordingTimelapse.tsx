import { useCallback, useEffect, useState } from 'react'
import { DownloadIcon, RefreshCwIcon, TimerIcon } from 'lucide-react'
import { ApiError } from '../../api/client'
import { getRecording, makeTimelapse, timelapseFollow, type PrintRecording } from '../../api/printRecordings'
import { USER_ONLY } from '../../agent/dom'
import { downloadUrl } from '../../lib/embed'
import { useSubscription } from '../../lib/realtime'
import { entityApi, type EntityAttachment } from '../entities/api'
import { Spinner } from '../ui/spinner'
import { Button } from '@/components/ui/button'

function problemText(cause: unknown, fallback: string): string {
  return cause instanceof ApiError ? cause.detail || cause.problem.title || fallback : fallback
}

function megabytes(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(1)} MB`
}

/**
 * #7331 — a print recording's timelapse: one frame per layer change, at the toolhead's park
 * where the footage shows one. Once made it is the recording's attachment of role `timelapse`
 * (`print_recording:<id>`), which plays here and downloads as an MP4. "Make the timelapse" and
 * "Make the timelapse again" start core's run; while it runs this reads the recording again
 * every `timelapseFollow.intervalMs`, and `print.timelapse.produced` ends the wait at once.
 */
export function RecordingTimelapse({ recording }: { recording: PrintRecording }) {
  const [current, setCurrent] = useState(recording)
  const [file, setFile] = useState<EntityAttachment | null>(null)
  const [busy, setBusy] = useState<'make' | 'download' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [generation, setGeneration] = useState(0)

  useEffect(() => setCurrent(recording), [recording])
  useSubscription(`print-recording:${recording.id}`, () => setGeneration((count) => count + 1))

  const status = current.timelapse_status
  const working = status === 'pending' || status === 'running'

  // A realtime signal, and each interval while a run works, reads the recording again.
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!working) return
    const timer = setInterval(() => setTick((count) => count + 1), timelapseFollow.intervalMs)
    return () => clearInterval(timer)
  }, [working])
  useEffect(() => {
    if (generation === 0 && tick === 0) return
    let live = true
    getRecording(recording.id)
      .then((answer) => {
        if (live) setCurrent(answer)
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [recording.id, generation, tick])

  useEffect(() => {
    if (status !== 'done') {
      setFile(null)
      return
    }
    let live = true
    entityApi
      .attachments(`print_recording:${recording.id}`)
      .then((files) => {
        if (!live) return
        const made = files.filter((f) => f.role === 'timelapse').sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))
        setFile(made[0] ?? null)
      })
      .catch(() => {
        if (live) setError('The timelapse file could not be read.')
      })
    return () => {
      live = false
    }
  }, [recording.id, status, generation])

  const make = useCallback(
    (again: boolean) => {
      setBusy('make')
      setError(null)
      makeTimelapse(recording.id, again)
        .then(setCurrent)
        .catch((cause: unknown) => setError(problemText(cause, 'The timelapse could not be started.')))
        .finally(() => setBusy(null))
    },
    [recording.id],
  )

  const download = () => {
    if (!file) return
    setBusy('download')
    setError(null)
    downloadUrl(async () => entityApi.attachmentUrl(`print_recording:${recording.id}`, file.id, true))
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : 'The timelapse could not be downloaded.'))
      .finally(() => setBusy(null))
  }

  const printing = current.ended_at === null
  const heading = `timelapse-${recording.id}`
  return (
    <section aria-labelledby={heading} className="space-y-2" data-testid="recording-timelapse">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id={heading} className="mr-auto flex items-center gap-1.5 text-sm font-medium">
          <TimerIcon aria-hidden="true" className="size-4 text-muted-foreground" />
          Timelapse
        </h2>
        {status === 'done' && file && (
          <Button size="sm" variant="outline" onClick={download} disabled={busy !== null} {...USER_ONLY}>
            {busy === 'download' ? <Spinner /> : <DownloadIcon aria-hidden="true" />}
            Download timelapse
          </Button>
        )}
        {(status === 'done' || status === 'failed') && (
          <Button size="sm" variant="outline" onClick={() => make(true)} disabled={busy !== null} {...USER_ONLY}>
            {busy === 'make' ? <Spinner /> : <RefreshCwIcon aria-hidden="true" />}
            Make the timelapse again
          </Button>
        )}
        {status === 'none' && !printing && current.layers > 0 && (
          <Button size="sm" variant="outline" onClick={() => make(false)} disabled={busy !== null} {...USER_ONLY}>
            {busy === 'make' ? <Spinner /> : <TimerIcon aria-hidden="true" />}
            Make the timelapse
          </Button>
        )}
      </div>

      {status === 'done' && file && (
        <figure className="space-y-1">
          <video
            controls
            preload="metadata"
            src={entityApi.attachmentUrl(`print_recording:${recording.id}`, file.id)}
            aria-label={`Timelapse of ${current.subtask_name || 'the print'}`}
            className="aspect-video w-full rounded-lg bg-black"
          />
          <figcaption className="sb-num text-xs text-muted-foreground">
            {file.caption || file.filename}, {megabytes(file.size_bytes)}
          </figcaption>
        </figure>
      )}
      {working && (
        <p role="status" className="flex items-center gap-2 text-[13px] text-muted-foreground">
          <Spinner />
          Making the timelapse from {current.layers} layer changes. A long print can take some minutes.
        </p>
      )}
      {status === 'failed' && (
        <p className="text-[13px] text-warn">The timelapse could not be made. Make it again to try once more.</p>
      )}
      {status === 'none' && (
        <p className="text-[13px] text-muted-foreground">
          {printing
            ? 'The timelapse can be made once the print has ended.'
            : current.layers === 0
              ? 'The printer reported no layer changes for this print, so there is no timelapse to make.'
              : 'One frame for each layer change, taken where the toolhead parks.'}
        </p>
      )}
      {error && (
        <p role="alert" className="text-[13px] text-warn">
          {error}
        </p>
      )}
    </section>
  )
}
