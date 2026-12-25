import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { rewindUrl } from '../../api/printRecordings'
import type { PrinterNow } from '../../api/types'
import { cameraReconnects, setCameraFeeds } from '../../mocks/features/camera'
import { PRINTERS_NOW } from '../../mocks/features/printersNow'
import { emitRealtime } from '../../mocks/realtime'
import { server } from '../../mocks/server'
import { renderPage } from '../../test/utils'
import type { NowCard } from '../prints/nowCards'
import { canShowCamera, PrinterCamera } from './PrinterCamera'

const printer = (patch: Partial<PrinterNow>): PrinterNow => ({ ...(PRINTERS_NOW[0] as PrinterNow), ...patch })
const card = (patch: Partial<PrinterNow>, stale: string | null = null): NowCard => ({
  printer: printer(patch),
  seenAt: 1,
  stale,
})

describe('PrinterCamera', () => {
  it('exports the camera for a printer with the live view and the MJPEG image for one without', () => {
    const live = printer({ camera_live: true, name: 'Spare' })
    const { unmount } = renderPage(<PrinterCamera printer={live} />)
    expect(screen.getByTestId('live-player')).toBeInTheDocument()
    unmount()

    const bench = printer({ camera_live: false, printer_id: 1, name: 'Bench' })
    const { rerender } = renderPage(<PrinterCamera printer={bench} />)
    const image = screen.getByAltText('Live camera of Bench')
    // A new name reaches the image that shows.
    rerender(<PrinterCamera printer={{ ...bench, name: 'Shelf' }} />)
    expect(screen.getByAltText('Live camera of Shelf')).toBe(image)
  })

  it('canShowCamera is false for an offline, failed or stale printer', () => {
    expect(canShowCamera(card({ camera_live: true, activity: 'idle' }))).toBe(true)
    expect(canShowCamera(card({ camera_live: true, activity: 'offline' }))).toBe(false)
    expect(canShowCamera(card({ camera_live: true, activity: 'idle', error: 'boom' }))).toBe(false)
    expect(canShowCamera(card({ camera_live: true, activity: 'idle' }, 'read failed'))).toBe(false)
    expect(canShowCamera(card({ camera_live: false, printer_id: null, activity: 'idle' }))).toBe(false)
  })

  it("canShowCamera asks Bambuddy's camera only for a printer Bambuddy reaches", () => {
    expect(canShowCamera(card({ path: 'bambuddy', camera_live: false, printer_id: 1, activity: 'idle' }))).toBe(true)
    // The native path asks Bambuddy nothing (#3818): only ScadBuddy's own live camera.
    expect(canShowCamera(card({ path: 'native', camera_live: false, printer_id: 1, activity: 'idle' }))).toBe(false)
    expect(canShowCamera(card({ path: 'native', camera_live: true, printer_id: 1, activity: 'idle' }))).toBe(true)
  })
})

const MJPEG = PRINTERS_NOW[1] as PrinterNow
const SPARE = '00000000-0000-4000-8000-000000000003'
const spare = (patch: Partial<PrinterNow> = {}) => printer({ ...(PRINTERS_NOW[2] as PrinterNow), ...patch })

