import { useEffect, useRef } from 'react'
import { LoaderCircleIcon, RotateCwIcon, VideoOffIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { EnginePlayer, EngineStage, type EngineView } from '../video/EnginePlayer'
import { VideoFrame } from '../video/VideoFrame'
import { useFollowed } from '../video/engine'
import { createLiveEngine, liveId, type LiveEngine, type LiveState } from './liveEngine'

const BADGE: Partial<Record<LiveState, string>> = { webrtc: 'WebRTC', hls: 'HLS', mjpeg: 'MJPEG' }

/**
 * #7330 — a printer's live camera ({@link createLiveEngine}) in the frame every ScadBuddy video
 * has, with full screen, zoom and the mini player (#11644). Unmounting, or another printer, ends
 * the stream, unless it floats in the mini player.
 */
export function LivePlayer({
  printerId,
  label = 'Live camera',
  onState,
  className,
}: {
  printerId: string
  label?: string
  /** Each state of a stream that this player started, not of one that came back to it from the mini player. */
  onState?: (state: LiveState) => void
  className?: string
}) {
  const reported = useRef(onState)
  useEffect(() => {
    reported.current = onState
  })
  return (
    <EnginePlayer
      id={liveId(printerId)}
      label={label}
      className={className}
      create={() => createLiveEngine(printerId, (state) => reported.current?.(state))}
      View={LiveView}
    />
  )
}

const LiveView: EngineView<LiveEngine> = ({ engine, ...frame }) => {
  const { state, showing } = useFollowed(engine.now)
  const badge = BADGE[state]
  return (
    <VideoFrame
      {...frame}
      data-testid="live-player"
      data-state={state}
      overlay={
        <>
          {badge && (
            <span className="pointer-events-none absolute top-2 left-2 rounded bg-background/80 px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground backdrop-blur-sm">
              {badge}
            </span>
          )}
          {state === 'failed' ? (
            <div
              className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-muted p-4 text-center"
              role="status"
            >
              <VideoOffIcon aria-hidden="true" className="size-6 text-muted-foreground" />
              <p className="text-sm font-medium">Camera unavailable</p>
              <p className="max-w-xs text-xs text-muted-foreground">
                No video came from the camera. The feed states beside it say where it stopped.
              </p>
              <Button variant="outline" size="sm" onClick={engine.retry}>
                <RotateCwIcon aria-hidden="true" />
                Try again
              </Button>
            </div>
          ) : (
            !showing && (
              <div
                className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 bg-muted text-xs text-muted-foreground"
                role="status"
              >
                <LoaderCircleIcon aria-hidden="true" className="size-4 motion-safe:animate-spin" />
                Connecting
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
