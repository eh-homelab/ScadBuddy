import { useCallback, useEffect, useRef, useState } from 'react'
import type Hls from 'hls.js'
import { LoaderCircleIcon, RotateCwIcon, VideoOffIcon } from 'lucide-react'
import { hlsLoader } from './hlsLoader'
import { VideoFrame } from '../video/VideoFrame'
import { Button } from '@/components/ui/button'

/** A print takes hours: its footage plays up to as fast as Chromium allows (16 times). */
const SPEEDS = [0.5, 1, 2, 4, 8, 16] as const

type PlayerState = 'loading' | 'playing' | 'failed'

/** Safari's own HLS gives the playlist's first `EXT-X-PROGRAM-DATE-TIME` here. */
type SafariVideo = HTMLVideoElement & { getStartDate?: () => Date }

/** The wall-clock time of a frame, as the badge shows it. */
function clock(at: Date): string {
  return at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

/**
 * Why a playlist would not load: Go's problem `detail` (`footage_not_configured`,
 * `footage_unsigned`, a range over the cap), read once the player has given up.
 */
async function refusal(src: string): Promise<string | null> {
  try {
    const answer = await fetch(src, { headers: { Accept: 'application/problem+json, application/json' } })
    if (answer.ok) return null
    const body = (await answer.json()) as { detail?: unknown }
    return typeof body.detail === 'string' ? body.detail : null
  } catch {
    return null
  }
}

/**
 * #7329 — recorded camera footage: an HLS playlist of the recorder's segments
 * (`tools/go/core/internal/printrecordings` `Playlist`), whose segment URLs are signed bucket
 * URLs. hls.js plays it, or the browser's own HLS where hls.js cannot run. The badge shows the
 * wall-clock time of the frame on screen, from the playlist's `EXT-X-PROGRAM-DATE-TIME`.
 * `live` is a playlist that still grows (a print still running, or footage up to now): it
 * starts at the start, not at the live edge, as a rewind asks.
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
  const video = useRef<HTMLVideoElement>(null)
  const [shown, setShown] = useState<HTMLVideoElement | null>(null)
  const show = useCallback((element: HTMLVideoElement | null) => {
    video.current = element
    setShown(element)
  }, [])
  const [state, setState] = useState<PlayerState>('loading')
  const [problem, setProblem] = useState<string | null>(null)
  const [at, setAt] = useState<Date | null>(null)
  const [attempt, setAttempt] = useState(0)
  // The player reads `live` when it starts; a change (the print ended) keeps the player and
  // its position, and hls.js follows the playlist's own ENDLIST.
  const liveRef = useRef(live)
  useEffect(() => {
    liveRef.current = live
  }, [live])

  useEffect(() => {
    const element = video.current
    if (!element) return
    let over = false
    let hls: Hls | null = null
    setState('loading')
    setProblem(null)
    setAt(null)
    const fail = () => {
      if (over) return
      setState('failed')
      void refusal(src).then((detail) => {
        if (!over) setProblem(detail)
      })
    }
    // `loadeddata` too: a browser that refuses to start it by itself shows its first frame.
    const onPlaying = () => setState('playing')
    const onTime = () => {
      const date = hls?.playingDate ?? (element as SafariVideo).getStartDate?.()
      if (!date || Number.isNaN(date.getTime())) return
      // The browser's own HLS gives the start date only; add the time played.
      setAt(hls ? date : new Date(date.getTime() + element.currentTime * 1000))
    }
    element.addEventListener('playing', onPlaying)
    element.addEventListener('loadeddata', onPlaying)
    element.addEventListener('timeupdate', onTime)
    element.addEventListener('error', fail)

    const start = async () => {
      let Player: typeof Hls
      try {
        Player = (await hlsLoader.load()).default
      } catch {
        fail()
        return
      }
      if (over) return
      if (Player.isSupported()) {
        const player = new Player({ startPosition: 0, liveDurationInfinity: liveRef.current })
        hls = player
        player.on(Player.Events.ERROR, (_event, data) => {
          if (data.fatal && hls === player) fail()
        })
        player.loadSource(src)
        player.attachMedia(element)
      } else if (element.canPlayType('application/vnd.apple.mpegurl')) {
        element.src = src
      } else {
        fail()
      }
    }
    void start()

    return () => {
      over = true
      hls?.destroy()
      hls = null
      element.removeEventListener('playing', onPlaying)
      element.removeEventListener('loadeddata', onPlaying)
      element.removeEventListener('timeupdate', onTime)
      element.removeEventListener('error', fail)
      element.removeAttribute('src')
    }
  }, [src, attempt])

  return (
    <VideoFrame
      label={label}
      className={className}
      playback={{ video: shown, speeds: SPEEDS }}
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
              <Button variant="outline" size="sm" onClick={() => setAttempt((count) => count + 1)}>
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
      <video ref={show} muted playsInline autoPlay className="size-full object-contain" />
    </VideoFrame>
  )
}
