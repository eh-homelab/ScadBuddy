import { expect, test, type Page } from '@playwright/test'

// #11784 — the printer status page: the Gooey program (tools/go/gooeypages) runs in the page
// under the page's CSP (vite.config.ts serves PAGE_CSP) and reads the msw API's printers
// (`src/mocks/features/printersNow.ts`).
test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack is covered by real-backend.spec.ts')

const PAUSED = '3DP-31B-598'
const PRINTING = '3DP-77A-114'

/** One printer's row of the page. */
function row(page: Page, name: string) {
  return page.getByRole('listitem').filter({ has: page.getByRole('button', { name: `Open ${name}` }) })
}

test('shows each printer, and opens one', async ({ page }) => {
  const problems: string[] = []
  page.on('pageerror', (error) => problems.push(error.message))
  await page.goto('/printers/status')
  const paused = row(page, PAUSED)
  await expect(paused.getByText('Paused')).toBeVisible()
  await expect(paused.getByRole('progressbar', { name: 'Bracket' })).toHaveAttribute('aria-valuenow', '32')
  await expect(paused.getByText('Layer 9/90 · 1h 21m left')).toBeVisible()
  await expect(paused.getByText(/Spaghetti detected: check the print\. HMS 0C008042 \(serious\)/)).toBeVisible()
  await expect(row(page, PRINTING).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '66')
  await expect(page.getByText(/^Read at \d/)).toBeVisible()

  await paused.getByRole('button', { name: `Open ${PAUSED}` }).click()
  await expect(page).toHaveURL(/\/printers\/00000000-0000-4000-8000-000000000001$/)
  await expect(page.getByRole('region', { name: PAUSED, exact: true })).toBeVisible()

  // Back to it: the program still runs, and the page opens again.
  await page.goBack()
  await expect(paused.getByText('Paused')).toBeVisible()
  expect(problems).toEqual([])
})

test('reads again when asked', async ({ page }) => {
  await page.goto('/printers/status')
  await expect(page.getByText(/^Read at \d/)).toBeVisible()
  const read = page.waitForRequest((request) => request.url().endsWith('/api/v1/print/printers/now'))
  await page.getByRole('button', { name: 'Read again' }).click()
  await read
})

test('fits a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/printers/status')
  await expect(row(page, PAUSED).getByText('Paused')).toBeVisible()
  // As `phone-width.spec.ts`: a string, as this project's types have no DOM.
  const wide = await page.evaluate(`[document.documentElement, ...document.querySelectorAll('[class~="overflow-y-auto"]')]
    .filter((el) => el.scrollWidth > el.clientWidth + 1)
    .map((el) => el.className)`)
  expect(wide).toEqual([])
})
