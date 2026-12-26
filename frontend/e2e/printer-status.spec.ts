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

test('an agent changes the page while it is open, and it goes back', async ({ page }) => {
  const agent = (tool: string, args: unknown = {}) =>
    page.evaluate(
      ([name, input]) =>
        (globalThis as unknown as { __scadbuddyBridge: { call: (name: string, args: unknown) => Promise<unknown> } }).__scadbuddyBridge.call(
          name as string,
          input,
        ),
      [tool, args] as const,
    )
  await page.goto('/printers/status')
  const button = row(page, PAUSED).getByRole('button')
  await expect(button).toBeVisible()
  expect(await agent('get_gooey_page')).toMatchObject({
    ok: true,
    result: { surface: 'printers', changed: false, markup: expect.stringContaining('Name="Open"'), values: { Printers: expect.any(Array) } },
  })

  // One element of each printer's row: the program runs on, so its button still opens the printer.
  const markup = (inner: string) =>
    `<Gooey xmlns="wonderforge.io/gooey/2026" xmlns:serve="wonderforge.io/gooey/serve">${inner}</Gooey>`
  expect(await agent('change_gooey_page', {
    element: 'Activity', markup: markup('<Text Name="Activity" Style="{{.State}}">Now: {{.Activity}}</Text>'),
  })).toEqual({ ok: true, result: { changed: true } })
  await expect(row(page, PAUSED).getByText('Now: Paused')).toBeVisible()
  await expect(page.getByText('An agent changed this page in this tab.')).toBeVisible()
  const read = page.waitForRequest((request) => request.url().endsWith('/api/v1/print/printers/now'))
  await page.getByRole('button', { name: 'Read again' }).click()
  await read
  await expect(row(page, PAUSED).getByText('Now: Paused')).toBeVisible()

  // What Gooey refuses says why, and changes nothing.
  expect(await agent('change_gooey_page', { markup: markup('<Canvas/>') })).toMatchObject({
    ok: false, error: { code: 'failed', message: expect.stringContaining('Canvas') },
  })
  await expect(row(page, PAUSED).getByText('Now: Paused')).toBeVisible()

  await page.getByRole('button', { name: 'Put it back' }).click()
  await expect(row(page, PAUSED).getByText('Now: Paused')).toBeHidden()
  await expect(row(page, PAUSED).getByText('Paused')).toBeVisible()
  await expect(page.getByText('An agent changed this page in this tab.')).toBeHidden()
  await button.click()
  await expect(page).toHaveURL(/\/printers\/00000000-0000-4000-8000-000000000001$/)
  await expect.poll(() => agent('get_gooey_page')).toMatchObject({ ok: false, error: { code: 'unavailable' } })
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

// #11910 — the same program draws the printers' notices in the bell, on any page.
test('the bell shows the prints that run, and opens a printer', async ({ page }) => {
  await page.goto('/library')
  const wasm: string[] = []
  page.on('request', (request) => {
    if (request.url().includes('pages.wasm')) wasm.push(request.url())
  })
  await page.getByRole('button', { name: /^Activity/ }).click()
  const notices = page.getByRole('dialog').getByRole('list').filter({ has: page.getByText(`${PAUSED}: Paused`) })
  await expect(notices.getByRole('listitem')).toHaveCount(2)
  const paused = notices.getByRole('listitem').first()
  await expect(paused).toContainText(`${PAUSED}: Paused`)
  await expect(paused).toContainText('Spaghetti detected: check the print. HMS 0C008042 (serious)')
  await expect(paused.getByRole('progressbar', { name: 'Bracket' })).toHaveAttribute('aria-valuenow', '32')
  const printing = notices.getByRole('listitem').nth(1)
  await expect(printing).toContainText(`${PRINTING}: Printing`)
  await expect(printing).toContainText('Layer 40/79 · 54m left')
  expect(wasm).toHaveLength(1)

  await paused.getByRole('button', { name: `Open ${PAUSED}` }).click()
  await expect(page).toHaveURL(/\/printers\/00000000-0000-4000-8000-000000000001$/)
  await expect(page.getByRole('dialog')).toBeHidden()
})
