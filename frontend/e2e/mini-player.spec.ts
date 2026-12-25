import { expect, test, type Locator, type Page } from '@playwright/test'

/**
 * #11644 — the mini player: a video that goes on playing while the person moves through the app,
 * on the mocks' made-up footage (`src/mocks/footage.ts`).
 */
test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack has no footage')

const RECORDING = '/recordings/20000000-0000-4000-8000-000000000002'
const SPARE = '/printers/00000000-0000-4000-8000-000000000003'

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('sb-mock-footage', '1')
    localStorage.setItem('scadbuddy.printers.camera', 'shown')
  })
})

interface Video {
  currentTime: number
  playbackRate: number
  readonly paused: boolean
}
const onVideo = <T,>(player: Locator, read: (video: Video) => T) =>
  player.locator('video').evaluate(read as unknown as (video: unknown) => T)
const mini = (page: Page) => page.getByRole('region', { name: 'Mini player' })
const go = (page: Page, name: string) =>
  page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name, exact: true }).click()

test('a recording plays on from page to page at its place and speed, and comes back to its own', async ({ page }) => {
  await page.goto(RECORDING)
  const player = page.getByTestId('recorded-player')
  await expect(player).toHaveAttribute('data-state', 'playing')
  await onVideo(player, (video) => {
    video.currentTime = 6
    video.playbackRate = 0.5
  })
  await player.getByRole('button', { name: 'Mini player' }).click()
  await expect(mini(page)).toBeVisible()
  await expect(page.getByText('Playing in the mini player')).toBeVisible()

  await go(page, 'Library')
  await go(page, 'Orders')
  await expect(page).toHaveURL(/\/orders/)
  const before = await onVideo(mini(page), (video) => video.currentTime)
  expect(before).toBeGreaterThanOrEqual(6)
  await expect.poll(() => onVideo(mini(page), (video) => video.currentTime)).toBeGreaterThan(before)
  expect(await onVideo(mini(page), (video) => video.playbackRate)).toBe(0.5)
  expect(await onVideo(mini(page), (video) => video.paused)).toBe(false)

  await mini(page).getByRole('link', { name: /^Camera video of/ }).click()
  await expect(page).toHaveURL(new RegExp(RECORDING))
  await page.getByRole('button', { name: 'Bring it back' }).click()
  await expect(mini(page)).toHaveCount(0)
  expect(await onVideo(player, (video) => video.currentTime)).toBeGreaterThan(before)
  await expect.poll(() => onVideo(player, (video) => video.paused)).toBe(false)
})

test('it moves to a corner, fills the screen and keeps clear of the assistant', async ({ page }) => {
  await page.goto(RECORDING)
  await page.getByTestId('recorded-player').getByRole('button', { name: 'Mini player' }).click()
  await go(page, 'Models')
  const main = (await page.locator('#main').boundingBox())!
  const docked = (await mini(page).boundingBox())!
  expect(docked.x).toBeCloseTo(main.x + 12, 0)
  expect(docked.y + docked.height).toBeCloseTo(main.y + main.height - 12, 0)

  // Dragged by its bar towards the top right, and let go.
  const grip = (await mini(page).getByRole('button', { name: /^Move the mini player/ }).boundingBox())!
  await page.mouse.move(grip.x + 8, grip.y + 8)
  await page.mouse.down()
  await page.mouse.move(main.x + main.width - 200, main.y + 60, { steps: 6 })
  await page.mouse.up()
  await expect(mini(page)).toHaveAttribute('data-corner', 'top-right')
  await expect.poll(async () => Math.round((await mini(page).boundingBox())!.y)).toBe(Math.round(main.y + 12))

  await page.getByRole('button', { name: /^Assistant/ }).first().click()
  const panel = page.getByRole('complementary', { name: 'Assistant' })
  await expect(panel).toBeVisible()
  const aside = (await panel.boundingBox())!
  await expect
    .poll(async () => {
      const box = (await mini(page).boundingBox())!
      return box.x + box.width
    })
    .toBeLessThanOrEqual(aside.x)

  await mini(page).getByRole('button', { name: 'Full screen', exact: true }).click()
  await expect.poll(async () => (await mini(page).getByTestId('recorded-player').boundingBox())!.width).toBe(page.viewportSize()!.width)
  await mini(page).getByRole('button', { name: 'Exit full screen' }).click()
  await expect.poll(async () => (await mini(page).boundingBox())!.width).toBeLessThan(400)
})

test.describe('on a phone, as in a Tesla, whose cameras play MJPEG', () => {
  test.use({
    viewport: { width: 360, height: 740 },
    hasTouch: true,
    isMobile: true,
    userAgent:
      'Mozilla/5.0 (X11; GNU/Linux) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0 Safari/537.36 Tesla/2025.20',
  })

  test('a live camera floats with the stream it has, leaves the page usable, and ends when closed', async ({ page }) => {
    const streams: string[] = []
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.endsWith('/mjpeg')) streams.push(request.url())
    })
    await page.goto(SPARE)
    const player = page.getByTestId('live-player')
    await expect(player).toHaveAttribute('data-state', 'mjpeg')
    await expect(player.getByText('Connecting')).toBeHidden()
    await player.getByRole('button', { name: 'Mini player' }).tap()
    await page.getByRole('link', { name: 'All printers' }).tap()

    const box = (await mini(page).boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(360)
    expect(box.width * box.height).toBeLessThan((360 * 740) / 4)
    for (const name of [/^Move the mini player/, 'Close the mini player', 'Full screen']) {
      const button = (await mini(page).getByRole('button', { name }).boundingBox())!
      expect(Math.min(button.width, button.height), String(name)).toBeGreaterThanOrEqual(44)
    }
    const image = mini(page).locator('img')
    await expect(image).toHaveAttribute('src', /\/mjpeg\?request=1$/)
    expect(streams).toHaveLength(1)

    await image.evaluate((element) => ((globalThis as { kept?: unknown }).kept = element))
    await mini(page).getByRole('button', { name: 'Close the mini player' }).tap()
    await expect(mini(page)).toHaveCount(0)
    await expect(page.getByRole('main')).toBeFocused()
    expect(await page.evaluate('kept.hasAttribute("src")')).toBe(false)
  })
})

test("Keep on top opens the browser's own window over the video, which the next page leaves open", async ({ page }) => {
  await page.goto(RECORDING)
  const player = page.getByTestId('recorded-player')
  await expect(player).toHaveAttribute('data-state', 'playing')
  test.skip(!(await page.evaluate('document.pictureInPictureEnabled')), 'this Chromium has no picture in picture')
  await player.getByRole('button', { name: 'Mini player' }).click()
  const keep = mini(page).getByRole('button', { name: 'Keep on top' })
  await keep.click()
  await expect(keep).toHaveAttribute('aria-pressed', 'true')
  await go(page, 'Orders')
  expect(await page.evaluate('document.pictureInPictureElement !== null')).toBe(true)
  await mini(page).getByRole('button', { name: 'Close the mini player' }).click()
  await expect.poll(() => page.evaluate('document.pictureInPictureElement === null')).toBe(true)
})
