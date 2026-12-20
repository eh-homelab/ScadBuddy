import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { PrinterNow } from '../../api/types'
import { resetBambuddyLinks, setBambuddyLinks } from '../../lib/bambuddyLinks'
import type * as Embed from '../../lib/embed'
import { PRINTERS_NOW } from '../../mocks/features/printersNow'
import { prints } from '../../mocks/fixtures'
import { mockSettings, setMockSettings, setPrintRunPrinter, setPrintsListServedByCore } from '../../mocks/handlers'
import { server } from '../../mocks/server'
import { printLabel } from '../prints/prints'
import { renderPage } from '../../test/utils'
import type { NowCard } from '../prints/nowCards'
import { RECHECK_MS } from './LastJob'
import { PrinterLiveState } from './PrinterLiveState'

const frame = vi.hoisted(() => ({ embedded: false }))
vi.mock('../../lib/embed', async (original) => ({
  ...(await original<typeof Embed>()),
  isEmbedded: () => frame.embedded,
}))

afterEach(() => {
  frame.embedded = false
  resetBambuddyLinks()
  Object.defineProperty(document, 'referrer', { value: '', configurable: true })
})

const [PAUSED, OURS, IDLE] = PRINTERS_NOW as [PrinterNow, PrinterNow, PrinterNow]
const card = (printer: PrinterNow, stale: string | null = null): NowCard => ({ printer, seenAt: 1, stale })
const show = (printer: PrinterNow, stale: string | null = null) =>
  renderPage(<PrinterLiveState card={card(printer, stale)} />)

