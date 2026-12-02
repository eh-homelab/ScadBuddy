import { useEffect, type RefObject } from 'react'
import { useLocation } from 'react-router'
import { sectionId } from './areas'

/** How long a deep link keeps its section in view while the sections above it load (#2345). */
export const SETTLE_MS = 4000
/** Room left above a section scrolled to. */
const GAP = 8

/**
 * Scrolls only `pane` so `target` sits just under `nav` (a sticky bar at the pane's top), or
 * under the pane's top with none (#2345). `scrollIntoView` scrolls every scrollable ancestor,
 * the window too, which pushed the app header off the screen.
 */
export function scrollPaneTo(pane: HTMLElement, nav: HTMLElement | null, target: HTMLElement): void {
  const top =
    target.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop - (nav?.offsetHeight ?? 0) - GAP
  const next = Math.max(0, top)
  if (typeof pane.scrollTo === 'function') pane.scrollTo({ top: next })
  else pane.scrollTop = next
}

/**
 * Shows section `id` in the pane; false when it is not there. When focus already sits on a
 * control inside the section (a search hit's), the pane follows that control, not the section's top.
 */
function showSection(pane: HTMLElement | null, id: string): boolean {
  const target = document.getElementById(id)
  if (!pane || !target) return false
  const active = document.activeElement
  const inside = active instanceof HTMLElement && active !== target && target.contains(active) && active.id !== `${id}-heading`
  scrollPaneTo(pane, null, inside ? active : target)
  return true
}

/**
 * #2345 — a deep link to a section (`#<section>`) scrolls only the pane to it, and keeps it
 * in view while the sections above it finish loading, until the reader scrolls.
 */
export function useSectionNav(pane: RefObject<HTMLElement | null>, loaded: boolean): void {
  const { hash } = useLocation()

  useEffect(() => {
    if (!loaded || hash.length < 2) return
    const id = sectionId(hash)
    const element = pane.current
    if (!showSection(element, id)) return
    const content = element?.lastElementChild
    if (!element || !content || typeof ResizeObserver === 'undefined') return
    // The sections above it load on their own and push it down: follow it until the
    // reader takes over, or a short while has passed.
    const observer = new ResizeObserver(() => showSection(element, id))
    observer.observe(content)
    const stop = () => observer.disconnect()
    const timer = window.setTimeout(stop, SETTLE_MS)
    const events = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const
    for (const name of events) element.addEventListener(name, stop, { once: true, passive: true })
    return () => {
      stop()
      window.clearTimeout(timer)
      for (const name of events) element.removeEventListener(name, stop)
    }
  }, [loaded, hash, pane])
}
