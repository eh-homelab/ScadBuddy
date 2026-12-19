import { expect, test } from '@playwright/test'

// #6277 — the one plate viewer in a read-only host: the library file details. The mock serves
// plate documents only with its seed key (`mocks/features/plateDocuments.ts`).
test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack is covered by real-backend.spec.ts')

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem('scadbuddy.mock.plate-documents', '1'))
})

test('the list and the plate share one selection, and a read-only host draws no edit control', async ({ page }) => {
  await page.goto('/library/MakerWorld?details=67')
  const drawer = page.getByRole('dialog', { name: "Clara's Wand.3mf" })
  await drawer.getByRole('button', { name: /in 3D$/ }).first().click()

  const editor = drawer.getByTestId('plate-editor')
  await expect(editor.getByTestId('plate-viewport')).toBeVisible()
  const list = editor.getByRole('list', { name: 'Objects in print order' })
  await expect(list).toContainText('Body')
  await expect(list).toContainText('in Box')
  await expect(editor.getByTestId('plate-settings-marker-o1')).toBeVisible()
  await expect(editor.getByRole('button', { name: 'Undo' })).toHaveCount(0)
  await expect(editor.getByRole('button', { name: 'Redo' })).toHaveCount(0)

  const body = editor.getByTestId('plate-object-o1')
  const lid = editor.getByTestId('plate-object-o2')
  await body.click()
  await expect(body).toHaveAttribute('aria-pressed', 'true')
  await lid.click()
  await expect(lid).toHaveAttribute('aria-pressed', 'true')
  await expect(body).toHaveAttribute('aria-pressed', 'false')
  await body.click({ modifiers: ['Shift'] })
  await expect(body).toHaveAttribute('aria-pressed', 'true')
  await expect(lid).toHaveAttribute('aria-pressed', 'true')

  // The second plate lists its own objects, none selected.
  await editor.getByRole('button', { name: 'Plate 2' }).click()
  await expect(editor.getByTestId('plate-object-o3')).toHaveAttribute('aria-pressed', 'false')
  await expect(body).toHaveCount(0)
})
