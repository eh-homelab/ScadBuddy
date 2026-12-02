import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PRINTERS_NOW, setPrintersNow } from '../../mocks/features/printersNow'
import { cameraReconnects, setCameraFeeds } from '../../mocks/features/camera'
import { server } from '../../mocks/server'
import { emitRealtime } from '../../mocks/realtime'
import { renderPage } from '../../test/utils'
import { resetBambuddyLinks, setBambuddyLinks } from '../../lib/bambuddyLinks'
import type * as Embed from '../../lib/embed'
import type { PrinterNow } from '../../api/types'
import { LiveJobItem } from './LiveJobItem'
import { liveJobs } from './liveJobs'
import { NOW_POLL_MS, NOW_SIGNAL_MS, usePrintersNow } from '../printers/usePrintersNow'
import { PrinterStrip } from './NowPrinting'
import { mergeCards } from './nowCards'

/**
 * #3745 — one read of the printers, as the Prints page makes it: the strip of printers,
 * and their working jobs as rows of the list (`printer-job-<id>`).
 */
function NowPrinting() {
  const now = usePrintersNow()
  return (
    <>
      <PrinterStrip now={now} />
      <ul aria-label="Prints">
        {liveJobs(now.cards ?? [], []).map((job) => (
          <LiveJobItem key={job.key} job={job} view="list" />
        ))}
      </ul>
    </>
  )
}

const frame = vi.hoisted(() => ({ embedded: false }))
vi.mock('../../lib/embed', async (original) => ({
  ...(await original<typeof Embed>()),
  isEmbedded: () => frame.embedded,
}))

afterEach(() => {
  vi.useRealTimers()
  frame.embedded = false
  resetBambuddyLinks()
  Object.defineProperty(document, 'referrer', { value: '', configurable: true })
})

