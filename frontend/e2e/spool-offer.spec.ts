import { expect, test } from '@playwright/test'

// #11554 — S-11 came out of a slot as S-7 went from Dry box 9 into the AMS, so core offers S-11 for
// that box. The mocks seed the offer before the page loads (`filament/spoolOffers.ts`
// `SPOOL_OFFER_SEED_KEY`); the window opens with the box and the spool filled in.
test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack has no seeded offer')

test('the offer after a swap: one press puts the offered spool in the box', async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem('scadbuddy.mock.spool-offer', '1'))
  await page.goto('/activity#needs-you')
  const row = page.getByTestId('needs-you-item').filter({ hasText: 'Does S-11 go into Dry box 9?' })
  await row.getByRole('button', { name: 'Put in Dry box 9…' }).click()

  const dialog = page.getByRole('dialog', { name: 'Which spool goes into Dry box 9?' })
  await expect(dialog.getByRole('radio', { name: /^S-11\b/ })).toBeChecked()
  await expect(dialog.getByText('S-11 goes into Dry box 9.')).toBeVisible()
  await dialog.getByRole('button', { name: 'Put in box' }).click()

  await expect(dialog).toBeHidden()
  await expect(row).toHaveCount(0)
})
