import { expect, test } from '@playwright/test'

// #7167 — a spool came out of its tray, and its home dry box waits for the person to say which
// spool goes in. The mocks park S-11 before the page loads (`filament/index.ts`
// `HOME_RETURN_SEED_KEY`); the Needs-you row opens the shell's dialog, where nothing is chosen.
test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack has no seeded home return')

test('the home-return prompt: name the spool, and say what happened to the box’s own', async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem('scadbuddy.mock.home-return', '1'))
  await page.goto('/activity#needs-you')
  const row = page.getByTestId('needs-you-item').filter({ hasText: 'S-11 came out of its tray' })
  await row.getByRole('button', { name: 'Choose the spool…' }).click()

  const dialog = page.getByRole('dialog', { name: 'Which spool goes into Dry box 2?' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Put in box' })).toBeDisabled()

  await dialog.getByRole('radio', { name: 'Pick by hand' }).click()
  await dialog.getByRole('searchbox', { name: 'Find a spool' }).fill('S-11')
  await dialog.getByRole('radiogroup', { name: 'Spools' }).getByRole('radio', { name: /^S-11\b/ }).click()
  // #11547: the box's record holds S-7, so the window asks about it first; nothing is archived unasked.
  await expect(dialog.getByRole('button', { name: 'Put in box' })).toBeDisabled()
  await dialog.getByRole('radiogroup', { name: 'What happened to S-7?' }).getByRole('radio', { name: 'I don’t know' }).click()
  await expect(dialog.getByText('S-11 goes into Dry box 2. S-7 goes to no place and keeps its 300 g.')).toBeVisible()
  await dialog.getByRole('button', { name: 'Put in box' }).click()

  await expect(dialog).toBeHidden()
  await expect(row).toHaveCount(0)
})
