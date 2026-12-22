import { expect, test } from '@playwright/test'

test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack is covered by real-backend.spec.ts')

// #9085 — the shell's <main> clips its page, so the page must scroll itself, or the
// sessions below the fold cannot be reached.
test('the fleet page scrolls with the wheel', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 400 })
  await page.goto('/fleet')
  await expect(page.getByRole('list', { name: 'Sessions', exact: true })).toBeVisible()
  const scroller = page.getByTestId('fleet-page')
  await expect.poll(() => scroller.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
  const box = (await scroller.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + 50)
  await page.mouse.wheel(0, 400)
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
})

// #9465 — the Chat: a channel's messages as text, paged back, and another channel opened.
test('the fleet page reads fleet chat', async ({ page }) => {
  await page.goto('/fleet')
  const channels = page.getByRole('list', { name: 'Channels' })
  await expect(channels.getByRole('button', { name: /^agent-fleet/ })).toHaveAttribute('aria-pressed', 'true')
  const messages = page.getByRole('list', { name: 'Messages in agent-fleet, oldest first' })
  await expect(messages.getByRole('listitem')).toHaveCount(50)
  await expect(messages.getByText(/It reads <b>channels<\/b> as text\./)).toBeVisible()
  await page.getByRole('button', { name: 'Show older messages' }).click()
  await expect(messages.getByRole('listitem')).toHaveCount(62)

  await channels.getByRole('button', { name: /^eh-homelab\/scadbuddy#9465/ }).click()
  await expect(page.getByRole('link', { name: /^eh-homelab\/scadbuddy#9465/ })).toHaveAttribute('href', 'https://github.com/eh-homelab/scadbuddy/issues/9465')
  await expect(page.getByRole('list', { name: 'Messages in eh-homelab/scadbuddy#9465, oldest first' }).getByText('github')).toBeVisible()
})

// #11414 — an ended session is archived from the list, found under "Archived" and brought back.
test('the fleet page archives and unarchives an ended session', async ({ page }) => {
  await page.goto('/fleet')
  const region = page.getByRole('region', { name: 'Ended sessions' })
  await region.getByRole('button', { name: 'Archive session e1a7c0de on newoldboy' }).click()
  await expect(region.getByText('Session e1a7c0de is archived.')).toBeVisible()
  await region.getByRole('tab', { name: 'Archived', exact: true }).click()
  const archived = region.getByRole('list', { name: 'Archived sessions' })
  await expect(archived.getByRole('listitem')).toHaveCount(2)
  await archived.getByRole('button', { name: 'Unarchive session e1a7c0de on newoldboy' }).click()
  await expect(archived.getByRole('listitem')).toHaveCount(1)
})
