import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type PointerEvent, type RefObject } from 'react'
import type { DesktopInput } from '../../../api/fleetDesktops'
import { Fingers, type Point } from './fingers'
import { WheelTurns, buttonsOf, keyOf, placeOn, stroke, type Modifier } from './input'
import { cn } from '@/lib/utils'

/** How far the view zooms in: this many times the size that fits. */
const ZOOM_MAX = 6

/**
 * #11899 — a remote desktop's picture, and the mouse, the fingers ({@link Fingers}) and the keyboard on
 * it. The picture fits the stage at `zoom` 1; larger, the stage scrolls. Pointer moves are sent once a
 * frame. Leaving the stage, or the page, lets go of every key and button.
 */
export function DesktopStage({
  size,
  pictures,
  onFrame,
  zoom,
  onZoom,
  send,
  held,
  onHeld,
  onPaste,
  stage,
}: {
  size?: { width: number; height: number }
  pictures: { n: number; src: string; showing: boolean }[]
  onFrame: (n: number) => void
  zoom: number
  onZoom: (zoom: number) => void
  send: (...events: DesktopInput[]) => boolean
  /** The keys of the bar that wait for the next key. */
  held: readonly Modifier[]
  onHeld: (held: Modifier[]) => void
  onPaste: (text: string) => void
  stage: RefObject<HTMLDivElement | null>
}) {
  const box = useRef<HTMLDivElement>(null)
  // The keys that are down, by where they are on the keyboard: what each went down as.
  const pressed = useRef(new Map<string, string>())
  const [room, setRoom] = useState({ width: 0, height: 0 })
  const wheel = useMemo(() => new WheelTurns(), [])
  const move = useRef<{ at: Point; buttons: number; frame: number }>(undefined)
  const latest = useRef({ size, zoom, onZoom, send })
  useLayoutEffect(() => {
    latest.current = { size, zoom, onZoom, send }
  })

  useLayoutEffect(() => {
    const element = stage.current
    if (!element) return
    const measure = () => setRoom({ width: element.clientWidth, height: element.clientHeight })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [stage])

  // One set of handlers for the stage's life, over the latest props.
  const acts = useMemo(() => {
    const place = (at: Point) => {
      const rect = box.current?.getBoundingClientRect()
      return rect && latest.current.size ? placeOn(rect, latest.current.size, at) : undefined
    }
    const pointer = (at: Point, buttons: number) => {
      const on = place(at)
      if (on) latest.current.send({ type: 'pointer', ...on, buttons })
    }
    const turn = (at: Point, dx: number, dy: number) => {
      const on = place(at)
      const turns = on && wheel.add(dx, dy)
      if (turns) latest.current.send({ type: 'wheel', ...on, ...turns })
    }
    /** Zooms by `factor`, with what is under `at` staying there. */
    const zoomBy = (at: Point, factor: number) => {
      const view = stage.current
      const rect = box.current?.getBoundingClientRect()
      if (!view || !rect) return
      const next = Math.min(Math.max(latest.current.zoom * factor, 1), ZOOM_MAX)
      if (next === latest.current.zoom) return
      const fx = (at.clientX - rect.left) / rect.width
      const fy = (at.clientY - rect.top) / rect.height
      const grown = next / latest.current.zoom
      latest.current.zoom = next
      latest.current.onZoom(next)
      requestAnimationFrame(() => {
        view.scrollLeft += fx * rect.width * (grown - 1)
        view.scrollTop += fy * rect.height * (grown - 1)
      })
    }
    return { pointer, turn, zoomBy }
  }, [stage, wheel])

  const fingers = useMemo(
    () =>
      // eslint-disable-next-line react-hooks/refs -- the acts read the refs when a finger moves, not here
      new Fingers({
        pointer: acts.pointer,
        zoom: acts.zoomBy,
        slide: (at, dx, dy) => {
          const view = stage.current
          if (view && latest.current.zoom > 1) view.scrollBy(-dx, -dy)
          else acts.turn(at, -dx, -dy)
        },
      }),
    [acts, stage],
  )

  // The browser gives touches and the wheel to a passive listener unless told otherwise, and a
  // passive one cannot keep the page from scrolling.
  useEffect(() => {
    const element = stage.current
    if (!element) return
    const start = (event: TouchEvent) => {
      event.preventDefault()
      // A tap while the typing box has the focus keeps its on-screen keyboard open.
      if (!(document.activeElement instanceof HTMLInputElement)) element.focus({ preventScroll: true })
      fingers.start([...event.touches])
    }
    const moved = (event: TouchEvent) => {
      event.preventDefault()
      fingers.move([...event.touches])
    }
    const end = (event: TouchEvent) => {
      event.preventDefault()
      fingers.end(event.touches.length)
    }
    const cancel = () => fingers.cancel()
    const turned = (event: WheelEvent) => {
      event.preventDefault()
      if (event.ctrlKey) return acts.zoomBy(event, event.deltaY < 0 ? 1.15 : 1 / 1.15)
      // Lines and pages, as some mice count, in pixels.
      const unit = event.deltaMode === 1 ? 20 : event.deltaMode === 2 ? 400 : 1
      acts.turn(event, event.deltaX * unit, event.deltaY * unit)
    }
    const active = { passive: false }
    element.addEventListener('touchstart', start, active)
    element.addEventListener('touchmove', moved, active)
    element.addEventListener('touchend', end, active)
    element.addEventListener('touchcancel', cancel)
    element.addEventListener('wheel', turned, active)
    return () => {
      fingers.cancel()
      element.removeEventListener('touchstart', start)
      element.removeEventListener('touchmove', moved)
      element.removeEventListener('touchend', end)
      element.removeEventListener('touchcancel', cancel)
      element.removeEventListener('wheel', turned)
    }
  }, [acts, fingers, stage])

  // A key held as the page goes to the back would stay down on the desktop.
  useEffect(() => {
    const release = () => latest.current.send({ type: 'release' })
    const hidden = () => {
      if (document.hidden) release()
    }
    window.addEventListener('blur', release)
    document.addEventListener('visibilitychange', hidden)
    return () => {
      window.removeEventListener('blur', release)
      document.removeEventListener('visibilitychange', hidden)
    }
  }, [])

  const onPointer = (event: PointerEvent<HTMLDivElement>) => {
    // Fingers are the touch events' above.
    if (event.pointerType === 'touch') return
    const buttons = buttonsOf(event.buttons)
    const at = { clientX: event.clientX, clientY: event.clientY }
    if (event.type === 'pointermove') {
      const waiting = move.current
      if (waiting) {
        Object.assign(waiting, { at, buttons })
        return
      }
      const next = { at, buttons, frame: 0 }
      move.current = next
      next.frame = requestAnimationFrame(() => {
        move.current = undefined
        acts.pointer(next.at, next.buttons)
      })
      return
    }
    // A press or a let-go goes at once, after any move that waits.
    if (move.current) {
      cancelAnimationFrame(move.current.frame)
      move.current = undefined
    }
    if (event.type === 'pointerdown') {
      event.preventDefault()
      event.currentTarget.focus({ preventScroll: true })
      event.currentTarget.setPointerCapture?.(event.pointerId)
    }
    acts.pointer(at, buttons)
  }

  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return
    // The paste comes as a paste event, whose text is typed.
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'v') return
    const down = event.type === 'keydown'
    // A key goes up as what it went down as: with Shift let go first, "A" goes up as "a".
    const was = pressed.current.get(event.code)
    const key = down ? keyOf(event.key) : (was ?? keyOf(event.key))
    if (!key) return
    event.preventDefault()
    event.stopPropagation()
    if (!down) pressed.current.delete(event.code)
    else if (was !== undefined && was !== key) send({ type: 'key', key: was, down: false })
    if (down && held.length > 0 && !['Shift', 'Control', 'Alt', 'Meta'].includes(key)) {
      send(...stroke(key, held))
      onHeld([])
      return
    }
    if (down) pressed.current.set(event.code, key)
    send({ type: 'key', key, down })
  }

  const fit = size && room.width > 0 ? Math.min(room.width / size.width, room.height / size.height) : 0
  return (
    <div
      ref={stage}
      role="application"
      aria-label="Remote desktop"
      aria-roledescription="remote desktop"
      tabIndex={0}
      data-testid="desktop-stage"
      className="relative grid min-h-0 flex-1 touch-none place-items-center overflow-auto overscroll-none bg-black outline-none select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      onPointerDown={onPointer}
      onPointerMove={onPointer}
      onPointerUp={onPointer}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={onKey}
      onKeyUp={onKey}
      onBlur={() => {
        pressed.current.clear()
        send({ type: 'release' })
      }}
      onPaste={(event: ClipboardEvent<HTMLDivElement>) => {
        event.preventDefault()
        onPaste(event.clipboardData.getData('text/plain'))
      }}
    >
      <div ref={box} className="relative" style={size && fit > 0 ? { width: Math.round(size.width * fit * zoom), height: Math.round(size.height * fit * zoom) } : { width: '100%', height: '100%' }}>
        {pictures.map(({ n, src, showing }) => (
          <img
            key={n}
            src={src}
            alt=""
            draggable={false}
            data-showing={showing}
            onLoad={() => onFrame(n)}
            className={cn('absolute inset-0 size-full object-fill', !showing && 'opacity-0')}
          />
        ))}
      </div>
    </div>
  )
}
