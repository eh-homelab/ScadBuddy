import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { PAGES } from './pages'

// #2454 review — every routed page names its tab from its <h1> (usePageTitle). A page
// with no <h1> inside <main> would quietly get the bare "ScadBuddy" title: one per route
// of App.tsx, with the fixtures the other specs use.
test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack is covered by real-backend.spec.ts')

/**
 * #6399 — the tab title leads with what waits on the person, "(2) Parts · ScadBuddy": the mocks
 * hold an agent's requested run grant and a requested standing grant.
 */
const waiting = (title: string) => new RegExp(`^(\\(\\d+\\) )?${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)

for (const path of PAGES) {
  test(`${path} names its tab from its heading`, async ({ page }) => {
    await page.goto(path)
    await expect(page).toHaveTitle(/^\S.* · ScadBuddy$/)
  })
}

test('/orders/profit is the profit report, not an order', async ({ page }) => {
  await page.goto('/orders/profit')
  await expect(page).toHaveTitle(waiting('Profit by model · ScadBuddy'))
})

test('/history/queue/260 is the queue item, not a print', async ({ page }) => {
  await page.goto('/history/queue/260')
  await expect(page).toHaveTitle(waiting('Bracket.gcode.3mf · ScadBuddy'))
})

test('/orders/parts opens the Inventory on the Hardware kind, not an order (#7067, #6949)', async ({ page }) => {
  await page.goto('/orders/parts')
  await expect(page).toHaveURL(/\/inventory\?kind=hardware$/)
  await expect(page).toHaveTitle(waiting('Inventory · ScadBuddy'))
})

test('/filament/scan opens the Scan mode at /scan (#7273)', async ({ page }) => {
  await page.goto('/filament/scan')
  await expect(page).toHaveURL(/\/scan$/)
  await expect(page).toHaveTitle(waiting('Scan · ScadBuddy'))
})

test('covers every route App.tsx declares', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
  // Only literal path="…" routes are seen here, so a path={…} fails the check (#3394).
  // A tripwire for App.tsx's own form, not a parser: a route spread from props
  // (<Route {...props}>) or declared in a route-config object would still slip past it.
  // The index route is '/', which PAGES lists.
  expect(app, 'declare each route with a literal path="…"').not.toMatch(/\bpath=\{/)
  const routes = [...app.matchAll(/path="([^"]+)"/g)].map((m) => m[1]!).filter((p) => p !== '*')
  const pattern = (route: string) =>
    new RegExp(`^/${route.replace(/:[a-zA-Z]+/g, '[^/]+').replace(/\/\*$/, '(/.*)?')}$`)
  const missing = routes.filter((route) => !PAGES.some((path) => pattern(route).test(path)))
  expect(missing, 'add a page for each new route').toEqual([])
})
