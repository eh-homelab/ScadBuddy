import { useEffect, useState } from 'react'
import { RefreshCwIcon, VideoIcon } from 'lucide-react'
import { ApiError, api } from '../../api/client'
import { useAsync } from '../../lib/useAsync'
import { LivePlayer } from '../prints/LivePlayer'
import { Button } from '@/components/ui/button'

/** #9889 — what a `camera` block can show of one registry printer. */
async function readCamera(printer: string) {
  const [rows, camera] = await Promise.all([
    api.listPrinters(),
    // A printer the relay does not record has no live view; its still can still be there.
    // Any other failure is the viewer's to read.
    api.printerCamera(printer).catch((error: unknown) => {
      if (error instanceof ApiError && (error.status === 404 || error.status === 409)) return null
      throw error
    }),
  ])
  const row = rows.find((one) => one.id === printer)
  return {
    name: row?.name ?? 'the printer',
    bambuddyId: row?.bambuddy_printer_id ?? null,
    live: camera?.live === true,
    still: camera?.still ?? null,
  }
}

/**
 * #9889 — a printer's camera inside a task: its latest still with the time it was shown
 * and Refresh, or, once the person asks, the live feed ({@link LivePlayer}). Live ends at
 * Back to still (Stop live where there is no still), when the tab is hidden, and when the
 * block leaves the screen; it never restarts without a new ask.
 */
export function CameraBlock({ printer, start }: { printer: string; start: 'still' | 'live' }) {
  const found = useAsync(() => readCamera(printer), [printer])
  const [wantsLive, setWantsLive] = useState(start === 'live')
  const [at, setAt] = useState(() => Date.now())
  const [hidden, setHidden] = useState(() => document.hidden)
  const [stillFailed, setStillFailed] = useState(false)
  const [root, setRoot] = useState<HTMLElement | null>(null)
  const [visible, setVisible] = useState(true)

  useEffect(() => {
    if (!root || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => {
      const last = entries[entries.length - 1]
      if (last) setVisible(last.isIntersecting)
    })
    observer.observe(root)
    return () => observer.disconnect()
  }, [root])

  useEffect(() => {
    const onChange = () => setHidden(document.hidden)
    document.addEventListener('visibilitychange', onChange)
    return () => document.removeEventListener('visibilitychange', onChange)
  }, [])
  // A hidden tab or an off-screen block drops the feed for good: coming back shows the
  // still (or the Watch live button), not a surprise stream.
  useEffect(() => {
    if (hidden || !visible) setWantsLive(false)
  }, [hidden, visible])

  if (found.loading) return <p className="text-[13px] text-muted-foreground">Reading the camera…</p>
  if (found.error) {
    return <p className="text-[13px] break-words">{`The camera could not be read: ${found.error.message}. Try again.`}</p>
  }
  const camera = found.data
  if (!camera) return null
  const stillSrc =
    camera.still !== null
      ? api.cameraStillUrl(printer, camera.still.name)
      : camera.bambuddyId !== null
        ? api.printerCameraUrl(camera.bambuddyId, at)
        : null
  const still = stillSrc !== null
  if (!still && !camera.live) return <p className="text-[13px]">No camera for this printer.</p>
  const takenMs = camera.still ? Date.parse(camera.still.taken_at) : Number.NaN
  const shownAt = Number.isNaN(takenMs) ? at : takenMs

  const live = camera.live && wantsLive && !hidden && visible
  return (
    <figure ref={setRoot} className="flex flex-col gap-2">
      {live ? (
        <LivePlayer printerId={printer} className="w-full rounded-md border bg-muted" />
      ) : stillSrc === null ? (
        <p className="rounded-md border bg-muted p-4 text-[13px]">{`${camera.name} has no still. Watch live to see it.`}</p>
      ) : stillFailed ? (
        <p className="text-[13px]">{`The still of ${camera.name} did not load. Refresh to try again.`}</p>
      ) : (
        <img
          src={stillSrc}
          alt={`Camera still of ${camera.name}`}
          className="max-h-64 w-full rounded-md border bg-muted object-contain"
          onError={() => setStillFailed(true)}
        />
      )}
      <figcaption className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {live ? (
          <>
            <span>{`Live from ${camera.name}`}</span>
            <Button variant="outline" size="sm" onClick={() => setWantsLive(false)}>
              {still ? 'Back to still' : 'Stop live'}
            </Button>
          </>
        ) : (
          <>
            <span>
              {still
                ? `${camera.name}, ${camera.still ? 'taken at' : 'shown at'} ${new Date(shownAt).toLocaleTimeString()}`
                : camera.name}
            </span>
            {still && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setStillFailed(false)
                  setAt(Date.now())
                  found.refresh()
                }}
              >
                <RefreshCwIcon aria-hidden="true" />
                Refresh
              </Button>
            )}
            {camera.live && (
              <Button variant="outline" size="sm" onClick={() => setWantsLive(true)}>
                <VideoIcon aria-hidden="true" />
                Watch live
              </Button>
            )}
          </>
        )}
      </figcaption>
    </figure>
  )
}
