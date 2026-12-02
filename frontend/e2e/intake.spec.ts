import { expect, test, type Page } from '@playwright/test'

// #9484 — the intake flow on the scan page, on a phone: start it, scan a box of Bambu tags into
// its scan list, confirm the count, make the spools, skip their places and end. The msw mock
// (`src/mocks/features/intake.ts`) plays the flow's questions; `src/mocks/features/filament/tags.ts`
// `BATCH_TAGS` knows three tags: two of one Jade White tray, and a black one.

const tap = (page: Page, uid: string) => page.evaluate((serial) => (globalThis as unknown as { tapTag: (uid: string) => void }).tapTag(serial), uid)

test.describe('intake (#9484)', () => {
  test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack is covered by its own specs')
  test.use({ viewport: { width: 390, height: 844 } })

  test('a box of tags becomes spools, from the scan page', async ({ page }) => {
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
    await page.getByRole('button', { name: 'Start intake' }).click()
    const intake = page.getByRole('region', { name: 'Intake' })
    await expect(intake.getByRole('heading', { name: 'Scan the items' })).toBeVisible()

    await intake.getByRole('button', { name: 'Scan tags' }).click()
    const scanned = intake.getByRole('list', { name: 'Scanned items' })
    await tap(page, '04:b1:00:00:00:00:01')
    await expect(scanned.getByRole('listitem')).toHaveCount(1)
    await tap(page, '04:b1:00:00:00:00:02')
    await expect(scanned.getByText('2 of 2 tags')).toBeVisible()
    await tap(page, '04:b2:00:00:00:00:01')
    await expect(scanned.getByRole('listitem')).toHaveCount(2)
    await intake.getByRole('button', { name: 'Stop' }).click()
    await expect(intake.getByText('2 items. Is that right?')).toBeVisible()
    await intake.getByRole('button', { name: 'Yes, that is right' }).click()

    // The menu: Make spools on every row is its default.
    await expect(intake.getByRole('heading', { name: 'What next?' })).toBeVisible()
    await intake.getByRole('button', { name: 'Answer' }).click()
    await expect(intake.getByRole('heading', { name: 'What next?' })).toBeVisible()
    await expect(intake.getByRole('table')).toContainText('made')

    await intake.getByRole('combobox', { name: 'Action' }).click()
    await page.getByRole('option', { name: 'Set location' }).click()
    await intake.getByRole('button', { name: 'Answer' }).click()
    for (let spool = 0; spool < 2; spool += 1) {
      await expect(intake.getByRole('heading', { name: 'Where does it go?' })).toBeVisible()
      await intake.getByRole('radio', { name: 'Skip this item' }).click()
      await intake.getByRole('button', { name: 'Answer' }).click()
    }

    await expect(intake.getByRole('heading', { name: 'What next?' })).toBeVisible()
    await intake.getByRole('combobox', { name: 'Action' }).click()
    await page.getByRole('option', { name: 'End' }).click()
    await intake.getByRole('button', { name: 'Answer' }).click()
    await expect(intake.getByText('This intake ended.')).toBeVisible()
  })
})
