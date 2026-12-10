import { expect, test, type Download, type FrameLocator, type Page } from '@playwright/test'
import { bambuddyFrame } from './bambuddyFrame'

/**
 * Downloads, at the top level and inside Bambuddy's External Link frame. That frame is
 * sandboxed without `allow-downloads`, so Chromium silently drops a download started
 * in it; `lib/embed.ts` saves from a blank popup that escapes the sandbox instead.
 */
test.describe('downloads', () => {
  test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack is covered by real-backend.spec.ts')

  async function generate(app: FrameLocator | Page) {
    await expect(app.getByTestId('bbox-readout')).toBeVisible({ timeout: 15_000 })
    await app.getByTestId('generate').click()
    await expect(app.getByText(/^Saved /)).toBeVisible()
  }

  test('downloads the 3MF at the top level', async ({ page }) => {
    await page.goto('/m/name-keychain')
    await generate(page)
    const download = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Download 3MF' }).click()
    expect((await download).suggestedFilename()).toMatch(/^name-keychain-[0-9a-f]+\.3mf$/)
  })

  test('downloads the 3MF inside Bambuddy’s sandboxed frame', async ({ page, baseURL }) => {
    const frame = await framed(page, baseURL)
    await generate(frame)

    // The popup's download listener is attached in the `page` handler itself. Awaiting
    // the popup first and then calling `waitForEvent` loses a race: with a fast fetch
    // the download starts about 40 ms after the popup opens, before the test's next
    // call reaches the browser, and then the popup closes with no listener (#5329, CI
    // trace of 58f6c54).
    const download = new Promise<Download>((resolve) => page.context().once('page', (popup) => popup.once('download', resolve)))
    await frame.getByRole('button', { name: 'Download 3MF' }).click()
    expect((await download).suggestedFilename()).toMatch(/^name-keychain-[0-9a-f]+\.3mf$/)
  })

  test('says to allow pop-ups when the frame’s popup is blocked', async ({ page, baseURL }) => {
    const frame = await framed(page, baseURL)
    await generate(frame)
    // A popup blocker: window.open answers null.
    const app = page.frames().find((candidate) => candidate.url().includes('/m/name-keychain'))
    if (!app) throw new Error('the ScadBuddy frame is not loaded')
    await app.evaluate('window.open = () => null')

    await frame.getByRole('button', { name: 'Download 3MF' }).click()
    await expect(frame.getByRole('alert')).toContainText('Allow pop-ups')
  })

  test('downloads the project for the printer at the top level', async ({ page }) => {
    await page.goto('/m/name-keychain')
    await generate(page)
    const download = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Download for printer' }).click()
    expect((await download).suggestedFilename()).toMatch(/^name-keychain-[0-9a-f]+-printer\.3mf$/)
  })

  test('offers both downloads for a saved output after a reload, with no Generate (#10192)', async ({ page }) => {
    await page.goto('/m/name-keychain')
    await generate(page)
    await page.reload()
    await expect(page.getByTestId('bbox-readout')).toBeVisible({ timeout: 15_000 })

    const printer = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Download for printer' }).click()
    expect((await printer).suggestedFilename()).toMatch(/^name-keychain-[0-9a-f]+-printer\.3mf$/)
    const file = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Download 3MF' }).click()
    expect((await file).suggestedFilename()).toMatch(/^name-keychain-[0-9a-f]+\.3mf$/)
  })

  test('downloads both ways from a History row (#10192)', async ({ page }) => {
    await page.goto('/m/name-keychain/history')
    const row = page.getByTestId('output-actions').first()
    const printer = page.waitForEvent('download')
    await row.getByRole('button', { name: 'Download for printer' }).click()
    expect((await printer).suggestedFilename()).toMatch(/^name-keychain-[0-9a-f]+-printer\.3mf$/)
    const file = page.waitForEvent('download')
    await row.getByRole('button', { name: 'Download 3MF' }).click()
    expect((await file).suggestedFilename()).toMatch(/^name-keychain-[0-9a-f]+\.3mf$/)
  })

  test('downloads for the printer from a History row inside Bambuddy’s sandboxed frame (#10192)', async ({
    page,
    baseURL,
  }) => {
    const frame = await bambuddyFrame(page, baseURL, '/m/name-keychain/history')
    const row = frame.getByTestId('output-actions').first()
    await expect(row).toBeVisible({ timeout: 15_000 })
    // The listener goes on in the `page` handler itself, as in the test above (#5329).
    const download = new Promise<Download>((resolve) => page.context().once('page', (popup) => popup.once('download', resolve)))
    await row.getByRole('button', { name: 'Download for printer' }).click()
    expect((await download).suggestedFilename()).toMatch(/^name-keychain-[0-9a-f]+-printer\.3mf$/)
  })

  const framed = (page: Page, baseURL: string | undefined) => bambuddyFrame(page, baseURL, '/m/name-keychain')
})
