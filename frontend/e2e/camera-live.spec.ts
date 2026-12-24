import { expect, test, type Locator, type Page } from '@playwright/test'
import { bambuddyFrame } from './bambuddyFrame'

/**
 * #7330 — a printer's live camera view on `/printers/<id>` against the msw mocks (`src/mocks/features/camera.ts`):
 * the mocked edge refuses the WHEP offer, as a network that blocks WebRTC's UDP leaves the
 * player, so it plays LL-HLS from the mocked playlist; the playlist never gets a segment, so
 * the player moves on to MJPEG after its `HLS_WAIT_MS` wait (`LivePlayer.tsx`, #10736). The
 * mocked MJPEG route shows no frame either, so the player says "Camera unavailable" after its
 * `MJPEG_WAIT_MS` wait instead of spinning.
 *
 * The card shows its camera only once Show camera was chosen (#10975), so each test starts with
 * that choice remembered (`cameraShown.ts`).
 */
const SPARE_PATH = '/printers/00000000-0000-4000-8000-000000000003'

/** Remembers the page's choices before it loads: the camera shown, and Advanced when asked. */
async function remember(page: Page, advanced = false) {
  await page.addInitScript((advanced) => {
    localStorage.setItem('scadbuddy.printers.camera', 'shown')
    if (advanced) localStorage.setItem('scadbuddy.printers.advanced', '1')
  }, advanced)
}

