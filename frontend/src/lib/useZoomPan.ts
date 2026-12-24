import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react'
import { DOUBLE_SCALE, FIT, MIN_SCALE, ZOOM_STEP, boundedView, zoomedAt, type Point, type ZoomBox, type ZoomView } from './zoomView'

/** How far a press may move and still be a press, not a drag. */
const PRESS_SLOP = 4
/** Two taps this close in time and place are a double tap. */
const DOUBLE_TAP_MS = 300
const DOUBLE_TAP_SLOP = 30
/** A line of a wheel that counts lines (Firefox with a mouse), in pixels. */
const WHEEL_LINE = 16

interface Options {
  /** The picture's width over its height, read when it is needed; null until it is known. */
  ratio: () => number | null
  /**
   * Whether the page around the box may scroll. Then a plain wheel and a one-finger swipe over a
   * picture that is not zoomed are the page's, as over any picture in it, until the picture is
   * pressed (the wheel is then the picture's until the pointer leaves). Ctrl or Cmd with the
   * wheel, a trackpad pinch (a Ctrl wheel) and a two-finger pinch always zoom.
   */
  inPage?: boolean
  /** Off, no gesture zooms or pans, and the view is the whole picture. */
  enabled?: boolean
}

export interface ZoomPan {
  view: ZoomView
  zoomed: boolean
  /** Zooms about the centre by a factor. Answers the scale it came to. */
  zoomBy: (factor: number) => number
  zoomIn: () => number
  zoomOut: () => number
  reset: () => void
  /** Moves the picture by pixels, up to its edge. */
  pan: (dx: number, dy: number) => void
  /** Holds the offset in bounds again, once the picture's own size is known or changes. */
  refit: () => void
  /** The last press: a drag's or a pinch's click is no click on the picture. */
  pressed: () => { dragged: boolean; touch: boolean }
  /** For the box, the element `boxRef` names. */
  handlers: {
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void
    onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void
    onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void
    onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void
    onDoubleClick: (event: ReactMouseEvent<HTMLElement>) => void
  }
  /** For the box: what the browser may still do with a touch on it. */
  touchAction: CSSProperties['touchAction']
  /** For the picture, or what holds it, filling the box. */
  transform: string
}

/**
 * Zoom and pan for a picture in a box: the wheel, a double click or a double tap, a drag, and on
 * touch a pinch and a one-finger pan. The view is for a CSS transform about the box's centre.
 */
