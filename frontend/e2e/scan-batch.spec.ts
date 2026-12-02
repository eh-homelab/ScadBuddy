import { expect, test, type Page } from '@playwright/test'

// #9484 — the scan page's batch mode on a phone: tap a box of Bambu tags, review the list,
// make the spools and put them on a draft invoice. The msw mock (`src/mocks/features/filament/tags.ts`
// `BATCH_TAGS`) knows three tags: two of one Jade White tray, and a black one whose read names
// spool #4 as a candidate. The draft invoice US-452318 is the purchasing mock's.

const tap = (page: Page, uid: string) => page.evaluate((serial) => (globalThis as unknown as { tapTag: (uid: string) => void }).tapTag(serial), uid)

test.describe('scan batch (#9484)', () => {
  test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack is covered by its own specs')
  test.use({ viewport: { width: 390, height: 844 } })

  test('a box of tags becomes spools on a draft invoice', async ({ page }) => {
    // Web NFC, faked: `window.tapTag(uid)` is a Bambu tag (no NDEF records) held to the phone.
    await page.addInitScript(() => {
      const readers: EventTarget[] = []
      class FakeReader extends EventTarget {
        scan() {
          readers.push(this)
          return Promise.resolve()
        }
      }
      ;(globalThis as unknown as { NDEFReader: unknown }).NDEFReader = FakeReader
      ;(globalThis as unknown as { tapTag: (uid: string) => void }).tapTag = (uid) => {
        const event = Object.assign(new Event('reading'), { serialNumber: uid, message: { records: [] } })
        for (const reader of readers) reader.dispatchEvent(event)
      }
    })
    await page.goto('/scan')
    await page.getByRole('button', { name: 'Batch' }).click()

    const scanned = page.getByRole('list', { name: 'Scanned items' })
    await tap(page, '04:b1:00:00:00:00:01')
    await expect(scanned.getByRole('listitem')).toHaveCount(1)
    await tap(page, '04:b1:00:00:00:00:02')
    await expect(scanned.getByText('2 of 2 tags')).toBeVisible()
    await tap(page, '04:b2:00:00:00:00:01')
    await expect(scanned.getByRole('listitem')).toHaveCount(2)
    await page.getByRole('button', { name: 'Stop' }).click()
    await expect(page.getByText('2 scanned. Is that the count?')).toBeVisible()

    // A reload keeps the batch on this device.
    await page.reload()
    await expect(page.getByText('2 scanned. Is that the count?')).toBeVisible()
    await page.getByRole('button', { name: 'Yes' }).click()

    const batch = page.getByRole('list', { name: 'Batch' })
    await expect(batch.getByText('May be spool #4')).toBeVisible()
    await page.getByRole('checkbox', { name: 'Select all' }).check()
    await page.getByRole('button', { name: 'Make spools' }).click()
    await expect(page.getByText('Make 2 new spools; 1 may be spools you have.')).toBeVisible()
    await page.getByRole('button', { name: 'Make them anyway' }).click()
    await page.getByRole('button', { name: 'Back to the batch' }).click()
    await expect(batch.getByText(/Made spool #\d+/)).toHaveCount(2)

    await page.getByRole('checkbox', { name: 'Select all' }).check()
    await page.getByRole('button', { name: 'Add to invoice' }).click()
    await page.getByRole('searchbox', { name: 'Find an invoice' }).fill('US-452318')
    await page.getByRole('list', { name: 'Invoices' }).getByRole('button', { name: /US-452318/ }).click()
    const lines = page.getByRole('table', { name: 'New lines' })
    await expect(lines).toBeVisible()
    const split = page.getByLabel('Split a line')
    const jade = await split.locator('option', { hasText: 'PLA Basic Jade White' }).getAttribute('value')
    await split.selectOption(jade!)
    await page.getByRole('button', { name: 'Save' }).click()
    await expect(page.getByRole('link', { name: 'Open invoice US-452318' })).toBeVisible()
  })
})
