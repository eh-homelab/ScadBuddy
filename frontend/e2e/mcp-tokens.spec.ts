import { expect, test, type FrameLocator, type Page } from '@playwright/test'
import { bambuddyFrame } from './bambuddyFrame'

// Settings › Access & security › MCP access › Tokens (#251), against the msw stand-in for the agent
// service's /api/v1/ai/mcp-tokens (src/mocks/features/mcpTokens.ts).

type Scope = Page | FrameLocator

async function createToken(scope: Scope, name: string) {
  const section = scope.getByRole('region', { name: 'MCP access tokens' })
  await section.getByLabel('Token name').fill(name)
  await section.getByLabel('Access').click()
  await scope.getByRole('option', { name: 'Write', exact: true }).click()
  await section.getByRole('button', { name: 'Create token' }).click()
  const panel = section.getByTestId('minted-token')
  await expect(panel).toContainText(`New token: ${name}`)
  await expect(panel).toContainText('This is the only time it is shown')
  const value = panel.getByTestId('minted-token-value')
  await expect(value).toHaveText(/^sbmcp_[A-Za-z0-9_-]{43}$/)
  return { section, panel, token: (await value.textContent()) ?? '' }
}

test.describe('Tokens (MCP access)', () => {
  test.skip(
    !!process.env.E2E_BASE_URL,
    'msw-backed; the real stack is covered by real-backend.spec.ts',
  )

  test('creates a token, copies it once, and revokes it after a confirmation', async ({
    page,
    context,
    baseURL,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL })
    await page.goto('/settings/access/mcp')
    const { section, panel, token } = await createToken(page, 'Claude Code')

    await panel.getByRole('button', { name: 'Copy token' }).click()
    await expect(panel.getByRole('status')).toHaveText('Copied to the clipboard.')
    expect(await page.evaluate('navigator.clipboard.readText()')).toBe(token)

    const rows = section.getByRole('list', { name: 'Tokens' }).getByTestId('mcp-token')
    await expect(rows).toHaveCount(3)
    await expect(rows.first()).toContainText('Claude Code')
    await expect(rows.first()).toContainText('Write')

    await panel.getByRole('button', { name: 'Done' }).click()
    await expect(panel).toBeHidden()
    await expect(page.locator('body')).not.toContainText(token)

    await section.getByRole('button', { name: 'Revoke Claude Code' }).click()
    const dialog = page.getByRole('alertdialog', { name: 'Revoke Claude Code?' })
    await dialog.getByRole('button', { name: 'Revoke token' }).click()
    await expect(dialog).toBeHidden()
    await expect(rows.first()).toContainText('Revoked')
    await expect(section.getByRole('button', { name: 'Revoke Claude Code' })).toHaveCount(0)
  })

  test('the Connect snippet section fills in a token just minted, until Done (#1910, #781)', async ({ page }) => {
    await page.goto('/settings/access/mcp')
    const snippet = page.locator('#mcp-connect').getByTestId('mcp-snippet-claude-code')
    await expect(snippet).toContainText('<your token>')
    const { panel, token } = await createToken(page, 'Snippet')
    await expect(snippet).toContainText(token)
    await panel.getByRole('button', { name: 'Done' }).click()
    await expect(snippet).toContainText('<your token>')
    await expect(snippet).not.toContainText(token)
  })

  test('copies the token inside Bambuddy’s sandboxed frame', async ({ page, baseURL }) => {
    // No allow="clipboard-write" on Bambuddy's frame: the async Clipboard API is not granted to it.
    const frame = await bambuddyFrame(page, baseURL, '/settings/access/mcp')
    const { panel, token } = await createToken(frame, 'In the frame')

    await panel.getByRole('button', { name: 'Copy token' }).click()
    // Either the fallback copy worked, or the token is selected for Ctrl+C.
    await expect(panel.getByRole('status')).toHaveText(/Copied to the clipboard\.|press Ctrl\+C/)
    const app = page.frames().find((candidate) => candidate.url().endsWith('/settings/access/mcp'))
    if (!app) throw new Error('the ScadBuddy frame is not loaded')
    const status = await panel.getByRole('status').textContent()
    if (status?.includes('Ctrl+C')) {
      expect(await app.evaluate('String(window.getSelection())')).toBe(token)
    }

    // The revoke dialog works in the frame too.
    await frame.getByRole('button', { name: 'Revoke In the frame' }).click()
    await frame.getByRole('alertdialog', { name: 'Revoke In the frame?' }).getByRole('button', { name: 'Revoke token' }).click()
    await expect(frame.getByRole('button', { name: 'Revoke In the frame' })).toHaveCount(0)
  })
})
