import { act, screen, waitFor, within } from '@testing-library/react'
import { http } from 'msw'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mockSignedIn } from '../../../mocks/features/auth'
import { seedEntityProperties } from '../../../mocks/features/entities'
import { L, T, spoolId } from '../../../mocks/features/filament/seed'
import { SCAN_BUCKET, queueScanCodes } from '../../../mocks/features/scan'
import { server } from '../../../mocks/server'
import { filamentLinks } from '../../../lib/filamentLinks'
import { scanSearchPath } from '../../../lib/scanSearch'
import { signOut } from '../../../lib/signIn'
import { renderPage } from '../../../test/utils'
import { ScanCameraProvider } from './ScanCameraProvider'
import { ScanCode } from './ScanCode'
import { useScanCamera } from './scanCamera'
import { ScanRouterContext, useScanRouterState } from './scanRouter'
import { type ScanSpool, ScanSpoolContext, useScanSpool } from './scanSpool'

/** The Scan page's open spool (#8470), as `ScanPage` keeps it. */
function WithOpenSpool({ children }: { children: ReactNode }) {
  const [spool, setSpool] = useState<ScanSpool | null>(null)
  const value = useMemo(() => ({ spool, open: setSpool }), [spool])
  return <ScanSpoolContext.Provider value={value}>{children}</ScanSpoolContext.Provider>
}

function Here() {
  const location = useLocation()
  return <output aria-label="Current address">{location.pathname + location.search}</output>
}

/** The Scan page's router (#9825), as `ScanPage` provides it, with "Open what I scan at once" off. */
function WithRouter({ children }: { children: ReactNode }) {
  const router = useScanRouterState(false)
  return <ScanRouterContext.Provider value={router}>{children}</ScanRouterContext.Provider>
}

const open = () =>
  renderPage(
    <WithRouter>
      <ScanCameraProvider>
        <ScanCode />
        <Here />
      </ScanCameraProvider>
    </WithRouter>,
  )

/** Each scan request's path and JSON body. */
/** The requests that store one photo (#8162): begin, the store's PUT, commit. */
const UPLOAD = ['POST /api/v1/scan/uploads', `PUT ${SCAN_BUCKET}/:id`, 'POST /api/v1/scan/uploads/:id/commit']

function sent() {
  const requests: { line: string; body: unknown }[] = []
  const listener = ({ request }: { request: Request }) => {
    const url = new URL(request.url)
    if (!url.pathname.startsWith('/api/v1/scan/') && !url.pathname.startsWith(SCAN_BUCKET)) return
    const type = request.headers.get('Content-Type') ?? ''
    // An upload's id differs per run: the line names it `:id`.
    const path = url.pathname.replace(/^(\/api\/v1\/scan\/uploads|\/mock-bucket\/scan-staging)\/[^/]+/, '$1/:id')
    void request
      .clone()
      .text()
      .then((text) => requests.push({ line: `${request.method} ${path}`, body: type.includes('json') && text ? JSON.parse(text) : type }))
  }
  server.events.on('request:start', listener)
  return { requests, off: () => server.events.removeListener('request:start', listener) }
}

let stopped = 0
const stream = { getTracks: () => [{ stop: () => (stopped += 1) }] } as unknown as MediaStream

beforeEach(() => {
  stopped = 0
  // jsdom draws nothing: a canvas that "draws" and makes a small JPEG.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: () => undefined } as unknown as CanvasRenderingContext2D)
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (callback: BlobCallback) {
    callback(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' }))
  })
  vi.stubGlobal('createImageBitmap', async () => ({ width: 4000, height: 3000, close: () => undefined }))
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', { configurable: true, get: () => 1280 })
  Object.defineProperty(HTMLVideoElement.prototype, 'videoHeight', { configurable: true, get: () => 720 })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(navigator, 'mediaDevices')
  Reflect.deleteProperty(navigator, 'geolocation')
})

function giveCamera(getUserMedia: () => Promise<MediaStream>) {
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: vi.fn(getUserMedia) } })
}

