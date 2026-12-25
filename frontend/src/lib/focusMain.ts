/**
 * Sends the focus to the page's `<main>`. It is focusable only while the focus is there (#3393): a
 * permanent tabIndex would let any click on a bare spot of the page focus it, leaving
 * document.activeElement on it instead of the body.
 */
export function focusMain(main: HTMLElement | null | undefined, options?: FocusOptions): void {
  // Already there: its blur listener is set, and another would only stack up.
  if (!main || document.activeElement === main) return
  main.tabIndex = -1
  main.addEventListener('blur', () => main.removeAttribute('tabindex'), { once: true })
  main.focus(options)
}
