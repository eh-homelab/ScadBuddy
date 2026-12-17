import { useEffect, useRef, useState } from 'react'
import { CameraIcon, RefreshCwIcon, VideoIcon } from 'lucide-react'
import { ApiError, api } from '../../api/client'
import { type CameraStill, latestStill, stillFollow, stillUrl, takeStill } from '../../api/printRecordings'
import { useAsync } from '../../lib/useAsync'
import { LivePlayer } from '../prints/LivePlayer'
import { Button } from '@/components/ui/button'

/** #9889 — what a `camera` block can show of one registry printer. */
async function readCamera(printer: string) {
  const [rows, camera, still] = await Promise.all([
    api.listPrinters(),
    // A printer the relay does not record has no live view; its still can still be there.
    // Any other failure is the viewer's to read.
    api.printerCamera(printer).catch((error: unknown) => {
      if (error instanceof ApiError && (error.status === 404 || error.status === 409)) return null
      throw error
    }),
    // #9925: ScadBuddy's own still. A still that cannot be read is none: live still works.
    latestStill(printer).catch(() => null),
  ])
  const row = rows.find((one) => one.id === printer)
  return {
    name: row?.name ?? 'the printer',
    recorded: camera?.recorded === true,
    live: camera?.live === true,
    still,
  }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * #9889 — a printer's camera inside a task: its latest still with the time the camera took
 * it and Refresh, or, once the person asks, the live feed ({@link LivePlayer}). Live ends at
 * Back to still (Stop live where there is no still), when the tab is hidden, and when the
 * block leaves the screen; it never restarts without a new ask. #9925: the still is
 * ScadBuddy's own, made by its recorders from the printer's footage; Refresh asks them for a
 * new one.
 */
export function CameraBlock({ printer, start }: { printer: string; start: 'still' | 'live' }) {
  const found = useAsync(() => readCamera(printer), [printer])
  const [wantsLive, setWantsLive] = useState(start === 'live')
  const [hidden, setHidden] = useState(() => document.hidden)
  const [taken, setTaken] = useState<CameraStill | null>(null)
  const [taking, setTaking] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [stillFailed, setStillFailed] = useState(false)
  const [root, setRoot] = useState<HTMLElement | null>(null)
  const [visible, setVisible] = useState(true)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  // A still taken, a note and a failed load belong to the printer they were for.
  useEffect(() => {
    setTaken(null)
    setNote(null)
    setStillFailed(false)
  }, [printer])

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
  const still = taken ?? camera.still
  if (!still && !camera.live && !camera.recorded) return <p className="text-[13px]">No camera for this printer.</p>

  const refresh = async () => {
    setTaking(true)
    setNote(null)
    try {
      const answer = await takeStill(printer)
      if (!mounted.current) return
      if ('still' in answer) {
        setStillFailed(false)
        setTaken(answer.still)
        return
      }
      if (answer.status === 'no_footage') {
        setNote(`ScadBuddy is not recording ${camera.name} now, so it has no new still.`)
        return
      }
      // The recorders still make it: read until a newer still is there.
      for (let read = 0; read < stillFollow.reads && mounted.current; read++) {
        await pause(stillFollow.intervalMs)
        const newest = await latestStill(printer)
        if (!mounted.current) return
        if (newest && newest.name !== still?.name) {
          setStillFailed(false)
          setTaken(newest)
          return
        }
      }
      if (mounted.current) setNote('The new still is not ready yet. Refresh again in a moment.')
    } catch (error) {
      if (mounted.current) setNote(`A new still could not be taken: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      if (mounted.current) setTaking(false)
    }
  }

  const live = camera.live && wantsLive && !hidden && visible
  return (
    <figure ref={setRoot} className="flex flex-col gap-2">
      {live ? (
        <LivePlayer printerId={printer} className="w-full rounded-md border bg-muted" />
      ) : !still ? (
        <p className="rounded-md border bg-muted p-4 text-[13px]">
          {camera.live ? `${camera.name} has no still yet. Watch live to see it.` : `${camera.name} has no still yet.`}
        </p>
      ) : stillFailed ? (
        <p className="text-[13px]">{`The still of ${camera.name} did not load. Refresh to try again.`}</p>
      ) : (
        <img
          src={stillUrl(printer, still.name)}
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
              {still ? `${camera.name}, taken at ${new Date(still.taken_at).toLocaleTimeString()}` : camera.name}
            </span>
            {(still || camera.recorded) && (
              <Button variant="outline" size="sm" disabled={taking} onClick={() => void refresh()}>
                {still ? <RefreshCwIcon aria-hidden="true" /> : <CameraIcon aria-hidden="true" />}
                {taking ? 'Taking a still…' : still ? 'Refresh' : 'Take a still'}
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
      {note && !live && (
        <p role="status" className="text-xs">
          {note}
        </p>
      )}
    </figure>
  )
}
