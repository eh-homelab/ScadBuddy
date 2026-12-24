import { expect, test, type Locator } from '@playwright/test'

/**
 * #11644 — a recording and a timelapse with ScadBuddy's own controls, full screen and zoom, on the
 * mocks' made-up video (`src/mocks/footage.ts`), which hls.js and a `<video>` really play.
 */
test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack has no footage')

const RECORDING = '/recordings/20000000-0000-4000-8000-000000000002'

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('sb-mock-footage', '1'))
})

/** What these tests read of a `<video>`: the e2e's types have no DOM. */
interface Video {
  currentTime: number
  muted: boolean
  readonly paused: boolean
  readonly playbackRate: number
}
const onVideo = <T,>(player: Locator, read: (video: Video) => T) =>
  player.locator('video').evaluate(read as unknown as (video: unknown) => T)
const time = (player: Locator) => onVideo(player, (video) => video.currentTime)
const paused = (player: Locator) => onVideo(player, (video) => video.paused)

test('a recording plays, seeks, changes speed and keeps its place in full screen', async ({ page }) => {
  await page.goto(RECORDING)
  const player = page.getByTestId('recorded-player')
  await expect(player).toHaveAttribute('data-state', 'playing')
  await expect(player.getByTestId('video-time')).toContainText('/ 0:15')
  await expect(player.getByTestId('recorded-clock')).toBeVisible()

  await player.getByRole('button', { name: 'Pause' }).click()
  await player.getByRole('slider', { name: 'Seek' }).focus()
  await page.keyboard.press('End')
  await page.keyboard.press('PageDown')
  await expect.poll(() => time(player)).toBeCloseTo(15, 0)
  await player.focus()
  for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowLeft')
  await expect.poll(() => time(player)).toBeCloseTo(10, 0)
  const at = await time(player)

  // The menu opens inside what is full screen, where the page's body does not show.
  await page.keyboard.press('f')
  await expect(player.getByRole('button', { name: 'Exit full screen' })).toBeVisible()
  await player.getByRole('combobox', { name: 'Speed' }).click()
  await player.getByRole('option', { name: '4×', exact: true }).click()
  expect(await onVideo(player, (video) => video.playbackRate)).toBe(4)
  expect(await time(player)).toBe(at)
  expect(await paused(player)).toBe(true)

  // The controls keep their size and place at any zoom, and a drag on the picture only moves it.
  const controls = player.getByTestId('video-controls')
  const before = await controls.boundingBox()
  await player.getByRole('button', { name: 'Zoom in' }).click()
  await player.getByRole('button', { name: 'Zoom in' }).click()
  await page.mouse.move(600, 300)
  await page.mouse.down()
  await page.mouse.move(400, 250, { steps: 4 })
  await page.mouse.up()
  expect(await paused(player)).toBe(true)
  expect(await controls.boundingBox()).toEqual(before)
  await expect(player.getByTestId('video-stage')).toHaveAttribute('style', /translate\(-200px, -50px\) scale\(2\.25\)/)
  await player.getByRole('button', { name: 'Exit full screen' }).click()
  await expect(player.getByRole('button', { name: 'Full screen', exact: true })).toBeVisible()
  expect(await time(player)).toBe(at)
})

test('a timelapse plays from its file and ends with Play', async ({ page }) => {
  await page.goto(RECORDING)
  const section = page.getByTestId('recording-timelapse')
  await section.getByRole('button', { name: 'Make the timelapse' }).click()
  const player = section.getByTestId('video-file')
  await expect(player.getByTestId('video-time')).toContainText('0:00 / 0:16')
  await onVideo(player, (video) => {
    video.muted = true
    video.currentTime = 15
  })
  await player.getByRole('button', { name: 'Play', exact: true }).click()
  await expect(player.getByRole('button', { name: 'Pause' })).toBeVisible()
  await expect(player.getByTestId('video-time')).toContainText('0:16 / 0:16')
  await expect(player.getByRole('button', { name: 'Play', exact: true })).toBeVisible()
})

test.describe('on a phone', () => {
  test.use({ viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true })

  test('the controls fit and are big enough for a finger', async ({ page }) => {
    await page.goto(RECORDING)
    const player = page.getByTestId('recorded-player')
    await expect(player).toHaveAttribute('data-state', 'playing')
    const frame = (await player.boundingBox())!
    for (const name of ['Pause', 'Zoom in', 'Full screen']) {
      const box = (await player.getByRole('button', { name, exact: true }).boundingBox())!
      expect(box.width, name).toBeGreaterThanOrEqual(44)
      expect(box.height, name).toBeGreaterThanOrEqual(44)
      expect(box.x + box.width, name).toBeLessThanOrEqual(frame.x + frame.width)
    }
    const speed = (await player.getByRole('combobox', { name: 'Speed' }).boundingBox())!
    expect(speed.height).toBeGreaterThanOrEqual(44)
    expect(speed.x + speed.width).toBeLessThanOrEqual(frame.x + frame.width)
  })
})
