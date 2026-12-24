import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { LoaderCircleIcon, ZoomInIcon, ZoomOutIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { PortalContainer } from '@/components/ui/portal-container'
import { cn } from '@/lib/utils'
import { useFullscreen } from '../../lib/useFullscreen'
import { useZoomPan } from '../../lib/useZoomPan'
import { MAX_SCALE, MIN_SCALE } from '../../lib/zoomView'
import { FullscreenButton } from '../FullscreenControls'
import { VideoControls } from './VideoControls'
import { ON_PICTURE } from './onPicture'
import { seek, togglePlay, usePlayback } from './usePlayback'

/** Narrower than this the picture has no zoom until it is full screen: a History row's camera. */
const ZOOM_MIN_WIDTH = 220
/** How far an arrow key moves a zoomed picture. */
const PAN_STEP = 40
/** How many seconds an arrow key seeks, and in a video under a minute long. */
const SEEK_STEP = 5
const SHORT_SEEK_STEP = 1

/** The width over the height of what a stage shows: its video once it has one, else its image. */
function ratioOf(stage: HTMLElement | null): number | null {
  const video = stage?.querySelector('video')
  if (video?.videoWidth && video.videoHeight) return video.videoWidth / video.videoHeight
  const image = stage?.querySelector('img')
  if (image?.naturalWidth && image.naturalHeight) return image.naturalWidth / image.naturalHeight
  return null
}

interface Props extends Omit<ComponentProps<'div'>, 'children' | 'role' | 'onKeyDown'> {
  /** What the frame shows, for a screen reader. */
  label: string
  /** The picture: a `<video>`, an `<img>`, or both of a player that swaps them. It zooms. */
  children: ReactNode
  /** Over the picture at its own size at any zoom: a badge, a clock, "Camera unavailable". */
  overlay?: ReactNode
  /** More buttons on the picture, before full screen. */
  actions?: ReactNode
  /** A recording's or a timelapse's video, and the speeds to offer: gives the frame its controls. */
  playback?: { video: HTMLVideoElement | null; speeds: readonly number[] }
}

/**
 * #11644 — the frame around every camera, recording and timelapse: full screen and zoom. The
 * frame goes full screen, not the `<video>`, so what lies over the picture, the zoom and an
 * `<img>` stream come along; where the browser refuses it, the frame covers the window
 * (`useFullscreen`). The stage that holds the picture is the same element throughout, so
 * a stream plays on.
 *
 * With `playback`, the controls ({@link VideoControls}) lie under the picture, and a click on
 * the picture plays or pauses, as on the browser's own player, at once: the two of a double click
 * leave it as it was. A tap does not, which may be the first of a double tap.
 *
 * With the focus in the frame, F is full screen, + and - zoom, 0 shows the whole picture and
 * the arrows move a zoomed one. With `playback`, Space plays or pauses, and Left and Right seek
 * while the whole picture shows.
 */
export function VideoFrame({ label, children, overlay, actions, playback, className, ...props }: Props) {
  const holder = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLDivElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const [portal, setPortal] = useState<HTMLElement | null>(null)
  const hold = useCallback((element: HTMLDivElement | null) => {
    frame.current = element
    setPortal(element)
  }, [])

  const { mode, toggle } = useFullscreen(frame)
  const full = mode !== null
  // The frame leaves the page's flow in full screen: its place keeps its height, so the page
  // does not scroll, and nothing that watches the place sees it leave the screen.
  const [height, setHeight] = useState<number>()
  const toggleFull = useCallback(() => {
    if (!full) setHeight(holder.current?.offsetHeight)
    toggle()
  }, [full, toggle])
  useCoverWindow(frame, mode === 'window')

  const [narrow, setNarrow] = useState(false)
  useLayoutEffect(() => {
    const element = frame.current
    if (!element) return
    const read = () => setNarrow(element.clientWidth > 0 && element.clientWidth < ZOOM_MIN_WIDTH)
    read()
    const observer = new ResizeObserver(read)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const ratio = useCallback(() => ratioOf(stage.current), [])
  const { view, zoomed, zoomIn, zoomOut, reset, pan, refit, pressed, handlers, touchAction, transform } = useZoomPan(viewport, {
    ratio,
    inPage: !full,
    enabled: !narrow,
  })
  // The picture's own size comes with its first frame, and changes with the transport. Captured:
  // neither event bubbles.
  useEffect(() => {
    const element = stage.current
    if (!element) return
    element.addEventListener('resize', refit, true)
    element.addEventListener('load', refit, true)
    return () => {
      element.removeEventListener('resize', refit, true)
      element.removeEventListener('load', refit, true)
    }
  }, [refit])

  const video = playback?.video ?? null
  const now = usePlayback(video)

  /** A button that goes away once the whole picture shows gives the focus to the frame. */
  const focusFrame = () => frame.current?.focus({ preventScroll: true })

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return
    const onFrame = event.target === event.currentTarget
    const act = (): (() => unknown) | null => {
      switch (event.key) {
        case 'f':
        case 'F':
          return event.repeat ? () => undefined : toggleFull
        case '+':
        case '=':
          return narrow ? null : zoomIn
        case '-':
          return narrow ? null : zoomOut
        case '0':
          return narrow ? null : reset
      }
      // Space and the arrows on a control in the frame are its own.
      if (!onFrame) return null
      if (video && event.key === ' ') return () => togglePlay(video)
      if (video && !zoomed) {
        const step = now.end < 60 ? SHORT_SEEK_STEP : SEEK_STEP
        if (event.key === 'ArrowLeft') return () => seek(video, video.currentTime - step)
        if (event.key === 'ArrowRight') return () => seek(video, video.currentTime + step)
      }
      if (!zoomed) return null
      switch (event.key) {
        case 'ArrowLeft':
          return () => pan(PAN_STEP, 0)
        case 'ArrowRight':
          return () => pan(-PAN_STEP, 0)
        case 'ArrowUp':
          return () => pan(0, PAN_STEP)
        case 'ArrowDown':
          return () => pan(0, -PAN_STEP)
      }
      return null
    }
    const run = act()
    if (!run) return
    event.preventDefault()
    run()
  }

  const percent = `${Math.round(view.scale * 100)}%`
  return (
    <div ref={holder} className="w-full" style={full ? { height } : undefined}>
      <div
        {...props}
        ref={hold}
        role="group"
        aria-label={label}
        aria-keyshortcuts={playback ? 'Space F + - 0' : 'F + - 0'}
        tabIndex={0}
        onKeyDown={onKeyDown}
        data-fullscreen={mode ?? undefined}
        className={cn(
          'relative flex w-full flex-col overflow-hidden rounded-lg border bg-muted outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50',
          className,
          full && 'h-dvh max-h-none max-w-none rounded-none border-0 bg-black',
          mode === 'window' && 'fixed inset-0 z-50 m-0 w-screen p-0',
        )}
      >
        <PortalContainer value={portal}>
          <div className={cn('relative w-full', full ? 'min-h-0 flex-1' : 'aspect-video')}>
            <div
              ref={viewport}
              data-testid="video-viewport"
              style={{ touchAction }}
              className={cn(
                'absolute inset-0 overflow-hidden select-none',
                zoomed && 'cursor-grab active:cursor-grabbing',
              )}
              {...handlers}
              onClick={() => {
                const { dragged, touch } = pressed()
                if (video && !dragged && !touch) togglePlay(video)
              }}
            >
              <div
                ref={stage}
                data-testid="video-stage"
                className="size-full motion-safe:transition-transform motion-safe:duration-75"
                style={{ transform }}
              >
                {children}
              </div>
            </div>
            {now.waiting && (
              // Held back a moment, so a seek that is quick shows nothing.
              <span
                aria-hidden="true"
                data-testid="video-waiting"
                className="pointer-events-none absolute inset-0 flex animate-in items-center justify-center text-white delay-300 duration-200 fill-mode-both fade-in-0"
              >
                <LoaderCircleIcon className="size-8 drop-shadow motion-safe:animate-spin" />
              </span>
            )}
            {overlay}
            <div className="pointer-events-none absolute right-1.5 bottom-1.5 flex items-center gap-1 *:pointer-events-auto">
              {!narrow && zoomed && (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      reset()
                      focusFrame()
                    }}
                    aria-label={`Show the whole picture, zoomed to ${percent}`}
                    title="Show the whole picture"
                    className={cn(ON_PICTURE, 'tabular-nums pointer-coarse:w-auto pointer-coarse:min-w-11')}
                  >
                    {percent}
                  </Button>
                  <Button
                    variant="outline"
                    size="icon-sm"
                    onClick={() => {
                      if (zoomOut() === MIN_SCALE) focusFrame()
                    }}
                    aria-label="Zoom out"
                    title="Zoom out"
                    className={ON_PICTURE}
                  >
                    <ZoomOutIcon aria-hidden="true" />
                  </Button>
                </>
              )}
              {!narrow && (
                <Button
                  variant="outline"
                  size="icon-sm"
                  onClick={zoomIn}
                  // Not `disabled`, which would drop the focus and its keys.
                  aria-disabled={view.scale >= MAX_SCALE || undefined}
                  aria-label="Zoom in"
                  title="Zoom in"
                  className={cn(ON_PICTURE, 'aria-disabled:opacity-50')}
                >
                  <ZoomInIcon aria-hidden="true" />
                </Button>
              )}
              {actions}
              <FullscreenButton active={full} onClick={toggleFull} className={ON_PICTURE} />
            </div>
          </div>
          {playback && <VideoControls video={video} playback={now} speeds={playback.speeds} />}
        </PortalContainer>
      </div>
    </div>
  )
}

/**
 * Lifts the stand-in for full screen to the top layer, as the browser's own full screen is, where
 * the browser has popovers. A fixed element alone can be held inside an ancestor's box
 * (a transform, a size container), and under what that ancestor lies under (a History row's `z-10`).
 */
function useCoverWindow(ref: React.RefObject<HTMLElement | null>, covers: boolean): void {
  useLayoutEffect(() => {
    const element = ref.current
    if (!covers || !element || typeof element.showPopover !== 'function') return
    element.setAttribute('popover', 'manual')
    element.showPopover()
    return () => element.removeAttribute('popover')
  }, [ref, covers])
}