describe('PrinterLiveState', () => {
  it('reads an unfinished last job again until it ends (#10876)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const idle = { ...IDLE, id: '00000000-0000-4000-8000-000000000001', printer_id: 1 }
    const newest = prints.find((print) => print.printer_id === 1)!
    const kept = { status: newest.status, started_at: newest.started_at, completed_at: newest.completed_at }
    onTestFinished(() => {
      Object.assign(newest, kept)
    })
    // Core has not recorded the end yet.
    Object.assign(newest, { status: 'printing', started_at: '2026-09-27T04:09:36Z', completed_at: null })
    show(idle)
    const last = await screen.findByTestId(`printer-last-job-${idle.id}`)
    expect(within(last).getByText('Printing')).toBeInTheDocument()
    expect(within(last).getByText(/^Started/)).toBeInTheDocument()
    Object.assign(newest, { status: 'completed', completed_at: '2026-09-27T05:56:53Z' })
    await act(() => vi.advanceTimersByTimeAsync(RECHECK_MS))
    expect(await within(last).findByText(/^Ended/)).toBeInTheDocument()
    expect(within(last).queryByText('Printing')).toBeNull()
  })

  it('reads an unfinished last job again after a read that failed (#10927)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const idle = { ...IDLE, id: '00000000-0000-4000-8000-000000000001', printer_id: 1 }
    const newest = prints.find((print) => print.printer_id === 1)!
    const kept = { status: newest.status, started_at: newest.started_at, completed_at: newest.completed_at }
    onTestFinished(() => {
      Object.assign(newest, kept)
    })
    Object.assign(newest, { status: 'printing', started_at: '2026-09-27T04:09:36Z', completed_at: null })
    show(idle)
    const last = await screen.findByTestId(`printer-last-job-${idle.id}`)
    expect(within(last).getByText('Printing')).toBeInTheDocument()
    let failed = 0
    server.use(
      http.get(
        '/api/v1/prints',
        () => {
          failed += 1
          return HttpResponse.json({ detail: 'core is restarting' }, { status: 503 })
        },
        { once: true },
      ),
    )
    await act(() => vi.advanceTimersByTimeAsync(RECHECK_MS))
    await vi.waitFor(() => expect(failed).toBe(1))
    expect(within(last).getByText('Printing')).toBeInTheDocument()
    Object.assign(newest, { status: 'completed', completed_at: '2026-09-27T05:56:53Z' })
    await act(() => vi.advanceTimersByTimeAsync(RECHECK_MS))
    expect(await within(last).findByText(/^Ended/)).toBeInTheDocument()
  })

  it("names a LAN-only printer's last job by the printer its run names (#10876)", async () => {
    const lanOnly = { ...IDLE, id: '00000000-0000-4000-8000-0000000000aa', printer_id: null }
    const theirs = prints.find((print) => print.printer_id === 2) ?? prints.at(-1)!
    setPrintRunPrinter(theirs.archive_id, lanOnly.id)
    show(lanOnly)
    const last = await screen.findByTestId(`printer-last-job-${lanOnly.id}`)
    expect(within(last).getByText(printLabel(theirs))).toBeInTheDocument()
  })

  it("names an idle printer's last job, and nothing where core does not list prints (#9611)", async () => {
    const idle = { ...IDLE, id: '00000000-0000-4000-8000-000000000001', printer_id: 1 }
    const newest = prints.find((print) => print.printer_id === 1)!
    const served = show(idle)
    const last = await screen.findByTestId(`printer-last-job-${idle.id}`)
    expect(within(last).getByText(printLabel(newest))).toBeInTheDocument()
    served.unmount()
    // A printing card shows its job, not the last one.
    const working = show({ ...OURS, id: idle.id })
    await screen.findByText('Queued from ScadBuddy')
    expect(screen.queryByTestId(`printer-last-job-${idle.id}`)).toBeNull()
    working.unmount()
    setPrintsListServedByCore(false)
    try {
      show(idle)
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(screen.queryByTestId(`printer-last-job-${idle.id}`)).toBeNull()
    } finally {
      setPrintsListServedByCore(true)
    }
  })

  it('marks the jobs ScadBuddy queued or started, and no other (#3741)', () => {
    const ours = show(OURS)
    expect(screen.getByText('Queued from ScadBuddy')).toBeInTheDocument()
    ours.unmount()
    // Started from Bambuddy, and an idle printer: no mark.
    const bambuddy = show(PAUSED)
    expect(screen.queryByText('Queued from ScadBuddy')).toBeNull()
    bambuddy.unmount()
    show(IDLE)
    expect(screen.queryByText('Queued from ScadBuddy')).toBeNull()
  })

  it('opens Bambuddy on the hostname framing ScadBuddy', () => {
    setBambuddyLinks({ bambuddy_url: null, bambuddy_web_urls: 'http://bambuddy.local, http://bambuddy.lan:8000' })
    frame.embedded = true
    Object.defineProperty(document, 'referrer', { value: 'http://bambuddy.lan:8000/external/3', configurable: true })
    show(PAUSED)

    expect(screen.getByRole('link', { name: 'Bracket, in Bambuddy' })).toHaveAttribute(
      'href',
      'http://bambuddy.lan:8000/archives/90',
    )
  })

  it('names the archive beside the link where Bambuddy has no page per archive (#3743)', () => {
    // A Bambuddy before 1.3.0: the server links its archives page.
    const { container } = show({ ...PAUSED, bambuddy_url: 'http://bambuddy.local/archives', bambuddy_archive_page: false })

    expect(screen.getByRole('link', { name: "Bracket, archive 90 in Bambuddy's archives" })).toHaveAttribute(
      'href',
      'http://bambuddy.local/archives',
    )
    expect(container).toHaveTextContent('Bracket · archive 90')
  })

  it("takes the server's word that a link is the archive's own page, whatever its shape (#5840)", () => {
    const { container } = show({
      ...PAUSED,
      bambuddy_url: 'http://bambuddy.local/archives/90?view=detail',
      bambuddy_archive_page: true,
    })

    expect(screen.getByRole('link', { name: 'Bracket, in Bambuddy' })).toHaveAttribute(
      'href',
      'http://bambuddy.local/archives/90?view=detail',
    )
    expect(container).not.toHaveTextContent('archive 90')
  })

  it("shows a working job's picture: ScadBuddy's, Bambuddy's cover, or a placeholder (#3742)", () => {
    const first = show(PAUSED)
    const cover = screen.getByTestId('job-picture')
    expect(cover.querySelector('img')).toHaveAttribute('src', '/api/v1/farm/printers/1/cover?archive=90')
    // The job's name is beside it.
    expect(cover.querySelector('img')).toHaveAttribute('alt', '')
    fireEvent.error(cover.querySelector('img')!)
    expect(cover.querySelector('img')).toBeNull()
    expect(within(cover).getByTestId('job-picture-placeholder')).toBeInTheDocument()
    first.unmount()

    const second = show(OURS)
    expect(screen.getByTestId('job-picture').querySelector('img')).toHaveAttribute(
      'src',
      '/api/v1/outputs/luna-0001/thumbnail',
    )
    second.unmount()

    const third = show({ ...PAUSED, id: '00000000-0000-4000-8000-000000000008', printer_id: 8, name: 'LAN', archive_id: 91, picture: null })
    expect(within(screen.getByTestId('job-picture')).getByTestId('job-picture-placeholder')).toBeInTheDocument()
    third.unmount()

    // An idle printer has no job to picture.
    show(IDLE)
    expect(screen.queryByTestId('job-picture')).toBeNull()
  })

  it("links ScadBuddy's job to its subject's page until Bambuddy archives it (#3743)", () => {
    const job = OURS.scadbuddy!
    const output = show({ ...OURS, archive_id: null, linked: false, scadbuddy: { ...job, archive_id: null } })
    expect(screen.getByRole('link', { name: 'Nova' })).toHaveAttribute('href', '/edit/luna-0001')
    output.unmount()

    show({
      ...OURS,
      id: '00000000-0000-4000-8000-000000000009',
      printer_id: 9,
      name: 'Library printer',
      job_name: 'Bracket plate',
      archive_id: null,
      linked: false,
      scadbuddy: { ...job, subject: 'library:1630', output_id: null, slug: null, library_file_id: 1630, archive_id: null },
    })
    expect(screen.getByRole('link', { name: 'Bracket plate' })).toHaveAttribute('href', '/library?file=1630')
  })

  it("shows each working printer's job, progress and time left", () => {
    const { container } = show(PAUSED)
    expect(container).toHaveTextContent('Bracket')
    expect(screen.getByRole('progressbar', { name: '3DP-31B-598 progress' })).toHaveAttribute('aria-valuenow', '32')
    expect(container).toHaveTextContent('Layer 9/90')
    expect(container).toHaveTextContent('1h 21m left')
  })

  it('lists an HMS code reported twice twice (#2750 review)', () => {
    const twice = { code: '0C008042', description: 'Spaghetti detected: check the print.', listed: true, table: true, severity: 2 }
    const errors = vi.spyOn(console, 'error')
    show({ ...PAUSED, hms: [twice, twice] })

    const list = screen.getByTestId('printer-hms-1')
    expect(within(list).getAllByRole('listitem')).toHaveLength(2)
    expect(errors.mock.calls.flat().join(' ')).not.toMatch(/same key/)
    errors.mockRestore()
  })

  it('lists each HMS error with its code, its text, its module and its severity (#9457)', () => {
    show({
      ...PAUSED,
      hms: [
        {
          code: '0300010000010007',
          description: 'The heatbed temperature is abnormal.',
          description_source: 'bambu_studio',
          listed: true,
          table: true,
          severity: 1,
          severity_label: 'fatal',
          module: 'Motion controller',
        },
        { code: '0500060000020005', description: null, listed: true, table: true, severity: 2, severity_label: 'serious', module: 'Mainboard' },
        { code: '0C008042', description: null, listed: false, table: true, severity: 2 },
        { code: '0C008043', description: null, listed: false, table: false, severity: 2 },
      ],
    })

    const items = within(screen.getByTestId('printer-hms-1')).getAllByRole('listitem')
    expect(items.map((item) => item.textContent)).toEqual([
      'The heatbed temperature is abnormal. HMS 0300010000010007 (Motion controller, fatal)',
      'Bambu gives no text for this code HMS 0500060000020005 (Mainboard, serious)',
      'Unknown code HMS 0C008042',
      // #10952: no table was read for the printer, so the code is not called unknown.
      'No Bambu text for this printer HMS 0C008043',
    ])
  })

  it('links each HMS code to the setting\'s web search (#9457)', async () => {
    setMockSettings({ ...mockSettings(), hms_search_url_template: 'https://wiki.lan/hms/{short}?full={code}' })
    show({ ...PAUSED, hms: [{ code: '050002000003000A', description: null, listed: true, table: true, severity: 3 }] })

    const link = await screen.findByRole('link', { name: 'Search the web for HMS 050002000003000A' })
    expect(link).toHaveAttribute('href', 'https://wiki.lan/hms/0x3000a?full=0500_0200_0003_000A')
    expect(link).toHaveAttribute('target', '_blank')
  })

  it('links no HMS code when the search setting is empty (#9457)', async () => {
    const read = vi.fn()
    setMockSettings({ ...mockSettings(), hms_search_url_template: null })
    server.use(http.get('/api/v1/settings', () => (read(), undefined)))
    show({ ...PAUSED, hms: [{ code: '050002000003000A', description: null, listed: true, table: true, severity: 3 }] })

    await waitFor(() => expect(read).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByTestId('printer-hms-1')).toHaveTextContent('HMS 050002000003000A'))
    expect(within(screen.getByTestId('printer-hms-1')).queryByRole('link')).toBeNull()
  })

  it('shows the camera inline, with no dialog', () => {
    show({ ...IDLE, camera_live: true })
    expect(screen.getByTestId('live-player')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows no camera for an offline, failed or stale printer', () => {
    const live = { ...IDLE, camera_live: true }
    const offline = show({ ...live, activity: 'offline' })
    expect(screen.queryByTestId('live-player')).toBeNull()
    offline.unmount()
    const failed = show({ ...live, error: 'boom' })
    expect(screen.queryByTestId('live-player')).toBeNull()
    expect(screen.getByText('boom')).toBeInTheDocument()
    failed.unmount()
    show(live, 'read failed')
    expect(screen.queryByTestId('live-player')).toBeNull()
  })

  it("shows a native run's controls on its printer's card, with the plate warning while it waits for a clear", () => {
    const control = { run_id: 'f'.repeat(32), waiting: 2, awaiting_clear: true, queued: false, queued_for_print: false, printer_idle: false, waiting_for_trays: false, clear_said: false }
    const finished = {
      ...IDLE,
      camera_live: false,
      activity: 'finished' as const,
      state: 'FINISH',
      awaiting_plate_clear: true,
      lan_run: control,
    }
    const first = show(finished)
    expect(screen.getByTestId('lan-run-controls')).toHaveTextContent('Clear the plate of Spare')
    expect(screen.getByRole('button', { name: 'Plate is clear — start the next print' })).toBeInTheDocument()
    expect(screen.getByTestId('printer-plate-3')).toBeInTheDocument()
    first.unmount()

    // A stale card does not offer the run's controls.
    show(finished, 'read failed')
    expect(screen.queryByTestId('lan-run-controls')).toBeNull()
  })
})
