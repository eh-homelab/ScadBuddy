import { expect, test } from '@playwright/test'

// Settings search against the msw API: a result opens its section and focuses the control,
// and the field leaves no sideways scroll on a phone.

test.describe('settings search', () => {
  test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack is covered by real-backend.spec.ts')

  test('Enter on a result focuses the setting', async ({ page }) => {
    await page.goto('/settings/library')
    await page.getByRole('combobox', { name: 'Search settings' }).fill('bambuddy url')
    await expect(page.getByRole('listbox').getByRole('option').first()).toContainText('Bambuddy URL')
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/\/settings\/general#connection$/)
    await expect(page.locator('#bambuddy-url')).toBeFocused()
    await expect(page.locator('#bambuddy-url')).toHaveAttribute('data-search-hit', '')
    await expect(page.getByRole('navigation', { name: 'Settings areas' })).toBeVisible()
  })

  test('has no sideways scroll at 390 px, with results or without', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/settings/general')
    const overflow = () => page.locator('html').evaluate((root) => root.scrollWidth > root.clientWidth)
    await expect(page.getByRole('combobox', { name: 'Search settings' })).toBeVisible()
    expect(await overflow()).toBe(false)
    await page.getByRole('combobox', { name: 'Search settings' }).fill('render')
    await expect(page.getByRole('listbox')).toBeVisible()
    expect(await overflow()).toBe(false)
  })

  // A control low in a section taller than the pane stays on screen once the section nav's
  // follow has run its course (SETTLE_MS in sectionNav.ts).
  for (const [name, route] of [
    ['from another section of the same area', '/settings/library#git-remote'],
    ['from an area not yet mounted', '/settings/general'],
  ] as const) {
    test(`keeps a low control in view at 390x844, ${name}`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 })
      await page.goto(route)
      await page.getByRole('combobox', { name: 'Search settings' }).fill('render queue max')
      await expect(page.getByRole('listbox').getByRole('option').first()).toContainText('Refuse renders past this many waiting')
      await page.keyboard.press('Enter')
      const control = page.locator('#setting-render_queue_max')
      await expect(control).toBeFocused()
      await page.waitForTimeout(4600)
      await expect(control).toBeInViewport()
    })
  }
})
