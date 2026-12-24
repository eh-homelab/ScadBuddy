import { useCallback } from 'react'
import { VideoOffIcon } from 'lucide-react'
import { EnginePlayer, EngineStage, type EngineView } from './EnginePlayer'
import { VideoFrame } from './VideoFrame'
import { carryOn, dropSource, followed, makeStage, makeVideo, useFollowed, type Followed, type VideoEngine } from './engine'

/** The speeds of a timelapse, which is fast already. */
const TIMELAPSE_SPEEDS = [0.25, 0.5, 1, 2] as const

interface FileEngine extends VideoEngine {
  video: HTMLVideoElement
  failed: Followed<boolean>
}

function createFileEngine(src: string, poster?: string): FileEngine {
  const video = makeVideo({ preload: 'metadata', src, ...(poster ? { poster } : {}) })
  const failed = followed(false)
  const onError = () => failed.set(true)
  video.addEventListener('error', onError)
  return {
    stage: makeStage(video),
    video,
    failed,
    ...carryOn(video),
    destroy: () => {
      video.removeEventListener('error', onError)
      video.pause()
      dropSource(video)
    },
  }
}

/**
 * #11644 — one video file, a timelapse, in the frame every ScadBuddy video has. The browser reads
 * the file by byte ranges as it plays, and only its start before that (`preload`).
 */
export function VideoFile({
  src,
  poster,
  label,
  onVideo,
}: {
  src: string
  poster?: string
  label: string
  /** The video, for a page that seeks it itself. Keep it the same from render to render. */
  onVideo?: (video: HTMLVideoElement | null) => void
}) {
  const onEngine = useCallback((engine: FileEngine | null) => onVideo?.(engine?.video ?? null), [onVideo])
  return (
    <EnginePlayer
      id={`file:${src}`}
      label={label}
      create={() => createFileEngine(src, poster)}
      View={FileView}
      onEngine={onEngine}
    />
  )
}

const FileView: EngineView<FileEngine> = ({ engine, ...frame }) => {
  const failed = useFollowed(engine.failed)
  return (
    <VideoFrame
      {...frame}
      playback={{ video: engine.video, speeds: TIMELAPSE_SPEEDS }}
      data-testid="video-file"
      overlay={
        failed && (
          <div
            role="status"
            className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-muted p-4 text-center"
          >
            <VideoOffIcon aria-hidden="true" className="size-6 text-muted-foreground" />
            <p className="text-sm font-medium">The video could not be played</p>
          </div>
        )
      }
    >
      <EngineStage engine={engine} />
    </VideoFrame>
  )
}
