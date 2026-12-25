import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

/** How far from the end still counts as at the end, in pixels. */
const NEAR_END = 24

/**
 * #11663, #11673 — keeps a scrolled pane of messages on its newest one, at the end, unless the person scrolled up; then what
 * they read stays in place as older messages come in above it. `shown` is what the pane shows, by identity. `scroller` goes on the
 * pane, and `content` on the element that holds its messages, when one can grow by itself (a result opened at the end is then
 * read, not scrolled away).
 *
 * `atEnd` is false while the person reads further up, and while the pane is hidden: it has no height to scroll then. Nobody sees
 * the newest message in either.
 */
export function useStayAtEnd(shown: unknown) {
  const scroller = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  // The pixels below the pane's view; null is at the end.
  const below = useRef<number | null>(null)
  const [visible, setVisible] = useState(true)
  const [up, setUp] = useState(false)

  useLayoutEffect(() => {
    const el = scroller.current
    if (el) el.scrollTop = below.current === null ? el.scrollHeight : el.scrollHeight - el.clientHeight - below.current
  }, [shown])

  const onScroll = useCallback(() => {
    const el = scroller.current
    if (!el?.clientHeight) return
    const gap = el.scrollHeight - el.clientHeight - el.scrollTop
    below.current = gap < NEAR_END ? null : gap
    setUp(gap >= NEAR_END)
  }, [])

  useEffect(() => {
    const el = scroller.current
    if (!el) return
    const observer = new ResizeObserver((entries) => {
      const pane = entries.find((entry) => entry.target === el)
      if (!pane) return onScroll()
      setVisible(pane.contentRect.height > 0)
      if (below.current === null) el.scrollTop = el.scrollHeight
    })
    observer.observe(el)
    if (content.current) observer.observe(content.current)
    return () => observer.disconnect()
  }, [onScroll])

  const toEnd = useCallback(() => {
    below.current = null
    setUp(false)
  }, [])
  return { scroller, content, onScroll, atEnd: visible && !up, toEnd }
}