export function useZoomPan(boxRef: RefObject<HTMLElement | null>, { ratio, inPage = false, enabled = true }: Options): ZoomPan {
  const [view, setView] = useState<ZoomView>(FIT)
  // What the next gesture starts from: a wheel gives several events in one frame.
  const latest = useRef<ZoomView>(FIT)
  const pointers = useRef(new Map<number, Point>())
  const pinch = useRef<{ distance: number; mid: Point } | null>(null)
  const press = useRef({ from: { x: 0, y: 0 }, dragged: false, touch: false })
  const tap = useRef<{ at: number; where: Point } | null>(null)
  const doubleTapped = useRef(0)
  const readRatio = useRef(ratio)
  useEffect(() => {
    readRatio.current = ratio
  }, [ratio])

  const measure = useCallback((): ZoomBox | null => {
    const rect = boxRef.current?.getBoundingClientRect()
    return rect ? { width: rect.width, height: rect.height, ratio: readRatio.current() } : null
  }, [boxRef])

  const change = useCallback(
    (step: (current: ZoomView, box: ZoomBox | null) => ZoomView) => {
      const current = latest.current
      const next = step(current, measure())
      if (next.scale === current.scale && next.x === current.x && next.y === current.y) return current
      latest.current = next
      setView(next)
      return next
    },
    [measure],
  )

  /** A point of the window as an offset from the box's centre. */
  const fromCentre = useCallback(
    (client: Point): Point => {
      const rect = boxRef.current?.getBoundingClientRect()
      if (!rect) return { x: 0, y: 0 }
      return { x: client.x - rect.left - rect.width / 2, y: client.y - rect.top - rect.height / 2 }
    },
    [boxRef],
  )

  const refit = useCallback(() => void change(boundedView), [change])
  const reset = useCallback(() => void change(() => FIT), [change])
  const zoomBy = useCallback(
    (factor: number) => change((current, size) => zoomedAt(current, current.scale * factor, { x: 0, y: 0 }, size)).scale,
    [change],
  )
  const zoomIn = useCallback(() => zoomBy(ZOOM_STEP), [zoomBy])
  const zoomOut = useCallback(() => zoomBy(1 / ZOOM_STEP), [zoomBy])
  const pan = useCallback(
    (dx: number, dy: number) =>
      void change((current, size) => boundedView({ ...current, x: current.x + dx, y: current.y + dy }, size)),
    [change],
  )
  const pressed = useCallback(() => ({ dragged: press.current.dragged, touch: press.current.touch }), [])

  useEffect(() => {
    if (!enabled) reset()
  }, [enabled, reset])

  // A resize changes the box the offset is bounded by.
  useEffect(() => {
    const element = boxRef.current
    if (!element) return
    const observer = new ResizeObserver(refit)
    observer.observe(element)
    return () => observer.disconnect()
  }, [boxRef, refit])

  // React's wheel and touch listeners are passive, so they cannot keep the page still.
  useEffect(() => {
    const element = boxRef.current
    if (!element || !enabled) return
    let engaged = false
    const engage = () => {
      engaged = true
    }
    const release = () => {
      engaged = false
    }
    const onWheel = (event: WheelEvent) => {
      const pinched = event.ctrlKey || event.metaKey
      if (inPage && !pinched && !engaged && latest.current.scale === MIN_SCALE) return
      event.preventDefault()
      const moved = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * WHEEL_LINE : event.deltaY
      // A trackpad's pinch comes as a Ctrl wheel of a few pixels at a time.
      const speed = event.ctrlKey && Math.abs(moved) < 50 ? 0.01 : 0.002
      const at = fromCentre({ x: event.clientX, y: event.clientY })
      change((current, size) => zoomedAt(current, current.scale * Math.exp(-moved * speed), at, size))
    }
    // Two fingers are the picture's, before the browser scrolls the page with them.
    const onTouch = (event: TouchEvent) => {
      if (event.touches.length > 1 && event.cancelable) event.preventDefault()
    }
    element.addEventListener('pointerdown', engage)
    element.addEventListener('pointerleave', release)
    element.addEventListener('wheel', onWheel, { passive: false })
    element.addEventListener('touchstart', onTouch, { passive: false })
    element.addEventListener('touchmove', onTouch, { passive: false })
    return () => {
      element.removeEventListener('pointerdown', engage)
      element.removeEventListener('pointerleave', release)
      element.removeEventListener('wheel', onWheel)
      element.removeEventListener('touchstart', onTouch)
      element.removeEventListener('touchmove', onTouch)
    }
  }, [boxRef, change, enabled, fromCentre, inPage])

  const handlers = useMemo<ZoomPan['handlers']>(() => {
    const spread = (): { distance: number; mid: Point } | null => {
      const [a, b] = [...pointers.current.values()]
      if (!a || !b) return null
      return { distance: Math.hypot(a.x - b.x, a.y - b.y), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } }
    }
    const open = (client: Point) => {
      const at = fromCentre(client)
      change((current, size) => (current.scale > MIN_SCALE ? FIT : zoomedAt(current, DOUBLE_SCALE, at, size)))
    }
    const lift = (event: ReactPointerEvent<HTMLElement>) => {
      pointers.current.delete(event.pointerId)
      pinch.current = spread()
    }
    return {
      onPointerDown: (event) => {
        if (event.pointerType === 'mouse' && event.button !== 0) return
        const at = { x: event.clientX, y: event.clientY }
        if (!enabled) {
          // Nothing drags the picture, but its click is still this press's.
          press.current = { from: at, dragged: false, touch: event.pointerType === 'touch' }
          return
        }
        event.currentTarget.setPointerCapture?.(event.pointerId)
        if (pointers.current.size === 0) press.current = { from: at, dragged: false, touch: event.pointerType === 'touch' }
        else press.current.dragged = true
        pointers.current.set(event.pointerId, at)
        pinch.current = spread()
      },
      onPointerMove: (event) => {
        const last = pointers.current.get(event.pointerId)
        if (!last) return
        const now = { x: event.clientX, y: event.clientY }
        pointers.current.set(event.pointerId, now)
        const { from } = press.current
        if (Math.hypot(now.x - from.x, now.y - from.y) > PRESS_SLOP) press.current.dragged = true
        const before = pinch.current
        if (before) {
          const after = spread()
          if (!after || before.distance === 0) return
          pinch.current = after
          const at = fromCentre(before.mid)
          change((current, size) => {
            const zoomed = zoomedAt(current, current.scale * (after.distance / before.distance), at, size)
            return boundedView(
              { ...zoomed, x: zoomed.x + after.mid.x - before.mid.x, y: zoomed.y + after.mid.y - before.mid.y },
              size,
            )
          })
          return
        }
        pan(now.x - last.x, now.y - last.y)
      },
      onPointerUp: (event) => {
        const held = pointers.current.has(event.pointerId)
        lift(event)
        if (!held || event.pointerType !== 'touch') return
        if (press.current.dragged) {
          tap.current = null
          return
        }
        // A double tap is read here: not every touch browser sends `dblclick` for it.
        const now = { at: event.timeStamp, where: { x: event.clientX, y: event.clientY } }
        const first = tap.current
        tap.current = now
        if (!first || now.at - first.at > DOUBLE_TAP_MS) return
        if (Math.hypot(now.where.x - first.where.x, now.where.y - first.where.y) > DOUBLE_TAP_SLOP) return
        tap.current = null
        doubleTapped.current = now.at
        open(now.where)
      },
      onPointerCancel: lift,
      onDoubleClick: (event) => {
        // The `dblclick` of a double tap that `onPointerUp` has answered.
        if (!enabled || (doubleTapped.current > 0 && event.timeStamp - doubleTapped.current < 2 * DOUBLE_TAP_MS)) return
        open({ x: event.clientX, y: event.clientY })
      },
    }
  }, [change, enabled, fromCentre, pan])

  const zoomed = view.scale > MIN_SCALE
  return {
    view,
    zoomed,
    zoomBy,
    zoomIn,
    zoomOut,
    reset,
    pan,
    refit,
    pressed,
    handlers,
    touchAction: !enabled ? undefined : inPage && !zoomed ? 'pan-x pan-y' : 'none',
    transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
  }
}
