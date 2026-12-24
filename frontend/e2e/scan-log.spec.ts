import { expect, test, type Page } from '@playwright/test'

// #11551 — the Scan page's log at a phone's size: each thing a read names opens its page on a tap,
// and the log is still there after Back. Web NFC is a stand-in, as no CI browser has a reader.
test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the reads are the mock spools and places')
test.use({ viewport: { width: 390, height: 844 }, hasTouch: true })

/** A minimal `NDEFReader`: `window.tapTag` is a tag held to the phone. */
async function withNfc(page: Page) {
  await page.addInitScript(() => {
    const readers = new Set<EventTarget>()
    class Reader extends EventTarget {
      scan(options?: { signal?: AbortSignal }) {
        readers.add(this)
        options?.signal?.addEventListener('abort', () => readers.delete(this))
        return Promise.resolve()
      }
    }
    const tapTag = (serialNumber: string, url?: string) => {
      const records = url ? [{ recordType: 'url', data: new DataView(new TextEncoder().encode(url).buffer) }] : []
      for (const reader of readers) reader.dispatchEvent(Object.assign(new Event('reading'), { serialNumber, message: { records } }))
    }
    Object.assign(globalThis, { NDEFReader: Reader, tapTag })
  })
}
const tap = (page: Page, serial: string, url?: string) =>
  page.evaluate(([s, u]) => (globalThis as unknown as { tapTag: (s: string, u?: string) => void }).tapTag(s!, u), [serial, url])

test('the log opens the spool, its type and its place, and is there after Back', async ({ page }) => {
  await withNfc(page)
  await page.goto('/scan')
  await page.getByTestId('scan-toggle-slot').getByRole('button', { name: 'Scan' }).tap()
  await expect(page.getByRole('button', { name: 'Scanning — hold a tag to the phone' })).toBeVisible()
  const log = page.getByRole('list', { name: "This session's reads" })
  const rows = log.getByRole('listitem')
  await tap(page, '04:0c:0c:0c:0c:0c:0c', 'https://scadbuddy.example/x/L-4?from=label')
  await expect(rows).toHaveCount(1)
  await tap(page, '04:a2:00:11:22:33:44')
  await expect(rows).toHaveCount(2)
  await tap(page, '04:a1:b2:c3:d4:e5:f6')
  await expect(rows).toHaveCount(3)

  // Every link and button of the log is a thumb's height, and nothing makes the page scroll sideways.
  const targets = await log.locator('a, button').all()
  expect(targets).toHaveLength(7)
  for (const target of targets) expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44)
  expect(await page.getByTestId('scan-page').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)

  // "Details" brings the read's card into view, under the title row.
  await rows.nth(2).getByRole('button', { name: /^Details of Place L-4/ }).tap()
  await expect(page.getByRole('region', { name: 'Place L-4' })).toBeInViewport({ ratio: 1 })

  for (const [name, path] of [
    [/^In Shelf A$/, /\/filament\/locations\//],
    [/^Type /, /\/filament\/types\//],
    [/^Spool #3$/, /\/filament\/spools\//],
  ] as const) {
    await rows.first().getByRole('link', { name }).tap()
    await expect(page).toHaveURL(path)
    await page.goBack()
    await expect(rows).toHaveCount(3)
  }
})
