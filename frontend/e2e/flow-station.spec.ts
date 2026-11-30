import { expect, test } from '@playwright/test'

// #8062 — a station: the open tasks of one place, and a scan that answers one of them. The
// msw seed (`src/mocks/features/tasks.ts`) holds a scan task at the Workshop (place L-1) that
// expects S-9.

const WORKSHOP = '62620003-0000-4000-8000-000000000001'

test.describe('flow station (#8062)', () => {
  test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack is covered by its own specs')

  test('a scan at the station fills the task and sends the answer by itself (#8787)', async ({ page }) => {
    await page.goto(`/station/${WORKSHOP}`)
    const task = page.getByRole('region', { name: 'Shelve the new spool' })
    await expect(task).toBeVisible()
    await expect(task).toContainText('Scan the gold spool')

    const scan = page.getByRole('textbox', { name: 'Scan a code' })
    await expect(scan).toBeFocused()
    await scan.fill('S-9')
    await scan.press('Enter')

    // S-9 matches the task's only required field, so the answer sends itself: no Answer click.
    await expect(page.getByRole('region', { name: 'Shelve the new spool' })).toHaveCount(0)
    await expect(page.getByText('No open tasks here.')).toBeVisible()
  })

  test('a camera read at the station fills the task (#8550)', async ({ page }) => {
    // The page's camera and `BarcodeDetector`, faked: every frame reads a spool label's address.
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => new (globalThis as unknown as { MediaStream: new () => unknown }).MediaStream() } })
      ;(globalThis as unknown as { BarcodeDetector: unknown }).BarcodeDetector = class {
        static getSupportedFormats() {
          return Promise.resolve(['qr_code'])
        }
        detect() {
          return Promise.resolve([{ rawValue: 'https://sb.example.com/x/s-09', format: 'qr_code' }])
        }
      }
    })
    await page.goto(`/station/${WORKSHOP}`)
    const task = page.getByRole('region', { name: 'Shelve the new spool' })
    await expect(task).toBeVisible()
    const box = page.locator('form').filter({ has: page.getByRole('textbox', { name: 'Scan a code' }) })
    const answered = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith('/answer'))
    await box.getByRole('button', { name: 'Scan' }).click()
    // The read matches the task's only required field, so the answer sends by itself (#8787)
    // and the task closes. The filled field and its "Fits" check can be gone before a test
    // sees them (#8906, #8952), so the test checks the answer the read sent (#8965): the
    // label's address `s-09` goes as its canonical code.
    expect((await answered).postDataJSON()).toEqual({ answer: { spool: 'S-9' } })
    await expect(page.getByRole('region', { name: 'Shelve the new spool' })).toHaveCount(0)
    await expect(page.getByText('No open tasks here.')).toBeVisible()
  })

  test('an NFC read fills a task field from its own Scan button (#8550)', async ({ page }) => {
    // Web NFC, faked: `window.tapTag(url)` is a tag with one URL record held to the phone.
    await page.addInitScript(() => {
      const readers: EventTarget[] = []
      class FakeReader extends EventTarget {
        scan() {
          readers.push(this)
          return Promise.resolve()
        }
      }
      ;(globalThis as unknown as { NDEFReader: unknown }).NDEFReader = FakeReader
      ;(globalThis as unknown as { tapTag: (url: string) => void }).tapTag = (url) => {
        const bytes = new TextEncoder().encode(url)
        const event = Object.assign(new Event('reading'), {
          serialNumber: '04:aa:bb:cc',
          message: { records: [{ recordType: 'url', data: new DataView(bytes.buffer) }] },
        })
        for (const reader of readers) reader.dispatchEvent(event)
      }
    })
    await page.goto(`/station/${WORKSHOP}`)
    const task = page.getByRole('region', { name: 'Shelve the new spool' })
    await task.getByRole('button', { name: 'Scan' }).click()
    await expect(task.getByText('Hold a tag to the phone.')).toBeVisible()
    await page.evaluate(() => (globalThis as unknown as { tapTag: (url: string) => void }).tapTag('https://sb.example.com/x/S-9'))
    await expect(task.getByRole('textbox', { name: /^Spool/ })).toHaveValue('S-9')
  })

  test('a code no task waits for says so and keeps the task', async ({ page }) => {
    await page.goto(`/station/${WORKSHOP}`)
    const scan = page.getByRole('textbox', { name: 'Scan a code' })
    await scan.fill('S-10')
    await scan.press('Enter')
    await expect(page.getByRole('alert').filter({ hasText: 'No task here waits for S-10.' })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Shelve the new spool' })).toBeVisible()
  })
})
