import { expect, test } from '@playwright/test'

test.describe('activity', () => {
  test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack is covered by real-backend.spec.ts')

  test('filters, opens a row, and shows Advanced', async ({ page }) => {
    // The mocks' rows are from 2026-10-09: inside the default last 7 days at this time.
    await page.clock.setFixedTime(new Date('2026-10-10T00:00:00Z'))
    await page.goto('/')
    await page.getByRole('link', { name: 'Activity' }).click()
    const box = page.getByRole('combobox', { name: 'Search activity' })
    await box.fill('status:fail')
    await expect(page.getByRole('option', { name: /Failed/ })).toBeVisible()
    await box.press('Enter')
    await expect(page).toHaveURL(/status=failed/)
    await expect(box).toHaveValue('status:failed ')
    await page.getByTestId(/activity-row-operation/).first().getByRole('button', { name: 'Import a model' }).click()
    await page.getByRole('switch', { name: 'Advanced' }).click()
    await expect(page.getByText(/op-model_import/)).toBeVisible()
  })

  test('the picker sets the range, and a legacy since link still filters', async ({ page }) => {
    await page.goto('/activity')
    await page.getByRole('button', { name: 'Last 7 days' }).click()
    await page.getByRole('button', { name: 'Last 30 days' }).click()
    await expect(page).toHaveURL(/from=now-30d/)
    await page.goto('/activity?since=24h')
    await expect(page.getByRole('button', { name: 'Last 24 hours' })).toBeVisible()
  })

  test('on a phone the bell is the way to the page, and the header fits', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/')
    // Hidden from the nav row there, which would overflow.
    await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Activity' })).toBeHidden()
    await page.getByRole('button', { name: /^Activity/ }).click()
    await page.getByRole('link', { name: 'All activity' }).click()
    await expect(page).toHaveURL(/\/activity$/)
    await expect(page.getByRole('heading', { name: 'Activity' })).toBeVisible()
    expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(390)
  })
})
