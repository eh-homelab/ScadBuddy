import { LoaderCircleIcon, RotateCwIcon, VideoOffIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { EnginePlayer, EngineStage, type EngineView } from '../video/EnginePlayer'
import { VideoFrame } from '../video/VideoFrame'
import { useFollowed } from '../video/engine'
import { createRecordedEngine, type RecordedEngine } from './recordedEngine'

/** A print takes hours: its footage plays up to as fast as Chromium allows (16 times). */
const SPEEDS = [0.5, 1, 2, 4, 8, 16] as const

/** The wall-clock time of a frame, as the badge shows it. */
function clock(at: Date): string {
  return at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

/**
 * #7329 — recorded camera footage ({@link createRecordedEngine}) in the frame every ScadBuddy
 * video has, with ScadBuddy's controls, full screen, zoom and the mini player (#11644). The badge
 * shows the wall-clock time of the frame on screen. `live` is read when the player starts; a
 * change (the print ended) keeps the player and its position, and hls.js follows the playlist's
 * own ENDLIST.
 */
export function RecordedPlayer({
  src,
  live = false,
  label,
  className,
}: {
  src: string
  live?: boolean
  label: string
  className?: string
}) {
  return (
    <EnginePlayer
      id={`recorded:${src}`}
      label={label}
      className={className}
      create={() => createRecordedEngine(src, live)}
      View={RecordedView}
    />
  )
}

const RecordedView: EngineView<RecordedEngine> = ({ engine, ...frame }) => {
  const { state, problem, at } = useFollowed(engine.now)
  return (
    <VideoFrame
      {...frame}
      playback={{ video: engine.video, speeds: SPEEDS }}
      data-testid="recorded-player"
      data-state={state}
      overlay={
        <>
          {at && state !== 'failed' && (
            <span
              className="sb-num pointer-events-none absolute top-2 left-2 rounded bg-background/80 px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground backdrop-blur-sm"
              data-testid="recorded-clock"
            >
              {clock(at)}
            </span>
          )}
          {state === 'failed' ? (
            <div
              className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-muted p-4 text-center"
              role="status"
            >
              <VideoOffIcon aria-hidden="true" className="size-6 text-muted-foreground" />
              <p className="text-sm font-medium">The footage could not be played</p>
              <p className="max-w-xs text-xs text-muted-foreground">
                {problem ?? 'The playlist or its video did not load.'}
              </p>
              <Button variant="outline" size="sm" onClick={engine.retry}>
                <RotateCwIcon aria-hidden="true" />
                Try again
              </Button>
            </div>
          ) : (
            state === 'loading' && (
              <div
                className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 bg-muted text-xs text-muted-foreground"
                role="status"
              >
                <LoaderCircleIcon aria-hidden="true" className="size-4 motion-safe:animate-spin" />
                Loading the footage
              </div>
            )
          )}
        </>
      }
    >
      <EngineStage engine={engine} />
    </VideoFrame>
  )
}