describe('ScanCode (#8155, a code scanned from a photo)', () => {
  it('scans a still of the live preview and opens the spool its label names', async () => {
    giveCamera(async () => stream)
    Object.defineProperty(navigator, 'geolocation', {
      configurable: true,
      value: { getCurrentPosition: (ok: PositionCallback) => ok({ coords: { latitude: 43.65, longitude: -79.38, accuracy: 9 }, timestamp: 0 } as GeolocationPosition) },
    })
    queueScanCodes([{ format: 'qr_code', text: `scadbuddy:spool:${spoolId(1)}` }])
    const log = sent()
    const { user } = open()
    await user.click(screen.getByRole('button', { name: 'Start camera' }))
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith(expect.objectContaining({ video: expect.objectContaining({ facingMode: { ideal: 'environment' } }) }))
    expect(await screen.findByLabelText('Camera preview')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Scan code' }))

    const card = await screen.findByRole('region', { name: 'Spool S-1' })
    expect(within(card).getByRole('link', { name: 'Open' })).toHaveAttribute('href', filamentLinks.spool(spoolId(1)))
    expect(screen.getByText(/Taken at 43\.65000, -79\.38000 \(within 9 m\)/)).toBeInTheDocument()
    expect(within(screen.getByRole('list', { name: 'Codes scanned' })).getByText('Spool S-1')).toBeInTheDocument()
    // #8162: the API gets the photo's size, type and SHA-256, the store gets its bytes, then a JSON
    // call names its key: no image inside JSON, and no image through the API.
    await waitFor(() => expect(log.requests.map((one) => one.line)).toEqual(UPLOAD.concat('POST /api/v1/scan/codes')))
    expect(log.requests[0]!.body).toEqual({ size: 4, sha256: expect.stringMatching(/^[0-9a-f]{64}$/), media_type: 'image/jpeg' })
    expect(log.requests[1]!.body).toBe('image/jpeg')
    expect(log.requests[3]!.body).toMatchObject({ source: 'shutter', key: expect.stringMatching(/^scan_image-[0-9a-f]{64}$/), location: { lat: 43.65, lon: -79.38, accuracy_m: 9 } })
    log.off()

    await user.click(screen.getByRole('button', { name: 'Stop camera' }))
    expect(stopped).toBe(1)
    expect(screen.getByRole('button', { name: 'Start camera' })).toBeInTheDocument()
  })

  it('offers a chosen photo when the browser gives no camera, and shows other text with its format', async () => {
    queueScanCodes([
      { format: 'ean_13', text: '4006381333931' },
      { format: 'qr_code', text: 'https://example.com/datasheet' },
      { format: 'qr_code', text: 'https://scadbuddy.example/x/L-4' },
    ])
    const { user } = open()
    await user.click(screen.getByRole('button', { name: 'Start camera' }))
    expect(screen.getByText(/This browser gives the page no camera/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Start camera' })).toBeNull()

    const log = sent()
    await user.upload(screen.getByLabelText('Photo of a code'), new File(['heic bytes'], 'IMG_0001.HEIC', { type: 'image/heic' }))
    const codes = await screen.findByRole('list', { name: 'Codes in this photo' })
    expect(within(codes).getByText('EAN-13')).toBeInTheDocument()
    expect(within(codes).getByText('4006381333931')).toBeInTheDocument()
    expect(within(codes).getByRole('link', { name: 'Open this address' })).toHaveAttribute('href', 'https://example.com/datasheet')
    expect(within(codes).getByRole('region', { name: 'Place L-4' })).toBeInTheDocument()
    expect(within(codes).getByRole('link', { name: 'Open' })).toHaveAttribute('href', filamentLinks.location(L.AMS_A1))
    // #11551: the photo's row in the log links each thing its codes name.
    const row = within(screen.getByRole('list', { name: 'Codes scanned' })).getByRole('listitem')
    expect(within(row).getByRole('button', { name: /^Details of EAN-13 and 2 more/ })).toBeInTheDocument()
    expect(within(row).getByRole('link', { name: 'Search spools for 4006381333931' })).toHaveAttribute('href', scanSearchPath('4006381333931'))
    expect(within(row).getByRole('link', { name: 'Open https://example.com/datasheet' })).toHaveAttribute('href', 'https://example.com/datasheet')
    expect(within(row).getByRole('link', { name: /^Place L-4/ })).toHaveAttribute('href', filamentLinks.location(L.AMS_A1))
    // The photo was drawn again as a JPEG, so a HEIC the browser opens is sent as one.
    await waitFor(() => expect(log.requests[1]).toEqual({ line: UPLOAD[1], body: 'image/jpeg' }))
    await waitFor(() => expect(log.requests[3]?.body).toMatchObject({ source: 'file', location: null }))
    log.off()
  })

  it('opens /x/<code> when a task waits for the spool a photo names, and stays when none does (#8550)', async () => {
    // The mocks' station task waits for spool S-9; none waits for place L-4.
    queueScanCodes([{ format: 'qr_code', text: 'https://scadbuddy.example/x/L-4' }], [{ format: 'qr_code', text: `scadbuddy:spool:${spoolId(9)}` }])
    const { user } = open()
    await user.click(screen.getByRole('button', { name: 'Start camera' }))
    const photo = () => user.upload(screen.getByLabelText('Photo of a code'), new File(['jpeg'], 'a.jpg', { type: 'image/jpeg' }))
    await photo()
    expect(await screen.findByRole('region', { name: 'Place L-4' })).toBeInTheDocument()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(screen.getByRole('status', { name: 'Current address' })).not.toHaveTextContent('/x/')
    await photo()
    await waitFor(() => expect(screen.getByRole('status', { name: 'Current address' })).toHaveTextContent('/x/S-9'))
  })

  it('lists and opens nothing of a photo that answers after a sign-out (#11586)', async () => {
    mockSignedIn()
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const checked: (string | null)[] = []
    server.use(
      http.post(
        '/api/v1/scan/codes',
        async () => {
          await held
          return undefined
        },
        { once: true },
      ),
      http.get('/api/v1/tasks', ({ request }) => {
        checked.push(new URL(request.url).searchParams.get('code'))
        return undefined
      }),
    )
    // The mocks' station task waits for spool S-9, so its photo would open the task.
    queueScanCodes([{ format: 'qr_code', text: `scadbuddy:spool:${spoolId(9)}` }], [{ format: 'qr_code', text: 'https://scadbuddy.example/x/L-4' }])
    const { user } = open()
    const photo = () => user.upload(screen.getByLabelText('Photo of a code'), new File(['jpeg'], 'a.jpg', { type: 'image/jpeg' }))
    await photo()
    expect(await screen.findByRole('button', { name: 'Reading the photo…' })).toBeInTheDocument()
    await act(() => signOut())
    release()
    expect(await screen.findByRole('button', { name: 'Choose a photo' })).toBeInTheDocument()
    expect(screen.queryByRole('list', { name: 'Codes scanned' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Spool S-9' })).toBeNull()
    await photo()
    expect(await screen.findByRole('region', { name: 'Place L-4' })).toBeInTheDocument()
    expect(within(screen.getByRole('list', { name: 'Codes scanned' })).getAllByRole('listitem')).toHaveLength(1)
    await waitFor(() => expect(checked).toContain('L-4'))
    expect(checked).not.toContain('S-9')
  })

  describe("drops a task check's answer that comes too late (#8550)", () => {
    /** Holds `GET /tasks?code=S-9` until `release` is called. */
    function holdTaskCheck() {
      let release = () => {}
      const held = new Promise<void>((resolve) => (release = resolve))
      server.use(
        http.get('/api/v1/tasks', async ({ request }) => {
          if (new URL(request.url).searchParams.get('code') === 'S-9') await held
          return undefined
        }),
      )
      return () => release()
    }
    const photo = (user: { upload: (input: HTMLElement, file: File) => Promise<void> }) => user.upload(screen.getByLabelText('Photo of a code'), new File(['jpeg'], 'a.jpg', { type: 'image/jpeg' }))

    it('after a newer photo', async () => {
      const release = holdTaskCheck()
      queueScanCodes([{ format: 'qr_code', text: `scadbuddy:spool:${spoolId(9)}` }], [{ format: 'qr_code', text: 'https://scadbuddy.example/x/L-4' }])
      const { user } = open()
      await user.click(screen.getByRole('button', { name: 'Start camera' }))
      await photo(user)
      expect(await screen.findByRole('region', { name: 'Spool S-9' })).toBeInTheDocument()
      await photo(user)
      expect(await screen.findByRole('region', { name: 'Place L-4' })).toBeInTheDocument()
      release()
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(screen.getByRole('status', { name: 'Current address' })).not.toHaveTextContent('/x/')
    })

    it('after the scan view is gone', async () => {
      const release = holdTaskCheck()
      queueScanCodes([{ format: 'qr_code', text: `scadbuddy:spool:${spoolId(9)}` }])
      function Leavable() {
        const [shown, setShown] = useState(true)
        return (
          <ScanCameraProvider>
            <button type="button" onClick={() => setShown(false)}>
              Leave
            </button>
            {/* The page's router goes with the view, as it does when the Scan page goes. */}
            {shown && (
              <WithRouter>
                <ScanCode />
              </WithRouter>
            )}
            <Here />
          </ScanCameraProvider>
        )
      }
      const { user } = renderPage(<Leavable />)
      await user.click(screen.getByRole('button', { name: 'Start camera' }))
      await photo(user)
      expect(await screen.findByRole('region', { name: 'Spool S-9' })).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Leave' }))
      release()
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(screen.getByRole('status', { name: 'Current address' })).not.toHaveTextContent('/x/')
    })
  })

  it('links an unknown code to the spool search, and goes there only on a tap (#8372)', async () => {
    queueScanCodes([
      { format: 'ean_13', text: '6975373321234' },
      { format: 'qr_code', text: 'https://example.com/datasheet' },
      { format: 'qr_code', text: 'https://scadbuddy.example/x/L-4' },
    ])
    const { user } = open()
    await user.click(screen.getByRole('button', { name: 'Start camera' }))
    await user.upload(screen.getByLabelText('Photo of a code'), new File(['bytes'], 'a.jpg', { type: 'image/jpeg' }))
    const codes = await screen.findByRole('list', { name: 'Codes in this photo' })
    const ean = within(codes).getByRole('link', { name: 'Search spools for 6975373321234' })
    expect(ean).toHaveAttribute('href', scanSearchPath('6975373321234'))
    expect(within(codes).getByRole('link', { name: 'Search spools for https://example.com/datasheet' })).toHaveAttribute('href', scanSearchPath('https://example.com/datasheet'))
    expect(within(codes).getByRole('link', { name: 'Open this address' })).toBeInTheDocument()
    // The resolved place has no search link.
    expect(within(codes).getAllByRole('link', { name: /^Search spools for/ })).toHaveLength(2)
    expect(screen.getByLabelText('Current address')).toHaveTextContent(/^\/$/)
    await user.click(screen.getByRole('button', { name: 'Read again' }))
    await within(await screen.findByRole('list', { name: 'Codes in this photo' })).findByRole('link', { name: 'Search spools for 6975373321234' })
    expect(screen.getByLabelText('Current address')).toHaveTextContent(/^\/$/)
    await user.click(ean)
    expect(screen.getByLabelText('Current address')).toHaveTextContent(scanSearchPath('6975373321234'))
  })

  it('offers to add an unknown code to the spool a label in the same photo names, and the code then opens it (#8470)', async () => {
    queueScanCodes(
      [
        { format: 'qr_code', text: `scadbuddy:spool:${spoolId(1)}` },
        { format: 'code_128', text: '01560625Z' },
      ],
      [{ format: 'code_128', text: '01560625Z' }],
    )
    const { user } = renderPage(
      <WithOpenSpool>
        <ScanCameraProvider>
          <ScanCode />
        </ScanCameraProvider>
      </WithOpenSpool>,
    )
    await user.click(screen.getByRole('button', { name: 'Start camera' }))
    const photo = () => user.upload(screen.getByLabelText('Photo of a code'), new File(['jpeg'], 'a.jpg', { type: 'image/jpeg' }))
    await photo()
    const offer = await screen.findByRole('region', { name: 'Add 01560625Z to Spool #1' })
    await user.click(await within(offer).findByRole('button', { name: 'Lot number' }))
    expect(await within(offer).findByRole('status')).toHaveTextContent('Added 01560625Z to Spool #1 as Lot number.')
    // The next scan of the lot opens the spool.
    await photo()
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Codes in this photo' })).getAllByRole('listitem')).toHaveLength(1))
    const codes = screen.getByRole('list', { name: 'Codes in this photo' })
    expect(within(codes).getByRole('region', { name: 'Spool S-1' })).toBeInTheDocument()
    expect(within(codes).queryByRole('link', { name: /^Search spools for/ })).toBeNull()
  })

  it('opens the spool of an earlier scan again after another spool was picked (#9517)', async () => {
    queueScanCodes([{ format: 'qr_code', text: `scadbuddy:spool:${spoolId(1)}` }])
    /** The page's open spool, and a pick of S-2 as the page's picker makes it. */
    function OpenSpool() {
      const scanSpool = useScanSpool()!
      return (
        <>
          <output aria-label="Open spool">{scanSpool.spool ? `S-${scanSpool.spool.number}` : 'none'}</output>
          <button type="button" onClick={() => scanSpool.open({ id: spoolId(2), number: 2 })}>
            Pick S-2
          </button>
        </>
      )
    }
    const { user } = renderPage(
      <WithOpenSpool>
        <ScanCameraProvider>
          <ScanCode />
          <OpenSpool />
        </ScanCameraProvider>
      </WithOpenSpool>,
    )
    await user.click(screen.getByRole('button', { name: 'Start camera' }))
    await user.upload(screen.getByLabelText('Photo of a code'), new File(['jpeg'], 'a.jpg', { type: 'image/jpeg' }))
    await waitFor(() => expect(screen.getByLabelText('Open spool')).toHaveTextContent('S-1'))
    await user.click(screen.getByRole('button', { name: 'Pick S-2' }))
    expect(screen.getByLabelText('Open spool')).toHaveTextContent('S-2')
    await user.click(within(screen.getByRole('list', { name: 'Codes scanned' })).getByRole('button', { name: /Spool S-1/ }))
    await waitFor(() => expect(screen.getByLabelText('Open spool')).toHaveTextContent('S-1'))
  })

  it("links a scanned spool, its type and its place in the log, once for two codes of one spool (#11551)", async () => {
    queueScanCodes([
      { format: 'qr_code', text: `scadbuddy:spool:${spoolId(1)}` },
      { format: 'qr_code', text: 'https://scadbuddy.example/x/S-1' },
    ])
    const { user } = open()
    await user.click(screen.getByRole('button', { name: 'Start camera' }))
    await user.upload(screen.getByLabelText('Photo of a code'), new File(['jpeg'], 'a.jpg', { type: 'image/jpeg' }))
    const row = within(await screen.findByRole('list', { name: 'Codes scanned' })).getByRole('listitem')
    expect(await within(row).findByRole('link', { name: /^In / })).toHaveAttribute('href', filamentLinks.location(L.SHELF_A))
    expect(within(row).getByRole('link', { name: 'Spool S-1' })).toHaveAttribute('href', filamentLinks.spool(spoolId(1)))
    expect(within(row).getByRole('link', { name: /^Type / })).toHaveAttribute('href', filamentLinks.type(T.JADE))
    expect(within(row).getAllByRole('link')).toHaveLength(3)
  })

  it('lists a lot that more than one spool has, and offers the picker when no spool is open (#8470)', async () => {
    seedEntityProperties(`spool:${spoolId(1)}`, { lot_number: 'LOT-77' })
    seedEntityProperties(`spool:${spoolId(2)}`, { lot_number: 'LOT-77' })
    queueScanCodes([{ format: 'code_128', text: 'LOT-77' }])
    const { user } = renderPage(
      <WithOpenSpool>
        <ScanCameraProvider>
          <ScanCode />
        </ScanCameraProvider>
      </WithOpenSpool>,
    )
    await user.click(screen.getByRole('button', { name: 'Start camera' }))
    await user.upload(screen.getByLabelText('Photo of a code'), new File(['jpeg'], 'a.jpg', { type: 'image/jpeg' }))
    const codes = await screen.findByRole('list', { name: 'Codes in this photo' })
    expect(within(codes).getByRole('link', { name: 'Search spools for LOT-77' })).toHaveAttribute('href', scanSearchPath('LOT-77'))
    expect(within(codes).getByRole('button', { name: 'Choose a spool' })).toBeInTheDocument()
  })

  it('gives an unknown ScadBuddy code, label URL or label text no search link (#8372)', async () => {
    const gone = 'scadbuddy:spool:0b6c1f2e-1d2a-4c3b-9e8f-7a6b5c4d3e2f'
    queueScanCodes([
      { format: 'qr_code', text: 'S-999' },
      { format: 'qr_code', text: 'https://scadbuddy.example/x/L-99' },
      { format: 'qr_code', text: gone },
    ])
    const { user } = open()
    await user.click(screen.getByRole('button', { name: 'Start camera' }))
    await user.upload(screen.getByLabelText('Photo of a code'), new File(['bytes'], 'a.jpg', { type: 'image/jpeg' }))
    const codes = await screen.findByRole('list', { name: 'Codes in this photo' })
    expect(within(codes).getByText('S-999')).toBeInTheDocument()
    expect(within(codes).getByText('https://scadbuddy.example/x/L-99')).toBeInTheDocument()
    expect(within(codes).getByText(gone)).toBeInTheDocument()
    expect(within(codes).queryByRole('link', { name: /^Search spools for/ })).toBeNull()
  })

  it('stops a camera that opens after Stop, or after the page is gone', async () => {
    let give: (value: MediaStream) => void = () => undefined
    giveCamera(() => new Promise<MediaStream>((resolve) => (give = resolve)))
    const { user, unmount } = open()
    await user.click(screen.getByRole('button', { name: 'Start camera' }))
    await user.click(screen.getByRole('button', { name: 'Stop camera' }))
    give(stream)
    await waitFor(() => expect(stopped).toBe(1))
    expect(screen.queryByLabelText('Camera preview')).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Start camera' }))
    unmount()
    give(stream)
    await waitFor(() => expect(stopped).toBe(2))
  })

  it('says why the camera is refused', async () => {
    giveCamera(async () => {
      throw new DOMException('denied', 'NotAllowedError')
    })
    const { user } = open()
    await user.click(screen.getByRole('button', { name: 'Start camera' }))
    expect(await screen.findByText(/The camera is not allowed for this page/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Choose a photo' })).toBeInTheDocument()
  })

  it('keeps a scan that read nothing, reads it again, and deletes it', async () => {
    const { user } = open()
    await user.upload(screen.getByLabelText('Photo of a code'), new File(['x'], 'shelf.jpg', { type: 'image/jpeg' }))
    expect(await screen.findByText(/No code found\. Hold the code flat/)).toBeInTheDocument()
    expect(screen.getByRole('img', { name: /The photo scanned at/ })).toHaveAttribute('src', expect.stringMatching(/^\/api\/v1\/scan\/scans\/.+\/image$/))

    queueScanCodes([{ format: 'code_128', text: 'LOT-2026-11' }])
    await user.click(screen.getByRole('button', { name: 'Read again' }))
    expect(await screen.findByText('LOT-2026-11')).toBeInTheDocument()
    expect(within(screen.getByRole('list', { name: 'Codes in this photo' })).getByText('Code 128')).toBeInTheDocument()
    expect(within(screen.getByRole('list', { name: 'Codes scanned' })).getByText('Code 128')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Delete scan' }))
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Codes scanned' })).toBeNull())
  })

  it('gives another read the photo of the preview (an NFC read keeps its own)', async () => {
    giveCamera(async () => stream)
    const take: { current: (() => Promise<unknown>) | null } = { current: null }
    function NfcRead() {
      const camera = useScanCamera()
      useEffect(() => {
        take.current = () => camera!.capture('nfc')
      }, [camera])
      return null
    }
    const { user } = renderPage(
      <ScanCameraProvider>
        <ScanCode />
        <NfcRead />
      </ScanCameraProvider>,
    )
    await user.click(screen.getByRole('button', { name: 'Start camera' }))
    await screen.findByLabelText('Camera preview')
    const taken = (await take.current!()) as { key: string; mediaType: string; scan: { source: string } }
    expect(taken.key).toMatch(/^scan_image-/)
    expect(taken.mediaType).toBe('image/jpeg')
    expect(taken.scan.source).toBe('nfc')
  })
})
