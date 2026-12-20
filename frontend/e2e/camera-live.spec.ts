import { expect, test, type Page } from '@playwright/test'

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
    window.localStorage.setItem('scadbuddy.printers.camera', 'shown')
    if (advanced) window.localStorage.setItem('scadbuddy.printers.advanced', '1')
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
