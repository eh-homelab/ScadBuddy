import { expect, test, type FrameLocator, type Page } from '@playwright/test'
import { bambuddyFrame } from './bambuddyFrame'

// #10216 — a saved output's background mesh check is a "Needs you" row whose button opens the
// findings in a dialog, from which the print dialog opens. The mocks put the check before the
// page loads (`mocks/features/renderChecks.ts` `MESH_CHECK_SEED_KEY`).
test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack has no seeded mesh check')

async function showsFindings(app: Page | FrameLocator) {
  const row = app.getByTestId('needs-you-item').filter({ hasText: 'Mesh check' })
  await expect(row).toContainText('found 1 warning, 1 suggestion')
  await row.getByRole('button', { name: 'Show findings…' }).click()
  const dialog = app.getByRole('dialog', { name: /^Mesh check of / })
  await expect(dialog.getByTestId('diagnostic-SB1002:part-2')).toContainText('Open edges')
  return dialog
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem('scadbuddy.mock.mesh-check', '1'))
})

test('on a phone the findings dialog fits, and opens the print dialog for the output', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/activity#needs-you')
  const dialog = await showsFindings(page)
  const box = await dialog.boundingBox()
  expect(box && box.x >= 0 && box.x + box.width <= 390).toBe(true)
  expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(390)

  await dialog.getByRole('button', { name: 'Open the print dialog' }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('dialog', { name: 'Print', exact: true })).toBeVisible()
})

test('inside Bambuddy’s sandboxed frame the notice is dismissed from the dialog', async ({ page, baseURL }) => {
  const frame = await bambuddyFrame(page, baseURL, '/activity#needs-you')
  const dialog = await showsFindings(frame)
  await dialog.getByRole('button', { name: 'Dismiss notice' }).click()
  await expect(dialog).toBeHidden()
  await expect(frame.getByTestId('needs-you-item').filter({ hasText: 'Mesh check' })).toHaveCount(0)
})

// #10230 — a floating start's place, shown on the plate's model, at phone width and in the frame.
async function showsPlace(page: Page, app: Page | FrameLocator, width: number | null) {
  const dialog = await showsFindings(app)
  const places = dialog.getByTestId('places-SB1005')
  await places.getByRole('button', { name: 'Show place 2 on the model' }).click()
  const view = app.getByRole('dialog', { name: 'Parts of the model start in mid-air' })
  await expect(view.getByTestId('place-view-text')).toContainText('Place 2 of 2')
  await expect(view.getByTestId('plate-scene')).toBeVisible()
  if (width !== null) {
    const box = await view.boundingBox()
    expect(box && box.x >= 0 && box.x + box.width <= width).toBe(true)
    expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(width)
  }
  await view.getByRole('button', { name: 'Previous place' }).click()
  await expect(view.getByTestId('place-view-text')).toContainText('Place 1 of 2')
  await view.getByRole('button', { name: 'Close' }).click()
  await expect(view).toBeHidden()
  await expect(dialog).toBeVisible()
}

test('on a phone a place opens on the model and fits the screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/activity#needs-you')
  await showsPlace(page, page, 390)
})

test('inside Bambuddy’s sandboxed frame a place opens on the model', async ({ page, baseURL }) => {
  const frame = await bambuddyFrame(page, baseURL, '/activity#needs-you')
  await showsPlace(page, frame, null)
})