describe('NowPrinting (#977)', () => {
  it("shows each printer's job, progress, time left and HMS errors, whoever started it", async () => {
    renderPage(<NowPrinting />)

    const paused = await screen.findByTestId('printer-job-1')
    expect(paused).toHaveTextContent('3DP-31B-598')
    expect(paused).toHaveTextContent('Paused')
    expect(paused).toHaveTextContent('Bracket')
    expect(within(paused).getByRole('progressbar', { name: '3DP-31B-598 progress' })).toHaveAttribute(
      'aria-valuenow',
      '32',
    )
    expect(paused).toHaveTextContent('Layer 9/90')
    expect(paused).toHaveTextContent('1h 21m left')
    const errors = screen.getByTestId('printer-now-hms-1')
    expect(errors).toHaveTextContent('Spaghetti detected: check the print. HMS 0C008042')
    expect(errors).toHaveTextContent('No description from Bambuddy HMS 0700220000020025')
    expect(errors).toHaveClass('text-warn')
    // Started from Bambuddy: the job links its archive there, not a ScadBuddy print (#3743).
    const bambuddy = within(paused).getByRole('link', { name: 'Bracket, in Bambuddy' })
    expect(bambuddy).toHaveAttribute('href', 'http://bambuddy.local/archives/90')
    expect(bambuddy).toHaveAttribute('target', '_blank')

    const linked = screen.getByTestId('printer-job-2')
    // ScadBuddy's job, archived: its print in ScadBuddy.
    expect(within(linked).getByRole('link', { name: 'Nova' })).toHaveAttribute('href', '/prints/37')
    expect(linked).toHaveTextContent('Printing 66% · 54m left')

    const idle = screen.getByTestId('printer-now-3')
    expect(idle).toHaveTextContent('Idle')
    expect(within(idle).queryByRole('progressbar')).toBeNull()
    // No job link: its one link opens its slots on the Printers page.
    expect(within(idle).getAllByRole('link').map((link) => link.getAttribute('aria-label'))).toEqual(['Slots of Spare'])
    expect(screen.queryByTestId('printer-job-3')).toBeNull()
  })

  it('keeps the job off the strip: a working printer says its state, not its job (#3745)', async () => {
    renderPage(<NowPrinting />)
    const paused = await screen.findByTestId('printer-now-1')
    expect(screen.getByRole('region', { name: 'Printers' })).toContainElement(paused)
    expect(paused).toHaveTextContent('Paused')
    expect(paused).not.toHaveTextContent('Bracket')
    expect(within(paused).queryByRole('progressbar')).toBeNull()
    expect(within(paused).queryByTestId('job-picture')).toBeNull()
    // The printer's own state stays on its card: its HMS errors and its camera.
    expect(within(paused).getByTestId('printer-now-hms-1')).toBeInTheDocument()
    expect(within(paused).getByRole('button', { name: 'Camera of 3DP-31B-598' })).toBeInTheDocument()
    // The job's state is words on its row, not colour alone.
    expect(within(screen.getByTestId('printer-job-1')).getByText('Paused: Spaghetti detected: check the print.')).toBeInTheDocument()
  })

  it('marks the jobs ScadBuddy queued or started, and no other (#3741)', async () => {
    renderPage(<NowPrinting />)

    const linked = await screen.findByTestId('printer-job-2')
    expect(within(linked).getByText('Queued from ScadBuddy')).toBeInTheDocument()
    // Started from Bambuddy, and an idle printer: no mark.
    expect(within(screen.getByTestId('printer-job-1')).queryByText('Queued from ScadBuddy')).toBeNull()
    expect(within(screen.getByTestId('printer-now-3')).queryByText('Queued from ScadBuddy')).toBeNull()
  })

  it('opens Bambuddy on the hostname framing ScadBuddy', async () => {
    setBambuddyLinks({ bambuddy_url: null, bambuddy_web_urls: 'http://bambuddy.local, http://bambuddy.lan:8000' })
    frame.embedded = true
    Object.defineProperty(document, 'referrer', { value: 'http://bambuddy.lan:8000/external/3', configurable: true })
    renderPage(<NowPrinting />)

    const paused = await screen.findByTestId('printer-job-1')
    expect(within(paused).getByRole('link', { name: 'Bracket, in Bambuddy' })).toHaveAttribute(
      'href',
      'http://bambuddy.lan:8000/archives/90',
    )
  })

  it('names the archive beside the link where Bambuddy has no page per archive (#3743)', async () => {
    const [paused] = PRINTERS_NOW
    // A Bambuddy before 1.3.0: the server links its archives page.
    setPrintersNow([{ ...paused!, bambuddy_url: 'http://bambuddy.local/archives', bambuddy_archive_page: false }])
    renderPage(<NowPrinting />)

    const card = await screen.findByTestId('printer-job-1')
    expect(within(card).getByRole('link', { name: "Bracket, archive 90 in Bambuddy's archives" })).toHaveAttribute(
      'href',
      'http://bambuddy.local/archives',
    )
    expect(card).toHaveTextContent('Bracket · archive 90')
  })

  it("takes the server's word that a link is the archive's own page, whatever its shape (#5840)", async () => {
    const [paused] = PRINTERS_NOW
    setPrintersNow([
      { ...paused!, bambuddy_url: 'http://bambuddy.local/archives/90?view=detail', bambuddy_archive_page: true },
    ])
    renderPage(<NowPrinting />)

    const card = await screen.findByTestId('printer-job-1')
    expect(within(card).getByRole('link', { name: 'Bracket, in Bambuddy' })).toHaveAttribute(
      'href',
      'http://bambuddy.local/archives/90?view=detail',
    )
    expect(card).not.toHaveTextContent('archive 90')
  })

  it("shows a working job's picture: ScadBuddy's, Bambuddy's cover, or a placeholder (#3742)", async () => {
    const [paused, ours, idle] = PRINTERS_NOW
    setPrintersNow([
      paused!,
      ours!,
      idle!,
      { ...paused!, id: '00000000-0000-4000-8000-000000000008', printer_id: 8, name: 'LAN', archive_id: 91, picture: null },
    ])
    renderPage(<NowPrinting />)

    const cover = within(await screen.findByTestId('printer-job-1')).getByTestId('job-picture')
    expect(cover.querySelector('img')).toHaveAttribute('src', '/api/v1/farm/printers/1/cover?archive=90')
    // The job's name is beside it.
    expect(cover.querySelector('img')).toHaveAttribute('alt', '')
    const render = within(screen.getByTestId('printer-job-2')).getByTestId('job-picture')
    expect(render.querySelector('img')).toHaveAttribute('src', '/api/v1/outputs/luna-0001/thumbnail')
    const none = within(screen.getByTestId('printer-job-8')).getByTestId('job-picture')
    expect(within(none).getByTestId('job-picture-placeholder')).toBeInTheDocument()
    // An idle printer has no job to picture.
    expect(within(screen.getByTestId('printer-now-3')).queryByTestId('job-picture')).toBeNull()

    fireEvent.error(cover.querySelector('img')!)
    expect(cover.querySelector('img')).toBeNull()
    expect(within(cover).getByTestId('job-picture-placeholder')).toBeInTheDocument()
  })

  it("links ScadBuddy's job to its subject's page until Bambuddy archives it (#3743)", async () => {
    const [, ours] = PRINTERS_NOW
    const job = ours!.scadbuddy!
    setPrintersNow([
      { ...ours!, archive_id: null, linked: false, scadbuddy: { ...job, archive_id: null } },
      {
        ...ours!,
        id: '00000000-0000-4000-8000-000000000009',
        printer_id: 9,
        name: 'Library printer',
        job_name: 'Bracket plate',
        archive_id: null,
        linked: false,
        scadbuddy: { ...job, subject: 'library:1630', output_id: null, slug: null, library_file_id: 1630, archive_id: null },
      },
    ])
    renderPage(<NowPrinting />)

    const output = await screen.findByTestId('printer-job-2')
    expect(within(output).getByRole('link', { name: 'Nova' })).toHaveAttribute('href', '/edit/luna-0001')
    const library = screen.getByTestId('printer-job-9')
    expect(within(library).getByRole('link', { name: 'Bracket plate' })).toHaveAttribute('href', '/library?file=1630')
  })

  it('follows the printers as they change', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    renderPage(<NowPrinting />)
    const card = await screen.findByTestId('printer-job-2')
    expect(card).toHaveTextContent('66%')

    setPrintersNow(PRINTERS_NOW.map((printer) => (printer.printer_id === 2 ? { ...printer, progress: 80 } : printer)))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NOW_POLL_MS)
    })
    expect(await screen.findByText('80%')).toBeInTheDocument()
  })

  it('says a failed read rather than showing nothing', async () => {
    server.use(
      http.get('/api/v1/print/printers/now', () =>
        HttpResponse.json({ detail: 'could not reach Bambuddy' }, { status: 502 }),
      ),
    )
    renderPage(<NowPrinting />)
    expect(await screen.findByTestId('now-printing-error')).toHaveTextContent('could not reach Bambuddy')
  })

  it('keeps the newest read when an older one answers last (#2750 review)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let release = () => {}
    let reads = 0
    server.use(
      http.get('/api/v1/print/printers/now', async () => {
        reads += 1
        const stale = reads === 2
        const printers = PRINTERS_NOW.map((printer) =>
          printer.printer_id === 2 ? { ...printer, progress: stale ? 70 : reads === 1 ? 66 : 90 } : printer,
        )
        // The timer's read hangs until the visibility read has answered.
        if (stale) await new Promise<void>((resolve) => (release = resolve))
        return HttpResponse.json({ printers })
      }),
    )
    renderPage(<NowPrinting />)
    expect(await screen.findByText('66%')).toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(NOW_POLL_MS)
    })
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(await screen.findByText('90%')).toBeInTheDocument()
    await act(async () => {
      release()
      await vi.advanceTimersByTimeAsync(50)
    })
    expect(screen.getByTestId('printer-job-2')).toHaveTextContent('90%')
    expect(screen.queryByText('70%')).toBeNull()
  })

  it('lists an HMS code reported twice twice (#2750 review)', async () => {
    const twice = { code: '0C008042', description: 'Spaghetti detected: check the print.' }
    setPrintersNow(
      PRINTERS_NOW.map((printer) => (printer.printer_id === 1 ? { ...printer, hms: [twice, twice] } : printer)),
    )
    const errors = vi.spyOn(console, 'error')
    renderPage(<NowPrinting />)

    const list = await screen.findByTestId('printer-now-hms-1')
    expect(within(list).getAllByRole('listitem')).toHaveLength(2)
    expect(errors.mock.calls.flat().join(' ')).not.toMatch(/same key/)
    errors.mockRestore()
  })

  it('shows a LAN-only printer without a camera (#3823)', async () => {
    const lan: PrinterNow = {
      ...(PRINTERS_NOW[2] as PrinterNow),
      id: '00000000-0000-4000-8000-0000000000aa',
      path: 'native',
      printer_id: null,
      name: 'Garage',
      camera_live: false,
    }
    setPrintersNow([...PRINTERS_NOW, lan])
    renderPage(<NowPrinting />)

    const card = await screen.findByTestId(`printer-now-${lan.id}`)
    expect(card).toHaveTextContent('Garage')
    expect(within(card).queryByRole('button', { name: /Camera/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Camera of 3DP-31B-598' })).toBeInTheDocument()
  })

  it("labels each card with the link that answered (#3823)", async () => {
    const lan: PrinterNow = {
      ...(PRINTERS_NOW[2] as PrinterNow),
      id: '00000000-0000-4000-8000-0000000000aa',
      path: 'native',
      printer_id: null,
      name: 'Garage',
    }
    const silent: PrinterNow = { ...lan, id: '00000000-0000-4000-8000-0000000000bb', path: 'none', name: 'Attic', activity: 'offline' }
    setPrintersNow([...PRINTERS_NOW, lan, silent])
    renderPage(<NowPrinting />)

    const card = await screen.findByTestId(`printer-now-${lan.id}`)
    expect(within(card).getByText('LAN')).toBeInTheDocument()
    expect(within(screen.getByTestId('printer-now-1')).getByText('Bambuddy')).toBeInTheDocument()
    expect(within(screen.getByTestId(`printer-now-${silent.id}`)).queryByText(/^(LAN|Bambuddy)$/)).toBeNull()
  })

  it('links each printer to its card on the Printers page (#8948)', async () => {
    renderPage(<NowPrinting />)

    const card = await screen.findByTestId('printer-now-1')
    expect(within(card).getByRole('link', { name: 'Slots of 3DP-31B-598' })).toHaveAttribute(
      'href',
      `/printers#printer-${PRINTERS_NOW[0]!.id}`,
    )
  })

  it('reads the printers again when one changes, without waiting for the poll (#3823)', async () => {
    renderPage(<NowPrinting />)
    const card = await screen.findByTestId('printer-job-2')
    expect(card).toHaveTextContent('66%')

    setPrintersNow(PRINTERS_NOW.map((printer) => (printer.printer_id === 2 ? { ...printer, progress: 80 } : printer)))
    await waitFor(() => {
      emitRealtime('printer.report', ['printers', `printer:${PRINTERS_NOW[1]!.id}`], {})
      expect(screen.getByText('80%')).toBeInTheDocument()
    })
  })

  it('counts every read toward the signal throttle, and hears only printer events (#4340 review M5)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let reads = 0
    server.events.on('request:start', ({ request }) => {
      if (new URL(request.url).pathname === '/api/v1/print/printers/now') reads += 1
    })
    renderPage(<NowPrinting />)
    await screen.findByTestId('printer-now-2')
    // Subscribed: a report reads (after the throttle from the first read).
    await waitFor(async () => {
      emitRealtime('printer.report', ['printers', `printer:${PRINTERS_NOW[1]!.id}`], {})
      await act(async () => {
        await vi.advanceTimersByTimeAsync(NOW_SIGNAL_MS)
      })
      expect(reads).toBeGreaterThan(1)
    })
    // A visibility read, then a report straight after it: the report waits out the throttle.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NOW_SIGNAL_MS)
    })
    const before = reads
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await waitFor(() => expect(reads).toBe(before + 1))
    const afterVisibility = reads
    act(() => emitRealtime('printer.report', ['printers', `printer:${PRINTERS_NOW[1]!.id}`], {}))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NOW_SIGNAL_MS / 2)
    })
    expect(reads).toBe(afterVisibility)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NOW_SIGNAL_MS)
    })
    await waitFor(() => expect(reads).toBe(afterVisibility + 1))
    // Another kind on the topic is not news.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NOW_SIGNAL_MS)
    })
    act(() => emitRealtime('printer.other', ['printers'], {}))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NOW_SIGNAL_MS * 2)
    })
    expect(reads).toBe(afterVisibility + 1)
  })

  it('is absent with no printers', async () => {
    setPrintersNow([])
    renderPage(<NowPrinting />)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
    })
    expect(screen.queryByTestId('now-printing')).toBeNull()
  })

  it('opens the live camera with the job status beside it, and closing it drops the stream (#981)', async () => {
    const { user } = renderPage(<NowPrinting />)
    await screen.findByTestId('printer-now-1')
    await user.click(screen.getByRole('button', { name: 'Camera of 3DP-31B-598' }))

    const dialog = await screen.findByRole('dialog', { name: '3DP-31B-598 camera' })
    expect(within(dialog).getByRole('img', { name: 'Live camera of 3DP-31B-598' })).toHaveAttribute(
      'src',
      '/api/v1/print/printers/1/camera/stream',
    )
    const status = within(dialog).getByTestId('printer-camera-status')
    expect(status).toHaveTextContent('Paused')
    expect(status).toHaveTextContent('Layer 9/90')
    expect(status).toHaveTextContent('Spaghetti detected')

    await user.click(within(dialog).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('img', { name: /Live camera/ })).toBeNull())
  })

  it('empties the live image as the dialog closes, so the browser drops the stream (#3207)', async () => {
    const { user } = renderPage(<NowPrinting />)
    await screen.findByTestId('printer-now-2')
    await user.click(screen.getByRole('button', { name: 'Camera of 3DP-77A-114' }))
    const dialog = await screen.findByRole('dialog', { name: '3DP-77A-114 camera' })
    const live = within(dialog).getByRole('img', { name: 'Live camera of 3DP-77A-114' }) as HTMLImageElement
    expect(live.getAttribute('src')).toContain('/camera/stream')

    await user.click(within(dialog).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '3DP-77A-114 camera' })).toBeNull())
    expect(live.getAttribute('src')).toBe('')
  })

  it('falls back to a snapshot with Refresh when the stream fails (#981)', async () => {
    const { user } = renderPage(<NowPrinting />)
    await screen.findByTestId('printer-now-2')
    await user.click(screen.getByRole('button', { name: 'Camera of 3DP-77A-114' }))
    const dialog = await screen.findByRole('dialog', { name: '3DP-77A-114 camera' })
    fireEvent.error(within(dialog).getByRole('img', { name: 'Live camera of 3DP-77A-114' }))

    const snapshot = within(dialog).getByRole('img', { name: 'Camera snapshot of 3DP-77A-114' })
    expect(snapshot.getAttribute('src')).toMatch(/^\/api\/v1\/print\/printers\/2\/camera\?at=\d+$/)
    expect(within(dialog).getByRole('status')).toHaveTextContent('The live stream stopped')
    await user.click(within(dialog).getByRole('button', { name: 'Try live again' }))
    expect(within(dialog).getByRole('img', { name: 'Live camera of 3DP-77A-114' })).toBeInTheDocument()
  })

  it('takes a fresh snapshot on every fallback, never a cached one (#2752 review)', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
    const { user } = renderPage(<NowPrinting />)
    await screen.findByTestId('printer-now-2')
    await user.click(screen.getByRole('button', { name: 'Camera of 3DP-77A-114' }))
    const dialog = await screen.findByRole('dialog', { name: '3DP-77A-114 camera' })
    now.mockReturnValue(2000)
    fireEvent.error(within(dialog).getByRole('img', { name: 'Live camera of 3DP-77A-114' }))
    expect(within(dialog).getByRole('img', { name: 'Camera snapshot of 3DP-77A-114' })).toHaveAttribute(
      'src',
      '/api/v1/print/printers/2/camera?at=2000',
    )

    await user.click(within(dialog).getByRole('button', { name: 'Try live again' }))
    now.mockReturnValue(3000)
    fireEvent.error(within(dialog).getByRole('img', { name: 'Live camera of 3DP-77A-114' }))
    expect(within(dialog).getByRole('img', { name: 'Camera snapshot of 3DP-77A-114' })).toHaveAttribute(
      'src',
      '/api/v1/print/printers/2/camera?at=3000',
    )
    now.mockRestore()
  })

  it("opens another printer's camera live, never first as the last one's snapshot (#2752 review)", async () => {
    const { user } = renderPage(<NowPrinting />)
    await screen.findByTestId('printer-now-2')
    await user.click(screen.getByRole('button', { name: 'Camera of 3DP-77A-114' }))
    const workshop = await screen.findByRole('dialog', { name: '3DP-77A-114 camera' })
    fireEvent.error(within(workshop).getByRole('img', { name: 'Live camera of 3DP-77A-114' }))
    expect(within(workshop).getByRole('img', { name: 'Camera snapshot of 3DP-77A-114' })).toBeInTheDocument()
    await user.click(within(workshop).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '3DP-77A-114 camera' })).toBeNull())

    const shown: string[] = []
    const observer = new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes)
          if (node instanceof Element)
            for (const img of [node, ...node.querySelectorAll('img')])
              if (img instanceof HTMLImageElement) shown.push(img.alt)
    })
    observer.observe(document.body, { childList: true, subtree: true })
    await user.click(screen.getByRole('button', { name: 'Camera of 3DP-31B-598' }))
    const other = await screen.findByRole('dialog', { name: '3DP-31B-598 camera' })
    observer.disconnect()

    expect(within(other).getByRole('img', { name: 'Live camera of 3DP-31B-598' })).toBeInTheDocument()
    expect(shown.filter((alt) => alt.startsWith('Camera snapshot'))).toEqual([])
  })

  it('closes the camera of a printer that drops out, and does not reopen it when it is back (#2752 review)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { user } = renderPage(<NowPrinting />)
    await screen.findByTestId('printer-now-2')
    await user.click(screen.getByRole('button', { name: 'Camera of 3DP-77A-114' }))
    await screen.findByRole('dialog', { name: '3DP-77A-114 camera' })

    setPrintersNow(PRINTERS_NOW.filter((printer) => printer.printer_id !== 2))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NOW_POLL_MS)
    })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '3DP-77A-114 camera' })).toBeNull())

    setPrintersNow(PRINTERS_NOW)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NOW_POLL_MS)
    })
    expect(await screen.findByTestId('printer-now-2')).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: '3DP-77A-114 camera' })).toBeNull()
  })

  // #4942, #4939 — the card of a printer a native run waits on carries the run's controls.
  it("shows a native run's controls on its printer's card, with the plate warning while it waits for a clear", async () => {
    const control = { run_id: 'f'.repeat(32), waiting: 2, awaiting_clear: true, queued: false, queued_for_print: false, printer_idle: false, waiting_for_trays: false }
    setPrintersNow(
      PRINTERS_NOW.map((printer) =>
        printer.printer_id === 3
          ? { ...printer, activity: 'finished' as const, state: 'FINISH', awaiting_plate_clear: true, lan_run: control }
          : printer,
      ),
    )
    renderPage(<NowPrinting />)
    const card = await screen.findByTestId('printer-now-3')
    expect(within(card).getByTestId('lan-run-controls')).toHaveTextContent('Clear the plate of Spare')
    expect(within(card).getByRole('button', { name: 'Plate is clear — start the next print' })).toBeInTheDocument()
    expect(within(card).getByTestId('printer-now-plate-3')).toBeInTheDocument()
    expect(within(screen.getByTestId('printer-now-1')).queryByTestId('lan-run-controls')).toBeNull()
  })

  describe('the plate warning (#3632)', () => {
    const finished = PRINTERS_NOW.map((printer) =>
      printer.printer_id === 3
        ? { ...printer, activity: 'finished' as const, state: 'FINISH', awaiting_plate_clear: true }
        : printer,
    )
    const poll = async () => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(NOW_POLL_MS)
      })
    }

    it('shows a placeholder while the first read is out, not nothing', async () => {
      const gate: { release?: () => void } = {}
      server.use(
        http.get('/api/v1/print/printers/now', async () => {
          await new Promise<void>((resolve) => (gate.release = resolve))
          return HttpResponse.json({ printers: finished })
        }),
      )
      renderPage(<NowPrinting />)
      expect(screen.getByTestId('now-printing')).toHaveAttribute('aria-busy', 'true')
      expect(screen.getByTestId('now-printing-loading')).toBeInTheDocument()
      await waitFor(() => expect(gate.release).toBeDefined())
      gate.release?.()
      expect(await screen.findByTestId('printer-now-plate-3')).toBeInTheDocument()
      expect(screen.queryByTestId('now-printing-loading')).toBeNull()
    })

    it('is a warning, not a footnote', async () => {
      setPrintersNow(finished)
      renderPage(<NowPrinting />)
      const warning = await screen.findByTestId('printer-now-plate-3')
      expect(warning).toHaveTextContent('Clear the plate of Spare before the next print.')
      expect(warning).toHaveClass('text-warn')
    })

    it('asks for a look when Bambuddy could not say', async () => {
      setPrintersNow(
        finished.map((printer) => (printer.printer_id === 3 ? { ...printer, awaiting_plate_clear: null } : printer)),
      )
      renderPage(<NowPrinting />)
      expect(await screen.findByTestId('printer-now-plate-3')).toHaveTextContent(
        'could not tell whether the plate of Spare is clear',
      )
      expect(screen.queryByTestId('printer-now-plate-1')).toBeNull()
    })

    it("says on a working job's row that the printers' read is stale, as its card does (#5940)", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      renderPage(<NowPrinting />)
      const row = await screen.findByTestId('printer-job-2')
      expect(within(row).queryByTestId('printer-job-stale-2')).toBeNull()

      server.use(
        http.get('/api/v1/print/printers/now', () => HttpResponse.json({ detail: 'no Bambuddy' }, { status: 502 })),
      )
      await poll()
      const stale = await within(screen.getByTestId('printer-job-2')).findByTestId('printer-job-stale-2')
      expect(stale).toHaveTextContent(/^Last seen at .+ · no Bambuddy$/)
      // The same words as the printer's card.
      expect(screen.getByTestId('printer-now-stale-2')).toHaveTextContent(stale.textContent!)
      // The last state read is still there, under its age.
      expect(screen.getByTestId('printer-job-2')).toHaveTextContent('Printing 66% · 54m left')
    })

    it('keeps the last card through an empty read, a failed status read and a failed request', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      setPrintersNow(finished)
      renderPage(<NowPrinting />)
      expect(await screen.findByTestId('printer-now-plate-3')).toBeInTheDocument()

      setPrintersNow([])
      await poll()
      expect(await screen.findByTestId('printer-now-stale-3')).toHaveTextContent('did not list this printer')
      expect(screen.getByTestId('printer-now-3')).toHaveTextContent('Finished')
      expect(screen.getByTestId('printer-now-plate-3')).toBeInTheDocument()

      setPrintersNow(
        finished.map((printer) =>
          printer.printer_id === 3
            ? { ...printer, activity: 'unknown' as const, awaiting_plate_clear: null, error: 'Bambuddy timed out' }
            : printer,
        ),
      )
      await poll()
      await waitFor(() => expect(screen.getByTestId('printer-now-stale-3')).toHaveTextContent('Bambuddy timed out'))
      expect(screen.getByTestId('printer-now-3')).toHaveTextContent('Finished')
      expect(screen.getByTestId('printer-now-plate-3')).toHaveTextContent('Clear the plate of Spare')

      server.use(
        http.get('/api/v1/print/printers/now', () => HttpResponse.json({ detail: 'no Bambuddy' }, { status: 502 })),
      )
      await poll()
      expect(await screen.findByTestId('now-printing-error')).toHaveTextContent('no Bambuddy')
      expect(screen.getByTestId('printer-now-plate-3')).toBeInTheDocument()

      server.resetHandlers()
      setPrintersNow(PRINTERS_NOW)
      await poll()
      await waitFor(() => expect(screen.queryByTestId('printer-now-stale-3')).toBeNull())
      expect(screen.queryByTestId('printer-now-plate-3')).toBeNull()
    })

    it('replaces a failed card with the next one when there is no good one to keep', () => {
      const failed: PrinterNow = { ...(PRINTERS_NOW[0] as PrinterNow), activity: 'unknown', error: 'boom' }
      const first = mergeCards(null, [failed], 1)
      expect(first).toEqual([{ printer: failed, seenAt: 1, stale: null }])
      const again = { ...failed, error: 'boom again' }
      expect(mergeCards(first, [again], 2)).toEqual([{ printer: again, seenAt: 2, stale: null }])
    })
  })
})