describe('the live camera (#7330)', () => {
  it('plays the live view with each feed state beside it', async () => {
    renderPage(<PrinterCamera printer={spare()} />)

    expect(screen.queryByRole('img', { name: /Live camera/ })).toBeNull()
    expect(screen.getByTestId('live-player').querySelector('video')).not.toBeNull()
    const feeds = await screen.findByRole('list', { name: 'Camera feeds' })
    expect(within(feeds).getByTestId('camera-feed-relay')).toHaveTextContent('Live feed')
    expect(within(feeds).getByTestId('camera-feed-relay')).toHaveTextContent('Receiving')
    expect(within(feeds).getByTestId('camera-feed-recorder')).toHaveTextContent('Recording')
    expect(within(feeds).getByTestId('camera-feed-recorder')).toHaveTextContent('Receiving')
  })

  it('reads the feed states again on the printer topic', async () => {
    renderPage(<PrinterCamera printer={spare()} />)
    await screen.findByRole('list', { name: 'Camera feeds' })

    setCameraFeeds(SPARE, [
      { part: 'relay', state: 'retrying', detail: 'connection refused', updated_at: '2026-11-25T12:00:00Z' },
    ])
    act(() => emitRealtime('camera.feed', ['printers', `printer:${SPARE}`], { printer_id: SPARE }))
    await waitFor(() => expect(screen.getByTestId('camera-feed-relay')).toHaveTextContent('Retrying'))
    expect(screen.getByTestId('camera-feed-relay')).toHaveTextContent('connection refused')
    expect(screen.queryByTestId('camera-feed-recorder')).toBeNull()
  })

  it('asks the relay to reconnect, once per click', async () => {
    const { user } = renderPage(<PrinterCamera printer={spare()} />)
    await user.click(await screen.findByRole('button', { name: 'Reconnect' }))
    await waitFor(() => expect(cameraReconnects()).toEqual([SPARE]))
  })

  /** A 202 with no mocked relay restart, so the test drives the relay's reports itself. */
  const plainReconnect = () => {
    const sent: string[] = []
    server.use(
      http.post('/api/v1/printers/:id/camera/reconnect', ({ params }) => {
        sent.push(String(params.id))
        return HttpResponse.json({ printer_id: String(params.id) }, { status: 202 })
      }),
    )
    return sent
  }

  it('starts the player over only when the relay next reports pulling', async () => {
    const sent = plainReconnect()
    const { user } = renderPage(<PrinterCamera printer={spare()} />)
    await screen.findByRole('list', { name: 'Camera feeds' })
    // A player that starts over is a new element (LivePlayer is keyed by the attempt).
    const first = screen.getByTestId('live-player')

    await user.click(screen.getByRole('button', { name: 'Reconnect' }))
    await waitFor(() => expect(sent).toEqual([SPARE]))
    expect(await screen.findByText('Reconnecting the camera.')).toBeInTheDocument()
    // The event itself, and the teardown's reports, are no reason to start over.
    act(() => emitRealtime('camera.reconnect', ['printers', `printer:${SPARE}`], { printer_id: SPARE }))
    setCameraFeeds(SPARE, [{ part: 'relay', state: 'stopped', detail: null, updated_at: '2026-11-25T12:00:05Z' }])
    act(() => emitRealtime('camera.feed', ['printers', `printer:${SPARE}`], { printer_id: SPARE }))
    await waitFor(() => expect(screen.getByTestId('camera-feed-relay')).toHaveTextContent('Stopped'))
    expect(screen.getByTestId('live-player')).toBe(first)

    setCameraFeeds(SPARE, [{ part: 'relay', state: 'pulling', detail: null, updated_at: '2026-11-25T12:00:08Z' }])
    act(() => emitRealtime('camera.feed', ['printers', `printer:${SPARE}`], { printer_id: SPARE }))
    await waitFor(() => expect(screen.getByTestId('live-player')).not.toBe(first))
    // Later reports do not start it over again.
    const second = screen.getByTestId('live-player')
    act(() => emitRealtime('camera.feed', ['printers', `printer:${SPARE}`], { printer_id: SPARE }))
    await waitFor(() => expect(screen.getByTestId('camera-feed-relay')).toHaveTextContent('Receiving'))
    expect(screen.getByTestId('live-player')).toBe(second)
  })

  it('starts the player over 20 s after a reconnect when the relay never reports pulling', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const sent = plainReconnect()
      const { user } = renderPage(<PrinterCamera printer={spare()} />)
      await screen.findByRole('list', { name: 'Camera feeds' })
      const first = screen.getByTestId('live-player')

      await user.click(screen.getByRole('button', { name: 'Reconnect' }))
      await waitFor(() => expect(sent).toEqual([SPARE]))
      await act(() => vi.advanceTimersByTimeAsync(19_000))
      expect(screen.getByTestId('live-player')).toBe(first)
      await act(() => vi.advanceTimersByTimeAsync(1_500))
      await waitFor(() => expect(screen.getByTestId('live-player')).not.toBe(first))
    } finally {
      vi.useRealTimers()
    }
  })

  it("shows the refusal's text when the reconnect is refused", async () => {
    server.use(
      http.post('/api/v1/printers/:id/camera/reconnect', () =>
        HttpResponse.json(
          {
            type: 'https://scadbuddy.dev/problems/camera-not-recorded',
            title: 'Conflict',
            status: 409,
            detail: 'printer x is not recorded',
          },
          { status: 409 },
        ),
      ),
    )
    const { user } = renderPage(<PrinterCamera printer={spare()} />)
    await user.click(await screen.findByRole('button', { name: 'Reconnect' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('printer x is not recorded')
  })

  it("shows the refusal's title when it has no detail", async () => {
    server.use(
      http.post('/api/v1/printers/:id/camera/reconnect', () =>
        HttpResponse.json(
          { type: 'https://scadbuddy.dev/problems/camera-not-recorded', title: 'Camera not recorded', status: 409, detail: '' },
          { status: 409 },
        ),
      ),
    )
    const { user } = renderPage(<PrinterCamera printer={spare()} />)
    await user.click(await screen.findByRole('button', { name: 'Reconnect' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Camera not recorded')
  })

  it('keeps the Bambuddy MJPEG image for a printer without a live view', async () => {
    const reads: string[] = []
    server.use(
      http.get('/api/v1/printers/:id/camera', ({ params }) => {
        reads.push(String(params.id))
        return undefined
      }),
    )
    renderPage(<PrinterCamera printer={MJPEG} />)
    expect(screen.getByRole('img', { name: 'Live camera of 3DP-77A-114' })).toHaveAttribute(
      'src',
      '/api/v1/print/printers/2/camera/stream',
    )
    expect(screen.queryByTestId('live-player')).toBeNull()
    expect(reads).toEqual([])
  })

  it('offers the live camera of a printer with no Bambuddy link', () => {
    renderPage(<PrinterCamera printer={spare({ id: '00000000-0000-4000-8000-0000000000aa', path: 'native', printer_id: null, name: 'Garage' })} />)
    expect(screen.getByTestId('live-player')).toBeInTheDocument()
  })
})

describe('the snapshot fallback', () => {
  it('falls back to a snapshot with Refresh when the stream fails (#981)', async () => {
    const { user } = renderPage(<PrinterCamera printer={MJPEG} />)
    fireEvent.error(screen.getByRole('img', { name: 'Live camera of 3DP-77A-114' }))

    const snapshot = screen.getByRole('img', { name: 'Camera snapshot of 3DP-77A-114' })
    expect(snapshot.getAttribute('src')).toMatch(/^\/api\/v1\/print\/printers\/2\/camera\?at=\d+$/)
    expect(screen.getByRole('status')).toHaveTextContent('The live stream stopped')
    await user.click(screen.getByRole('button', { name: 'Try live again' }))
    expect(screen.getByRole('img', { name: 'Live camera of 3DP-77A-114' })).toBeInTheDocument()
  })

  it('takes a fresh snapshot on every fallback, never a cached one (#2752 review)', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
    const { user } = renderPage(<PrinterCamera printer={MJPEG} />)
    now.mockReturnValue(2000)
    fireEvent.error(screen.getByRole('img', { name: 'Live camera of 3DP-77A-114' }))
    expect(screen.getByRole('img', { name: 'Camera snapshot of 3DP-77A-114' })).toHaveAttribute(
      'src',
      '/api/v1/print/printers/2/camera?at=2000',
    )

    await user.click(screen.getByRole('button', { name: 'Try live again' }))
    now.mockReturnValue(3000)
    fireEvent.error(screen.getByRole('img', { name: 'Live camera of 3DP-77A-114' }))
    expect(screen.getByRole('img', { name: 'Camera snapshot of 3DP-77A-114' })).toHaveAttribute(
      'src',
      '/api/v1/print/printers/2/camera?at=3000',
    )
    now.mockRestore()
  })

  it("opens another printer's camera live, never first as the last one's snapshot (#2752 review)", () => {
    const view = renderPage(<PrinterCamera printer={MJPEG} />)
    fireEvent.error(screen.getByRole('img', { name: 'Live camera of 3DP-77A-114' }))
    expect(screen.getByRole('img', { name: 'Camera snapshot of 3DP-77A-114' })).toBeInTheDocument()

    const shown: string[] = []
    const observer = new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes)
          if (node instanceof Element)
            for (const img of [node, ...node.querySelectorAll('img')])
              if (img instanceof HTMLImageElement) shown.push(img.alt)
    })
    observer.observe(document.body, { childList: true, subtree: true })
    view.rerender(<PrinterCamera printer={printer({ ...(PRINTERS_NOW[0] as PrinterNow), camera_live: false })} />)
    observer.disconnect()

    expect(screen.getByRole('img', { name: 'Live camera of 3DP-31B-598' })).toBeInTheDocument()
    expect(shown.filter((alt) => alt.startsWith('Camera snapshot'))).toEqual([])
  })

  it('empties the live image as it unmounts, so the browser drops the stream (#3207)', () => {
    const view = renderPage(<PrinterCamera printer={MJPEG} />)
    const live = screen.getByRole('img', { name: 'Live camera of 3DP-77A-114' }) as HTMLImageElement
    expect(live.getAttribute('src')).toContain('/camera/stream')

    view.unmount()
    expect(live.getAttribute('src')).toBe('')
  })
})

