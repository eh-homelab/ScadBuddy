import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { PANEL_DEFAULT, PANEL_MIN, clampWidth, panelMax, widthStyle } from './panelWidth'

/** How far an arrow key moves the edge, and with Shift. */
const STEP = 16
const BIG_STEP = 64

interface Props {
  /** The panel whose left edge this is; it carries its width in `--assistant-width`. */
  panel: HTMLElement | null
  width: number
  /** The width once a drag ends, or at each key. */
  onResize: (width: number) => void
}

/**
 * #11491 — the assistant panel's left edge, which makes it wider or narrower: dragged, moved
 * with the arrow keys (Home and End for the narrowest and the widest), and put back to its
 * first width by a double click. The ARIA window splitter
 * (https://www.w3.org/WAI/ARIA/apg/patterns/windowsplitter/).
 *
 * While it is dragged the width goes straight to the panel's style: the shell, and with it the
 * whole transcript, renders once at the end rather than at every move.
 */
export function PanelResizer({ panel, width, onResize }: Props) {
  // The row the page and the panel share, for the widest the panel can be.
  const [room, setRoom] = useState(0)
  useLayoutEffect(() => {
    const row = panel?.parentElement
    if (!row) return
    const measure = () => setRoom(row.clientWidth)
    measure()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
    observer?.observe(row)
    return () => observer?.disconnect()
  }, [panel])

  const drag = useRef<{ x: number; from: number; width: number } | null>(null)
  const [dragged, setDragged] = useState<number | null>(null)
  const shown = clampWidth(dragged ?? width, room)

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !panel) return
    // Or the drag selects the page's text.
    event.preventDefault()
    event.currentTarget.focus()
    // Captured, so the page's own canvas or frame under the pointer does not take the moves.
    event.currentTarget.setPointerCapture?.(event.pointerId)
    drag.current = { x: event.clientX, from: shown, width: shown }
  }
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag.current || !panel) return
    const next = clampWidth(drag.current.from + drag.current.x - event.clientX, room)
    if (next === drag.current.width) return
    drag.current.width = next
    panel.style.setProperty('--assistant-width', widthStyle(next))
    setDragged(next)
  }
  // Also when the browser takes the pointer away: the edge stays where it was let go.
  const onDragEnd = () => {
    if (!drag.current) return
    const { from, width: to } = drag.current
    drag.current = null
    setDragged(null)
    if (to !== from) onResize(to)
    // Back where it began: the saved width stands, which a narrow window may be holding back.
    else panel?.style.setProperty('--assistant-width', widthStyle(width))
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const step = event.shiftKey ? BIG_STEP : STEP
    const next =
      event.key === 'ArrowLeft'
        ? shown + step
        : event.key === 'ArrowRight'
          ? shown - step
          : event.key === 'Home'
            ? PANEL_MIN
            : event.key === 'End'
              ? panelMax(room)
              : null
    if (next === null) return
    event.preventDefault()
    onResize(clampWidth(next, room))
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the assistant"
      aria-controls={panel?.id}
      aria-valuemin={PANEL_MIN}
      aria-valuemax={panelMax(room)}
      aria-valuenow={shown}
      aria-valuetext={`${shown} pixels wide`}
      tabIndex={0}
      title="Drag to resize; double-click for the first width"
      // The person's own layout: the bridge's click and fill leave it alone (#254).
      data-agent-user-only=""
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onDragEnd}
      onPointerCancel={onDragEnd}
      onLostPointerCapture={onDragEnd}
      onDoubleClick={() => onResize(PANEL_DEFAULT)}
      onKeyDown={onKeyDown}
      className="group absolute inset-y-0 left-0 z-10 hidden w-2 -translate-x-1/2 cursor-col-resize touch-none outline-none md:block pointer-coarse:w-5"
    >
      <span
        aria-hidden="true"
        className="absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 bg-transparent transition-colors group-hover:bg-primary/60 group-focus-visible:bg-primary group-active:bg-primary motion-reduce:transition-none"
      />
    </div>
  )
}
