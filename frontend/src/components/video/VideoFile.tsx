import { useCallback, useState } from 'react'
import { VideoOffIcon } from 'lucide-react'
import { VideoFrame } from './VideoFrame'

/** The speeds of a timelapse, which is fast already. */
const TIMELAPSE_SPEEDS = [0.25, 0.5, 1, 2] as const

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
  const [video, setVideo] = useState<HTMLVideoElement | null>(null)
  const show = useCallback(
    (element: HTMLVideoElement | null) => {
      setVideo(element)
      onVideo?.(element)
    },
    [onVideo],
  )
  const [failed, setFailed] = useState<string | null>(null)
  return (
    <VideoFrame
      label={label}
      playback={{ video, speeds: TIMELAPSE_SPEEDS }}
      data-testid="video-file"
      overlay={
        failed === src && (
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
      <video
        ref={show}
        src={src}
        poster={poster}
        playsInline
        preload="metadata"
        onError={() => setFailed(src)}
        className="size-full object-contain"
      />
    </VideoFrame>
  )
}