describe('the camera tools without Advanced (#10975)', () => {
  it('shows no feed states while every feed receives, and links to the recordings', async () => {
    renderPage(<PrinterCamera printer={spare()} advanced={false} />)
    expect(screen.getByRole('link', { name: 'Recordings' })).toHaveAttribute('href', `/recordings?printer=${SPARE}`)
    // The feeds are read; all of the mock's receive, so neither they nor Reconnect show.
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
    expect(screen.queryByRole('list', { name: 'Camera feeds' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull()
  })

  it('shows the feed states and Reconnect once a feed stops receiving', async () => {
    renderPage(<PrinterCamera printer={spare()} advanced={false} />)
    setCameraFeeds(SPARE, [
      { part: 'relay', state: 'stalled', detail: 'no frames', updated_at: '2026-11-25T12:00:00Z' },
    ])
    act(() => emitRealtime('camera.feed', ['printers', `printer:${SPARE}`], { printer_id: SPARE }))
    await waitFor(() => expect(screen.getByTestId('camera-feed-relay')).toHaveTextContent('Stalled'))
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeInTheDocument()
  })
})

describe('the rewind (#7329)', () => {
  it('plays the recorded footage from a step back, then goes back to live', async () => {
    renderPage(<PrinterCamera printer={spare()} />)
    expect(screen.queryByTestId('camera-rewind')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Rewind' }))
    const rewind = await screen.findByTestId('camera-rewind')
    expect(within(rewind).getByTestId('camera-rewind-at')).toHaveTextContent('Live')
    // The track: the mock's footage of the last 6 hours, and its prints on it.
    await waitFor(() => expect(within(rewind).getByRole('slider', { name: 'Time to play from' })).toBeInTheDocument())

    fireEvent.click(within(rewind).getByRole('button', { name: 'Back 5 min' }))
    const player = await screen.findByTestId('recorded-player')
    expect(screen.queryByTestId('live-player')).toBeNull()
    expect(within(rewind).getByTestId('camera-rewind-at')).toHaveTextContent(/Footage from .*, 5 min ago/)
    // The mocked core cannot sign footage: the player says so, from the playlist's problem.
    expect(await within(player).findByText(/cannot sign camera footage/)).toBeInTheDocument()

    fireEvent.click(within(rewind).getByRole('button', { name: 'Back to live' }))
    expect(await screen.findByTestId('live-player')).toBeInTheDocument()
    expect(screen.queryByTestId('recorded-player')).toBeNull()
  })

  it('goes back to live when the track is closed (#10975)', async () => {
    renderPage(<PrinterCamera printer={spare()} />)
    const toggle = screen.getByRole('button', { name: 'Rewind' })
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(within(await screen.findByTestId('camera-rewind')).getByRole('button', { name: 'Back 5 min' }))
    expect(await screen.findByTestId('recorded-player')).toBeInTheDocument()

    fireEvent.click(toggle)
    expect(await screen.findByTestId('live-player')).toBeInTheDocument()
    expect(screen.queryByTestId('camera-rewind')).toBeNull()
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
  })

  it('asks for the footage from the picked time, on to now within the cap', () => {
    const now = Date.parse('2026-12-14T12:00:00Z')
    const near = rewindUrl(SPARE, new Date(now - 3600_000), now)
    expect(near.open).toBe(true)
    expect(near.src).toBe(`/api/v1/prints/footage/${SPARE}/index.m3u8?from=2026-12-14T11%3A00%3A00.000Z`)
    const far = rewindUrl(SPARE, new Date(now - 10 * 3600_000), now)
    expect(far.open).toBe(false)
    expect(far.src).toContain('to=2026-12-14T08%3A00%3A00.000Z')
  })
})
