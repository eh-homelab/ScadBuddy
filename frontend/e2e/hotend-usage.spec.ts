import { expect, test, type Page } from '@playwright/test'

// #2170 — the Printers page's Hotend usage: each rack hotend's serial, wear and loaded filament, and
// every spool that ran through it. msw-backed (`src/mocks/features/rack.ts`): each printer is
// read by its registry id (#10307); the row that links Bambuddy printer 1 has a rack, the
// others none.
test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack is covered by real-backend.spec.ts')

async function openHotendUsage(page: Page) {
  await page.goto('/printers#hotend-usage')
  const rack = page.getByRole('region', { name: 'Hotend usage for 3DP-31B-598' })
  // The page scrolls the section into view itself.
  await expect(rack).toBeInViewport()
  return rack
}

for (const { name, viewport } of [
  { name: 'desktop', viewport: { width: 1280, height: 900 } },
  { name: 'phone', viewport: { width: 390, height: 844 } },
]) {
  test.describe(`at ${name} width`, () => {
    test.use({ viewport })

    test('each hotend shows its serial, wear, loaded filament and spool history', async ({ page }) => {
      const rack = await openHotendUsage(page)

      const used = rack.getByRole('listitem', { name: 'Position 2' })
      await expect(used).toContainText('Serial TEST-HOTEND-17')
      await expect(used).toContainText('12%')
      await expect(used.getByRole('img', { name: 'Bambu PLA Basic #3F8E43' })).toBeVisible()
      const spools = used.getByRole('list', { name: 'Spools run through position 2' })
      await expect(spools.getByRole('listitem')).toHaveText([/Bambu PLA Basic Mistletoe Green\s*×9 · 412 g/, /Inland PLA Black\s*×5 · 180 g/])

      // The mount that said "N/A": no serial, nothing loaded, no history.
      const empty = rack.getByRole('listitem', { name: 'Position 4' })
      await expect(empty).toContainText('No serial reported')
      await expect(empty).toContainText('Nothing loaded')
      // 128 is not a percentage.
      await expect(rack.getByRole('listitem', { name: 'Position 6' })).toContainText('not reported')

      // The printer with no rack is left out, and nothing alerts about it (#2102).
      await expect(page.getByRole('region', { name: 'Hotend usage for 3DP-77A-114' })).toHaveCount(0)
      await expect(page.getByText(/Hotend usage could not be read/)).toHaveCount(0)

      // Nothing runs off the side of the page.
      const overflow = await page.evaluate<number>(
        'document.documentElement.scrollWidth - document.documentElement.clientWidth',
      )
      expect(overflow).toBeLessThanOrEqual(0)

      await rack.screenshot({ path: test.info().outputPath(`hotend-usage-${name}.png`) })
      await page.screenshot({ path: test.info().outputPath(`hotend-usage-${name}-page.png`) })
    })
  })
}
