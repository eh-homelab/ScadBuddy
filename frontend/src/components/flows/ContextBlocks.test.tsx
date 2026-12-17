import { act, screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../api/client'
import { stillFollow } from '../../api/printRecordings'
import { removeMockLabelQueue } from '../../mocks/features/labelPrinting'
import { Route, Routes } from 'react-router'
import { L, spoolId } from '../../mocks/features/filament/seed'
import { server } from '../../mocks/server'
import { LocationPage } from '../../pages/filament/LocationPage'
import { SpoolPage } from '../../pages/filament/SpoolPage'
import { installNdefStub } from '../../test/ndefStub'
import { renderPage } from '../../test/utils'
import { ContextBlocks } from './ContextBlocks'

vi.mock('../prints/LivePlayer', () => ({
  LivePlayer: ({ printerId }: { printerId: string }) => <div data-testid="live-player">{printerId}</div>,
}))

// #8062 — a task's context blocks (R8): one key each, drawn as text and never as markup.

const draw = (items: Record<string, unknown>[]) => renderPage(<ContextBlocks items={items} />)

describe('context blocks', () => {
  it('grows with the page: the box neither scrolls inside itself nor takes a tab stop (#8527)', () => {
    draw([{ text: 'Tare the scale' }, { checklist: ['Tare the scale', 'Weigh the spool', 'Put it back'] }])
    const box = screen.getByRole('group', { name: 'Context' })
    expect(box).not.toHaveAttribute('tabindex')
    expect(box.className).not.toMatch(/overflow-y-auto|max-h-/)
  })

  it('draws text as Markdown and never as raw HTML', () => {
    const { container } = draw([{ text: '**Check** the loop <b>now</b> <script>alert(1)</script>' }])
    expect(screen.getByText('Check').tagName).toBe('STRONG')
    expect(container.querySelector('script')).toBeNull()
    expect(container.querySelector('b')).toBeNull()
    expect(container).toHaveTextContent('<b>now</b>')
  })

  it('draws a table as a table', () => {
    draw([{ table: { columns: ['Part', 'Qty'], rows: [['Clip', 4], ['Key ring', 2]] } }])
    const table = screen.getByRole('table')
    expect(within(table).getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual(['Part', 'Qty'])
    expect(within(table).getAllByRole('row')).toHaveLength(3)
    expect(within(table).getByRole('cell', { name: 'Key ring' })).toBeInTheDocument()
  })

  it('draws a checklist whose ticks stay on the screen', async () => {
    const { user } = draw([{ checklist: ['Wipe the bed', 'Load the pink spool'] }])
    const tick = screen.getByRole('checkbox', { name: 'Wipe the bed' })
    expect(tick).not.toBeChecked()
    await user.click(tick)
    expect(tick).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Load the pink spool' })).not.toBeChecked()
  })

  it('draws what a weight should be', () => {
    draw([{ expect: { weight_g: 640, tolerance_g: 96 } }])
    expect(screen.getByText('Expect 640 g ± 96 g')).toBeInTheDocument()
  })

  it('draws an entity as a link to its page', () => {
    draw([{ entity: 'order:abc-1' }, { entity: 'spool:s-9' }])
    expect(screen.getByRole('link', { name: /order/i })).toHaveAttribute('href', '/orders/abc-1')
    expect(screen.getByRole('link', { name: /spool/i })).toHaveAttribute('href', '/filament/spools/s-9')
  })

  it('links a spool or place code to a page that opens that row (#8530)', async () => {
    const { user } = renderPage(
      <Routes>
        <Route path="/" element={<ContextBlocks items={[{ entity: 'spool:S-4' }, { entity: 'location:l04' }]} />} />
        <Route path="/filament/spools/:id" element={<SpoolPage />} />
        <Route path="/filament/locations/:id" element={<LocationPage />} />
      </Routes>,
    )
    expect(screen.getByRole('link', { name: 'spool S-4' })).toHaveAttribute('href', '/filament/spools/S-4')
    expect(screen.getByRole('link', { name: 'location l04' })).toHaveAttribute('href', '/filament/locations/l04')
    await user.click(screen.getByRole('link', { name: 'spool S-4' }))
    expect(await screen.findByRole('heading', { level: 1, name: /Spool #4\b/ })).toBeInTheDocument()
  })

  it('reads a coded entity image by the row id (#8530)', async () => {
    draw([{ image: { entity: 'spool:S-4', attachment_id: 'a-7' } }, { image: { entity: 'location:L-999', attachment_id: 'a-8' } }])
    expect(await screen.findByRole('img')).toHaveAttribute('src', `/api/v1/entities/spool%3A${spoolId(4)}/attachments/a-7/content`)
    expect(await screen.findByText('No location has the code L-999.')).toBeInTheDocument()
  })

  it('says what a code of the other kind names, and links it (#9692)', async () => {
    draw([{ image: { entity: 'spool:L-4', attachment_id: 'a-7' } }])
    expect(await screen.findByText('L-4 is not a spool.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open Place L-4' })).toHaveAttribute('href', `/filament/locations/${L.AMS_A1}`)
    expect(screen.queryByRole('img')).toBeNull()
  })

  it('says the code could not be looked up when the lookup fails (#9692)', async () => {
    server.use(http.get('/api/v1/codes/:code', () => HttpResponse.json({ detail: 'boom' }, { status: 500 })))
    draw([{ image: { entity: 'spool:S-4', attachment_id: 'a-7' } }])
    expect(await screen.findByText(/^ScadBuddy could not look up S-4: .+\. Try again\.$/)).toBeInTheDocument()
    expect(screen.queryByText(/has the code/)).toBeNull()
  })

  it('keeps one full stop when the lookup failure is already a sentence (#9776)', async () => {
    server.use(http.get('/api/v1/codes/:code', () => HttpResponse.json({ detail: 'Database unavailable.' }, { status: 503 })))
    draw([{ image: { entity: 'spool:S-4', attachment_id: 'a-7' } }])
    expect(await screen.findByText('ScadBuddy could not look up S-4: Database unavailable. Try again.')).toBeInTheDocument()
  })

  it('draws an image from the attachment content route', () => {
    draw([{ image: { entity: 'task:t-1', attachment_id: 'a-7' } }])
    expect(screen.getByRole('img')).toHaveAttribute('src', '/api/v1/entities/task%3At-1/attachments/a-7/content')
  })

  it('draws any other dict as a definition list', () => {
    const { container } = draw([{ order: 'SB-1042', note: 'Ring the bell', items: ['a', 'b'] }, { text: 'x', extra: 1 }])
    const terms = [...container.querySelectorAll('dt')].map((term) => term.textContent)
    expect(terms).toEqual(['order', 'note', 'items', 'text', 'extra'])
    expect(container.querySelector('dd')).toHaveTextContent('SB-1042')
  })

  it('draws a block of a wrong shape as a definition list', () => {
    const { container } = draw([{ table: 'nope' }, { checklist: [1] }])
    expect([...container.querySelectorAll('dt')].map((term) => term.textContent)).toEqual(['table', 'checklist'])
  })

  it('draws nothing for no context', () => {
    const { container } = draw([{}])
    expect(container).toBeEmptyDOMElement()
  })

  describe('camera (#9889)', () => {
    const STILL = { name: `camera_still-${'a'.repeat(64)}`, mediaType: 'image/jpeg', taken_at: '2026-12-14T09:30:00Z' }
    const NEWER = { name: `camera_still-${'b'.repeat(64)}`, mediaType: 'image/jpeg', taken_at: '2026-12-14T09:31:00Z' }
    const stillSrc = (name: string) => `/api/v1/printers/p-1/camera/stills/${name}`
    const noStill = () => HttpResponse.json({ title: 'Not Found', status: 404, reason: 'no_still' }, { status: 404 })
    const serveCamera = (
      { still, bambuddy = null }: { still: typeof STILL | null; bambuddy?: number | null },
      live: boolean,
    ) =>
      server.use(
        http.get('/api/v1/printers', () =>
          HttpResponse.json([{ id: 'p-1', name: 'H2C', bambuddy_printer_id: bambuddy }]),
        ),
        http.get('/api/v1/printers/:id/camera', () => HttpResponse.json({ feeds: [], live, recorded: live })),
        http.get('/api/v1/printers/:id/camera/still', () => (still ? HttpResponse.json(still) : noStill())),
      )

    it("draws a camera block as ScadBuddy's own still with Refresh and Watch live (#9925)", async () => {
      serveCamera({ still: STILL, bambuddy: 3 }, true)
      draw([{ camera: { printer: 'p-1' } }])
      expect(await screen.findByRole('img', { name: 'Camera still of H2C' })).toHaveAttribute('src', stillSrc(STILL.name))
      expect(screen.getByText(`H2C, taken at ${new Date(STILL.taken_at).toLocaleTimeString()}`)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Refresh' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Watch live' })).toBeInTheDocument()
      expect(screen.queryByTestId('live-player')).toBeNull()
    })

    it("never shows Bambuddy's camera for a printer ScadBuddy does not record (#9925)", async () => {
      serveCamera({ still: null, bambuddy: 3 }, false)
      const { container } = draw([{ camera: { printer: 'p-1' } }])
      expect(await screen.findByText('No camera for this printer.')).toBeInTheDocument()
      expect(container.querySelector('img')).toBeNull()
    })

    it('Refresh shows the still the recorders took', async () => {
      serveCamera({ still: STILL }, true)
      server.use(http.post('/api/v1/printers/:id/camera/still', () => HttpResponse.json(NEWER)))
      const { user } = draw([{ camera: { printer: 'p-1' } }])
      await user.click(await screen.findByRole('button', { name: 'Refresh' }))
      await waitFor(() =>
        expect(screen.getByRole('img', { name: 'Camera still of H2C' })).toHaveAttribute('src', stillSrc(NEWER.name)),
      )
    })

    it('Refresh waits for a still the recorders still make', async () => {
      const follow = { ...stillFollow }
      stillFollow.intervalMs = 10
      try {
        let reads = 0
        serveCamera({ still: null }, true)
        server.use(
          http.post('/api/v1/printers/:id/camera/still', () => HttpResponse.json({ status: 'making' }, { status: 202 })),
          http.get('/api/v1/printers/:id/camera/still', () => (++reads > 2 ? HttpResponse.json(NEWER) : noStill())),
        )
        const { user } = draw([{ camera: { printer: 'p-1' } }])
        expect(await screen.findByText('H2C has no still yet. Watch live to see it.')).toBeInTheDocument()
        await user.click(screen.getByRole('button', { name: 'Take a still' }))
        expect(await screen.findByRole('img', { name: 'Camera still of H2C' })).toHaveAttribute('src', stillSrc(NEWER.name))
      } finally {
        Object.assign(stillFollow, follow)
      }
    })

    it('Refresh says when ScadBuddy is not recording the printer', async () => {
      serveCamera({ still: STILL }, false)
      server.use(
        http.post('/api/v1/printers/:id/camera/still', () =>
          HttpResponse.json({ title: 'Conflict', status: 409, reason: 'no_footage' }, { status: 409 }),
        ),
      )
      const { user } = draw([{ camera: { printer: 'p-1' } }])
      await user.click(await screen.findByRole('button', { name: 'Refresh' }))
      expect(await screen.findByRole('status')).toHaveTextContent('ScadBuddy is not recording H2C now, so it has no new still.')
      expect(screen.getByRole('img', { name: 'Camera still of H2C' })).toHaveAttribute('src', stillSrc(STILL.name))
    })

    it('switches to live and back, and ends live when the tab is hidden', async () => {
      serveCamera({ still: STILL }, true)
      const { user } = draw([{ camera: { printer: 'p-1', start: 'still' } }])
      await user.click(await screen.findByRole('button', { name: 'Watch live' }))
      expect(screen.getByTestId('live-player')).toHaveTextContent('p-1')
      await user.click(screen.getByRole('button', { name: 'Back to still' }))
      expect(screen.queryByTestId('live-player')).toBeNull()
      await user.click(screen.getByRole('button', { name: 'Watch live' }))
      expect(screen.getByTestId('live-player')).toBeInTheDocument()
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(screen.queryByTestId('live-player')).toBeNull()
      hidden.mockRestore()
    })

    it('starts live when the block says so', async () => {
      serveCamera({ still: STILL }, true)
      draw([{ camera: { printer: 'p-1', start: 'live' } }])
      expect(await screen.findByTestId('live-player')).toBeInTheDocument()
    })

    it('ends live when the block leaves the screen', async () => {
      const callbacks: ((entries: { isIntersecting: boolean }[]) => void)[] = []
      class FakeObserver {
        constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
          callbacks.push(callback)
        }
        observe() {}
        disconnect() {}
      }
      vi.stubGlobal('IntersectionObserver', FakeObserver)
      try {
        serveCamera({ still: STILL }, true)
        draw([{ camera: { printer: 'p-1', start: 'live' } }])
        expect(await screen.findByTestId('live-player')).toBeInTheDocument()
        act(() => callbacks.forEach((call) => call([{ isIntersecting: false }])))
        expect(screen.queryByTestId('live-player')).toBeNull()
        act(() => callbacks.forEach((call) => call([{ isIntersecting: true }])))
        expect(screen.queryByTestId('live-player')).toBeNull()
        expect(screen.getByRole('button', { name: 'Watch live' })).toBeInTheDocument()
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('a relay-only printer starts live only on ask, can stop, and stays stopped when the tab returns', async () => {
      serveCamera({ still: null }, true)
      const { user } = draw([{ camera: { printer: 'p-1' } }])
      await user.click(await screen.findByRole('button', { name: 'Watch live' }))
      expect(screen.getByTestId('live-player')).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Stop live' }))
      expect(screen.queryByTestId('live-player')).toBeNull()
      await user.click(screen.getByRole('button', { name: 'Watch live' }))
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      hidden.mockReturnValue(false)
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(screen.queryByTestId('live-player')).toBeNull()
      hidden.mockRestore()
    })

    it('a printer the registry does not know says there is no camera', async () => {
      server.use(
        http.get('/api/v1/printers', () => HttpResponse.json([])),
        http.get('/api/v1/printers/:id/camera', () => HttpResponse.json({ title: 'Not Found', status: 404 }, { status: 404 })),
      )
      draw([{ camera: { printer: 'p-1' } }])
      expect(await screen.findByText('No camera for this printer.')).toBeInTheDocument()
    })

    it('shows the text of any other camera failure', async () => {
      server.use(
        http.get('/api/v1/printers', () => HttpResponse.json([{ id: 'p-1', name: 'H2C', bambuddy_printer_id: 3 }])),
        http.get('/api/v1/printers/:id/camera', () =>
          HttpResponse.json({ title: 'Bad Gateway', status: 502, detail: 'the relay is down' }, { status: 502 }),
        ),
      )
      draw([{ camera: { printer: 'p-1' } }])
      expect(await screen.findByText(/The camera could not be read: the relay is down/)).toBeInTheDocument()
    })

    it('a printer with no camera says so and keeps the answer', async () => {
      serveCamera({ still: null }, false)
      draw([{ camera: { printer: 'p-1' } }, { text: 'Still here' }])
      expect(await screen.findByText('No camera for this printer.')).toBeInTheDocument()
      expect(screen.getByText('Still here')).toBeInTheDocument()
    })

    it('draws a camera block of a wrong shape as a definition list', () => {
      const { container } = draw([{ camera: { printer: 'p-1', start: 'video' } }])
      expect([...container.querySelectorAll('dt')].map((term) => term.textContent)).toEqual(['camera'])
    })
  })

  describe('write_tag (#10365)', () => {
    it('writes the place tag from the task when the browser has Web NFC', async () => {
      const stub = installNdefStub()
      try {
        const { user } = draw([{ write_tag: 'location:L-4' }])
        await user.click(await screen.findByRole('button', { name: 'Write tag for H2C AMS-A slot 1' }))
        expect(await screen.findByText(/A tap on the tag opens/)).toHaveTextContent('/x/L-4')
        expect(screen.queryByRole('button', { name: 'Write tag for H2C AMS-A slot 1' })).toBeNull()
      } finally {
        stub.restore()
      }
    })

    it("links to the place's page to write the tag when the browser has no NFC", async () => {
      draw([{ write_tag: `location:${L.AMS_A1}` }])
      const link = await screen.findByRole('link', { name: 'Open the place to write its tag' })
      expect(link).toHaveAttribute('href', `/filament/locations/${L.AMS_A1}?write=tag`)
      expect(screen.getByText('Writing a tag needs NFC in the browser: open this task in Chrome on an Android phone.')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /^Write tag for/ })).toBeNull()
    })

    it('says when no place has the code', async () => {
      draw([{ write_tag: 'location:L-999' }])
      expect(await screen.findByRole('alert')).toHaveTextContent('No place has the code L-999.')
    })
  })

  describe('print_labels (#10360)', () => {
    const stops: (() => void)[] = []
    afterEach(() => {
      for (const stop of stops.splice(0)) stop()
    })

    /** Every labels file the block asked for, and every job it sent. */
    function watch() {
      const files: unknown[] = []
      const jobs: string[] = []
      const listen = ({ request }: { request: Request }) => {
        const url = new URL(request.url)
        if (request.method === 'POST' && url.pathname.endsWith('/filament/labels')) void request.clone().json().then((body) => files.push(body))
        if (request.method === 'POST' && url.pathname.includes('/label-printing/')) jobs.push(`${url.pathname}${url.search}`)
      }
      server.events.on('request:start', listen)
      stops.push(() => server.events.removeListener('request:start', listen))
      return { files, jobs }
    }

    it('prints the labels on the saved queue with the saved options', async () => {
      await api.putSettings({
        filament_label_queue: 'S-EDCDU03-2x1',
        filament_label_job_options: { media_type: 'Direct', darkness: 12, print_rate: '4' },
      })
      const seen = watch()
      const { user } = draw([{ print_labels: [`spool:${spoolId(1)}`, 'location:L-2'] }])
      await user.click(screen.getByRole('button', { name: 'Print 2 labels' }))
      await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/^Sent 2 labels to Zebra GK420t, 2 x 1 in labels \(job \d+\)\.$/))
      expect(seen.files).toEqual([expect.objectContaining({ spool_ids: [spoolId(1)], location_ids: [L.SHELF_A], format: 'pdf' })])
      expect(seen.jobs).toEqual(['/api/v1/label-printing/queues/S-EDCDU03-2x1/jobs?media_type=Direct&darkness=12&print_rate=4'])
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('says to choose a queue when none is saved, and sends nothing', async () => {
      const seen = watch()
      const { user } = draw([{ print_labels: [`spool:${spoolId(1)}`] }])
      await user.click(screen.getByRole('button', { name: 'Print label' }))
      const alert = await screen.findByRole('alert')
      expect(alert).toHaveTextContent('No label queue is saved. Choose one on the Labels page.')
      expect(within(alert).getByRole('link', { name: 'Open Labels' })).toHaveAttribute('href', '/filament/labels')
      expect(seen.files).toEqual([])
      expect(seen.jobs).toEqual([])
    })

    it('says when the print server no longer has the saved queue', async () => {
      await api.putSettings({ filament_label_queue: 'S-EDCDU03-2x1' })
      removeMockLabelQueue('S-EDCDU03-2x1')
      const seen = watch()
      const { user } = draw([{ print_labels: [`spool:${spoolId(1)}`] }])
      await user.click(screen.getByRole('button', { name: 'Print label' }))
      expect(await screen.findByRole('alert')).toHaveTextContent('The print server no longer has the queue S-EDCDU03-2x1.')
      expect(seen.jobs).toEqual([])
    })

    it('names a code that names nothing', async () => {
      await api.putSettings({ filament_label_queue: 'S-EDCDU03-2x1' })
      const seen = watch()
      const { user } = draw([{ print_labels: ['spool:S-99999'] }])
      await user.click(screen.getByRole('button', { name: 'Print label' }))
      expect(await screen.findByRole('alert')).toHaveTextContent('No spool has the code S-99999.')
      await waitFor(() => expect(seen.jobs).toEqual([]))
    })

    it('names a kind it cannot print, as an unchecked block from before #10360 may hold', async () => {
      await api.putSettings({ filament_label_queue: 'S-EDCDU03-2x1' })
      const { user } = draw([{ print_labels: ['constructor:x'] }])
      await user.click(screen.getByRole('button', { name: 'Print label' }))
      expect(await screen.findByRole('alert')).toHaveTextContent('A label of constructor cannot print here.')
    })

    it('draws a malformed block as a definition list', () => {
      const { container } = draw([{ print_labels: 'spool:S-1' }])
      expect(screen.queryByRole('button', { name: /Print/ })).not.toBeInTheDocument()
      expect([...container.querySelectorAll('dt')].map((term) => term.textContent)).toEqual(['print_labels'])
    })
  })
})
