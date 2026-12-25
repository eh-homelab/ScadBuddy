import { useEffect, useState } from 'react'
import { RefreshCwIcon, VideoIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { api } from '../../api/client'
import type { PrinterNow } from '../../api/types'
import { EnginePlayer, EngineStage, type EngineView } from '../video/EnginePlayer'
import { VideoFrame } from '../video/VideoFrame'
import { followed, makeImage, makeStage, useFollowed, type Followed, type VideoEngine } from '../video/engine'

interface ImageEngine extends VideoEngine {
  /** Whether the stream shows, or a snapshot in its place. */
  live: Followed<boolean>
  /** The printer's name, for the image's `alt`. */
  name: (name: string) => void
  goLive: () => void
  snapshot: () => void
}

/**
 * Bambuddy's MJPEG through ScadBuddy in an `<img>`, until `destroy`. A stream that is refused or
 * fails falls back to a snapshot. One that stalls mid-stream is ended cleanly by the backend,
 * which browsers do not report as an error, so it keeps its last frame.
 */
function createImageEngine(printer: string, bambuddyId: number): ImageEngine {
  const image = makeImage('')
  const live = followed(true)
  let over = false
  const describe = () => {
    image.alt = `${live.get() ? 'Live camera' : 'Camera snapshot'} of ${printer}`
  }
  const goLive = () => {
    live.set(true)
    describe()
    image.src = api.printerCameraStreamUrl(bambuddyId)
  }
  const snapshot = () => {
    live.set(false)
    describe()
    // A fresh snapshot each time: an old `?at=` may be a cached old frame.
    image.src = api.printerCameraUrl(bambuddyId, Date.now())
  }
  const onError = () => {
    if (!over && live.get()) snapshot()
  }
  image.addEventListener('error', onError)
  goLive()
  return {
    stage: makeStage(image),
    video: null,
    live,
    name: (name) => {
      printer = name
      describe()
    },
    goLive,
    snapshot,
    moving: () => undefined,
    moved: () => undefined,
    /**
     * Ends the request (#3207): Chromium can keep a `multipart/x-mixed-replace` image's request
     * open for a while after the element is removed, which would keep Bambuddy's stream
     * subscribed after the camera left the page. Emptying `src` aborts it, and can fire `error`,
     * which is then not a fallback.
     */
    destroy: () => {
      over = true
      image.src = ''
    },
  }
}

/** The camera of a printer with no live view of ScadBuddy's: Bambuddy's stream, or its snapshot. */
export function BambuddyCamera({ printer, bambuddyId }: { printer: PrinterNow; bambuddyId: number }) {
  const [engine, setEngine] = useState<ImageEngine | null>(null)
  useEffect(() => engine?.name(printer.name), [engine, printer.name])
  return (
    <EnginePlayer
      id={`bambuddy:${bambuddyId}`}
      label={`Camera of ${printer.name}`}
      create={() => createImageEngine(printer.name, bambuddyId)}
      View={ImageView}
      onEngine={setEngine}
    />
  )
}

const ImageView: EngineView<ImageEngine> = ({ engine, ...frame }) => {
  const live = useFollowed(engine.live)
  return (
    <div className="w-full min-w-0">
      <VideoFrame {...frame}>
        <EngineStage engine={engine} />
      </VideoFrame>
      {!live && (
        <p className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground" role="status">
          The live stream stopped; this is a snapshot.
          <Button variant="outline" size="sm" onClick={engine.snapshot}>
            <RefreshCwIcon aria-hidden="true" />
            Refresh
          </Button>
          <Button variant="outline" size="sm" onClick={engine.goLive}>
            <VideoIcon aria-hidden="true" />
            Try live again
          </Button>
        </p>
      )}
    </div>
  )
}
