import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getSpool, listTags, moveSpool, postTagRead } from '../../api/filament'
import { mockSignedIn } from '../../mocks/features/auth'
import { entityMock } from '../../mocks/features/entities'
import { L, M, T, spoolId } from '../../mocks/features/filament/seed'
import { seedNfcJob } from '../../mocks/features/filament/tags'
import { OLD_PHONE, setDevices, setStepMs } from '../../mocks/features/devices'
import { queueScanCodes } from '../../mocks/features/scan'
import { codeScanLog } from '../../components/filament/scan/scanLog'
import type { CodeScan } from '../../api/scan'
import { resetRealtime } from '../../lib/realtime'
import { signOut } from '../../lib/signIn'
import { server } from '../../mocks/server'
import { filamentLinks } from '../../lib/filamentLinks'
import { installNdefStub, type NdefStub } from '../../test/ndefStub'
import { HttpResponse, http } from 'msw'
import { Link, MemoryRouter, Route, Routes, useLocation, useParams } from 'react-router'
import { renderPage } from '../../test/utils'
import { LOCATION_WAIT_MS, READ_PHOTO_WAIT_MS } from '../../components/filament/scan/scanCamera'
import { LIST_POLL_MS } from '../../components/devices/useDevices'
import { ScanPage } from './ScanPage'

/** A stand-in for `CodePage` at `/x/<code>`, where "Open what I scan at once" opens a thing (#9833). */
function Opened() {
  const { code } = useParams()
  return <h1>{`Opened ${code}`}</h1>
}

const open = () => renderPage(<ScanPage />, { route: '/scan', path: '/scan' })
const json = (text: string) => new TextEncoder().encode(text)
/** A place label's `url` record, as Web NFC hands the page a URL's bytes. */
const PLACE_LABEL = { recordType: 'url', data: json('https://scadbuddy.example/x/L-4?from=label') }
const OPEN_AT_ONCE_KEY = 'scadbuddy.scan.openAtOnce'
const OPENSPOOL_PLA = json('{"protocol":"openspool","version":"1.0","type":"PLA","color_hex":"FFAABB","brand":"Generic","min_temp":"220","max_temp":"240"}')

/** Each API request the page sends, as `METHOD path` with its JSON body. */
function sent() {
  const requests: { line: string; body: unknown }[] = []
  const listener = ({ request }: { request: Request }) => {
    const url = new URL(request.url)
    const copy = request.clone()
    void copy.text().then((text) => {
      const parse = (): unknown => {
        try {
          return text ? JSON.parse(text) : null
        } catch {
          return text
        }
      }
      requests.push({ line: `${request.method} ${url.pathname}`, body: parse() })
    })
  }
  server.events.on('request:start', listener)
  return { requests, off: () => server.events.removeListener('request:start', listener) }
}

describe('the scan page without Web NFC (#7273)', () => {
  it('asks for Chrome on Android with a copyable link under Help when Web NFC is missing', async () => {
    const { user } = open()
    expect(screen.getByRole('heading', { level: 1, name: 'Scan' })).toBeInTheDocument()
    // #9825: the set-up is out of the way of the scan, behind "Help".
    const help = screen.getByRole('button', { name: 'Help' })
    expect(help).toHaveAttribute('aria-expanded', 'false')
    await user.click(help)
    expect(help).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('Open this page in Chrome on Android')).toBeInTheDocument()
    expect(screen.queryByText(/in its own tab, not inside Bambuddy/)).toBeNull()
    const field = screen.getByRole('textbox', { name: "This page's address" })
    expect(field).toHaveValue(window.location.href)
    expect(field).toHaveAttribute('readonly')
    await user.click(screen.getByRole('button', { name: 'Copy' }))
    expect(await navigator.clipboard.readText()).toBe(window.location.href)
    expect(await screen.findByText('Copied')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Scan' })).toBeNull()
  })

  it('scrolls itself, as the shell clips its main', () => {
    open()
    expect(screen.getByTestId('scan-page')).toHaveClass('h-full', 'overflow-y-auto')
  })

  it('has no back link and names what it reads', () => {
    open()
    expect(screen.queryByRole('link', { name: 'Spools' })).not.toBeInTheDocument()
    expect(screen.getByText('Hold a tag or a label to the phone: a spool\'s tag, a place\'s tag, or a label with a code such as L-12 or S-142.')).toBeInTheDocument()
  })

  it('says to open it in its own tab inside a frame', async () => {
    const stub = installNdefStub()
    const top = window.top
    Object.defineProperty(window, 'top', { value: {}, configurable: true })
    try {
      const { user } = open()
      await user.click(screen.getByRole('button', { name: 'Help' }))
      expect(screen.getByText('Open this page in Chrome on Android')).toBeInTheDocument()
      expect(screen.getByText(/in its own tab, not inside Bambuddy/)).toBeInTheDocument()
    } finally {
      Object.defineProperty(window, 'top', { value: top, configurable: true })
      stub.restore()
    }
  })
})

