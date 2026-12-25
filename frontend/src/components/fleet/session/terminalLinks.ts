import { WebLinksAddon } from '@xterm/addon-web-links'
import type { Terminal } from '@xterm/xterm'

/** How far, in CSS pixels, the pointer may move between its press and its release and still be a click. */
const CLICK_PX = 4

/**
 * #11806 — a click or a tap on a link in the terminal opens it in a new tab: a URL in the text, and
 * a link the program itself marks (OSC 8, http and https alone). Such a link's text may be
 * anything, so its address is the terminal's tooltip while the pointer is on it. A drag over a link
 * copies, as elsewhere, and opens nothing. Answers what takes its listener off again.
 */
export function openLinks(term: Terminal, container: HTMLElement): () => void {
  let from: { x: number; y: number } | undefined
  const pressed = (event: MouseEvent) => {
    from = { x: event.clientX, y: event.clientY }
  }
  container.addEventListener('mousedown', pressed, true)
  const activate = (event: MouseEvent, uri: string) => {
    if (event.button !== 0 || !from || Math.hypot(event.clientX - from.x, event.clientY - from.y) > CLICK_PX) return
    window.open(uri, '_blank', 'noopener,noreferrer')
  }
  const hover = (_event: MouseEvent, uri: string) => {
    container.title = uri
  }
  const leave = () => container.removeAttribute('title')
  term.options.linkHandler = { activate, hover, leave }
  term.loadAddon(new WebLinksAddon(activate, { hover, leave }))
  return () => container.removeEventListener('mousedown', pressed, true)
}
