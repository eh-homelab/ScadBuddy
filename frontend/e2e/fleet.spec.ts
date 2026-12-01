import { expect, test } from '@playwright/test'

test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack is covered by real-backend.spec.ts')

// #9085 — the shell's <main> clips its page, so the page must scroll itself, or the
// sessions below the fold cannot be reached.
test('the fleet page scrolls with the wheel', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 400 })
  await page.goto('/fleet')
  await expect(page.getByRole('list', { name: 'Sessions' })).toBeVisible()
  const scroller = page.getByTestId('fleet-page')
  await expect.poll(() => scroller.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
  const box = (await scroller.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + 50)
  await page.mouse.wheel(0, 400)
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
})
