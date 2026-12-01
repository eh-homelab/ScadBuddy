import { expect, test } from '@playwright/test'
import { PAGES } from './pages'

// #9085, #3747 — the shell's <main> clips its page (`overflow-hidden`, kept for #6704), so a
// page scrolls only through a scroll box of its own. A page without one shows its top and
// hides the rest. On a short window, no element of any routed page may reach below <main>
// unless a scroll box inside <main> holds it.
test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack is covered by real-backend.spec.ts')

test.use({ viewport: { width: 1280, height: 400 } })

for (const path of PAGES) {
  test(`${path} can be scrolled to its end`, async ({ page }) => {
    await page.goto(path)
    await expect(page).toHaveTitle(/^\S.* · ScadBuddy$/)
    await page.waitForLoadState('networkidle')
    const unreachable = await page.locator('#main').evaluate((main) => {
      const view = main.ownerDocument.defaultView!
      const styleOf = (node: typeof main) => view.getComputedStyle(node)
      const end = main.getBoundingClientRect().bottom + 1
      const found: string[] = []
      for (const el of main.querySelectorAll('*')) {
        const rect = el.getBoundingClientRect()
        if (rect.width <= 1 || rect.height <= 1) continue
        let bottom = rect.bottom
        let held = false
        for (let up = el.parentElement; up && up !== main; up = up.parentElement) {
          const style = styleOf(up)
          if (style.position === 'fixed') {
            held = true
            break
          }
          if (style.overflowY === 'visible') continue
          if ((style.overflowY === 'auto' || style.overflowY === 'scroll') && up.scrollHeight > up.clientHeight) {
            held = true
            break
          }
          bottom = Math.min(bottom, up.getBoundingClientRect().bottom)
        }
        if (held || styleOf(el).position === 'fixed' || bottom <= end) continue
        const name = el.getAttribute('aria-label') ?? el.textContent?.trim().slice(0, 40) ?? ''
        found.push(`<${el.tagName.toLowerCase()}> ${name}`)
        if (found.length === 3) break
      }
      return found
    })
    expect(unreachable, 'below <main> with no scroll box: give the page a root `h-full overflow-y-auto`').toEqual([])
  })
}
