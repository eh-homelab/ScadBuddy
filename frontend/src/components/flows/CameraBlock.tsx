import { useEffect, useState } from 'react'
import { RefreshCwIcon, VideoIcon } from 'lucide-react'
import { api } from '../../api/client'
import { useAsync } from '../../lib/useAsync'
import { LivePlayer } from '../prints/LivePlayer'
import { Button } from '@/components/ui/button'

/** #9889 — what a `camera` block can show of one registry printer. */
async function readCamera(printer: string) {
  const [rows, camera] = await Promise.all([
    api.listPrinters(),
    // A printer the relay does not record has no live view; its still can still be there.
    api.printerCamera(printer).catch(() => null),
  ])
  const row = rows.find((one) => one.id === printer)
  return { name: row?.name ?? 'the printer', bambuddyId: row?.bambuddy_printer_id ?? null, live: camera?.live === true }
}

/**
 * #9889 — a printer's camera inside a task: its latest still with the time it was taken
 * and Refresh, or, once the person asks, the live feed ({@link LivePlayer}). Live ends at
 * Back to still, when the tab is hidden, and when the block leaves the screen.
 */
export function CameraBlock({ printer, start }: { printer: string; start: 'still' | 'live' }) {
  const found = useAsync(() => readCamera(printer), [printer])
  const [wantsLive, setWantsLive] = useState(start === 'live')
  const [at, setAt] = useState(() => Date.now())
  const [hidden, setHidden] = useState(() => document.hidden)
  const [stillFailed, setStillFailed] = useState(false)

  useEffect(() => {
    const onChange = () => setHidden(document.hidden)
    document.addEventListener('visibilitychange', onChange)
    return () => document.removeEventListener('visibilitychange', onChange)
  }, [])
  // A hidden tab drops the feed for good: coming back shows the still, not a surprise stream.
  useEffect(() => {
    if (hidden) setWantsLive(false)
  }, [hidden])

  if (found.loading) return <p className="text-[13px] text-muted-foreground">Reading the camera…</p>
  if (found.error) {
    return <p className="text-[13px] break-words">{`The camera could not be read: ${found.error.message}. Try again.`}</p>
  }
  const camera = found.data
  if (!camera) return null
  const still = camera.bambuddyId !== null
  if (!still && !camera.live) return <p className="text-[13px]">No camera for this printer.</p>

  const live = camera.live && (wantsLive || !still) && !hidden
  return (
    <figure className="flex flex-col gap-2">
      {live ? (
        <LivePlayer printerId={printer} className="w-full rounded-md border bg-muted" />
      ) : stillFailed ? (
        <p className="text-[13px]">{`The still of ${camera.name} did not load. Refresh to try again.`}</p>
      ) : (
        <img
          src={api.printerCameraUrl(camera.bambuddyId ?? 0, at)}
          alt={`Camera still of ${camera.name}`}
          className="max-h-64 w-full rounded-md border bg-muted object-contain"
          onError={() => setStillFailed(true)}
        />
      )}
      <figcaption className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {live ? (
          <>
            <span>{`Live from ${camera.name}`}</span>
            {still && (
              <Button variant="outline" size="sm" onClick={() => setWantsLive(false)}>
                Back to still
              </Button>
            )}
          </>
        ) : (
          <>
            <span>{`${camera.name}, ${new Date(at).toLocaleTimeString()}`}</span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setStillFailed(false)
                setAt(Date.now())
              }}
            >
              <RefreshCwIcon aria-hidden="true" />
              Refresh
            </Button>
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