test.describe('the live camera (#7330)', () => {
  test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack has no camera')

  test('falls back to HLS, shows the feed states, and Reconnect posts once', async ({ page }) => {
    test.setTimeout(120_000)
    // Advanced shows the feed states while every feed receives.
    await remember(page, true)
    const offers: string[] = []
    const playlists: string[] = []
    const reconnects: string[] = []
    const reads: string[] = []
    page.on('request', (request) => {
      const url = new URL(request.url())
      const path = url.pathname
      if (path.includes('/hls/')) reads.push(path.split('/hls/')[1] + url.search)
      if (request.method() === 'POST' && path.endsWith('/whep')) offers.push(path)
      if (path.endsWith('/hls/index.m3u8')) playlists.push(path)
      if (request.method() === 'POST' && path.endsWith('/camera/reconnect')) reconnects.push(path)
    })
    await page.goto(SPARE_PATH)
    const dialog = page.getByRole('region', { name: 'Spare' })
    const player = dialog.getByTestId('live-player')

    await expect(player).toHaveAttribute('data-state', 'hls')
    await expect(player.getByText('HLS', { exact: true })).toBeVisible()
    await expect.poll(() => playlists.length).toBeGreaterThan(0)
    expect(offers).toEqual(['/api/v1/camera/live/00000000-0000-4000-8000-000000000003/whep'])
    expect(playlists[0]).toBe('/api/v1/camera/live/00000000-0000-4000-8000-000000000003/hls/index.m3u8')
    // MediaMTX's 302 to its cookie check is followed, and the media playlist it names
    // relative to the redirected URL, with the session in the query, is read.
    await expect.poll(() => reads).toEqual(
      expect.arrayContaining(['index.m3u8', 'index.m3u8?cookieCheck=1', 'video1_stream.m3u8?session=mock-session']),
    )

    const feeds = dialog.getByRole('list', { name: 'Camera feeds' })
    await expect(feeds.getByTestId('camera-feed-relay')).toContainText('Live feed')
    await expect(feeds.getByTestId('camera-feed-relay')).toContainText('Receiving')
    await expect(feeds.getByTestId('camera-feed-recorder')).toContainText('Recording')

    await dialog.getByRole('button', { name: 'Reconnect' }).click()
    await expect(dialog.getByText('Reconnecting the camera.')).toBeVisible()
    expect(reconnects).toEqual(['/api/v1/printers/00000000-0000-4000-8000-000000000003/camera/reconnect'])
    // The player starts over (WebRTC first again, then HLS) only once the relay reports
    // `pulling` again: the mocked relay reports `stopped` at 200 ms and `pulling` at 1.5 s.
    await expect(feeds.getByTestId('camera-feed-relay')).toContainText('Stopped')
    expect(offers).toHaveLength(1)
    await expect(feeds.getByTestId('camera-feed-relay')).toContainText('Receiving')
    await expect.poll(() => offers.length).toBe(2)

    // HLS_WAIT_MS, then MJPEG_WAIT_MS.
    await expect(player).toHaveAttribute('data-state', 'mjpeg', { timeout: 40_000 })
    await expect(player.getByText('MJPEG', { exact: true })).toBeVisible()
    await expect(player.getByText('Camera unavailable')).toBeVisible({ timeout: 35_000 })
    await expect(dialog.getByRole('button', { name: 'Reconnect' })).toBeVisible()
    expect(reconnects).toHaveLength(1)
  })

  test.describe('in a Tesla', () => {
    test.use({
      userAgent:
        'Mozilla/5.0 (X11; GNU/Linux) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0 Safari/537.36 Tesla/2025.20',
    })

    test('the player goes straight to MJPEG, as the car blocks video in Drive (#10736)', async ({ page }) => {
      const offers: string[] = []
      const hls: string[] = []
      const mjpeg: string[] = []
      page.on('request', (request) => {
        const path = new URL(request.url()).pathname
        if (path.endsWith('/whep')) offers.push(path)
        if (path.includes('/hls/')) hls.push(path)
        if (path.endsWith('/mjpeg')) mjpeg.push(path)
      })
      await remember(page)
      await page.goto(SPARE_PATH)
      const player = page.getByRole('region', { name: 'Spare' }).getByTestId('live-player')
      await expect(player).toHaveAttribute('data-state', 'mjpeg')
      await expect(player.getByText('MJPEG', { exact: true })).toBeVisible()
      await expect.poll(() => mjpeg.length).toBeGreaterThan(1)
      expect(mjpeg[0]).toBe('/api/v1/camera/live/00000000-0000-4000-8000-000000000003/mjpeg')
      expect(offers).toEqual([])
      expect(hls).toEqual([])
    })
  })

  test('closing the dialog stops the HLS reads', async ({ page }) => {
    const playlists: string[] = []
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.includes('/hls/')) playlists.push(request.url())
    })
    await remember(page)
    await page.goto(SPARE_PATH)
    const dialog = page.getByRole('region', { name: 'Spare' })
    await expect(dialog.getByTestId('live-player')).toHaveAttribute('data-state', 'hls')
    await expect.poll(() => playlists.length).toBeGreaterThan(0)

    // Leaving the printer's page unmounts the player.
    await page.goto('/history')
    const read = playlists.length
    // hls.js reloads a live media playlist about once a target duration (1 s here).
    await page.waitForTimeout(3_000)
    expect(playlists).toHaveLength(read)
  })

  test("turning a printer's recording off in Settings takes its live view off its page (#8231)", async ({ page }) => {
    await remember(page)
    await page.goto('/settings/printers/printers#printers')
    const spare = page.getByRole('region', { name: 'Printers' }).getByRole('listitem', { name: 'Printer Spare' })
    const toggle = spare.getByRole('switch', { name: 'Record the camera of Spare' })
    await expect(toggle).toBeChecked()
    await toggle.click()
    await expect(toggle).not.toBeChecked()

    // In the app, not a reload: the mock backend's state lives in the page.
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Printers' }).click()
    await page.getByRole('navigation', { name: 'Printers' }).getByRole('link', { name: /Spare/ }).click()
    const card = page.getByRole('region', { name: 'Spare', exact: true })
    await expect(card).toBeVisible()
    await expect(card.getByTestId('live-player')).toHaveCount(0)
  })
})

/**
 * #11644 — full screen and zoom. The mocked cameras show one frame
 * (`src/mocks/footage.ts`); as in a Tesla, the player starts at
 * MJPEG, so the frame is there at once.
 */
