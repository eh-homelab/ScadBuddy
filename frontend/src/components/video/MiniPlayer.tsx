import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { GripVerticalIcon, PictureInPictureIcon, XIcon } from 'lucide-react'
import { Link } from 'react-router'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { focusMain } from '../../lib/focusMain'
import { isSignedOut, subscribeSignedOut } from '../../lib/signedOut'
import { ErrorBoundary } from '../ErrorBoundary'
import { useFollowed } from './engine'
import { closeFloating, floatable, floating, type FloatingVideo } from './floating'
import {
  GAP,
  MINI_MIN,
  cornerAt,
  cornerBy,
  fitWidth,
  maxWidth,
  readMiniPlace,
  rememberMiniPlace,
  type Corner,
  type MiniPlace,
  type Room,
} from './miniPlace'
import { useOnTop } from './useOnTop'

const CORNER_CLASS: Record<Corner, string> = {
  'top-left': 'top-3 left-3',
  'top-right': 'top-3 right-3',
  'bottom-left': 'bottom-3 left-3',
  'bottom-right': 'right-3 bottom-3',
}
const CORNER_TEXT: Record<Corner, string> = {
  'top-left': 'top left',
  'top-right': 'top right',
  'bottom-left': 'bottom left',
  'bottom-right': 'bottom right',
}

/** How far an arrow key moves the edge, and with Shift. */
const STEP = 16
const BIG_STEP = 64

/**
 * #11644 — the mini player: the one video that floats (`floating.ts`), over every page of the
 * shell. `AppShell` mounts it inside `<main>`, beside the page and not in it, so a page change
 * leaves it playing, and it keeps clear of the header, the sidebar and the open assistant.
 */
export function MiniPlayer() {
  const video = useFollowed(floating)
  useEffect(() => {
    floatable.set(true)
    return () => {
      floatable.set(false)
      closeFloating()
    }
  }, [])
  // Signed out, the floating video ends, or goes back to its page where that is open.
  useEffect(() => subscribeSignedOut(() => isSignedOut() && closeFloating()), [])
  // Keyed, so a video that takes another's place starts with a view of its own.
  return video && <Mini key={video.id} video={video} />
}

