import { expect, test } from '@playwright/test'

// #7905 — a tag scan attached to an assistant message, against the msw API
// (`src/mocks/features/filament/tags.ts`, the AMS slot read) and the scripted mock agent
// (`src/mocks/agent.ts`).

const H2C_NAME = '3DP-31B-598'

test.describe('assistant tag scans (#7905)', () => {
  test.skip(!!process.env.E2E_BASE_URL, 'mock-agent-backed')

  test("attaches an AMS slot's tag to a message, and the sent message shows it", async ({ page }) => {
    // The slot read needs the printer's report, so the H2C is linked over the LAN first. The
    // mock backend's state lives in the page: the rest happens in the app, with no reload.
    await page.goto('/settings/printers/printers#printers')
    const h2c = page.getByRole('region', { name: 'Printers' }).getByRole('listitem', { name: `Printer ${H2C_NAME}` })
    const lan = h2c.getByRole('form', { name: `LAN link for ${H2C_NAME}` })
    await lan.getByLabel('Host or IP address').fill('10.0.0.10')
    await lan.getByLabel('Access code').fill('12345678')
    await lan.getByRole('button', { name: 'Test and link' }).click()
    await expect(h2c.getByRole('link', { name: 'AMS slots are on the Printers page' })).toBeVisible()

    await page.getByRole('button', { name: 'Assistant' }).click()
    const panel = page.getByRole('complementary', { name: 'Assistant' })
    await panel.getByRole('button', { name: 'Scan', exact: true }).click()
    const picker = page.getByRole('dialog', { name: 'Attach a tag scan' })
    await picker.getByRole('button', { name: 'From an AMS slot' }).click()
    await picker.getByRole('group', { name: H2C_NAME }).getByRole('button', { name: /^AMS-A slot 1/ }).click()
    await expect(picker).toBeHidden()

    const toSend = panel.getByRole('list', { name: 'Tag scans to send' })
    await expect(toSend.getByTestId('tag-scan-chip')).toHaveCount(1)
    await expect(toSend).toContainText('PLA')

    const composer = panel.getByRole('textbox', { name: 'Message the assistant' })
    await composer.fill('Which spool is this?')
    await composer.press('Enter')
    await expect(toSend).toBeHidden()

    const log = panel.getByRole('log', { name: 'Conversation' })
    await expect(log.getByText('Which spool is this?')).toBeVisible()
    // A sent message's chips come from the agent's `user.turn`, so this one shows only when the
    // turn carries the scan (`tagScans`).
    const sent = log.getByRole('list', { name: 'Tag scans sent' })
    await expect(sent.getByTestId('tag-scan-chip')).toHaveCount(1)
    await expect(sent).toContainText('PLA')
  })
})
