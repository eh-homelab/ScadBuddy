import { expect, test, type Page } from '@playwright/test'
import { SETTLE_MS } from '../src/pages/settings/sectionNav'

// Settings search against the msw API: a result opens its page and focuses the control,
// and the field leaves no sideways scroll on a phone, where it sits in the sheet.

/** At a phone's width the search field is in the sheet the page button opens. */
async function phoneSearch(page: Page) {
  await page.getByRole('button', { name: /›/ }).click()
  return page.getByRole('dialog', { name: 'Settings' }).getByRole('combobox', { name: 'Search settings' })
}

test.describe('settings search', () => {
  test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack is covered by real-backend.spec.ts')

  test('Enter on a result focuses the setting', async ({ page }) => {
    await page.goto('/settings/library/rendering')
    await page.getByRole('combobox', { name: 'Search settings' }).fill('bambuddy url')
    await expect(page.getByRole('listbox').getByRole('option').first()).toContainText('Bambuddy URL')
    await expect(page.getByRole('listbox').getByRole('option').first()).toContainText('Bambuddy › Connection')
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/\/settings\/bambuddy\/connection#connection$/)
    await expect(page.locator('#bambuddy-url')).toBeFocused()
    await expect(page.locator('#bambuddy-url')).toHaveAttribute('data-search-hit', '')
    await expect(page.getByRole('navigation', { name: 'Settings pages' })).toBeVisible()
  })

  test('has no sideways scroll at 390 px, with results or without', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/settings/bambuddy/connection')
    const overflow = () => page.locator('html').evaluate((root) => root.scrollWidth > root.clientWidth)
    const field = await phoneSearch(page)
    await expect(field).toBeVisible()
    expect(await overflow()).toBe(false)
    await field.fill('render')
    await expect(page.getByRole('listbox')).toBeVisible()
    expect(await overflow()).toBe(false)
  })

  // A control low in a section taller than the pane stays on screen once the deep link's
  // follow has run its course (SETTLE_MS in sectionNav.ts), and the sheet closing leaves
  // the focus and the search's mark on it.
  for (const [name, route] of [
    ['from another page of the same group', '/settings/library/history#git-remote'],
    ['from a page not yet mounted', '/settings/bambuddy/connection'],
  ] as const) {
    test(`keeps a low control in view at 390x844, ${name}`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 })
      await page.goto(route)
      await (await phoneSearch(page)).fill('render queue max')
      await expect(page.getByRole('listbox').getByRole('option').first()).toContainText('Refuse renders past this many waiting')
      await page.keyboard.press('Enter')
      await expect(page.getByRole('dialog', { name: 'Settings' })).toHaveCount(0)
      const control = page.locator('#setting-render_queue_max')
      await expect(control).toBeFocused()
      // The mark outlives the sheet, which unmounts the search as it closes.
      await expect(control).toHaveAttribute('data-search-hit', '')
      await page.waitForTimeout(SETTLE_MS + 600)
      await expect(control).toBeInViewport()
    })
  }
})
