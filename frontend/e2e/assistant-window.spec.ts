import { expect, test, type Page } from '@playwright/test'

// #11491 — the assistant panel is resized at its left edge, popped out to a window of its own
// and popped back in. Driven by the mocked build's scripted agent, whose sessions live in one
// page: the window finds only the one every mock agent starts with ("Tune the gridfinity bin").
test.describe('the assistant panel’s size and its own window (#11491)', () => {
  test.skip(!!process.env.E2E_BASE_URL, 'mock-agent-backed')
  test.use({ viewport: { width: 1440, height: 900 } })

  const panelOf = (page: Page) => page.getByRole('complementary', { name: 'Assistant' })
  const composerOf = (page: Page) => page.getByRole('textbox', { name: 'Message the assistant' })
  const widthOf = async (page: Page) => Math.round((await panelOf(page).boundingBox())!.width)

  async function openPanel(page: Page) {
    await page.goto('/m/name-keychain')
    await page.getByRole('button', { name: 'Assistant' }).click()
    await expect(composerOf(page)).toBeVisible()
  }

  async function popOut(page: Page): Promise<Page> {
    const opened = page.context().waitForEvent('page')
    await panelOf(page).getByRole('button', { name: 'Pop out' }).click()
    const chat = await opened
    await expect(composerOf(chat)).toBeVisible()
    return chat
  }

  test('its left edge drags it wider, over the page’s own canvas, and a reload keeps the width', async ({ page }) => {
    await openPanel(page)
    expect(await widthOf(page)).toBe(380)
    const edge = page.getByRole('separator', { name: 'Resize the assistant' })
    const box = (await edge.boundingBox())!
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2]
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x - 100, y, { steps: 5 })
    await page.mouse.move(x - 220, y + 40, { steps: 5 })
    expect(await widthOf(page)).toBe(600)
    await page.mouse.up()
    expect(await widthOf(page)).toBe(600)
    // The page gave up the room: nothing lies under the panel, or past the window's edge.
    const main = (await page.locator('#main').boundingBox())!
    const panel = (await panelOf(page).boundingBox())!
    expect(Math.abs(main.x + main.width - panel.x)).toBeLessThanOrEqual(1)
    expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(1440)

    await page.reload()
    await expect(composerOf(page)).toBeVisible()
    expect(await widthOf(page)).toBe(600)

    // A narrower window takes the room from the panel, down to its first width, not from the page.
    await page.setViewportSize({ width: 1100, height: 900 })
    await expect.poll(() => widthOf(page)).toBeLessThan(600)
    expect((await page.locator('#main').boundingBox())!.width).toBeGreaterThanOrEqual(400)
    await page.setViewportSize({ width: 1440, height: 900 })
    await expect.poll(() => widthOf(page)).toBe(600)

    await edge.dblclick()
    await expect.poll(() => widthOf(page)).toBe(380)
    await edge.press('Shift+ArrowLeft')
    await expect.poll(() => widthOf(page)).toBe(444)
  })

  test('pops out with what is typed, follows its page, and pops back in', async ({ page }) => {
    await openPanel(page)
    await panelOf(page).getByRole('button', { name: /^Sessions/ }).click()
    await panelOf(page).getByRole('button', { name: /^Tune the gridfinity bin/ }).click()
    await expect(panelOf(page).getByText('Done: the bin is now 3 units (21 mm) tall.')).toBeVisible()
    await page.getByRole('button', { name: 'New chat' }).click()
    await composerOf(page).fill('Make the rim')

    const chat = await popOut(page)
    expect(new URL(chat.url()).pathname).toBe('/assistant')
    await expect(panelOf(page)).toHaveCount(0)
    await expect(composerOf(chat)).toHaveValue('Make the rim')
    await expect(chat).toHaveTitle('Assistant · ScadBuddy')
    // What it suggests is the page's: a model's prompts here, the library's own there (none).
    await expect(chat.getByRole('button', { name: 'Explain these settings' })).toBeVisible()
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Library' }).click()
    await expect(chat.getByRole('button', { name: 'Explain these settings' })).toHaveCount(0)

    // The window's own menus and session list work in it.
    await chat.getByRole('button', { name: /^Sessions/ }).click()
    await chat.getByRole('button', { name: /^Tune the gridfinity bin/ }).click()
    await expect(chat.getByText('Done: the bin is now 3 units (21 mm) tall.')).toBeVisible()
    await expect(chat).toHaveTitle('Tune the gridfinity bin · ScadBuddy')

    const closed = chat.waitForEvent('close')
    await chat.getByRole('button', { name: 'Pop in' }).click()
    await closed
    await expect(panelOf(page).getByText('Done: the bin is now 3 units (21 mm) tall.')).toBeVisible()
    await expect(page.getByTestId('active-session-title')).toHaveText('Tune the gridfinity bin')
    await expect(composerOf(page)).toHaveValue('Make the rim')
  })

  test('stays through a reload of its page; closing it keeps what was typed', async ({ page }) => {
    await openPanel(page)
    const chat = await popOut(page)
    await composerOf(chat).fill('half a thought')

    await page.reload()
    await expect(page.getByRole('button', { name: 'Assistant, in its own window' })).toBeVisible()
    await expect(composerOf(chat)).toHaveValue('half a thought')
    await expect(chat.getByRole('button', { name: 'Pop in' })).toBeEnabled()

    await chat.close({ runBeforeUnload: true })
    const toggle = page.getByRole('button', { name: 'Assistant', exact: true })
    await expect(toggle).toBeVisible()
    await expect(panelOf(page)).toHaveCount(0)
    await toggle.click()
    await expect(composerOf(page)).toHaveValue('half a thought')
  })
})
