import { expect, test } from '@playwright/test'

test.describe('AI activity in Settings › Access & security › Audit log (#258, #781)', () => {
  // The mocked build serves the agent's audit log from msw (src/mocks/features/audit.ts);
  // against a real stack the section needs a running agent service.
  test.skip(!!process.env.E2E_BASE_URL, 'mock-agent-backed')

  test('lists the audit log, filters it, and saves the retention', async ({ page }) => {
    await page.goto('/settings/access/audit-log')
    await expect(page.getByRole('tab', { name: 'AI activity' })).toHaveAttribute('aria-selected', 'true')
    const section = page.getByRole('tabpanel', { name: 'AI activity' })
    await expect(section).toBeVisible()

    const entries = section.getByRole('list', { name: 'AI activity entries' }).getByTestId('audit-entry')
    await expect(entries).toHaveCount(8)
    await expect(entries.first()).toContainText('set_print_options')
    await expect(entries.first()).toContainText('approved by You')

    await section.getByRole('combobox', { name: 'Outcome' }).click()
    await page.getByRole('option', { name: 'Denied' }).click()
    await expect(entries).toHaveCount(2)

    const retention = section.getByLabel('Keep entries for (days)')
    await expect(retention).toHaveValue('90')
    await retention.fill('30')
    await section.getByRole('button', { name: 'Save' }).click()
    await expect(section.getByRole('status')).toHaveText('Entries are kept for 30 days.')
  })
})