test.describe('full screen and zoom on a camera (#11644)', () => {
  test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack has no camera')
  test.use({
    userAgent:
      'Mozilla/5.0 (X11; GNU/Linux) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0 Safari/537.36 Tesla/2025.20',
  })
  test.beforeEach(async ({ page }) => {
    await remember(page)
    await page.addInitScript(() => localStorage.setItem('sb-mock-footage', '1'))
  })

  const scale = async (player: Locator) =>
    Number(/scale\(([\d.]+)\)/.exec((await player.getByTestId('video-stage').getAttribute('style')) ?? '')?.[1])

  test('the page keeps the wheel until the picture is zoomed, and full screen keeps the stream and the zoom', async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 500 })
    const streams: string[] = []
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.endsWith('/mjpeg')) streams.push(request.url())
    })
    await page.goto(SPARE_PATH)
    const player = page.getByTestId('live-player')
    await expect(player).toHaveAttribute('data-state', 'mjpeg')
    await expect(player.getByText('Connecting')).toBeHidden()
    const docked = (await player.boundingBox())!

    await player.hover()
    await page.mouse.wheel(0, 60)
    await expect.poll(async () => (await player.boundingBox())!.y).toBeLessThan(docked.y)
    expect(await scale(player)).toBe(1)

    await page.keyboard.down('Control')
    await page.mouse.wheel(0, -30)
    await page.keyboard.up('Control')
    await expect.poll(() => scale(player)).toBeGreaterThan(1)
    const zoom = await scale(player)

    await player.getByRole('button', { name: 'Full screen', exact: true }).click()
    await expect(player.getByRole('button', { name: 'Exit full screen' })).toBeVisible()
    expect(await page.evaluate('document.fullscreenElement?.dataset.testid')).toBe('live-player')
    await expect(player.getByText('MJPEG', { exact: true })).toBeVisible()
    await expect.poll(() => scale(player)).toBe(zoom)
    await expect.poll(async () => (await player.boundingBox())!.width).toBe(1100)

    await player.getByRole('button', { name: 'Exit full screen' }).click()
    await expect.poll(async () => (await player.boundingBox())!.width).toBe(docked.width)
    await player.getByRole('button', { name: /^Show the whole picture/ }).click()
    await expect.poll(() => scale(player)).toBe(1)
    expect(streams).toHaveLength(1)
  })

  test("a History row's camera covers Bambuddy's frame, above the rows around it, and zooms there", async ({ page, baseURL }) => {
    await page.addInitScript(() => localStorage.setItem('scadbuddy.prints.jobView', 'camera'))
    const frame = await bambuddyFrame(page, baseURL, '/history')
    // List rows, whose camera is too narrow to zoom in place.
    await frame.getByRole('radio', { name: 'List', exact: true }).click()
    // A row's camera plays only on screen.
    await frame
      .getByText('Camera paused off screen')
      .first()
      .evaluate((row) => (row as unknown as { scrollIntoView: () => void }).scrollIntoView())
    const player = frame.getByRole('group', { name: /^Camera of/ }).first()
    await expect(player).toBeVisible({ timeout: 15_000 })
    await player.scrollIntoViewIfNeeded()
    await expect(player.getByRole('button', { name: 'Zoom in' })).toHaveCount(0)

    await player.getByRole('button', { name: 'Full screen', exact: true }).click()
    const window = page.viewportSize()!
    await expect.poll(() => player.boundingBox()).toEqual({ x: 0, y: 0, ...window })
    // On top: the picture is what a click in each corner's place would reach.
    for (const position of [{ x: 8, y: 8 }, { x: window.width - 8, y: 60 }, { x: 8, y: window.height - 8 }]) {
      await player.click({ position, trial: true })
    }
    await player.getByRole('button', { name: 'Zoom in' }).click()
    await expect.poll(() => scale(player)).toBe(1.5)
    // The row's camera plays only while the row is on screen, which full screen must not end.
    await expect(player.getByRole('img', { name: /^Live camera of/ })).toBeVisible()

    await page.keyboard.press('Escape')
    await expect.poll(async () => (await player.boundingBox())!.width).toBeLessThan(220)
  })
})