function Mini({ video }: { video: FloatingVideo }) {
  const box = useRef<HTMLElement>(null)
  const [place, setPlace] = useState<MiniPlace>(readMiniPlace)
  const [room, setRoom] = useState<Room>({ width: window.innerWidth, height: window.innerHeight })
  // The width while its edge is dragged, and how far its bar is.
  const [dragged, setDragged] = useState<number | null>(null)
  const [offset, setOffset] = useState<{ x: number; y: number } | null>(null)
  const width = fitWidth(dragged ?? place.width, room)
  const left = place.corner.endsWith('left')

  const onTop = useOnTop(video.engine.video)

  const keep = (next: MiniPlace) => {
    setPlace(next)
    rememberMiniPlace(next)
  }

  useLayoutEffect(() => {
    const page = box.current?.offsetParent
    if (!page) return
    const measure = () => setRoom({ width: page.clientWidth, height: page.clientHeight })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(page)
    return () => observer.disconnect()
  }, [])

  // Let go or sent to a corner, it glides there from where it was.
  const from = useRef<DOMRect | null>(null)
  useLayoutEffect(() => {
    const element = box.current
    const before = from.current
    from.current = null
    if (!element || !before || typeof element.animate !== 'function') return
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const after = element.getBoundingClientRect()
    element.animate(
      [{ transform: `translate(${before.x - after.x}px, ${before.y - after.y}px)` }, { transform: 'none' }],
      { duration: 180, easing: 'ease-out' },
    )
  }, [place.corner, offset])
  const goTo = (corner: Corner) => {
    from.current = box.current?.getBoundingClientRect() ?? null
    setOffset(null)
    if (corner !== place.corner) keep({ ...place, corner })
  }

  const drag = useRef<{ x: number; y: number } | null>(null)
  const onBarDown = (event: ReactPointerEvent<HTMLElement>) => {
    // The bar's link and its other buttons are not what moves it.
    if (event.button !== 0 || (event.target as Element).closest('a, button:not([data-grip])')) return
    event.currentTarget.setPointerCapture?.(event.pointerId)
    drag.current = { x: event.clientX, y: event.clientY }
  }
  const onBarMove = (event: ReactPointerEvent<HTMLElement>) => {
    const element = box.current
    if (!drag.current || !element) return
    // Held inside the page.
    const slackX = Math.max(0, room.width - element.offsetWidth - 2 * GAP)
    const slackY = Math.max(0, room.height - element.offsetHeight - 2 * GAP)
    const x = event.clientX - drag.current.x
    const y = event.clientY - drag.current.y
    setOffset({
      x: left ? Math.min(slackX, Math.max(0, x)) : Math.max(-slackX, Math.min(0, x)),
      y: place.corner.startsWith('top') ? Math.min(slackY, Math.max(0, y)) : Math.max(-slackY, Math.min(0, y)),
    })
  }
  const onBarEnd = () => {
    if (!drag.current) return
    drag.current = null
    const element = box.current
    const page = element?.offsetParent?.getBoundingClientRect()
    if (!offset || !element || !page) return
    const now = element.getBoundingClientRect()
    goTo(cornerAt(now.x + now.width / 2 - page.x, now.y + now.height / 2 - page.y, room))
  }
  const onGripKey = (event: ReactKeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const corner = cornerBy(event.key, place.corner)
    if (!corner) return
    event.preventDefault()
    goTo(corner)
  }

  const close = () => {
    // The button goes with the player: the focus goes to the page, not to the document's start.
    const page = box.current?.closest('main')
    closeFloating()
    focusMain(page, { preventScroll: true })
  }

  return (
    <section
      ref={box}
      aria-label="Mini player"
      data-testid="mini-player"
      data-corner={place.corner}
      style={{ width, transform: offset ? `translate(${offset.x}px, ${offset.y}px)` : undefined }}
      className={cn(
        'absolute z-20 rounded-xl border bg-card text-card-foreground shadow-2xl ring-1 ring-foreground/10',
        CORNER_CLASS[place.corner],
      )}
    >
      <div
        onPointerDown={onBarDown}
        onPointerMove={onBarMove}
        onPointerUp={onBarEnd}
        onPointerCancel={onBarEnd}
        className="flex cursor-grab touch-none items-center gap-0.5 py-0.5 pr-0.5 select-none active:cursor-grabbing"
      >
        <Button
          variant="ghost"
          size="icon-sm"
          data-grip=""
          onKeyDown={onGripKey}
          aria-label={`Move the mini player, now ${CORNER_TEXT[place.corner]}`}
          aria-description="Use the arrow keys"
          title="Drag to another corner"
          className="cursor-grab text-muted-foreground active:cursor-grabbing pointer-coarse:size-11"
        >
          <GripVerticalIcon aria-hidden="true" />
        </Button>
        <Link
          to={video.href}
          draggable={false}
          title={video.title}
          className="min-w-0 flex-1 truncate text-xs font-medium underline-offset-4 hover:underline pointer-coarse:py-3.5"
        >
          {video.title}
        </Link>
        {onTop.can && (
          <Button
            variant={onTop.on ? 'secondary' : 'ghost'}
            size="icon-sm"
            onClick={onTop.toggle}
            aria-pressed={onTop.on}
            aria-label="Keep on top"
            title="Keep on top of other tabs and apps"
            className="pointer-coarse:size-11"
          >
            <PictureInPictureIcon aria-hidden="true" />
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={close}
          aria-label="Close the mini player"
          title="Close"
          className="pointer-coarse:size-11"
        >
          <XIcon aria-hidden="true" />
        </Button>
      </div>
      <ErrorBoundary
        name="mini-player"
        fallback={() => null}
        // Its stream would go on with nothing to show it.
        onError={closeFloating}
      >
        {video.render({ className: 'rounded-t-none rounded-b-[calc(var(--radius-xl)-1px)] border-0' })}
      </ErrorBoundary>
      <WidthEdge
        side={left ? 'right' : 'left'}
        width={width}
        room={room}
        onDrag={setDragged}
        onResize={(next) => {
          setDragged(null)
          keep({ ...place, width: next })
        }}
      />
    </section>
  )
}

/** The edge away from the corner, which makes the mini player wider or narrower (the ARIA window splitter). */
function WidthEdge({
  side,
  width,
  room,
  onDrag,
  onResize,
}: {
  side: 'left' | 'right'
  width: number
  room: Room
  onDrag: (width: number) => void
  onResize: (width: number) => void
}) {
  const start = useRef<{ x: number; width: number } | null>(null)
  const out = side === 'right' ? 1 : -1
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const step = event.shiftKey ? BIG_STEP : STEP
    const next =
      event.key === 'ArrowRight'
        ? width + out * step
        : event.key === 'ArrowLeft'
          ? width - out * step
          : event.key === 'Home'
            ? MINI_MIN
            : event.key === 'End'
              ? maxWidth(room)
              : null
    if (next === null) return
    event.preventDefault()
    onResize(fitWidth(next, room))
  }
  const onEnd = () => {
    if (!start.current) return
    start.current = null
    onResize(width)
  }
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the mini player"
      aria-valuemin={MINI_MIN}
      aria-valuemax={maxWidth(room)}
      aria-valuenow={width}
      aria-valuetext={`${width} pixels wide`}
      tabIndex={0}
      title="Drag to resize"
      onPointerDown={(event) => {
        if (event.button !== 0) return
        // Or the drag selects the page's text.
        event.preventDefault()
        event.currentTarget.focus()
        event.currentTarget.setPointerCapture?.(event.pointerId)
        start.current = { x: event.clientX, width }
      }}
      onPointerMove={(event) => {
        if (start.current) onDrag(fitWidth(start.current.width + out * (event.clientX - start.current.x), room))
      }}
      onPointerUp={onEnd}
      onPointerCancel={onEnd}
      onKeyDown={onKeyDown}
      className={cn(
        'group absolute inset-y-2 w-2.5 cursor-ew-resize touch-none outline-none pointer-coarse:w-6',
        side === 'right' ? 'right-0 translate-x-1/2' : 'left-0 -translate-x-1/2',
      )}
    >
      <span
        aria-hidden="true"
        className="absolute inset-y-0 left-1/2 my-auto h-10 w-1 -translate-x-1/2 rounded-full bg-border transition-colors group-hover:bg-primary/60 group-focus-visible:bg-primary group-active:bg-primary motion-reduce:transition-none"
      />
    </div>
  )
}
