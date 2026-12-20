import { expect, test } from '@playwright/test'

// #8948 — the Printers page against the msw API (`src/mocks/features/printerAmsSlots.ts`): link
// the H2C over the LAN in Settings, set an AMS slot from a spool on its card, and reach the card
// from Settings' "AMS slots are on the Printers page" link.

const H2C_ID = '00000000-0000-4000-8000-000000000001'
const H2C_NAME = '3DP-31B-598'

test.describe('printers page', () => {
  test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack is covered by real-backend.spec.ts')

  test('sets a slot from a spool, and Settings links to the card', async ({ page }) => {
    await page.goto('/settings/printers/printers#printers')
    const h2c = page.getByRole('region', { name: 'Printers' }).getByRole('listitem', { name: `Printer ${H2C_NAME}` })
    const lan = h2c.getByRole('form', { name: `LAN link for ${H2C_NAME}` })
    await lan.getByLabel('Host or IP address').fill('10.0.0.10')
    await lan.getByLabel('Access code').fill('12345678')
    await lan.getByRole('button', { name: 'Test and link' }).click()
    const settingsLink = h2c.getByRole('link', { name: 'AMS slots are on the Printers page' })
    await expect(settingsLink).toHaveAttribute('href', `/printers/${H2C_ID}`)

    // In the app, not a reload: the mock backend's state lives in the page.
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Printers' }).click()
    const card = page.getByRole('region', { name: H2C_NAME, exact: true })
    const third = card.getByRole('button', { name: /^AMS-A slot 3(?!\d)/ })
    await third.click()

    const dialog = page.getByRole('dialog', { name: `AMS-A slot 3 on ${H2C_NAME}` })
    await dialog.getByRole('radio', { name: /^S-3 / }).click()
    await dialog.getByRole('button', { name: 'Set slot' }).click()
    // A configure the printer confirmed closes the dialog.
    await expect(dialog).toBeHidden()
    // S-3's type has the preset Shop PLA: the swatch's title names it once the card reads the
    // slot again (as text, the swatch shows the preset only with Advanced, #10975).
    // The open dialog hides the card from the role tree, so the swatch is read after it closes.
    await expect(third).toHaveAttribute('title', /Shop PLA/)

    await page.getByRole('navigation', { name: 'Printers' }).getByTestId(`printer-row-${H2C_ID}`).click()
    await expect(page).toHaveURL(new RegExp(`/printers/${H2C_ID}$`))
    await expect(page.getByRole('region', { name: H2C_NAME, exact: true })).toBeVisible()
  })
})
