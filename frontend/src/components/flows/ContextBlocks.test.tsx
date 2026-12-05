import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { Route, Routes } from 'react-router'
import { L, spoolId } from '../../mocks/features/filament/seed'
import { server } from '../../mocks/server'
import { LocationPage } from '../../pages/filament/LocationPage'
import { SpoolPage } from '../../pages/filament/SpoolPage'
import { renderPage } from '../../test/utils'
import { ContextBlocks } from './ContextBlocks'

vi.mock('../prints/LivePlayer', () => ({
  LivePlayer: ({ printerId }: { printerId: string }) => <div data-testid="live-player">{printerId}</div>,
}))

// #8062 — a task's context blocks (R8): one key each, drawn as text and never as markup.

const draw = (items: Record<string, unknown>[]) => renderPage(<ContextBlocks items={items} />)

describe('context blocks', () => {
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
    const serveCamera = (row: { bambuddy_printer_id: number | null }, live: boolean) =>
      server.use(
        http.get('/api/v1/printers', () => HttpResponse.json([{ id: 'p-1', name: 'H2C', ...row }])),
        http.get('/api/v1/printers/:id/camera', () => HttpResponse.json({ feeds: [], live, recorded: live })),
      )

    it('draws a camera block as a still with Watch live', async () => {
      serveCamera({ bambuddy_printer_id: 3 }, true)
      draw([{ camera: { printer: 'p-1' } }])
      expect(await screen.findByRole('img', { name: 'Camera still of H2C' })).toHaveAttribute(
        'src',
        expect.stringMatching(/^\/api\/v1\/print\/printers\/3\/camera\?at=\d+$/),
      )
      expect(screen.getByRole('button', { name: 'Refresh' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Watch live' })).toBeInTheDocument()
      expect(screen.queryByTestId('live-player')).toBeNull()
    })

    it('switches to live and back, and ends live when the tab is hidden', async () => {
      serveCamera({ bambuddy_printer_id: 3 }, true)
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
      serveCamera({ bambuddy_printer_id: 3 }, true)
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
        serveCamera({ bambuddy_printer_id: 3 }, true)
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
      serveCamera({ bambuddy_printer_id: null }, true)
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
      serveCamera({ bambuddy_printer_id: null }, false)
      draw([{ camera: { printer: 'p-1' } }, { text: 'Still here' }])
      expect(await screen.findByText('No camera for this printer.')).toBeInTheDocument()
      expect(screen.getByText('Still here')).toBeInTheDocument()
    })

    it('draws a camera block of a wrong shape as a definition list', () => {
      const { container } = draw([{ camera: { printer: 'p-1', start: 'video' } }])
      expect([...container.querySelectorAll('dt')].map((term) => term.textContent)).toEqual(['camera'])
    })

    it('renders ScadBuddy camera.still without Bambuddy or live and refreshes it (#9925)', async () => {
      let current = {
        name: 'aaaa.jpg',
        mediaType: 'image/jpeg',
        taken_at: '2026-12-05T10:00:00Z',
      }
      server.use(
        http.get('/api/v1/printers', () =>
          HttpResponse.json([{ id: 'p-1', name: 'H2C', bambuddy_printer_id: null }]),
        ),
        http.get('/api/v1/printers/:id/camera', () =>
          HttpResponse.json({ feeds: [], live: false, recorded: true, still: current }),
        ),
      )
      draw([{ camera: { printer: 'p-1', start: 'still' } }])
      expect(await screen.findByRole('img', { name: 'Camera still of H2C' })).toHaveAttribute(
        'src',
        '/api/v1/printers/p-1/camera/stills/aaaa.jpg',
      )
      expect(screen.getByText(/H2C, taken at /)).toBeInTheDocument()

      current = {
        name: 'bbbb.jpg',
        mediaType: 'image/jpeg',
        taken_at: '2026-12-05T10:05:00Z',
      }
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
      await waitFor(() =>
        expect(screen.getByRole('img', { name: 'Camera still of H2C' })).toHaveAttribute(
          'src',
          '/api/v1/printers/p-1/camera/stills/bbbb.jpg',
        ),
      )
    })
  })
})
