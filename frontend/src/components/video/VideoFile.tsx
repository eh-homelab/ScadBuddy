import { useCallback, useEffect, useState } from 'react'
import { VideoOffIcon } from 'lucide-react'
import { EnginePlayer, EngineStage, type EngineView } from './EnginePlayer'
import { VideoFrame } from './VideoFrame'
import { carryOn, dropSource, followed, makeStage, makeVideo, useFollowed, type Followed, type VideoEngine } from './engine'

/** The speeds of a timelapse, which is fast already, and of a video someone took. */
const SPEEDS = { timelapse: [0.25, 0.5, 1, 2], video: [0.5, 1, 1.5, 2] } as const

interface FileEngine extends VideoEngine {
  video: HTMLVideoElement
  kind: keyof typeof SPEEDS
  failed: Followed<boolean>
  /** The picture before it plays, which can change while the file stays. */
  poster: (src?: string) => void
}

function createFileEngine(src: string, kind: FileEngine['kind'], poster?: string): FileEngine {
  const video = makeVideo({ preload: 'metadata', src, ...(poster ? { poster } : {}) })
  const failed = followed(false)
  const onError = () => failed.set(true)
  video.addEventListener('error', onError)
  return {
    stage: makeStage(video),
    video,
    kind,
    failed,
    poster: (picture) => {
      if (picture) video.poster = picture
      else video.removeAttribute('poster')
    },
    ...carryOn(video),
    destroy: () => {
      video.removeEventListener('error', onError)
      video.pause()
      dropSource(video)
    },
  }
}

/**
 * #11644 — one video file, a timelapse or an uploaded video, in the frame every ScadBuddy
 * video has. The browser reads the file by byte ranges as it plays, and only its start before
 * that (`preload`).
 */
export function VideoFile({
  src,
  poster,
  label,
  kind = 'timelapse',
  onVideo,
  className,
}: {
  src: string
  poster?: string
  label: string
  kind?: 'timelapse' | 'video'
  /** The video, for a page that seeks it itself. Keep it the same from render to render. */
  onVideo?: (video: HTMLVideoElement | null) => void
  className?: string
}) {
  const [engine, setEngine] = useState<FileEngine | null>(null)
  useEffect(() => engine?.poster(poster), [engine, poster])
  const onEngine = useCallback(
    (next: FileEngine | null) => {
      setEngine(next)
      onVideo?.(next?.video ?? null)
    },
    [onVideo],
  )
  return (
    <EnginePlayer
      id={`file:${src}`}
      label={label}
      create={() => createFileEngine(src, kind, poster)}
      View={FileView}
      onEngine={onEngine}
      className={className}
    />
  )
}

const FileView: EngineView<FileEngine> = ({ engine, ...frame }) => {
  const failed = useFollowed(engine.failed)
  return (
    <VideoFrame
      {...frame}
      playback={{ video: engine.video, speeds: SPEEDS[engine.kind] }}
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
