/**
 * #11491 — the assistant panel's width beside the page (from `md` up), as the person last set
 * it in this browser. Below `md` the panel lies over the page and has the width its classes give.
 */
export const PANEL_DEFAULT = 380
export const PANEL_MIN = 320
/**
 * What the page keeps beside the panel. Over the 360 px a dialog needs to sit beside the
 * panel rather than cover it (`lib/modal.ts` `MIN_BESIDE`), so widening never hides the chat
 * under a dialog.
 */
export const PAGE_MIN = 400

const KEY = 'scadbuddy.assistant.width'

/**
 * The widest the panel gets where it and the page share `room` pixels. Never under the first
 * width, which the panel has always had however narrow the page is.
 */
export const panelMax = (room: number): number => Math.max(PANEL_DEFAULT, Math.floor(room) - PAGE_MIN)

export const clampWidth = (width: number, room: number): number =>
  Math.round(Math.min(panelMax(room), Math.max(PANEL_MIN, width)))

/**
 * The width as CSS, held to the same maximum by the browser: a window made narrower takes
 * the room from the panel, and gives it back once it is wide again.
 */
export const widthStyle = (width: number): string =>
  `min(${width}px, max(${PANEL_DEFAULT}px, 100% - ${PAGE_MIN}px))`

export function readPanelWidth(): number {
  try {
    const saved = Number(window.localStorage.getItem(KEY))
    return Number.isFinite(saved) && saved >= PANEL_MIN ? saved : PANEL_DEFAULT
  } catch {
    // Storage that throws (blocked site data) remembers nothing.
    return PANEL_DEFAULT
  }
}

export function rememberPanelWidth(width: number): void {
  try {
    window.localStorage.setItem(KEY, String(width))
  } catch {
    // Nothing is remembered; the width still holds for this page.
  }
}