describe('the scan page (#7273)', () => {
  let stub: NdefStub
  beforeEach(() => {
    stub = installNdefStub()
  })
  afterEach(() => stub.restore())

  it('starts one scan and lists each read', async () => {
    const { user } = open()
    expect(within(screen.getByTestId('scan-toggle-slot')).getByRole('button', { name: 'Scan' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    const on = await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
    // The label says it is on; a toggle state would claim a second tap turns it off.
    expect(on).not.toHaveAttribute('aria-pressed')
    stub.tap({ serialNumber: '04:a2:00:11:22:33:44', records: [] })
    const reads = await screen.findByRole('list', { name: "This session's reads" })
    expect(await within(reads).findByText('New tag')).toBeInTheDocument()
    expect(within(reads).getByText('04:a2:00:11:22:33:44')).toBeInTheDocument()
    stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
    await waitFor(() => expect(within(reads).getAllByRole('listitem')).toHaveLength(2))
    // The newest read is at the top.
    expect(within(within(reads).getAllByRole('listitem')[0]!).getByText('Spool #3')).toBeInTheDocument()
    expect(stub.scans).toBe(1)
    // Tapping an older read opens it again.
    await user.click(within(reads).getByRole('button', { name: /New tag/ }))
    expect(await screen.findByRole('link', { name: 'Make the spool by hand' })).toHaveAttribute('href', filamentLinks.newSpool)
    expect(screen.queryByRole('button', { name: 'Create a spool from this tag' })).toBeNull()
  })

  describe('the log (#11551)', () => {
    /** The page with a stand-in for each page the log links to, so a tap and Back can be followed. */
    function Away() {
      const { pathname } = useLocation()
      return (
        <>
          <h1>{`At ${pathname}`}</h1>
          <Link to="/scan">Back to Scan</Link>
        </>
      )
    }
    const openWithPages = () => {
      const user = userEvent.setup()
      render(
        <MemoryRouter initialEntries={['/scan']}>
          <Routes>
            <Route path="/scan" element={<ScanPage />} />
            <Route path="*" element={<Away />} />
          </Routes>
        </MemoryRouter>,
      )
      return { user }
    }
    const log = () => screen.findByRole('list', { name: "This session's reads" })
    const scan = async (user: ReturnType<typeof userEvent.setup>) => {
      await user.click(screen.getByRole('button', { name: 'Scan' }))
      await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
    }

    it("links a spool's page, its type's and its place's", async () => {
      const { user } = openWithPages()
      await scan(user)
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      const row = within(await log()).getByRole('listitem')
      expect(within(row).getByRole('link', { name: 'Spool #3' })).toHaveAttribute('href', filamentLinks.spool(spoolId(3)))
      expect(within(row).getByRole('link', { name: /^Type .*PLA/ })).toHaveAttribute('href', filamentLinks.type(T.PINK))
      await user.click(within(row).getByRole('link', { name: /^In / }))
      expect(await screen.findByRole('heading', { name: `At ${filamentLinks.location(L.SHELF_A)}` })).toBeInTheDocument()
    })

    it("links a scanned place's page", async () => {
      const { user } = openWithPages()
      await scan(user)
      stub.tap({ serialNumber: '04:0c:0c:0c:0c:0c:0c', records: [PLACE_LABEL] })
      await user.click(within(await log()).getByRole('link', { name: /^Place L-4/ }))
      expect(await screen.findByRole('heading', { name: `At ${filamentLinks.location(L.AMS_A1)}` })).toBeInTheDocument()
    })

    it('keeps the log for the way back, with the place each spool is in by then', async () => {
      const { user } = openWithPages()
      await scan(user)
      stub.tap({ serialNumber: '04:0c:0c:0c:0c:0c:0c', records: [PLACE_LABEL] })
      await within(await log()).findByText('Place L-4')
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      await user.click(await within(await log()).findByRole('link', { name: 'Spool #3' }))
      await screen.findByRole('heading', { name: `At ${filamentLinks.spool(spoolId(3))}` })
      await moveSpool(spoolId(3), L.DRY_BOX)
      await user.click(screen.getByRole('link', { name: 'Back to Scan' }))
      const rows = within(await log()).getAllByRole('listitem')
      expect(rows).toHaveLength(2)
      await waitFor(() => expect(within(rows[0]!).getByRole('link', { name: /^In / })).toHaveAttribute('href', filamentLinks.location(L.DRY_BOX)))
      // No card opens by itself, and the next read goes on top of the kept ones.
      expect(screen.queryByRole('region', { name: 'Spool #3' })).toBeNull()
      await scan(user)
      stub.tap({ serialNumber: '04:a2:00:11:22:33:44', records: [] })
      await waitFor(async () => expect(within(await log()).getAllByRole('listitem')).toHaveLength(3))
      expect(within(within(await log()).getAllByRole('listitem')[0]!).getByRole('button', { name: 'New tag' })).toHaveAttribute('aria-current', 'true')
    })

    it('starts empty after a sign-out with the page open, and stays so for the next person', async () => {
      mockSignedIn()
      const { user } = openWithPages()
      await scan(user)
      act(() => codeScanLog.set(() => [{ id: 'one', at: '2026-12-24T10:00:00Z', codes: [], error: null, location: null } as unknown as CodeScan]))
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      await screen.findByRole('region', { name: 'Spool #3' })
      expect(screen.getByRole('list', { name: 'Codes scanned' })).toBeInTheDocument()
      await act(() => signOut())
      expect(screen.queryByRole('list', { name: "This session's reads" })).toBeNull()
      expect(screen.queryByRole('list', { name: 'Codes scanned' })).toBeNull()
      expect(screen.queryByRole('region', { name: 'Spool #3' })).toBeNull()
      stub.tap({ serialNumber: '04:a2:00:11:22:33:44', records: [] })
      expect(within(await log()).getAllByRole('listitem')).toHaveLength(1)
      expect(within(await log()).getByRole('button', { name: 'New tag' })).toBeInTheDocument()
    })

    it('drops a read that answers after a sign-out (#11586)', async () => {
      mockSignedIn()
      let release!: () => void
      const held = new Promise<void>((resolve) => (release = resolve))
      server.use(
        http.post(
          '/api/v1/filament/tags/reads',
          async () => {
            await held
            return undefined
          },
          { once: true },
        ),
      )
      const { user } = openWithPages()
      await scan(user)
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      await screen.findByRole('status', { name: 'Reading the tag' })
      await act(() => signOut())
      release()
      await waitFor(() => expect(screen.queryByRole('status', { name: 'Reading the tag' })).toBeNull())
      expect(screen.queryByRole('list', { name: "This session's reads" })).toBeNull()
      expect(screen.queryByRole('region', { name: 'Spool #3' })).toBeNull()
      stub.tap({ serialNumber: '04:a2:00:11:22:33:44', records: [] })
      expect(within(await log()).getAllByRole('listitem')).toHaveLength(1)
      expect(within(await log()).getByRole('button', { name: 'New tag' })).toBeInTheDocument()
    })

    it('keeps a weighing made while a kept spool is still being read again', async () => {
      const { user } = openWithPages()
      await scan(user)
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      await user.click(await within(await log()).findByRole('link', { name: 'Spool #3' }))
      const old = await getSpool(spoolId(3))
      let release = () => {}
      const held = new Promise<void>((resolve) => (release = resolve))
      let answered = false
      server.use(
        http.get(
          '/api/v1/filament/spools/:id',
          async () => {
            await held
            answered = true
            return HttpResponse.json(old)
          },
          { once: true },
        ),
      )
      await user.click(await screen.findByRole('link', { name: 'Back to Scan' }))
      await user.click(within(await log()).getByRole('button', { name: /^Details of Spool #3/ }))
      const card = await screen.findByRole('region', { name: 'Spool #3' })
      await user.type(await screen.findByLabelText('Gross weight (g)'), '1050')
      await user.click(screen.getByRole('button', { name: 'Save weight' }))
      expect(await within(card).findByText('800 g left')).toBeInTheDocument()
      release()
      await waitFor(() => expect(answered).toBe(true))
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(within(card).getByText('800 g left')).toBeInTheDocument()
    })

    it('brings the card into view from "Details", and from the row of a new tag', async () => {
      const seen: Element[] = []
      Element.prototype.scrollIntoView = function () {
        seen.push(this)
      }
      try {
        const { user } = openWithPages()
        await scan(user)
        stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
        await screen.findByRole('region', { name: 'Spool #3' })
        stub.tap({ serialNumber: '04:a2:00:11:22:33:44', records: [] })
        await screen.findByRole('link', { name: 'Make the spool by hand' })
        // A read opens its card without moving the page.
        expect(seen).toHaveLength(0)
        await user.click(within(await log()).getByRole('button', { name: /^Details of Spool #3/ }))
        expect(seen).toHaveLength(1)
        expect(seen[0]).toHaveFocus()
        expect(within(seen[0] as HTMLElement).getByRole('region', { name: 'Spool #3' })).toBeInTheDocument()
        await user.click(within(await log()).getByRole('button', { name: 'New tag' }))
        expect(seen).toHaveLength(2)
        expect(within(seen[1] as HTMLElement).getByRole('link', { name: 'Make the spool by hand' })).toBeInTheDocument()
      } finally {
        Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
      }
    })
  })

  it('opens a known tag on its spool card', async () => {
    const { user } = open()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
    stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
    const card = await screen.findByRole('region', { name: 'Spool #3' })
    expect(within(card).getByText(/^PLA/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open spool' })).toHaveAttribute('href', filamentLinks.spool(spoolId(3)))
    expect(screen.getByRole('button', { name: 'Write tag' })).toBeEnabled()
    expect(screen.getByText('Filament label')).toBeInTheDocument()
    expect(screen.getByText('Spool label')).toBeInTheDocument()
    expect(await screen.findByLabelText('Gross weight (g)')).toBeInTheDocument()
  })

  it("shows a known OpenPrintTag tag's fields and, in the app, offers to write its used weight (#8067)", async () => {
    const known = await postTagRead({ uid: '04:a1:b2:c3:d4:e5:f6', records: [] })
    const openprinttag = { format: 'openprinttag', decoder_version: 1, main: { brand_name: 'Prusament', actual_netto_full_weight: 1012 }, aux: { consumed_weight: 250 } }
    server.use(http.post('/api/v1/filament/tags/reads', () => HttpResponse.json({ ...known, openprinttag })))
    window.ScadBuddyNfc = { native: true, nfcv: true, lastMifare: null, nfcvRead: vi.fn(), nfcvWrite: vi.fn() }
    try {
      const { user } = open()
      await user.click(screen.getByRole('button', { name: 'Scan' }))
      await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      expect(await screen.findByRole('region', { name: 'On the OpenPrintTag tag' })).toHaveTextContent('762 of 1012 g left, by the tag')
      expect(screen.getByRole('button', { name: 'Write the used weight to the tag' })).toBeEnabled()
    } finally {
      delete window.ScadBuddyNfc
    }
  })

  it("shows the written used weight in the OpenPrintTag card after the app's write (#8067)", async () => {
    const known = await postTagRead({ uid: '04:a1:b2:c3:d4:e5:f6', records: [] })
    const openprinttag = { format: 'openprinttag', decoder_version: 1, main: { brand_name: 'Prusament', actual_netto_full_weight: 1012 }, aux: { consumed_weight: 250 } }
    server.use(
      http.post('/api/v1/filament/tags/reads', () => HttpResponse.json({ ...known, openprinttag })),
      http.post('*/api/v1/filament/tags/openprinttag/consumed-weight', () =>
        HttpResponse.json({
          tag_id: 't',
          consumed_weight_g: 512,
          previous_consumed_weight_g: 250,
          block_size: 4,
          aux_first_block: 69,
          aux_last_block: 77,
          writes: [{ block: 69, old_hex: 'a10018fa', new_hex: 'a1190200' }],
        }),
      ),
    )
    window.ScadBuddyNfc = {
      native: true,
      nfcv: true,
      lastMifare: null,
      nfcvRead: vi.fn(async () => ({ uid: 'BC6F2F66080104E0', blockSize: 4, memoryHex: 'e1402701' })),
      nfcvWrite: vi.fn(async () => ({ written: 1 })),
    }
    try {
      const { user } = open()
      await user.click(screen.getByRole('button', { name: 'Scan' }))
      await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      const card = await screen.findByRole('region', { name: 'On the OpenPrintTag tag' })
      expect(card).toHaveTextContent('762 of 1012 g left, by the tag')
      await user.click(screen.getByRole('button', { name: 'Write the used weight to the tag' }))
      expect(await screen.findByText('The tag now says 512 g used.')).toBeInTheDocument()
      expect(screen.getByRole('region', { name: 'On the OpenPrintTag tag' })).toHaveTextContent('500 of 1012 g left, by the tag')
    } finally {
      delete window.ScadBuddyNfc
    }
  })

  it.each([
    { status: 503, code: 'mifare_needs_core' },
    { status: 422, code: 'mifare_unreadable' },
    { status: 422, code: 'mifare_invalid' },
  ])("posts the app's blocks, and the UID and records again on a $status $code (#8148)", async ({ status, code }) => {
    const log = sent()
    server.use(
      http.post('/api/v1/filament/tags/reads', async ({ request }) => {
        const body = (await request.clone().json()) as { mifare_blocks?: unknown }
        if (body.mifare_blocks)
          return HttpResponse.json(
            { type: 'about:blank', title: 'Refused', status, detail: 'core does not decode this read', code },
            { status, headers: { 'Content-Type': 'application/problem+json' } },
          )
        // Falls through to the filament mock's own answer.
      }),
    )
    window.ScadBuddyNfc = { native: true, lastMifare: { uid: '04A1B2C3D4E5F6', blocks: [{ index: 1, dataHex: '4131372d503100004746413137000000' }] } }
    try {
      const { user } = open()
      await user.click(screen.getByRole('button', { name: 'Scan' }))
      await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      expect(await screen.findByRole('region', { name: 'Spool #3' })).toBeInTheDocument()
      expect(screen.queryByText(/could not look up the tag/)).toBeNull()
      const reads = log.requests.filter((one) => one.line === 'POST /api/v1/filament/tags/reads').map((one) => one.body)
      expect(reads).toEqual([
        { uid: '04A1B2C3D4E5F6', tag_type: 'mifare_classic', mifare_blocks: [{ index: 1, data_hex: '4131372d503100004746413137000000' }], records: [] },
        { uid: '04:a1:b2:c3:d4:e5:f6', tag_type: null, records: [] },
      ])
    } finally {
      log.off()
      delete window.ScadBuddyNfc
    }
  })

  // #8271: the mock refuses these as core does, with no server.use here.
  it.each([
    {
      code: 'mifare_invalid',
      mifare: { uid: '04A1B2C3D4E5F6', blocks: [{ index: 1, dataHex: '4131372d503100004746413137000000' }] },
      serial: '04:a1:b2:c3:d4:e5:f6',
      shows: async () => expect(await screen.findByRole('region', { name: 'Spool #3' })).toBeInTheDocument(),
    },
    {
      code: 'mifare_unreadable',
      mifare: { uid: '1A2B3C4D', blocks: [{ index: 0, dataHex: 'deadbeef880400c80000000000000000' }] },
      serial: '1a:2b:3c:4d',
      shows: async () => expect(await screen.findByText('No spool holds this tag.')).toBeInTheDocument(),
    },
  ])("shows the tag its UID names after the mock's 422 $code (#8271)", async ({ code, mifare, serial, shows }) => {
    const log = sent()
    const refused: string[] = []
    const answered = async ({ request, response }: { request: Request; response: Response }) => {
      if (new URL(request.url).pathname === '/api/v1/filament/tags/reads' && response.status === 422) refused.push(((await response.clone().json()) as { code: string }).code)
    }
    server.events.on('response:mocked', answered)
    window.ScadBuddyNfc = { native: true, lastMifare: mifare }
    try {
      const { user } = open()
      await user.click(screen.getByRole('button', { name: 'Scan' }))
      await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
      stub.tap({ serialNumber: serial, records: [] })
      await shows()
      expect(screen.queryByText(/could not look up the tag/)).toBeNull()
      await waitFor(() => expect(refused).toEqual([code]))
      const reads = log.requests.filter((one) => one.line === 'POST /api/v1/filament/tags/reads').map((one) => one.body as { mifare_blocks?: unknown })
      expect(reads.map((one) => 'mifare_blocks' in one)).toEqual([true, false])
    } finally {
      server.events.removeListener('response:mocked', answered)
      log.off()
      delete window.ScadBuddyNfc
    }
  })

  it("shows another refusal of the app's blocks and does not post again (#8148)", async () => {
    const log = sent()
    server.use(
      http.post('/api/v1/filament/tags/reads', () =>
        HttpResponse.json(
          { type: 'about:blank', title: 'Refused', status: 422, detail: 'no such spool', code: 'spool_unknown' },
          { status: 422, headers: { 'Content-Type': 'application/problem+json' } },
        ),
      ),
    )
    window.ScadBuddyNfc = { native: true, lastMifare: { uid: '04A1B2C3D4E5F6', blocks: [{ index: 1, dataHex: '4131372d503100004746413137000000' }] } }
    try {
      const { user } = open()
      await user.click(screen.getByRole('button', { name: 'Scan' }))
      await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      expect(await screen.findByText(/could not look up the tag/)).toBeInTheDocument()
      const reads = log.requests.filter((one) => one.line === 'POST /api/v1/filament/tags/reads')
      expect(reads).toHaveLength(1)
    } finally {
      log.off()
      delete window.ScadBuddyNfc
    }
  })

  it("creates a spool from a new tag's draft and binds it", async () => {
    const log = sent()
    try {
      const { user } = open()
      await user.click(screen.getByRole('button', { name: 'Scan' }))
      await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
      stub.tap({ serialNumber: '04:77:66:55:44:33:22', records: [{ recordType: 'mime', mediaType: 'application/json', data: OPENSPOOL_PLA }] })
      const decoded = await screen.findByRole('region', { name: 'On the tag' })
      expect(within(decoded).getByText('OpenSpool 1.0')).toBeInTheDocument()
      expect(within(decoded).getByText('PLA')).toBeInTheDocument()
      expect(within(decoded).getByText('Generic')).toBeInTheDocument()
      expect(within(decoded).getByText('220–240 °C')).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Create a spool from this tag' }))
      const card = await screen.findByRole('region', { name: /^Spool #\d+$/ })
      expect(card).toBeInTheDocument()
      await waitFor(() => {
        const lines = log.requests.map((one) => one.line)
        const create = lines.indexOf('POST /api/v1/filament/spools')
        expect(create).toBeGreaterThan(-1)
        const binds = log.requests.filter((one) => one.line === 'POST /api/v1/filament/tags/reads' && (one.body as { bind_spool_id?: string }).bind_spool_id)
        expect(binds).toHaveLength(1)
        expect(lines.lastIndexOf('POST /api/v1/filament/tags/reads')).toBeGreaterThan(create)
      })
      const tag = (await listTags()).find((one) => one.tag_uid === '04776655443322')!
      expect(tag.kind).toBe('ntag_openspool')
      expect(tag.binding).not.toBeNull()
    } finally {
      log.off()
    }
  })

  it("keeps the draft's Bambu colour code when it makes the spool (#8271)", async () => {
    const log = sent()
    server.use(
      http.post('/api/v1/filament/tags/reads', async ({ request }) => {
        const body = (await request.clone().json()) as { bind_spool_id?: string }
        if (body.bind_spool_id) return
        return HttpResponse.json({
          tag: null,
          spool: null,
          decoded: null,
          resolved: null,
          next: 'bind_or_create',
          draft: { material_id: M.PLA, colour_name: 'Jade White', rgba: '#FFFFFFFF', properties: { colour_code: '10102' } },
        })
      }),
    )
    try {
      const { user } = open()
      await user.click(screen.getByRole('button', { name: 'Scan' }))
      await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
      stub.tap({ serialNumber: '04:12:34:56:78:9a:bc', records: [] })
      await user.click(await screen.findByRole('button', { name: 'Create a spool from this tag' }))
      await waitFor(() => {
        const made = log.requests.find((one) => one.line === 'POST /api/v1/filament/spools')
        expect(made?.body).toMatchObject({ colour_name: 'Jade White', properties: { colour_code: '10102' } })
      })
    } finally {
      log.off()
    }
  })

  it('binds a new tag to a searched spool', async () => {
    const { user } = open()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
    stub.tap({ serialNumber: '04:10:20:30:40:50:60', records: [] })
    const search = await screen.findByRole('searchbox', { name: 'Find a spool' })
    await user.type(search, 'Teal')
    const matches = await screen.findByRole('radiogroup', { name: 'Spools' })
    await user.click(await within(matches).findByRole('radio', { name: /Teal/ }))
    await user.click(await screen.findByRole('button', { name: 'Bind to S-6' }))
    expect(await screen.findByRole('region', { name: 'Spool #6' })).toBeInTheDocument()
    const tag = (await listTags()).find((one) => one.tag_uid === '04102030405060')!
    expect(tag.spool_number).toBe(6)
  })

  it('announces each read', async () => {
    const { user } = open()
    const status = screen.getByRole('status', { name: 'Last read' })
    expect(status).toHaveTextContent('')
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
    stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
    await waitFor(() => expect(status).toHaveTextContent('Read 04:a1:b2:c3:d4:e5:f6: spool #3'))
    stub.tap({ serialNumber: '04:a2:00:11:22:33:45', records: [] })
    await waitFor(() => expect(status).toHaveTextContent('Read 04:a2:00:11:22:33:45: new tag'))
  })

  it('announces a second read of the same tag too', async () => {
    const { user } = open()
    const status = screen.getByRole('status', { name: 'Last read' })
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
    stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
    await waitFor(() => expect(status).toHaveTextContent('Read 04:a1:b2:c3:d4:e5:f6: spool #3'))
    const first = status.textContent
    stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
    await waitFor(() => expect(within(screen.getByRole('list', { name: "This session's reads" })).getAllByRole('listitem')).toHaveLength(2))
    // A live region says nothing when its text stays the same.
    await waitFor(() => expect(status.textContent).not.toBe(first))
    expect(status).toHaveTextContent('Read 04:a1:b2:c3:d4:e5:f6: spool #3')
  })

  it('says it is scanning when an agent job started the scan', async () => {
    seedNfcJob({ kind: 'read' })
    const { user } = open()
    const banner = await screen.findByRole('region', { name: 'Agent job' })
    const arm = within(banner).getByRole('button', { name: 'Arm' })
    await waitFor(() => expect(arm).toBeEnabled())
    await user.click(arm)
    expect(await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })).toBeInTheDocument()
  })

  it('says when a tag could not be read', async () => {
    const { user } = open()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
    stub.tapError()
    expect(await screen.findByRole('alert')).toHaveTextContent('This tag could not be read. Hold it to the phone again.')
  })

  it('gives every read of a tag the bind, so an older read offers no second spool', async () => {
    const { user } = open()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
    const tag = { serialNumber: '04:55:44:33:22:11:00', records: [{ recordType: 'mime', mediaType: 'application/json', data: OPENSPOOL_PLA }] }
    stub.tap(tag)
    const reads = await screen.findByRole('list', { name: "This session's reads" })
    await within(reads).findByText('New tag')
    stub.tap(tag)
    await waitFor(() => expect(within(reads).getAllByRole('listitem')).toHaveLength(2))
    await user.click(await screen.findByRole('button', { name: 'Create a spool from this tag' }))
    const card = await screen.findByRole('region', { name: /^Spool #\d+$/ })
    const name = card.getAttribute('aria-label')!
    // The older read of the same tag shows the spool too, not "Create" again.
    await waitFor(() => expect(within(reads).queryByText('New tag')).toBeNull())
    await user.click(within(reads).getAllByRole('button')[1]!)
    expect(await screen.findByRole('region', { name })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Create a spool from this tag' })).toBeNull()
  })

  it('shows the new grams on the card after a weighing', async () => {
    const { user } = open()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
    stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
    const card = await screen.findByRole('region', { name: 'Spool #3' })
    expect(within(card).getByText('930 g left')).toBeInTheDocument()
    await user.type(await screen.findByLabelText('Gross weight (g)'), '1050')
    await user.click(screen.getByRole('button', { name: 'Save weight' }))
    expect(await within(card).findByText('800 g left')).toBeInTheDocument()
  })

  it('writes the tag of a known spool', async () => {
    const { user } = open()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
    stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
    await screen.findByRole('region', { name: 'Spool #3' })
    await user.click(screen.getByRole('button', { name: 'Write tag' }))
    await screen.findByText('Hold the tag still. If asked, lift it and tap again.')
    stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
    const steps = screen.getByRole('list', { name: 'Steps' })
    const readBack = within(steps).getByText('Read back').closest('li')!
    await waitFor(() => expect(readBack).toHaveAttribute('aria-current', 'step'))
    const written = stub.writes[0]!
    stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: written.map((one) => ({ recordType: one.recordType, mediaType: one.mediaType, data: one.data as Uint8Array })) })
    expect(await screen.findByText('Written and checked.')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('status', { name: 'Last read' })).toHaveTextContent('Written and checked: spool #3'))
    // The write's taps are not reads.
    expect(within(screen.getByRole('list', { name: "This session's reads" })).getAllByRole('listitem')).toHaveLength(1)
    const tag = (await listTags()).find((one) => one.tag_uid === '04A1B2C3D4E5F6')!
    expect(tag.kind).toBe('ntag_openspool')
  })

  it('moves to the new tag after a spool is written onto it, and the old tag no longer claims the spool', async () => {
    const { user } = open()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
    stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
    await screen.findByRole('region', { name: 'Spool #3' })
    await user.click(screen.getByRole('button', { name: 'Write tag' }))
    await screen.findByText('Hold the tag still. If asked, lift it and tap again.')
    // A blank tag the session has not read.
    stub.tap({ serialNumber: '04:0b:0b:0b:0b:0b:0b', records: [] })
    const readBack = within(screen.getByRole('list', { name: 'Steps' })).getByText('Read back').closest('li')!
    await waitFor(() => expect(readBack).toHaveAttribute('aria-current', 'step'))
    const written = stub.writes[0]!
    stub.tap({ serialNumber: '04:0b:0b:0b:0b:0b:0b', records: written.map((one) => ({ recordType: one.recordType, mediaType: one.mediaType, data: one.data as Uint8Array })) })
    const reads = screen.getByRole('list', { name: "This session's reads" })
    await waitFor(() => expect(within(reads).getAllByRole('listitem')).toHaveLength(2))
    const [newer, older] = within(reads).getAllByRole('listitem')
    // The written tag is opened and holds the spool; the old one is a new tag now.
    expect(within(newer!).getByText('04:0b:0b:0b:0b:0b:0b')).toBeInTheDocument()
    expect(within(newer!).getByRole('button')).toHaveAttribute('aria-current', 'true')
    expect(within(newer!).getByText('Spool #3')).toBeInTheDocument()
    await waitFor(() => expect(within(older!).getByText('New tag')).toBeInTheDocument())
    expect(await screen.findByRole('region', { name: 'Spool #3' })).toBeInTheDocument()
  })

  it('moves a spool onto a tag already in the list without listing that tag twice', async () => {
    const { user } = open()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
    stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
    await screen.findByRole('region', { name: 'Spool #3' })
    stub.tap({ serialNumber: '04:0b:0b:0b:0b:0b:0b', records: [] })
    const reads = screen.getByRole('list', { name: "This session's reads" })
    await waitFor(() => expect(within(reads).getAllByRole('listitem')).toHaveLength(2))
    // Open the spool's read again and write the spool onto the listed blank tag.
    await user.click(within(reads).getAllByRole('button')[1]!)
    await user.click(await screen.findByRole('button', { name: 'Write tag' }))
    await screen.findByText('Hold the tag still. If asked, lift it and tap again.')
    stub.tap({ serialNumber: '04:0b:0b:0b:0b:0b:0b', records: [] })
    const readBack = within(screen.getByRole('list', { name: 'Steps' })).getByText('Read back').closest('li')!
    await waitFor(() => expect(readBack).toHaveAttribute('aria-current', 'step'))
    const written = stub.writes[0]!
    stub.tap({ serialNumber: '04:0b:0b:0b:0b:0b:0b', records: written.map((one) => ({ recordType: one.recordType, mediaType: one.mediaType, data: one.data as Uint8Array })) })
    await waitFor(() => expect(within(reads).getAllByText('Spool #3')).toHaveLength(1))
    await waitFor(() => expect(within(reads).getAllByText('New tag')).toHaveLength(1))
    const items = within(reads).getAllByRole('listitem')
    expect(items).toHaveLength(2)
    const blank = items.find((one) => within(one).queryByText('04:0b:0b:0b:0b:0b:0b'))!
    expect(within(blank).getByText('Spool #3')).toBeInTheDocument()
    expect(within(blank).getByRole('button')).toHaveAttribute('aria-current', 'true')
  })

  it('says why NFC was refused', async () => {
    stub.failScan(new DOMException('', 'NotAllowedError'))
    const { user } = open()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    expect(await screen.findByRole('alert')).toHaveTextContent("Allow NFC for this site in Chrome's settings, then tap Scan again.")
    expect(screen.getByRole('button', { name: 'Scan' })).not.toHaveAttribute('aria-pressed')
  })

  it('says a tag with no serial number cannot be kept', async () => {
    const { user } = open()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
    stub.tap({ serialNumber: '', records: [{ recordType: 'mime', mediaType: 'application/json', data: OPENSPOOL_PLA }] })
    expect(await screen.findByText('This tag gave no serial number, so ScadBuddy cannot keep it.')).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'On the tag' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Create a spool from this tag' })).toBeNull()
  })

  it("runs an agent's read job, and the tap stays out of this session's reads", async () => {
    const job = seedNfcJob({ kind: 'read' })
    const log = sent()
    try {
      const { user } = open()
      const status = screen.getByRole('status', { name: 'Last read' })
      const banner = await screen.findByRole('region', { name: 'Agent job' })
      expect(within(banner).getByRole('heading', { name: 'Agent wants to read a tag' })).toBeInTheDocument()
      const arm = within(banner).getByRole('button', { name: 'Arm' })
      await waitFor(() => expect(arm).toBeEnabled())
      await user.click(arm)
      await within(banner).findByText('Hold a tag to the phone')
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      await waitFor(() => expect(status).toHaveTextContent('Agent job done: the tag was read.'))
      expect(log.requests.map((one) => one.line)).toContain(`POST /api/v1/filament/nfc-jobs/${job.id}/result`)
      expect(log.requests.map((one) => one.line)).not.toContain('POST /api/v1/filament/tags/reads')
      expect(screen.queryByRole('list', { name: "This session's reads" })).toBeNull()
    } finally {
      log.off()
    }
  })

  it('a tapped place label opens its card', async () => {
    const { user } = open()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
    stub.tap({ serialNumber: '04:0c:0c:0c:0c:0c:0c', records: [PLACE_LABEL] })
    const card = await screen.findByRole('region', { name: 'Place L-4' })
    expect(within(card).getByRole('link', { name: 'Open' })).toHaveAttribute('href', filamentLinks.location(L.AMS_A1))
    const reads = screen.getByRole('list', { name: "This session's reads" })
    expect(within(reads).getByText('Place L-4')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Create a spool from this tag' })).toBeNull()
  })

  // #9833 — the mocks' `count-shelf` takes a place (src/mocks/features/flows.ts).
  it('offers the flows that take the place a tapped label names, when no task waits for it', async () => {
    const { user } = open()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
    stub.tap({ serialNumber: '04:0c:0c:0c:0c:0c:0c', records: [PLACE_LABEL] })
    const card = await screen.findByRole('region', { name: 'Place L-4' })
    const offer = await within(card).findByRole('region', { name: 'Start a flow' })
    expect(within(offer).getByRole('button', { name: 'Start count-shelf' })).toBeInTheDocument()
  })

  it('announces a place label by its code', async () => {
    const { user } = open()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
    stub.tap({ serialNumber: '04:0c:0c:0c:0c:0c:0c', records: [PLACE_LABEL] })
    await waitFor(() => expect(screen.getByRole('status', { name: 'Last read' })).toHaveTextContent('Read 04:0c:0c:0c:0c:0c:0c: place L-4 (read 1)'))
  })

  describe('a task that waits for the read (#8550)', () => {
    const openWithCodePage = () =>
      render(
        <MemoryRouter initialEntries={['/scan']}>
          <Routes>
            <Route path="/scan" element={<ScanPage />} />
            <Route path="/x/:code" element={<h1>Code page</h1>} />
          </Routes>
        </MemoryRouter>,
      )

    it('opens /x/<code> when a task waits for the spool a tag names', async () => {
      openWithCodePage()
      const { default: userEvent } = await import('@testing-library/user-event')
      const user = userEvent.setup()
      await user.click(screen.getByRole('button', { name: 'Scan' }))
      await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
      // The mocks' station task waits for spool S-9.
      stub.tap({ serialNumber: '04:0c:0c:0c:0c:0c:0d', records: [{ recordType: 'url', data: json('https://scadbuddy.example/x/S-9') }] })
      expect(await screen.findByRole('heading', { name: 'Code page' })).toBeInTheDocument()
    })

    it('stays on the page when no task waits for the place a tag names', async () => {
      openWithCodePage()
      const { default: userEvent } = await import('@testing-library/user-event')
      const user = userEvent.setup()
      await user.click(screen.getByRole('button', { name: 'Scan' }))
      await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
      stub.tap({ serialNumber: '04:0c:0c:0c:0c:0c:0c', records: [PLACE_LABEL] })
      expect(await screen.findByRole('region', { name: 'Place L-4' })).toBeInTheDocument()
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(screen.queryByRole('heading', { name: 'Code page' })).toBeNull()
    })

    it("drops an older read's task check that answers after a newer read", async () => {
      // The first tap names S-9, which a task waits for; its check answers only after the second tap, of L-4, is shown.
      let release = () => {}
      const held = new Promise<void>((resolve) => (release = resolve))
      server.use(
        http.get('/api/v1/tasks', async ({ request }) => {
          if (new URL(request.url).searchParams.get('code') === 'S-9') await held
          return undefined
        }),
      )
      openWithCodePage()
      const { default: userEvent } = await import('@testing-library/user-event')
      const user = userEvent.setup()
      await user.click(screen.getByRole('button', { name: 'Scan' }))
      await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
      stub.tap({ serialNumber: '04:0c:0c:0c:0c:0c:0d', records: [{ recordType: 'url', data: json('https://scadbuddy.example/x/S-9') }] })
      await waitFor(() => expect(screen.getByRole('status', { name: 'Last read' })).toHaveTextContent('(read 1)'))
      stub.tap({ serialNumber: '04:0c:0c:0c:0c:0c:0c', records: [PLACE_LABEL] })
      await waitFor(() => expect(screen.getByRole('status', { name: 'Last read' })).toHaveTextContent('(read 2)'))
      release()
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(screen.queryByRole('heading', { name: 'Code page' })).toBeNull()
    })
  })

  describe('Open what I scan at once', () => {
    beforeEach(() => localStorage.clear())

    /** The page with a stand-in for `/x/<code>`, where a thing opens (#9833), so a navigation shows. */
    const openWithTargets = () =>
      render(
        <MemoryRouter initialEntries={['/scan']}>
          <Routes>
            <Route path="/scan" element={<ScanPage />} />
            <Route path="/x/:code" element={<Opened />} />
          </Routes>
        </MemoryRouter>,
      )

    it('is off by default and opens nothing by itself', async () => {
      const { user } = open()
      expect(screen.getByRole('switch', { name: 'Open what I scan at once' })).not.toBeChecked()
      await user.click(screen.getByRole('button', { name: 'Scan' }))
      await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
      stub.tap({ serialNumber: '04:0c:0c:0c:0c:0c:0c', records: [PLACE_LABEL] })
      expect(await screen.findByRole('region', { name: 'Place L-4' })).toBeInTheDocument()
    })

    it('with Open at once on, a tapped place label opens its code', async () => {
      openWithTargets()
      const { default: userEvent } = await import('@testing-library/user-event')
      const user = userEvent.setup()
      await user.click(screen.getByRole('switch', { name: 'Open what I scan at once' }))
      await user.click(screen.getByRole('button', { name: 'Scan' }))
      await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
      stub.tap({ serialNumber: '04:0c:0c:0c:0c:0c:0c', records: [PLACE_LABEL] })
      expect(await screen.findByRole('heading', { name: 'Opened L-4' })).toBeInTheDocument()
    })

    it("with Open at once on, a known tag opens its spool's code", async () => {
      openWithTargets()
      const { default: userEvent } = await import('@testing-library/user-event')
      const user = userEvent.setup()
      await user.click(screen.getByRole('switch', { name: 'Open what I scan at once' }))
      await user.click(screen.getByRole('button', { name: 'Scan' }))
      await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      expect(await screen.findByRole('heading', { name: 'Opened S-3' })).toBeInTheDocument()
    })

    it('with Open at once on, two taps in flight navigate once, to the first', async () => {
      openWithTargets()
      const { default: userEvent } = await import('@testing-library/user-event')
      const user = userEvent.setup()
      await user.click(screen.getByRole('switch', { name: 'Open what I scan at once' }))
      await user.click(screen.getByRole('button', { name: 'Scan' }))
      await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
      // The second read's answer is held until the first has opened its page, then let go.
      let release!: () => void
      const released = new Promise<void>((resolve) => {
        release = resolve
      })
      server.use(
        http.post('/api/v1/filament/tags/reads', async ({ request }) => {
          const body = (await request.clone().json()) as { uid: string | null }
          if (body.uid === '04:a1:b2:c3:d4:e5:f6') await released
          // Falls through to the filament mock's own answer.
        }),
      )
      stub.tap({ serialNumber: '04:0c:0c:0c:0c:0c:0c', records: [PLACE_LABEL] })
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      expect(await screen.findByRole('heading', { name: 'Opened L-4' })).toBeInTheDocument()
      release()
      // The answer that would open the spool lands on a page that is gone, and is dropped.
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(screen.queryByRole('heading', { name: 'Opened S-3' })).toBeNull()
      expect(screen.getByRole('heading', { name: 'Opened L-4' })).toBeInTheDocument()
    })

    it('with Open at once on, a new tag stays on the page', async () => {
      openWithTargets()
      const { default: userEvent } = await import('@testing-library/user-event')
      const user = userEvent.setup()
      await user.click(screen.getByRole('switch', { name: 'Open what I scan at once' }))
      await user.click(screen.getByRole('button', { name: 'Scan' }))
      await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
      stub.tap({ serialNumber: '04:0c:0c:0c:0c:0c:0c', records: [] })
      // Nothing to open: the New tag card (a blank tag has no draft, so it offers the form).
      expect(await screen.findByRole('link', { name: 'Make the spool by hand' })).toBeInTheDocument()
      expect(screen.queryByRole('heading', { name: 'Opened L-4' })).toBeNull()
      expect(screen.getByRole('heading', { name: 'Scan', level: 1 })).toBeInTheDocument()
    })

    it('is remembered, and a page opened with it on starts the scan by itself', async () => {
      const first = open()
      await first.user.click(screen.getByRole('switch', { name: 'Open what I scan at once' }))
      expect(localStorage.getItem(OPEN_AT_ONCE_KEY)).toBe('1')
      first.unmount()
      stub.restore()
      stub = installNdefStub()
      open()
      expect(screen.getByRole('switch', { name: 'Open what I scan at once' })).toBeChecked()
      await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
      expect(stub.scans).toBe(1)
    })

    it('a refused auto-start shows the Scan button and the reason', async () => {
      localStorage.setItem(OPEN_AT_ONCE_KEY, '1')
      stub.failScan(new DOMException('', 'NotAllowedError'))
      open()
      expect(await screen.findByRole('alert')).toHaveTextContent("Allow NFC for this site in Chrome's settings, then tap Scan again.")
      expect(screen.getByRole('button', { name: 'Scan' })).toBeEnabled()
      expect(stub.scans).toBe(1)
    })
  })

  it('stops scanning when it unmounts', async () => {
    const { user, unmount } = open()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
    expect(stub.scanning).toBe(true)
    unmount()
    expect(stub.scanning).toBe(false)
  })
})

describe('a scanned code onto the spool a tag read opened (#8470)', () => {
  let stub: NdefStub
  beforeEach(() => {
    // "Open what I scan at once" off: the read stays on this page.
    localStorage.removeItem(OPEN_AT_ONCE_KEY)
    stub = installNdefStub()
    // jsdom draws nothing: a canvas that "draws" and makes a small JPEG.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: () => undefined } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (callback: BlobCallback) {
      callback(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' }))
    })
    vi.stubGlobal('createImageBitmap', async () => ({ width: 400, height: 300, close: () => undefined }))
  })
  afterEach(() => {
    stub.restore()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("offers a scanned lot to the spool the last tag read opened, as the spool's lot number", async () => {
    const { user } = open()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
    stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
    await screen.findByRole('region', { name: 'Spool #3' })
    queueScanCodes([{ format: 'code_128', text: '01560625Z' }])
    await user.click(screen.getByRole('button', { name: 'Start camera' }))
    await user.upload(screen.getByLabelText('Photo of a code'), new File(['jpeg'], 'a.jpg', { type: 'image/jpeg' }))
    const offer = await screen.findByRole('region', { name: 'Add 01560625Z to Spool #3' })
    await user.click(await within(offer).findByRole('button', { name: 'Lot number' }))
    expect(await within(offer).findByRole('status')).toHaveTextContent('Added 01560625Z to Spool #3 as Lot number.')
    expect(entityMock.propertyPatches).toEqual([{ entity: `spool:${spoolId(3)}`, set: { lot_number: '01560625Z' } }])
  })
})

describe("a tag read's photo and place (#8271)", () => {
  let stub: NdefStub
  const stream = { getTracks: () => [{ stop: () => undefined }] } as unknown as MediaStream
  const video = {
    width: Object.getOwnPropertyDescriptor(HTMLVideoElement.prototype, 'videoWidth'),
    height: Object.getOwnPropertyDescriptor(HTMLVideoElement.prototype, 'videoHeight'),
  }
  const FIX = { lat: 43.65, lon: -79.38, accuracy_m: 9 }
  /** The phone's place: a fix now, a refusal, or no answer at all. Answers the spy on `getCurrentPosition`. */
  const giveFix = (answer: 'fix' | 'refused' | 'silent') => {
    const getCurrentPosition = vi.fn((ok: PositionCallback, fail: PositionErrorCallback) => {
      if (answer === 'fix') ok({ coords: { latitude: FIX.lat, longitude: FIX.lon, accuracy: FIX.accuracy_m }, timestamp: Date.now() } as GeolocationPosition)
      else if (answer === 'refused') fail({ code: 1, message: 'User denied Geolocation' } as GeolocationPositionError)
    })
    Object.defineProperty(navigator, 'geolocation', { configurable: true, value: { getCurrentPosition } })
    return getCurrentPosition
  }
  const problem = (status: number, fields: { detail: string; code?: string }) =>
    HttpResponse.json({ type: 'about:blank', title: 'Refused', status, ...fields }, { status, headers: { 'Content-Type': 'application/problem+json' } })
  const tagReads = (log: ReturnType<typeof sent>) => log.requests.filter((one) => one.line === 'POST /api/v1/filament/tags/reads').map((one) => one.body as Record<string, unknown>)

  async function scanning(camera: boolean) {
    const page = open()
    if (camera) {
      await page.user.click(screen.getByRole('button', { name: 'Start camera' }))
      await screen.findByLabelText('Camera preview')
    }
    await page.user.click(screen.getByRole('button', { name: 'Scan' }))
    await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
    return page
  }

  beforeEach(() => {
    localStorage.removeItem(OPEN_AT_ONCE_KEY)
    stub = installNdefStub()
    // jsdom draws nothing: a canvas that "draws" and makes a small JPEG, and a preview with a size.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: () => undefined } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (callback: BlobCallback) {
      callback(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' }))
    })
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', { configurable: true, get: () => 1280 })
    Object.defineProperty(HTMLVideoElement.prototype, 'videoHeight', { configurable: true, get: () => 720 })
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: vi.fn(async () => stream) } })
  })
  afterEach(() => {
    vi.useRealTimers()
    stub.restore()
    vi.restoreAllMocks()
    Reflect.deleteProperty(navigator, 'mediaDevices')
    Reflect.deleteProperty(navigator, 'geolocation')
    if (video.width) Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', video.width)
    if (video.height) Object.defineProperty(HTMLVideoElement.prototype, 'videoHeight', video.height)
  })

  it("sends the camera's photo and the phone's place with a tap, from one GPS fix, and shows the photo in the read's row", async () => {
    const fixes = giveFix('fix')
    const log = sent()
    try {
      await scanning(true)
      fixes.mockClear()
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      await screen.findByRole('region', { name: 'Spool #3' })
      await waitFor(() => expect(tagReads(log)).toHaveLength(1))
      expect(tagReads(log)[0]).toMatchObject({
        uid: '04:a1:b2:c3:d4:e5:f6',
        image: { key: expect.stringMatching(/^scan_image-[0-9a-f]{64}$/), media_type: 'image/jpeg' },
        location: { ...FIX, at: expect.any(String) },
      })
      // The photo is the camera's still of the tap, stored and scanned first: no image in the read's JSON.
      const codes = log.requests.find((one) => one.line === 'POST /api/v1/scan/codes')!.body as { key: string; source: string }
      expect(codes.source).toBe('nfc')
      expect((tagReads(log)[0]!.image as { key: string }).key).toBe(codes.key)
      // The photo's scan and the read share the tap's one fix.
      expect(fixes).toHaveBeenCalledTimes(1)
      expect(codes).toMatchObject({ location: tagReads(log)[0]!.location })
      const row = within(screen.getByRole('list', { name: "This session's reads" })).getAllByRole('listitem')[0]!
      expect(row.querySelector('img')?.getAttribute('src')).toMatch(/^\/api\/v1\/scan\/scans\/[^/]+\/image$/)
    } finally {
      log.off()
    }
  })

  it('asks for no place and takes no photo when the camera is off', async () => {
    const fixes = giveFix('fix')
    const log = sent()
    try {
      await scanning(false)
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      await screen.findByRole('region', { name: 'Spool #3' })
      await waitFor(() => expect(tagReads(log)).toHaveLength(1))
      expect(tagReads(log)[0]).toEqual({ uid: '04:a1:b2:c3:d4:e5:f6', tag_type: null, records: [] })
      expect(log.requests.some((one) => one.line.startsWith('POST /api/v1/scan/'))).toBe(false)
      expect(fixes).not.toHaveBeenCalled()
    } finally {
      log.off()
    }
  })

  it('sends the photo without a place when the place is refused', async () => {
    giveFix('refused')
    const log = sent()
    try {
      await scanning(true)
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      await screen.findByRole('region', { name: 'Spool #3' })
      await waitFor(() => expect(tagReads(log)).toHaveLength(1))
      expect(tagReads(log)[0]).toMatchObject({ image: { media_type: 'image/jpeg' } })
      expect(tagReads(log)[0]).not.toHaveProperty('location')
    } finally {
      log.off()
    }
  })

  it('sends the read with its place but no photo when the photo is refused', async () => {
    giveFix('fix')
    server.use(http.post('/api/v1/scan/uploads', () => HttpResponse.json({ type: 'about:blank', title: 'Error', status: 500, detail: 'the store is down' }, { status: 500 })))
    const log = sent()
    try {
      await scanning(true)
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      await screen.findByRole('region', { name: 'Spool #3' })
      await waitFor(() => expect(tagReads(log)).toHaveLength(1))
      expect(tagReads(log)[0]).toMatchObject({ location: FIX })
      expect(tagReads(log)[0]).not.toHaveProperty('image')
      expect(screen.queryByText(/could not look up the tag/)).toBeNull()
    } finally {
      log.off()
    }
  })

  it('posts the read again without them when the server refuses the photo or the place', async () => {
    giveFix('fix')
    server.use(
      http.post('/api/v1/filament/tags/reads', async ({ request }) => {
        const body = (await request.clone().json()) as { image?: unknown }
        if (body.image)
          return HttpResponse.json(
            { type: 'about:blank', title: 'Unprocessable Content', status: 422, detail: 'no scan_image blob has this key; upload the photo first', code: 'image_not_found' },
            { status: 422, headers: { 'Content-Type': 'application/problem+json' } },
          )
        // Falls through to the filament mock's own answer.
      }),
    )
    const log = sent()
    try {
      await scanning(true)
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      await screen.findByRole('region', { name: 'Spool #3' })
      expect(screen.queryByText(/could not look up the tag/)).toBeNull()
      await waitFor(() => expect(tagReads(log)).toHaveLength(2))
      expect(tagReads(log).map((one) => ['image' in one, 'location' in one])).toEqual([
        [true, true],
        [false, false],
      ])
    } finally {
      log.off()
    }
  })

  it("posts the read again without them after core's 500 from its photo check, and not after another 500", async () => {
    giveFix('fix')
    let other = false
    server.use(
      http.post('/api/v1/filament/tags/reads', async ({ request }) => {
        const body = (await request.clone().json()) as { image?: unknown }
        if (other) return problem(500, { detail: 'the tag read failed' })
        if (body.image) return problem(500, { detail: 'the photo could not be checked' })
        // Falls through to the filament mock's own answer.
      }),
    )
    const log = sent()
    try {
      await scanning(true)
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      await screen.findByRole('region', { name: 'Spool #3' })
      await waitFor(() => expect(tagReads(log)).toHaveLength(2))
      expect(tagReads(log).map((one) => ['image' in one, 'location' in one])).toEqual([
        [true, true],
        [false, false],
      ])
      // Core may have recorded a read before any other 500: the page does not post it twice.
      other = true
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      expect(await screen.findByText(/could not look up the tag: the tag read failed/)).toBeInTheDocument()
      expect(tagReads(log)).toHaveLength(3)
    } finally {
      log.off()
    }
  })

  it('posts a MIFARE read again without its photo, then as a plain read after mifare_invalid', async () => {
    giveFix('fix')
    server.use(
      http.post('/api/v1/filament/tags/reads', async ({ request }) => {
        const body = (await request.clone().json()) as { image?: unknown }
        if (body.image) return problem(422, { detail: 'no scan_image blob has this key; upload the photo first', code: 'image_not_found' })
        // Falls through to the filament mock, which refuses these blocks as mifare_invalid.
      }),
    )
    window.ScadBuddyNfc = { native: true, lastMifare: { uid: '04A1B2C3D4E5F6', blocks: [{ index: 1, dataHex: '4131372d503100004746413137000000' }] } }
    const log = sent()
    try {
      await scanning(true)
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      await screen.findByRole('region', { name: 'Spool #3' })
      expect(screen.queryByText(/could not look up the tag/)).toBeNull()
      await waitFor(() => expect(tagReads(log)).toHaveLength(3))
      expect(tagReads(log).map((one) => ['mifare_blocks' in one, 'image' in one, 'location' in one])).toEqual([
        [true, true, true],
        [true, false, false],
        [false, false, false],
      ])
    } finally {
      log.off()
      delete window.ScadBuddyNfc
    }
  })

  it(`waits at most LOCATION_WAIT_MS (${LOCATION_WAIT_MS} ms) for a place, then sends the read without one`, async () => {
    giveFix('silent')
    const log = sent()
    try {
      await scanning(true)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      // `act` lets React draw the tap's waiting state while the clock is held.
      await act(() => vi.advanceTimersByTimeAsync(LOCATION_WAIT_MS - 1))
      expect(tagReads(log)).toHaveLength(0)
      expect(screen.getByRole('status', { name: 'Reading the tag' })).toHaveTextContent('Reading the tag…')
      await vi.advanceTimersByTimeAsync(1)
      vi.useRealTimers()
      await screen.findByRole('region', { name: 'Spool #3' })
      await waitFor(() => expect(tagReads(log)).toHaveLength(1))
      expect(tagReads(log)[0]).toMatchObject({ image: { media_type: 'image/jpeg' } })
      expect(tagReads(log)[0]).not.toHaveProperty('location')
      expect(screen.queryByRole('status', { name: 'Reading the tag' })).toBeNull()
    } finally {
      log.off()
    }
  })

  it('posts a tap whose photo and place come after the page is gone, with no error', async () => {
    giveFix('silent')
    const log = sent()
    try {
      const page = await scanning(true)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      act(() => stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] }))
      await act(() => vi.advanceTimersByTimeAsync(1))
      const errors = vi.spyOn(console, 'error')
      page.unmount()
      await vi.advanceTimersByTimeAsync(READ_PHOTO_WAIT_MS)
      vi.useRealTimers()
      await waitFor(() => expect(tagReads(log)).toHaveLength(1))
      expect(errors).not.toHaveBeenCalled()
    } finally {
      log.off()
    }
  })

  it('keeps both reads of two quick taps whose waits overlap', async () => {
    giveFix('silent')
    const log = sent()
    try {
      await scanning(true)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      await act(() => vi.advanceTimersByTimeAsync(LOCATION_WAIT_MS / 2))
      stub.tap({ serialNumber: '04:11:22:33:44:55:66', records: [] })
      await act(() => vi.advanceTimersByTimeAsync(LOCATION_WAIT_MS))
      vi.useRealTimers()
      await waitFor(() => expect(tagReads(log)).toHaveLength(2))
      await waitFor(() => expect(within(screen.getByRole('list', { name: "This session's reads" })).getAllByRole('listitem')).toHaveLength(2))
      // Both waits end in one timer advance, so the two sends race: compare without order.
      expect(tagReads(log).map((one) => one.uid).sort()).toEqual(['04:11:22:33:44:55:66', '04:a1:b2:c3:d4:e5:f6'])
      expect(screen.queryByRole('status', { name: 'Reading the tag' })).toBeNull()
    } finally {
      log.off()
    }
  })

  it(`waits at most READ_PHOTO_WAIT_MS (${READ_PHOTO_WAIT_MS} ms) for a photo, then sends the read without one`, async () => {
    giveFix('fix')
    server.use(http.post('/api/v1/scan/uploads', () => new Promise<Response>(() => undefined)))
    const log = sent()
    try {
      await scanning(true)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      await vi.advanceTimersByTimeAsync(READ_PHOTO_WAIT_MS - 1)
      expect(tagReads(log)).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1)
      vi.useRealTimers()
      await screen.findByRole('region', { name: 'Spool #3' })
      await waitFor(() => expect(tagReads(log)).toHaveLength(1))
      expect(tagReads(log)[0]).toMatchObject({ location: FIX })
      expect(tagReads(log)[0]).not.toHaveProperty('image')
    } finally {
      log.off()
    }
  })
})

describe('one way on for every reader (#9825)', () => {
  /** The page with a stand-in for `/x/<code>`, where a scan opens a waiting task or, with the switch on, a thing (#9833). */
  const openWithTargets = () =>
    render(
      <MemoryRouter initialEntries={['/scan']}>
        <Routes>
          <Route path="/scan" element={<ScanPage />} />
          <Route path="/x/:code" element={<h1>Code page</h1>} />
        </Routes>
      </MemoryRouter>,
    )
  const user = async () => (await import('@testing-library/user-event')).default.setup()
  const photo = (u: Awaited<ReturnType<typeof user>>) => u.upload(screen.getByLabelText('Photo of a code'), new File(['jpeg'], 'a.jpg', { type: 'image/jpeg' }))
  /** The mocks' station task waits for spool S-9. */
  const S9 = { kind: 'spool', id: spoolId(9), code: 'S-9', name: null, archived: false }
  const PLACE_URL = 'https://scadbuddy.example/x/L-4'

  beforeEach(() => {
    localStorage.removeItem(OPEN_AT_ONCE_KEY)
    setStepMs(10)
    // jsdom draws nothing: a canvas that "draws" and makes a small JPEG of a chosen photo.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: () => undefined } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (callback: BlobCallback) {
      callback(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' }))
    })
    vi.stubGlobal('createImageBitmap', async () => ({ width: 400, height: 300, close: () => undefined }))
  })
  afterEach(() => {
    resetRealtime()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  describe('the camera or a photo', () => {
    it('opens the place a photo names with "Open what I scan at once" on, where the browser has no Web NFC', async () => {
      setDevices([])
      openWithTargets()
      const u = await user()
      await u.click(screen.getByRole('switch', { name: 'Open what I scan at once' }))
      queueScanCodes([{ format: 'qr_code', text: PLACE_URL }])
      await photo(u)
      expect(await screen.findByRole('heading', { name: 'Code page' })).toBeInTheDocument()
    })

    it('answers a task that waits for the spool a photo names', async () => {
      setDevices([])
      openWithTargets()
      queueScanCodes([{ format: 'qr_code', text: `scadbuddy:spool:${spoolId(9)}` }])
      await photo(await user())
      expect(await screen.findByRole('heading', { name: 'Code page' })).toBeInTheDocument()
    })
  })

  describe('Web NFC', () => {
    let stub: NdefStub
    beforeEach(() => {
      stub = installNdefStub()
    })
    afterEach(() => stub.restore())

    it("drops a photo's task check that answers after a newer tag read", async () => {
      // The photo names S-9, which a task waits for; its check answers only after the tag of L-4 is shown.
      let release = () => {}
      const held = new Promise<void>((resolve) => (release = resolve))
      server.use(
        http.get('/api/v1/tasks', async ({ request }) => {
          if (new URL(request.url).searchParams.get('code') === 'S-9') await held
          return undefined
        }),
      )
      setDevices([])
      openWithTargets()
      const u = await user()
      queueScanCodes([{ format: 'qr_code', text: `scadbuddy:spool:${spoolId(9)}` }])
      await photo(u)
      expect(await screen.findByRole('region', { name: 'Spool S-9' })).toBeInTheDocument()
      await u.click(screen.getByRole('button', { name: 'Scan' }))
      await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
      stub.tap({ serialNumber: '04:0c:0c:0c:0c:0c:0c', records: [PLACE_LABEL] })
      expect(await screen.findByRole('region', { name: 'Place L-4' })).toBeInTheDocument()
      release()
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(screen.queryByRole('heading', { name: 'Code page' })).toBeNull()
    })

    it('opens the spool a tag names with the switch on', async () => {
      setDevices([])
      openWithTargets()
      const u = await user()
      await u.click(screen.getByRole('switch', { name: 'Open what I scan at once' }))
      await u.click(screen.getByRole('button', { name: 'Scan' }))
      await screen.findByRole('button', { name: 'Scanning — hold a tag to the phone' })
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      expect(await screen.findByRole('heading', { name: 'Code page' })).toBeInTheDocument()
    })
  })

  describe('a paired phone', () => {
    it('answers a task that waits for the spool a phone read names', async () => {
      server.use(http.post('*/api/v1/filament/tags/reads', () => HttpResponse.json({ next: 'open_code', spool: null, resolved: S9, tag: null, decoded: null, draft: null })))
      openWithTargets()
      const u = await user()
      await u.click(await screen.findByRole('button', { name: 'Read a tag' }))
      expect(await screen.findByRole('heading', { name: 'Code page' })).toBeInTheDocument()
    })

    it('shows the spool a phone read names, and opens it at once with the switch on', async () => {
      server.use(
        http.post('*/api/v1/filament/tags/reads', () =>
          HttpResponse.json({ next: 'open_spool', spool: { id: spoolId(3), number: 3, archived_at: null }, resolved: null, tag: null, decoded: null, draft: null }),
        ),
      )
      openWithTargets()
      const u = await user()
      await u.click(await screen.findByRole('button', { name: 'Read a tag' }))
      const card = await screen.findByRole('region', { name: 'Spool S-3' })
      expect(within(card).getByRole('link', { name: 'Open' })).toHaveAttribute('href', filamentLinks.spool(spoolId(3)))
      await u.click(screen.getByRole('switch', { name: 'Open what I scan at once' }))
      await waitFor(() => expect(screen.getByRole('button', { name: 'Read a tag' })).toBeEnabled())
      await u.click(screen.getByRole('button', { name: 'Read a tag' }))
      expect(await screen.findByRole('heading', { name: 'Code page' })).toBeInTheDocument()
    })

    it('opens the place a phone scans at once with the switch on', async () => {
      openWithTargets()
      const u = await user()
      await u.click(screen.getByRole('switch', { name: 'Open what I scan at once' }))
      queueScanCodes([{ format: 'qr_code', text: PLACE_URL }])
      await u.click(await screen.findByRole('button', { name: 'Scan a code' }))
      expect(await screen.findByRole('heading', { name: 'Code page' })).toBeInTheDocument()
    })
  })

  describe('no match', () => {
    it('says a code that names nothing has no match, and offers a spool made by hand', async () => {
      openWithTargets()
      const u = await user()
      queueScanCodes([{ format: 'qr_code', text: 'L-99' }])
      await u.click(await screen.findByRole('button', { name: 'Scan a code' }))
      const codes = await screen.findByRole('list', { name: 'Codes read' })
      expect(within(codes).getByText(/Nothing in ScadBuddy has this code/)).toBeInTheDocument()
      expect(within(codes).getByRole('link', { name: 'make the spool by hand' })).toHaveAttribute('href', filamentLinks.newSpool)
    })

    it("offers to bind a phone's tag that no spool holds, or to make its spool", async () => {
      openWithTargets()
      const u = await user()
      await u.click(await screen.findByRole('button', { name: 'Read a tag' }))
      expect(await screen.findByText('No spool holds this tag.')).toBeInTheDocument()
      expect(screen.getByRole('heading', { name: 'Bind to a spool' })).toBeInTheDocument()
      expect(screen.getByRole('heading', { name: 'Scan', level: 1 })).toBeInTheDocument()
    })
  })

  describe('the primary way', () => {
    /** A way's block (`phone` or `camera`), which stays at one place in the tree; `data-place` says where CSS draws it (#9836). */
    const way = (name: 'phone' | 'camera') => screen.getByTestId(`scan-way-${name}`)

    it('puts a callable phone first, the camera among the other ways, and the Web NFC set-up under Help', async () => {
      const { user } = open()
      expect(await within(way('phone')).findByRole('region', { name: 'Use my phone' })).toBeInTheDocument()
      expect(way('phone')).toHaveAttribute('data-place', 'primary')
      expect(screen.getByRole('heading', { name: 'Other ways to scan' })).toBeInTheDocument()
      expect(way('camera')).toHaveAttribute('data-place', 'other')
      expect(within(way('camera')).getByRole('button', { name: 'Start camera' })).toBeInTheDocument()
      const help = screen.getByRole('button', { name: 'Help' })
      expect(help).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByRole('region', { name: 'Turn NFC on' })).not.toBeInTheDocument()
      await user.click(help)
      const content = document.getElementById(help.getAttribute('aria-controls')!)!
      expect(within(content).getByText('Open this page in Chrome on Android')).toBeInTheDocument()
      expect(within(content).getByRole('region', { name: 'Turn NFC on' })).toBeInTheDocument()
    })

    it('puts the camera first with no callable phone and no Web NFC, and the phone among the other ways', async () => {
      setDevices([OLD_PHONE])
      open()
      expect(await within(way('phone')).findByRole('region', { name: 'Use my phone' })).toBeInTheDocument()
      expect(way('phone')).toHaveAttribute('data-place', 'other')
      expect(screen.getByRole('heading', { name: 'Other ways to scan' })).toBeInTheDocument()
      expect(way('camera')).toHaveAttribute('data-place', 'primary')
      expect(within(way('camera')).getByRole('button', { name: 'Start camera' })).toBeInTheDocument()
    })

    describe('when the phones change while a way is in use (#9836)', () => {
      beforeEach(() => {
        // Only the phone list's poll is faked: the call's events and the requests keep real time.
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
      })
      afterEach(() => {
        vi.useRealTimers()
      })
      /** The phone stops being callable, and the page's next poll of the list sees it. */
      const phoneLeaves = async () => {
        setDevices([OLD_PHONE])
        await act(() => vi.advanceTimersByTimeAsync(LIST_POLL_MS))
        expect(await screen.findByRole('button', { name: 'Pair a phone' })).toBeInTheDocument()
        expect(way('phone')).toHaveAttribute('data-place', 'other')
        expect(way('camera')).toHaveAttribute('data-place', 'primary')
      }

      it("keeps the phone's read on screen when the phone stops being callable", async () => {
        const { user } = open()
        await user.click(await screen.findByRole('button', { name: 'Read a tag' }))
        expect(await screen.findByText('No spool holds this tag.')).toBeInTheDocument()
        await phoneLeaves()
        expect(screen.getByText('No spool holds this tag.')).toBeInTheDocument()
        expect(screen.getByRole('heading', { name: 'Bind to a spool' })).toBeInTheDocument()
      })

      it("keeps the phone's open call when the phone stops being callable, and shows its read", async () => {
        setStepMs(300)
        const cancels: string[] = []
        const count = ({ request }: { request: Request }) => {
          if (request.method === 'POST' && request.url.endsWith('/cancel')) cancels.push(request.url)
        }
        server.events.on('request:start', count)
        try {
          const { user } = open()
          await user.click(await screen.findByRole('button', { name: 'Read a tag' }))
          await screen.findByText('Hold the tag to the back of the phone.')
          await phoneLeaves()
          expect(await screen.findByText('No spool holds this tag.', {}, { timeout: 5_000 })).toBeInTheDocument()
          expect(cancels).toEqual([])
        } finally {
          server.events.removeListener('request:start', count)
        }
      })
    })

    it('fills the Scan button when Web NFC is the way that works here', async () => {
      const stub = installNdefStub()
      try {
        setDevices([OLD_PHONE])
        open()
        await screen.findByRole('region', { name: 'Use my phone' })
        expect(screen.getByRole('button', { name: 'Scan' })).toHaveClass('bg-primary')
        expect(way('camera')).toHaveAttribute('data-place', 'other')
        expect(way('phone')).toHaveAttribute('data-place', 'other')
      } finally {
        stub.restore()
      }
    })
  })
})