describe('the live camera (#7330)', () => {
  const SPARE = '00000000-0000-4000-8000-000000000003'

  it('plays the live view with each feed state beside it', async () => {
    const { user } = renderPage(<NowPrinting />)
    await user.click(await screen.findByRole('button', { name: 'Camera of Spare' }))
    const dialog = await screen.findByRole('dialog', { name: 'Spare camera' })

    expect(within(dialog).queryByRole('img', { name: /Live camera/ })).toBeNull()
    expect(within(dialog).getByTestId('live-player').querySelector('video')).not.toBeNull()
    const feeds = await within(dialog).findByRole('list', { name: 'Camera feeds' })
    expect(within(feeds).getByTestId('camera-feed-relay')).toHaveTextContent('Live feed')
    expect(within(feeds).getByTestId('camera-feed-relay')).toHaveTextContent('Receiving')
    expect(within(feeds).getByTestId('camera-feed-recorder')).toHaveTextContent('Recording')
    expect(within(feeds).getByTestId('camera-feed-recorder')).toHaveTextContent('Receiving')
  })

  it('reads the feed states again on the printer topic', async () => {
    const { user } = renderPage(<NowPrinting />)
    await user.click(await screen.findByRole('button', { name: 'Camera of Spare' }))
    const dialog = await screen.findByRole('dialog', { name: 'Spare camera' })
    await within(dialog).findByRole('list', { name: 'Camera feeds' })

    setCameraFeeds(SPARE, [
      { part: 'relay', state: 'retrying', detail: 'connection refused', updated_at: '2026-11-25T12:00:00Z' },
    ])
    act(() => emitRealtime('camera.feed', ['printers', `printer:${SPARE}`], { printer_id: SPARE }))
    await waitFor(() => expect(within(dialog).getByTestId('camera-feed-relay')).toHaveTextContent('Retrying'))
    expect(within(dialog).getByTestId('camera-feed-relay')).toHaveTextContent('connection refused')
    expect(within(dialog).queryByTestId('camera-feed-recorder')).toBeNull()
  })

  it('asks the relay to reconnect, once per click', async () => {
    const { user } = renderPage(<NowPrinting />)
    await user.click(await screen.findByRole('button', { name: 'Camera of Spare' }))
    const dialog = await screen.findByRole('dialog', { name: 'Spare camera' })
    await user.click(await within(dialog).findByRole('button', { name: 'Reconnect' }))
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
    const { user } = renderPage(<NowPrinting />)
    await user.click(await screen.findByRole('button', { name: 'Camera of Spare' }))
    const dialog = await screen.findByRole('dialog', { name: 'Spare camera' })
    await within(dialog).findByRole('list', { name: 'Camera feeds' })
    // A player that starts over is a new element (LivePlayer is keyed by the attempt).
    const first = within(dialog).getByTestId('live-player')

    await user.click(within(dialog).getByRole('button', { name: 'Reconnect' }))
    await waitFor(() => expect(sent).toEqual([SPARE]))
    expect(await within(dialog).findByText('Reconnecting the camera.')).toBeInTheDocument()
    // The event itself, and the teardown's reports, are no reason to start over.
    act(() => emitRealtime('camera.reconnect', ['printers', `printer:${SPARE}`], { printer_id: SPARE }))
    setCameraFeeds(SPARE, [{ part: 'relay', state: 'stopped', detail: null, updated_at: '2026-11-25T12:00:05Z' }])
    act(() => emitRealtime('camera.feed', ['printers', `printer:${SPARE}`], { printer_id: SPARE }))
    await waitFor(() => expect(within(dialog).getByTestId('camera-feed-relay')).toHaveTextContent('Stopped'))
    expect(within(dialog).getByTestId('live-player')).toBe(first)

    setCameraFeeds(SPARE, [{ part: 'relay', state: 'pulling', detail: null, updated_at: '2026-11-25T12:00:08Z' }])
    act(() => emitRealtime('camera.feed', ['printers', `printer:${SPARE}`], { printer_id: SPARE }))
    await waitFor(() => expect(within(dialog).getByTestId('live-player')).not.toBe(first))
    // Later reports do not start it over again.
    const second = within(dialog).getByTestId('live-player')
    act(() => emitRealtime('camera.feed', ['printers', `printer:${SPARE}`], { printer_id: SPARE }))
    await waitFor(() => expect(within(dialog).getByTestId('camera-feed-relay')).toHaveTextContent('Receiving'))
    expect(within(dialog).getByTestId('live-player')).toBe(second)
  })

  it('starts the player over 20 s after a reconnect when the relay never reports pulling', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const sent = plainReconnect()
    const { user } = renderPage(<NowPrinting />)
    await user.click(await screen.findByRole('button', { name: 'Camera of Spare' }))
    const dialog = await screen.findByRole('dialog', { name: 'Spare camera' })
    await within(dialog).findByRole('list', { name: 'Camera feeds' })
    // A player that starts over is a new element (LivePlayer is keyed by the attempt).
    const first = within(dialog).getByTestId('live-player')

    await user.click(within(dialog).getByRole('button', { name: 'Reconnect' }))
    await waitFor(() => expect(sent).toEqual([SPARE]))
    await act(() => vi.advanceTimersByTimeAsync(19_000))
    expect(within(dialog).getByTestId('live-player')).toBe(first)
    await act(() => vi.advanceTimersByTimeAsync(1_500))
    await waitFor(() => expect(within(dialog).getByTestId('live-player')).not.toBe(first))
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
    const { user } = renderPage(<NowPrinting />)
    await user.click(await screen.findByRole('button', { name: 'Camera of Spare' }))
    const dialog = await screen.findByRole('dialog', { name: 'Spare camera' })
    await user.click(await within(dialog).findByRole('button', { name: 'Reconnect' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('printer x is not recorded')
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
    const { user } = renderPage(<NowPrinting />)
    await user.click(await screen.findByRole('button', { name: 'Camera of Spare' }))
    const dialog = await screen.findByRole('dialog', { name: 'Spare camera' })
    await user.click(await within(dialog).findByRole('button', { name: 'Reconnect' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Camera not recorded')
  })

  it('keeps the Bambuddy MJPEG image for a printer without a live view', async () => {
    const reads: string[] = []
    server.use(
      http.get('/api/v1/printers/:id/camera', ({ params }) => {
        reads.push(String(params.id))
        return undefined
      }),
    )
    const { user } = renderPage(<NowPrinting />)
    await user.click(await screen.findByRole('button', { name: 'Camera of 3DP-77A-114' }))
    const dialog = await screen.findByRole('dialog', { name: '3DP-77A-114 camera' })
    expect(within(dialog).getByRole('img', { name: 'Live camera of 3DP-77A-114' })).toHaveAttribute(
      'src',
      '/api/v1/print/printers/2/camera/stream',
    )
    expect(within(dialog).queryByTestId('live-player')).toBeNull()
    expect(reads).toEqual([])
  })

  it('offers the live camera of a printer with no Bambuddy link', async () => {
    const lan: PrinterNow = {
      ...(PRINTERS_NOW[2] as PrinterNow),
      id: '00000000-0000-4000-8000-0000000000aa',
      path: 'native',
      printer_id: null,
      name: 'Garage',
      camera_live: true,
    }
    setPrintersNow([...PRINTERS_NOW, lan])
    const { user } = renderPage(<NowPrinting />)
    await user.click(await screen.findByRole('button', { name: 'Camera of Garage' }))
    const dialog = await screen.findByRole('dialog', { name: 'Garage camera' })
    expect(within(dialog).getByTestId('live-player')).toBeInTheDocument()
  })
})
