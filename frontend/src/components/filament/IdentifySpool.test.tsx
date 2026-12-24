import { act, screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { StrictMode, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bulkArchiveSpools } from '../../api/filament'
import { seedEntityProperties } from '../../mocks/features/entities'
import { spoolId, T } from '../../mocks/features/filament/seed'
import { SCAN_BUCKET, queueScanCodes } from '../../mocks/features/scan'
import { PHONE, setDevices, setStepMs } from '../../mocks/features/devices'
import { resetRealtime } from '../../lib/realtime'
import { mockSettings, resetMockState } from '../../mocks/handlers'
import { server } from '../../mocks/server'
import type { Settings } from '../../api/types'
import { installNdefStub, type NdefStub } from '../../test/ndefStub'
import { renderPage } from '../../test/utils'
import { HandWay, IdentifySpool } from './IdentifySpool'

/** #8758: the one Scan way: the phone, a typed code, the camera, a photo and Web NFC. */
const SCAN = 'Scan a label, barcode or tag'

const OPENSPOOL_PLA = new TextEncoder().encode('{"protocol":"openspool","version":"1.0","type":"PLA","color_hex":"FFAABB","brand":"Generic","min_temp":"220","max_temp":"240"}')

function show() {
  const onIdentified = vi.fn()
  const view = renderPage(<IdentifySpool onIdentified={onIdentified} />)
  return { ...view, onIdentified }
}

/** The spools named so far, without the clears (`null`) between them. */
const identified = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.map((call) => call[0] as { id: string } | null).filter((one) => one !== null)

/** The last thing the caller was told: a spool, or null for "none named now". */
const last = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.at(-1)?.[0] as { id: string } | null | undefined

/** jsdom draws nothing: a canvas that "draws" and makes a small JPEG, and a photo it can open. */
function stubCanvas() {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: () => undefined } as unknown as CanvasRenderingContext2D)
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (callback: BlobCallback) {
    callback(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' }))
  })
  vi.stubGlobal('createImageBitmap', async () => ({ width: 4000, height: 3000, close: () => undefined }))
}

/** The paths of every request, as they leave. */
function paths() {
  const sent: string[] = []
  const listen = ({ request }: { request: Request }) => void sent.push(`${request.method} ${new URL(request.url).pathname}`)
  server.events.on('request:start', listen)
  return { sent, off: () => server.events.removeListener('request:start', listen) }
}

/**
 * A stand-in for the Shape Detection API's BarcodeDetector, and a camera that gives a stream.
 * `supported` is what `getSupportedFormats` answers (no such method when it is missing), and
 * `formats` keeps the formats each detector was made with, and `breaks` makes the constructor throw.
 */
function installCamera(rawValue: string, { format = 'qr_code', supported, breaks = false }: { format?: string; supported?: string[]; breaks?: boolean } = {}) {
  const stop = vi.fn()
  const stream = { getTracks: () => [{ stop }] }
  const before = navigator.mediaDevices
  const formats: string[][] = []
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn(() => Promise.resolve(stream)) }, configurable: true })
  const Detector = class {
    constructor(options?: { formats: string[] }) {
      if (breaks) throw new Error('no detector')
      formats.push(options?.formats ?? [])
    }
    detect() {
      return Promise.resolve([{ rawValue, format }])
    }
  }
  if (supported) Object.assign(Detector, { getSupportedFormats: () => Promise.resolve(supported) })
  ;(window as unknown as { BarcodeDetector: unknown }).BarcodeDetector = Detector
  return {
    stop,
    formats,
    restore() {
      delete (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector
      Object.defineProperty(navigator, 'mediaDevices', { value: before, configurable: true })
    },
  }
}

describe('IdentifySpool (#7167)', () => {
  beforeEach(() => {
    resetMockState()
    stubCanvas()
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('offers the two ways with none chosen', () => {
    show()
    const ways = screen.getByRole('radiogroup', { name: 'How do you name the spool?' })
    for (const name of [SCAN, 'Pick by hand']) expect(within(ways).getByRole('radio', { name })).toHaveAttribute('aria-checked', 'false')
    expect(screen.queryByLabelText('Spool code')).toBeNull()
  })

  describe('with Web NFC', () => {
    let stub: NdefStub
    beforeEach(() => {
      stub = installNdefStub()
    })
    afterEach(() => stub.restore())

    it('identifies the spool a scanned tag is on', async () => {
      const { user, onIdentified } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      await screen.findByText("Or hold the spool's tag to this phone.")
      await waitFor(() => expect(stub.scanning).toBe(true))
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      await waitFor(() => expect(identified(onIdentified)).toHaveLength(1))
      expect(identified(onIdentified)[0]).toMatchObject({ id: spoolId(3), number: 3 })
    })

    it('makes a spool from a new tag, then identifies it', async () => {
      const log = paths()
      try {
        const { user, onIdentified } = show()
        await user.click(screen.getByRole('radio', { name: SCAN }))
        await waitFor(() => expect(stub.scanning).toBe(true))
        stub.tap({ serialNumber: '04:77:66:55:44:33:22', records: [{ recordType: 'mime', mediaType: 'application/json', data: OPENSPOOL_PLA }] })
        expect(await screen.findByText('This tag is not on a spool yet.')).toBeInTheDocument()
        expect(identified(onIdentified)).toHaveLength(0)
        await user.click(screen.getByRole('button', { name: 'Pick it by hand' }))
        expect(await screen.findByRole('searchbox', { name: 'Find a spool' })).toBeInTheDocument()
        await user.click(screen.getByRole('radio', { name: SCAN }))
        stub.tap({ serialNumber: '04:77:66:55:44:33:22', records: [{ recordType: 'mime', mediaType: 'application/json', data: OPENSPOOL_PLA }] })
        await user.click(await screen.findByRole('button', { name: 'Make a spool from this tag' }))
        await waitFor(() => expect(identified(onIdentified)).toHaveLength(1))
        const made = identified(onIdentified)[0] as { id: string }
        expect(log.sent).toContain('POST /api/v1/filament/spools')
        expect(log.sent.lastIndexOf('POST /api/v1/filament/tags/reads')).toBeGreaterThan(log.sent.indexOf('POST /api/v1/filament/spools'))
        expect(made.id).not.toBe(spoolId(3))
      } finally {
        log.off()
      }
    })
  })

  it('resolves a typed code, and says when it is not a spool', async () => {
    const { user, onIdentified } = show()
    await user.click(screen.getByRole('radio', { name: SCAN }))
    expect(screen.queryByRole('button', { name: 'Use camera' })).toBeNull()
    const field = screen.getByLabelText('Spool code')
    await user.type(field, 'L-1{Enter}')
    expect(await screen.findByText('L-1 is a place, not a spool.')).toBeInTheDocument()
    await user.clear(field)
    await user.type(field, 'S-999{Enter}')
    expect(await screen.findByText('No spool has the code S-999.')).toBeInTheDocument()
    await user.clear(field)
    await user.type(field, 's7')
    await user.click(screen.getByRole('button', { name: 'Find' }))
    await waitFor(() => expect(identified(onIdentified)).toHaveLength(1))
    expect(identified(onIdentified)[0]).toMatchObject({ id: spoolId(7) })
  })

  it('names an item that a property value resolves to, not a place (#9517)', async () => {
    server.use(http.get('/api/v1/codes/:code', () => HttpResponse.json({ kind: 'item', id: 'item-1', code: 'I-4', name: 'Hex key', archived: false })))
    const { user, onIdentified } = show()
    await user.click(screen.getByRole('radio', { name: SCAN }))
    await user.type(screen.getByLabelText('Spool code'), 'BOX-4242{Enter}')
    expect(await screen.findByText('I-4 is an item, not a spool.')).toBeInTheDocument()
    expect(identified(onIdentified)).toHaveLength(0)
  })

  it('opens the camera at once where BarcodeDetector exists, beside Attach a photo (#8758)', async () => {
    const camera = installCamera(`scadbuddy:spool:${spoolId(9)}`)
    try {
      const { user, onIdentified } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      expect(screen.getByRole('button', { name: 'Attach a photo' })).toBeInTheDocument()
      await waitFor(() => expect(identified(onIdentified)).toHaveLength(1))
      expect(identified(onIdentified)[0]).toMatchObject({ id: spoolId(9) })
      expect(camera.formats).toEqual([['qr_code', 'ean_13', 'ean_8', 'upc_a', 'upc_e']])
      await waitFor(() => expect(camera.stop).toHaveBeenCalled())
    } finally {
      camera.restore()
    }
  })

  it("reads a maker's EAN with the camera, in the formats the detector says it reads (#8372)", async () => {
    seedEntityProperties(`spool_type:${T.ORANGE}`, { gtin: ['6975373321234'] })
    const camera = installCamera('6975373321234', { format: 'ean_13', supported: ['qr_code', 'ean_13', 'code_128'] })
    try {
      const { user, onIdentified } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      expect(await screen.findByRole('searchbox', { name: 'Find a spool' })).toHaveValue('gtin:6975373321234')
      await waitFor(() => expect(identified(onIdentified)).toHaveLength(1))
      expect(identified(onIdentified)[0]).toMatchObject({ id: spoolId(2) })
      expect(camera.formats).toEqual([['qr_code', 'ean_13']])
      expect(camera.stop).toHaveBeenCalled()
    } finally {
      camera.restore()
    }
  })

  it('says so, once, when the camera detector cannot be made (#8372)', async () => {
    const camera = installCamera('x', { breaks: true })
    try {
      const { user } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      expect(await screen.findByText(/This browser cannot read codes from the camera/)).toBeInTheDocument()
      expect(screen.queryByLabelText('Camera preview')).toBeNull()
      expect(camera.stop).toHaveBeenCalled()
    } finally {
      camera.restore()
    }
  })

  it('reads a label from a photo where BarcodeDetector is missing', async () => {
    const log = paths()
    try {
      queueScanCodes([{ format: 'ean_13', text: '4006381333931' }, { format: 'qr_code', text: `scadbuddy:spool:${spoolId(5)}` }])
      const { user, onIdentified } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      expect(screen.queryByRole('button', { name: 'Use camera' })).toBeNull()
      expect(screen.getByRole('button', { name: 'Attach a photo' })).toBeInTheDocument()
      await user.upload(screen.getByLabelText('Photo of the label'), new File([new Uint8Array([0xff, 0xd8])], 'label.jpg', { type: 'image/jpeg' }))
      await waitFor(() => expect(identified(onIdentified)).toHaveLength(1))
      expect(identified(onIdentified)[0]).toMatchObject({ id: spoolId(5) })
      expect(log.sent.indexOf('POST /api/v1/scan/uploads')).toBeLessThan(log.sent.indexOf('POST /api/v1/scan/codes'))
    } finally {
      log.off()
    }
  })

  it('hides the photo button when the scan routes answer 404', async () => {
    server.use(http.post('/api/v1/scan/uploads', () => HttpResponse.json({ title: 'Not Found', status: 404, detail: 'not found' }, { status: 404 })))
    const { user, onIdentified } = show()
    await user.click(screen.getByRole('radio', { name: SCAN }))
    await user.upload(screen.getByLabelText('Photo of the label'), new File([new Uint8Array([0xff])], 'label.jpg', { type: 'image/jpeg' }))
    expect(await screen.findByText('This server reads no photos. Type the code from the label.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Attach a photo' })).toBeNull()
    expect(screen.getByLabelText('Spool code')).toBeInTheDocument()
    expect(identified(onIdentified)).toHaveLength(0)
  })

  it('keeps the photo button when an upload goes missing, and says so (#8162)', async () => {
    server.use(
      http.post('/api/v1/scan/uploads/:id/commit', () =>
        HttpResponse.json({ title: 'Not Found', status: 404, detail: 'no such upload', reason: 'upload_not_found' }, { status: 404 }),
      ),
    )
    const { user, onIdentified } = show()
    await user.click(screen.getByRole('radio', { name: SCAN }))
    await user.upload(screen.getByLabelText('Photo of the label'), new File([new Uint8Array([0xff])], 'label.jpg', { type: 'image/jpeg' }))
    expect(await screen.findByText('The photo did not go through: no such upload.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Attach a photo' })).toBeInTheDocument()
    expect(identified(onIdentified)).toHaveLength(0)
  })

  it('says the store refused the photo when its PUT fails (#8162)', async () => {
    server.use(http.put(`${SCAN_BUCKET}/:id`, () => new HttpResponse(null, { status: 403 })))
    const { user } = show()
    await user.click(screen.getByRole('radio', { name: SCAN }))
    await user.upload(screen.getByLabelText('Photo of the label'), new File([new Uint8Array([0xff])], 'label.jpg', { type: 'image/jpeg' }))
    expect(await screen.findByText('The photo did not go through: The store refused the photo (HTTP 403). Try again.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Attach a photo' })).toBeInTheDocument()
  })

  it('keeps the photo button when the decode answers 404 image_not_found: the photo route is there', async () => {
    server.use(
      http.post('/api/v1/scan/codes', () =>
        HttpResponse.json({ title: 'Not Found', status: 404, detail: 'no such scan photo', reason: 'image_not_found' }, { status: 404 }),
      ),
    )
    const { user, onIdentified } = show()
    await user.click(screen.getByRole('radio', { name: SCAN }))
    await user.upload(screen.getByLabelText('Photo of the label'), new File([new Uint8Array([0xff])], 'label.jpg', { type: 'image/jpeg' }))
    expect(await screen.findByText('The photo did not go through: no such scan photo.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Attach a photo' })).toBeInTheDocument()
    expect(screen.queryByText('This server reads no photos. Type the code from the label.')).toBeNull()
    expect(identified(onIdentified)).toHaveLength(0)
  })

  it('picks by hand from the unarchived spools, none selected until a click', async () => {
    const { user, onIdentified } = show()
    await user.click(screen.getByRole('radio', { name: 'Pick by hand' }))
    const list = await screen.findByRole('radiogroup', { name: 'Spools' })
    await waitFor(() => expect(within(list).getAllByRole('radio').length).toBeGreaterThan(0))
    for (const row of within(list).getAllByRole('radio')) expect(row).toHaveAttribute('aria-checked', 'false')
    expect(within(list).queryByRole('radio', { name: /S-19\b/ })).toBeNull()
    // #8699: archived spools are offered only to a caller that sets `allowArchived`.
    expect(screen.queryByRole('switch', { name: 'Show archived' })).toBeNull()
    await user.type(screen.getByRole('searchbox', { name: 'Find a spool' }), 'teal')
    await waitFor(() => expect(within(list).getAllByRole('radio')).toHaveLength(1))
    expect(identified(onIdentified)).toHaveLength(0)
    await user.click(within(list).getByRole('radio', { name: /S-6\b/ }))
    expect(identified(onIdentified)).toHaveLength(1)
    expect(identified(onIdentified)[0]).toMatchObject({ id: spoolId(6) })
  })

  it('splits the Where filter into a printer tray, a shelf and no place (#8699)', async () => {
    const { user } = show()
    await user.click(screen.getByRole('radio', { name: 'Pick by hand' }))
    const list = await screen.findByRole('radiogroup', { name: 'Spools' })
    const where = await screen.findByRole('group', { name: 'Where' })
    const codes = () => Array.from({ length: 11 }, (_, i) => `S-${i + 1}`).filter((code) => within(list).queryByRole('radio', { name: new RegExp(`^${code}\\b`) }))
    await user.click(within(where).getByRole('button', { name: 'In a tray' }))
    // S-4 is in AMS-A slot 1 and S-8 in slot 4.
    await waitFor(() => expect(codes()).toEqual(['S-4', 'S-8']))
    await user.click(within(where).getByRole('button', { name: 'On a shelf' }))
    await waitFor(() => expect(codes()).toEqual(expect.arrayContaining(['S-1', 'S-2', 'S-3', 'S-5'])))
    expect(codes()).not.toContain('S-4')
    expect(codes()).not.toContain('S-6')
    await user.click(within(where).getByRole('button', { name: 'No place' }))
    await waitFor(() => expect(codes()).toContain('S-6'))
    expect(codes()).not.toContain('S-1')
  })

  it('clears an archived pick when Show archived goes off, and keeps one restored since (#8699)', async () => {
    const onIdentified = vi.fn()
    const { user } = renderPage(<IdentifySpool onIdentified={onIdentified} allowArchived />)
    await user.click(screen.getByRole('radio', { name: 'Pick by hand' }))
    const toggle = await screen.findByRole('switch', { name: 'Show archived' })
    const list = await screen.findByRole('radiogroup', { name: 'Spools' })
    await user.click(toggle)
    await user.click(await within(list).findByRole('radio', { name: /S-19\b/ }))
    expect(last(onIdentified)).toMatchObject({ id: spoolId(19) })
    // Still archived: off takes it out of the list and clears the pick.
    await user.click(toggle)
    await waitFor(() => expect(last(onIdentified)).toBeNull())
    await user.click(toggle)
    await user.click(await within(list).findByRole('radio', { name: /S-19\b/ }))
    // Restored elsewhere (the dialog's Link spool) while the row still says archived.
    await bulkArchiveSpools([spoolId(19)], false)
    const calls = onIdentified.mock.calls.length
    await user.click(toggle)
    await waitFor(() => expect(within(list).getByRole('radio', { name: /S-19\b/ })).not.toHaveAccessibleName(/Archived/))
    expect(within(list).getByRole('radio', { name: /S-19\b/ })).toHaveAttribute('aria-checked', 'true')
    expect(onIdentified.mock.calls.length).toBe(calls)
  })

  it('lists only the spools that narrow keeps (#8699)', async () => {
    const onIdentified = vi.fn()
    const { user } = renderPage(<IdentifySpool onIdentified={onIdentified} narrow={(spool) => spool.number < 4} />)
    await user.click(screen.getByRole('radio', { name: 'Pick by hand' }))
    const list = await screen.findByRole('radiogroup', { name: 'Spools' })
    await waitFor(() => expect(within(list).getAllByRole('radio')).toHaveLength(3))
    expect(within(list).getByRole('radio', { name: /^S-3\b/ })).toBeInTheDocument()
  })

  it('clears the named spool when the code changes, a lookup fails or the way changes (review I1)', async () => {
    const { user, onIdentified } = show()
    await user.click(screen.getByRole('radio', { name: SCAN }))
    const field = screen.getByLabelText('Spool code')
    await user.type(field, 'S-7{Enter}')
    await waitFor(() => expect(last(onIdentified)).toMatchObject({ id: spoolId(7) }))
    // Editing the code: the earlier spool is no longer named.
    await user.type(field, '7')
    expect(last(onIdentified)).toBeNull()
    await user.type(field, '{Enter}')
    expect(await screen.findByText('No spool has the code S-77.')).toBeInTheDocument()
    expect(last(onIdentified)).toBeNull()
    await user.clear(field)
    await user.type(field, 'S-7{Enter}')
    await waitFor(() => expect(last(onIdentified)).toMatchObject({ id: spoolId(7) }))
    await user.click(screen.getByRole('radio', { name: 'Pick by hand' }))
    expect(last(onIdentified)).toBeNull()
  })

  it('names nothing for a typed lookup that is still out, and says no photo is read (review M2)', async () => {
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    server.use(
      http.get('/api/v1/codes/:code', async () => {
        await held
        return HttpResponse.json({ title: 'Not Found', status: 404, detail: 'no', code: 'code_unknown' }, { status: 404 })
      }),
    )
    const { user } = show()
    await user.click(screen.getByRole('radio', { name: SCAN }))
    await user.type(screen.getByLabelText('Spool code'), 'S-5{Enter}')
    expect(screen.queryByText('Reading the photo…')).toBeNull()
    expect(screen.getByRole('button', { name: 'Attach a photo' })).toBeInTheDocument()
    release()
    expect(await screen.findByText('No spool has the code S-5.')).toBeInTheDocument()
  })

  it('sends a photo drawn again as a JPEG, whatever its type (review M1)', async () => {
    const types: (string | null)[] = []
    const listen = ({ request }: { request: Request }) => {
      // The store's PUT carries the type core signed: the JPEG drawn again.
      if (new URL(request.url).pathname.startsWith(SCAN_BUCKET)) types.push(request.headers.get('Content-Type'))
    }
    server.events.on('request:start', listen)
    try {
      queueScanCodes([{ format: 'qr_code', text: `scadbuddy:spool:${spoolId(5)}` }])
      const { user, onIdentified } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      await user.upload(screen.getByLabelText('Photo of the label'), new File([new Uint8Array([0, 0, 0, 24])], 'IMG_0001.HEIC', { type: 'image/heic' }))
      await waitFor(() => expect(identified(onIdentified)).toHaveLength(1))
      expect(types).toEqual(['image/jpeg'])
    } finally {
      server.events.removeListener('request:start', listen)
    }
  })

  describe('with Web NFC, the guards (review I2, M3)', () => {
    let stub: NdefStub
    beforeEach(() => {
      stub = installNdefStub()
    })
    afterEach(() => stub.restore())

    it('refuses a tag on an archived spool', async () => {
      server.use(http.post('/api/v1/filament/tags/reads', () => HttpResponse.json({ next: 'open_spool', spool: { id: spoolId(19), number: 19, archived_at: '2026-11-01T00:00:00Z' }, tag: null, decoded: null, draft: null })))
      const { user, onIdentified } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      await waitFor(() => expect(stub.scanning).toBe(true))
      stub.tap({ serialNumber: '04:19:19:19:19:19:19', records: [] })
      expect(await screen.findByText('S-19 is archived.')).toBeInTheDocument()
      expect(identified(onIdentified)).toHaveLength(0)
    })

    it('names the spool of the newest tap when an older read answers last (review 6)', async () => {
      let release!: () => void
      const held = new Promise<void>((resolve) => (release = resolve))
      server.use(
        http.post('/api/v1/filament/tags/reads', async ({ request }) => {
          const body = (await request.clone().json()) as { uid: string }
          const number = body.uid === '04:05:05:05:05:05:05' ? 5 : 3
          if (number === 3) await held
          return HttpResponse.json({ next: 'open_spool', spool: { id: spoolId(number), number, archived_at: null }, tag: null, decoded: null, draft: null })
        }),
      )
      const { user, onIdentified } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      await waitFor(() => expect(stub.scanning).toBe(true))
      stub.tap({ serialNumber: '04:03:03:03:03:03:03', records: [] })
      stub.tap({ serialNumber: '04:05:05:05:05:05:05', records: [] })
      await waitFor(() => expect(identified(onIdentified)).toHaveLength(1))
      release()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(identified(onIdentified)).toEqual([expect.objectContaining({ id: spoolId(5) })])
      expect(last(onIdentified)).toMatchObject({ id: spoolId(5) })
    })

    it('keeps the spool a failed bind made, and binds it on the retry without a second one', async () => {
      const log = paths()
      let binds = 0
      server.use(
        http.post('/api/v1/filament/tags/reads', async ({ request }) => {
          const body = (await request.clone().json()) as { bind_spool_id?: string }
          if (body.bind_spool_id && (binds += 1) === 1) return HttpResponse.json({ title: 'Error', status: 500, detail: 'the bind failed here' }, { status: 500 })
          return undefined
        }),
      )
      try {
        const { user, onIdentified } = show()
        await user.click(screen.getByRole('radio', { name: SCAN }))
        await waitFor(() => expect(stub.scanning).toBe(true))
        stub.tap({ serialNumber: '04:77:66:55:44:33:23', records: [{ recordType: 'mime', mediaType: 'application/json', data: OPENSPOOL_PLA }] })
        await user.click(await screen.findByRole('button', { name: 'Make a spool from this tag' }))
        const retry = await screen.findByRole('button', { name: /^Bind to spool #\d+$/ })
        expect(identified(onIdentified)).toHaveLength(0)
        await user.click(retry)
        await waitFor(() => expect(identified(onIdentified)).toHaveLength(1))
        expect(log.sent.filter((line) => line === 'POST /api/v1/filament/spools')).toHaveLength(1)
        expect(binds).toBe(2)
      } finally {
        log.off()
      }
    })
  })

  describe('with Web NFC, a Bambu tag (#7168)', () => {
    let stub: NdefStub
    let bodies: Record<string, unknown>[]
    const listen = async ({ request }: { request: Request }) => {
      if (new URL(request.url).pathname === '/api/v1/filament/tags/reads') bodies.push((await request.clone().json()) as Record<string, unknown>)
    }
    beforeEach(() => {
      stub = installNdefStub()
      bodies = []
      server.events.on('request:start', listen)
    })
    afterEach(() => {
      server.events.removeListener('request:start', listen)
      delete window.ScadBuddyNfc
      stub.restore()
    })

    it("posts the app's MIFARE blocks for the tapped tag", async () => {
      window.ScadBuddyNfc = { native: true, lastMifare: { uid: '1A2B3C4D', blocks: [{ index: 1, dataHex: '4131372d503100004746413137000000' }] } }
      const { user } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      await waitFor(() => expect(stub.scanning).toBe(true))
      stub.tap({ serialNumber: '1a:2b:3c:4d', records: [] })
      await waitFor(() => expect(bodies).toHaveLength(1))
      expect(bodies[0]).toEqual({ uid: '1A2B3C4D', tag_type: 'mifare_classic', mifare_blocks: [{ index: 1, data_hex: '4131372d503100004746413137000000' }], records: [] })
    })

    it('posts no blocks without the app, and offers the pick by hand for an unknown side', async () => {
      const { user, onIdentified } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      await waitFor(() => expect(stub.scanning).toBe(true))
      stub.tap({ serialNumber: '1a:2b:3c:4d', records: [] })
      expect(await screen.findByText("This side of the Bambu tag is on no spool yet. Tap the other side, scan the label, or pick the spool by hand.")).toBeInTheDocument()
      expect(bodies).toHaveLength(1)
      expect(bodies[0]).not.toHaveProperty('mifare_blocks')
      expect(screen.queryByText('This tag is not on a spool yet.')).toBeNull()
      expect(identified(onIdentified)).toHaveLength(0)
      await user.click(screen.getByRole('button', { name: 'Pick it by hand' }))
      expect(await screen.findByRole('searchbox', { name: 'Find a spool' })).toBeInTheDocument()
      expect(screen.getByRole('radio', { name: 'Pick by hand' })).toHaveAttribute('aria-checked', 'true')
    })

    it('posts the read again without blocks when the server cannot decode them', async () => {
      window.ScadBuddyNfc = { native: true, lastMifare: { uid: '04A1B2C3D4E5F6', blocks: [{ index: 1, dataHex: '4131372d503100004746413137000000' }] } }
      server.use(
        http.post('/api/v1/filament/tags/reads', async ({ request }) => {
          const body = (await request.clone().json()) as { mifare_blocks?: unknown }
          if (body.mifare_blocks) return HttpResponse.json({ title: 'Service Unavailable', status: 503, detail: 'core is off', code: 'mifare_needs_core' }, { status: 503 })
          return undefined
        }),
      )
      const { user, onIdentified } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      await waitFor(() => expect(stub.scanning).toBe(true))
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      await waitFor(() => expect(identified(onIdentified)).toHaveLength(1))
      expect(identified(onIdentified)[0]).toMatchObject({ id: spoolId(3) })
      expect(bodies).toHaveLength(2)
      expect(bodies[1]).not.toHaveProperty('mifare_blocks')
    })
  })

  describe('with Web NFC, a photo read that answers after the way changed (#8372)', () => {
    let stub: NdefStub
    let release!: () => void
    let reached!: Promise<void>
    let answered!: Promise<void>
    const off: (() => void)[] = []
    beforeEach(() => {
      stub = installNdefStub()
      const held = new Promise<void>((resolve) => (release = resolve))
      let reach!: () => void
      reached = new Promise<void>((resolve) => (reach = resolve))
      server.use(
        http.post('/api/v1/scan/codes', async () => {
          reach()
          await held
          return undefined
        }),
      )
      let answer!: () => void
      answered = new Promise<void>((resolve) => (answer = resolve))
      const listen = ({ request }: { request: Request }) => {
        if (new URL(request.url).pathname === '/api/v1/scan/codes') answer()
      }
      server.events.on('response:mocked', listen)
      off.push(() => server.events.removeListener('response:mocked', listen))
    })
    afterEach(() => {
      off.splice(0).forEach((stop) => stop())
      stub.restore()
    })

    /** Uploads a photo in the QR code way, and waits until its read is held at the server. */
    async function holdPhoto(user: ReturnType<typeof show>['user']) {
      await user.click(screen.getByRole('radio', { name: SCAN }))
      await user.upload(screen.getByLabelText('Photo of the label'), new File([new Uint8Array([0xff, 0xd8])], 'label.jpg', { type: 'image/jpeg' }))
      await reached
    }

    it('starts no search and moves no way for a late barcode', async () => {
      queueScanCodes([{ format: 'ean_13', text: '6975373321234' }])
      const { user, onIdentified } = show()
      await holdPhoto(user)
      // The way closes while the photo is out.
      await user.click(screen.getByRole('radio', { name: SCAN }))
      const calls = onIdentified.mock.calls.length
      release()
      await answered
      await act(async () => {})
      expect(screen.getByRole('radio', { name: SCAN })).toHaveAttribute('aria-checked', 'false')
      expect(screen.queryByRole('searchbox', { name: 'Find a spool' })).toBeNull()
      expect(onIdentified.mock.calls.length).toBe(calls)
    })

    it("keeps the spool a tag named when the photo's lookup answers late", async () => {
      queueScanCodes([{ format: 'qr_code', text: `scadbuddy:spool:${spoolId(5)}` }])
      let fetched!: () => void
      const spoolRead = new Promise<void>((resolve) => (fetched = resolve))
      const listen = ({ request }: { request: Request }) => {
        if (new URL(request.url).pathname === `/api/v1/filament/spools/${spoolId(5)}`) fetched()
      }
      server.events.on('response:mocked', listen)
      off.push(() => server.events.removeListener('response:mocked', listen))
      const { user, onIdentified } = show()
      await holdPhoto(user)
      await waitFor(() => expect(stub.scanning).toBe(true))
      stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
      await waitFor(() => expect(last(onIdentified)).toMatchObject({ id: spoolId(3) }))
      const calls = onIdentified.mock.calls.length
      release()
      await answered
      await spoolRead
      await act(async () => {})
      expect(onIdentified.mock.calls.length).toBe(calls)
      expect(last(onIdentified)).toMatchObject({ id: spoolId(3) })
    })
  })

  it('offers no live camera in a frame, but the code, a photo and the phone (#8758)', async () => {
    const camera = installCamera(`scadbuddy:spool:${spoolId(9)}`)
    try {
      const onIdentified = vi.fn()
      const { user } = renderPage(<IdentifySpool onIdentified={onIdentified} nfc="embedded" />)
      await user.click(screen.getByRole('radio', { name: SCAN }))
      expect(screen.getByLabelText('Spool code')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Use camera' })).toBeNull()
      expect(screen.getByRole('button', { name: 'Attach a photo' })).toBeInTheDocument()
    } finally {
      camera.restore()
    }
  })

  describe('a code that names no ScadBuddy thing searches the spools (#8372)', () => {
    const GTIN = '6975373321234'

    /** Types the code in the QR code way, and waits for the switch to "Pick by hand" with the search in the box. */
    async function scan(user: ReturnType<typeof show>['user']) {
      await user.click(screen.getByRole('radio', { name: SCAN }))
      await user.type(screen.getByLabelText('Spool code'), `${GTIN}{Enter}`)
      expect(await screen.findByRole('searchbox', { name: 'Find a spool' })).toHaveValue(`gtin:${GTIN}`)
      expect(screen.getByRole('radio', { name: 'Pick by hand' })).toHaveAttribute('aria-checked', 'true')
      return screen.findByRole('radiogroup', { name: 'Spools' })
    }

    it('names the one spool whose type has the code at once', async () => {
      seedEntityProperties(`spool_type:${T.ORANGE}`, { gtin: [GTIN] })
      const { user, onIdentified } = show()
      const list = await scan(user)
      await waitFor(() => expect(identified(onIdentified)).toHaveLength(1))
      expect(identified(onIdentified)[0]).toMatchObject({ id: spoolId(2) })
      expect(within(list).getByRole('radio', { name: /S-2\b/ })).toHaveAttribute('aria-checked', 'true')
    })

    it('names the one spool once under StrictMode, which runs the effects twice', async () => {
      seedEntityProperties(`spool_type:${T.ORANGE}`, { gtin: [GTIN] })
      const onIdentified = vi.fn()
      const { user } = renderPage(
        <StrictMode>
          <IdentifySpool onIdentified={onIdentified} />
        </StrictMode>,
      )
      const list = await scan(user)
      await waitFor(() => expect(within(list).getByRole('radio', { name: /S-2\b/ })).toHaveAttribute('aria-checked', 'true'))
      expect(identified(onIdentified)).toEqual([expect.objectContaining({ id: spoolId(2) })])
    })

    it('shows several matches and names none, and an edit of the box later names none', async () => {
      seedEntityProperties(`spool_type:${T.ORANGE}`, { gtin: [GTIN] })
      seedEntityProperties(`spool_type:${T.PINK}`, { gtin: [GTIN] })
      const { user, onIdentified } = show()
      const list = await scan(user)
      await waitFor(() => expect(within(list).getAllByRole('radio')).toHaveLength(2))
      expect(within(list).getByRole('radio', { name: /S-2\b/ })).toBeInTheDocument()
      expect(within(list).getByRole('radio', { name: /S-3\b/ })).toBeInTheDocument()
      expect(identified(onIdentified)).toHaveLength(0)
      await user.type(screen.getByRole('searchbox', { name: 'Find a spool' }), ' pink')
      await waitFor(() => expect(within(list).getAllByRole('radio')).toHaveLength(1))
      expect(within(list).getByRole('radio', { name: /S-3\b/ })).toHaveAttribute('aria-checked', 'false')
      expect(identified(onIdentified)).toHaveLength(0)
    })

    it('shows an empty list with the code in the box when no spool has it', async () => {
      const { user, onIdentified } = show()
      const list = await scan(user)
      expect(await screen.findByText('No spool matches. Check the code on its label.')).toBeInTheDocument()
      expect(within(list).queryAllByRole('radio')).toHaveLength(0)
      expect(screen.getByRole('searchbox', { name: 'Find a spool' })).toHaveValue(`gtin:${GTIN}`)
      expect(identified(onIdentified)).toHaveLength(0)
    })

    it('searches the code a photo reads when it names no ScadBuddy thing', async () => {
      queueScanCodes([{ format: 'ean_13', text: GTIN }])
      const { user, onIdentified } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      await user.upload(screen.getByLabelText('Photo of the label'), new File([new Uint8Array([0xff, 0xd8])], 'label.jpg', { type: 'image/jpeg' }))
      expect(await screen.findByRole('searchbox', { name: 'Find a spool' })).toHaveValue(`gtin:${GTIN}`)
      expect(screen.getByRole('radio', { name: 'Pick by hand' })).toHaveAttribute('aria-checked', 'true')
      expect(identified(onIdentified)).toHaveLength(0)
    })

    it('keeps the sentence for a photo of an unknown ScadBuddy code (D11)', async () => {
      queueScanCodes([{ format: 'qr_code', text: 'S-999' }])
      const { user, onIdentified } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      await user.upload(screen.getByLabelText('Photo of the label'), new File([new Uint8Array([0xff, 0xd8])], 'label.jpg', { type: 'image/jpeg' }))
      expect(await screen.findByText('No spool label or barcode was found in the photo. Take it again, or type the code.')).toBeInTheDocument()
      expect(screen.queryByRole('searchbox', { name: 'Find a spool' })).toBeNull()
      expect(screen.getByRole('radio', { name: SCAN })).toHaveAttribute('aria-checked', 'true')
      expect(identified(onIdentified)).toHaveLength(0)
    })

    it('names no spool when the box is edited before the property reads settle', async () => {
      seedEntityProperties(`spool_type:${T.ORANGE}`, { gtin: [GTIN] })
      let release!: () => void
      const held = new Promise<void>((resolve) => (release = resolve))
      server.use(
        http.get('/api/v1/entity-kinds/spool_type/properties', async () => {
          await held
          return undefined
        }),
      )
      let handled!: () => void
      const answered = new Promise<void>((resolve) => (handled = resolve))
      const listen = ({ request }: { request: Request }) => {
        if (new URL(request.url).pathname === '/api/v1/entity-kinds/spool_type/properties') handled()
      }
      server.events.on('response:mocked', listen)
      try {
        const { user, onIdentified } = show()
        await scan(user)
        expect(screen.getByText(`Looking for “gtin:${GTIN}”…`)).toBeInTheDocument()
        // A space keeps the one match, so only the edit can stop the pick.
        await user.type(screen.getByRole('searchbox', { name: 'Find a spool' }), ' ')
        release()
        await answered
        await act(async () => {})
        const list = screen.getByRole('radiogroup', { name: 'Spools' })
        expect(await within(list).findByRole('radio', { name: /S-2\b/ })).toHaveAttribute('aria-checked', 'false')
        expect(within(list).getAllByRole('radio')).toHaveLength(1)
        expect(identified(onIdentified)).toHaveLength(0)
      } finally {
        server.events.removeListener('response:mocked', listen)
      }
    })

    /** The kind routes whose property texts `HandWay` reads: `holdPropertyTexts` holds them, and the failing-read test fails them. */
    const HELD_TEXTS = ['/api/v1/entity-kinds/spool/properties', '/api/v1/entity-kinds/spool_type/properties']

    /** Holds the `HELD_TEXTS` routes until `release`; a held read then falls through to the mock's answer. */
    function holdPropertyTexts() {
      let release!: () => void
      const held = new Promise<void>((resolve) => (release = resolve))
      const wait = async () => {
        await held
        return undefined
      }
      server.use(...HELD_TEXTS.map((path) => http.get(path, wait)))
      return release
    }

    it('shows the rows before the property texts arrive (#8977)', async () => {
      const release = holdPropertyTexts()
      try {
        const { user } = show()
        await user.click(screen.getByRole('radio', { name: 'Pick by hand' }))
        const list = await screen.findByRole('radiogroup', { name: 'Spools' })
        expect(await within(list).findByRole('radio', { name: /S-2\b/ })).toBeInTheDocument()
        expect(within(list).getAllByRole('radio').length).toBeGreaterThan(1)
        expect(screen.queryByText('Loading the spools…')).toBeNull()
      } finally {
        release()
      }
    })

    it('finds a spool by a property value only once the texts arrive (#8977)', async () => {
      seedEntityProperties(`spool_type:${T.ORANGE}`, { gtin: [GTIN] })
      const release = holdPropertyTexts()
      try {
        const { user } = show()
        await user.click(screen.getByRole('radio', { name: 'Pick by hand' }))
        const list = await screen.findByRole('radiogroup', { name: 'Spools' })
        await within(list).findByRole('radio', { name: /S-2\b/ })
        await user.type(screen.getByRole('searchbox', { name: 'Find a spool' }), `gtin:${GTIN}`)
        // The row text holds no GTIN, so the search finds no spool yet.
        expect(await screen.findByText('No spool matches. Check the code on its label.')).toBeInTheDocument()
        expect(within(list).queryAllByRole('radio')).toHaveLength(0)
        release()
        expect(await within(list).findByRole('radio', { name: /S-2\b/ })).toBeInTheDocument()
        expect(within(list).getAllByRole('radio')).toHaveLength(1)
      } finally {
        release()
      }
    })

    it('shows the rows when a property-text read fails (#8977)', async () => {
      const fail = () => HttpResponse.json({ title: 'Internal Server Error', status: 500, detail: 'boom' }, { status: 500 })
      server.use(...HELD_TEXTS.map((path) => http.get(path, fail)))
      const { user } = show()
      await user.click(screen.getByRole('radio', { name: 'Pick by hand' }))
      const list = await screen.findByRole('radiogroup', { name: 'Spools' })
      expect(await within(list).findByRole('radio', { name: /S-2\b/ })).toBeInTheDocument()
      expect(screen.queryByText('Loading the spools…')).toBeNull()
    })

    it('names the one spool a scan finds by a property value only once the texts arrive (#8977)', async () => {
      seedEntityProperties(`spool_type:${T.ORANGE}`, { gtin: [GTIN] })
      const release = holdPropertyTexts()
      let answered = 0
      const listen = ({ request }: { request: Request }) => {
        // Only the reads `holdPropertyTexts` holds, not an entity's own properties route.
        if (HELD_TEXTS.includes(new URL(request.url).pathname)) answered += 1
      }
      server.events.on('response:mocked', listen)
      try {
        const { user, onIdentified } = show()
        await scan(user)
        expect(screen.getByText(`Looking for “gtin:${GTIN}”…`)).toBeInTheDocument()
        expect(answered).toBe(0)
        expect(identified(onIdentified)).toHaveLength(0)
        release()
        await waitFor(() => expect(identified(onIdentified)).toHaveLength(1))
        expect(identified(onIdentified)[0]).toMatchObject({ id: spoolId(2) })
        const list = screen.getByRole('radiogroup', { name: 'Spools' })
        expect(within(list).getByRole('radio', { name: /S-2\b/ })).toHaveAttribute('aria-checked', 'true')
        expect(screen.queryByText(`Looking for “gtin:${GTIN}”…`)).toBeNull()
      } finally {
        server.events.removeListener('response:mocked', listen)
        release()
      }
    })

    it('finds a spool by its code and a property of its type in one search', async () => {
      seedEntityProperties(`spool_type:${T.ORANGE}`, { gtin: [GTIN] })
      seedEntityProperties(`spool_type:${T.PINK}`, { gtin: [GTIN] })
      const { user } = show()
      await user.click(screen.getByRole('radio', { name: 'Pick by hand' }))
      const list = await screen.findByRole('radiogroup', { name: 'Spools' })
      await waitFor(() => expect(within(list).getAllByRole('radio').length).toBeGreaterThan(1))
      await user.type(screen.getByRole('searchbox', { name: 'Find a spool' }), `S-2 gtin:${GTIN}`)
      await waitFor(() => expect(within(list).getAllByRole('radio')).toHaveLength(1))
      expect(within(list).getByRole('radio', { name: /S-2\b/ })).toBeInTheDocument()
    })

    it('keeps the sentence for a label URL whose code is not found (D11)', async () => {
      const { user } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      await user.type(screen.getByLabelText('Spool code'), 'https://h/x/L-99{Enter}')
      expect(await screen.findByText('No spool has the code L-99.')).toBeInTheDocument()
      expect(screen.queryByRole('searchbox', { name: 'Find a spool' })).toBeNull()
    })

    it('keeps the sentence for a photo of a spool label whose spool is gone (D11)', async () => {
      queueScanCodes([{ format: 'qr_code', text: 'scadbuddy:spool:0b6c1f2e-1d2a-4c3b-9e8f-7a6b5c4d3e2f' }])
      const { user } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      await user.upload(screen.getByLabelText('Photo of the label'), new File([new Uint8Array([0xff, 0xd8])], 'label.jpg', { type: 'image/jpeg' }))
      expect(await screen.findByText('No spool label or barcode was found in the photo. Take it again, or type the code.')).toBeInTheDocument()
      expect(screen.queryByRole('searchbox', { name: 'Find a spool' })).toBeNull()
    })

    it('keeps the sentence for a ScadBuddy code that is not found', async () => {
      const { user } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      await user.type(screen.getByLabelText('Spool code'), 'S-999{Enter}')
      expect(await screen.findByText('No spool has the code S-999.')).toBeInTheDocument()
      expect(screen.queryByRole('searchbox', { name: 'Find a spool' })).toBeNull()
    })
  })

  describe('with the phone app (#8758)', () => {
    beforeEach(() => setStepMs(10))
    afterEach(() => resetRealtime())

    it('names the spool whose tag the phone taps, through the tag decoder', async () => {
      let sent: unknown
      server.use(
        http.post('/api/v1/filament/tags/reads', async ({ request }) => {
          const body = (await request.clone().json()) as { read_id?: string }
          if (!body.read_id) return undefined
          sent = body
          // Core loads the phone's read: here, spool 3's tag, as the Web NFC test taps it.
          const read = await fetch(new URL('/api/v1/filament/tags/reads', request.url), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ uid: '04:a1:b2:c3:d4:e5:f6', tag_type: null, records: [] }),
          })
          return HttpResponse.json(await read.json())
        }),
      )
      const { user, onIdentified } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      expect(await screen.findByText(`On ${PHONE.name}.`)).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Tap on my phone' }))
      await waitFor(() => expect(identified(onIdentified)).toHaveLength(1))
      expect(identified(onIdentified)[0]).toMatchObject({ id: spoolId(3) })
      expect(sent).toEqual({ read_id: expect.stringMatching(/^read-/) })
    })

    it('offers a new spool for a tag the phone taps that no spool holds', async () => {
      const { user, onIdentified } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      await user.click(await screen.findByRole('button', { name: 'Tap on my phone' }))
      expect(await screen.findByText('This tag is not on a spool yet.')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Pick it by hand' })).toBeInTheDocument()
      expect(identified(onIdentified)).toHaveLength(0)
    })

    it('says a tag with no serial number cannot be used, when the phone read gives no tag', async () => {
      server.use(
        http.post('/api/v1/filament/tags/reads', async ({ request }) => {
          const body = (await request.clone().json()) as { read_id?: string }
          if (!body.read_id) return undefined
          return HttpResponse.json({ tag: null, spool: null, decoded: null, draft: null, next: 'none' })
        }),
      )
      const { user, onIdentified } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      await user.click(await screen.findByRole('button', { name: 'Tap on my phone' }))
      expect(await screen.findByText('This tag has no serial number. Pick the spool by hand.')).toBeInTheDocument()
      expect(screen.queryByText('This tag is not on a spool yet.')).toBeNull()
      expect(identified(onIdentified)).toHaveLength(0)
    })

    it('names the spool whose code a tag with no serial number holds, when the phone reads it', async () => {
      server.use(
        http.post('/api/v1/filament/tags/reads', async ({ request }) => {
          const body = (await request.clone().json()) as { read_id?: string }
          if (!body.read_id) return undefined
          return HttpResponse.json({ tag: null, spool: null, decoded: null, draft: null, next: 'open_code', resolved: { kind: 'spool', code: 'S-7', id: spoolId(7), name: null, archived: false } })
        }),
      )
      const { user, onIdentified } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      await user.click(await screen.findByRole('button', { name: 'Tap on my phone' }))
      await waitFor(() => expect(identified(onIdentified)).toHaveLength(1))
      expect(identified(onIdentified)[0]).toMatchObject({ id: spoolId(7) })
      expect(screen.queryByText('This tag has no serial number. Pick the spool by hand.')).toBeNull()
    })

    it('names the spool whose label the phone scans, through the code decoder', async () => {
      queueScanCodes([{ format: 'qr_code', text: 'S-7' }])
      const { user, onIdentified } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      await user.click(await screen.findByRole('button', { name: 'Scan on my phone' }))
      await waitFor(() => expect(identified(onIdentified)).toHaveLength(1))
      expect(identified(onIdentified)[0]).toMatchObject({ id: spoolId(7) })
    })

    it("turns a maker's barcode the phone scans into a Pick by hand search", async () => {
      seedEntityProperties(`spool_type:${T.ORANGE}`, { gtin: ['6975373321234'] })
      queueScanCodes([{ format: 'ean_13', text: '6975373321234' }])
      const { user } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      await user.click(await screen.findByRole('button', { name: 'Scan on my phone' }))
      expect(await screen.findByRole('searchbox', { name: 'Find a spool' })).toHaveValue('gtin:6975373321234')
    })

    it('says to open the app when the paired phone has it behind', async () => {
      setDevices([{ ...PHONE, in_front: false, callable: false }])
      const { user } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      expect(await screen.findByText(`${PHONE.name} is online with the app behind. Open the ScadBuddy app on the phone to tap tags and scan codes with it here.`)).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Tap on my phone' })).toBeNull()
    })

    it('offers to pair a phone when none is paired', async () => {
      setDevices([])
      const { user } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      await user.click(await screen.findByRole('button', { name: 'Pair a phone' }))
      expect(await screen.findByRole('img', { name: 'Pairing QR code' })).toBeInTheDocument()
    })

    it('shows no phone way where core serves no devices routes', async () => {
      server.use(http.get('/api/v1/devices', () => HttpResponse.json({ title: 'Not Found', status: 404, detail: 'not found' }, { status: 404 })))
      const { user } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      expect(await screen.findByLabelText('Spool code')).toBeInTheDocument()
      await act(async () => {})
      expect(screen.queryByRole('button', { name: 'Tap on my phone' })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Pair a phone' })).toBeNull()
    })

    /** Holds the decode of the phone's read (a POST to `path` with a `read_id`) until `release`; `out` is true once it is held. */
    function holdPhoneDecode(path: string, answer: () => Response | undefined) {
      let release!: () => void
      const held = new Promise<void>((resolve) => (release = resolve))
      const state = { out: false, release: () => release() }
      server.use(
        http.post(path, async ({ request }) => {
          const body = (await request.clone().json()) as { read_id?: string }
          if (!body.read_id) return undefined
          state.out = true
          await held
          return answer()
        }),
      )
      return state
    }

    it('keeps the spool a typed code names after a phone scan started (review of 07cf90f)', async () => {
      queueScanCodes([{ format: 'qr_code', text: 'S-7' }])
      const phone = holdPhoneDecode('/api/v1/scan/codes', () => undefined)
      const { user, onIdentified } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      await user.click(await screen.findByRole('button', { name: 'Scan on my phone' }))
      await waitFor(() => expect(phone.out).toBe(true))
      await user.type(screen.getByLabelText('Spool code'), 'S-3{Enter}')
      await waitFor(() => expect(last(onIdentified)).toMatchObject({ id: spoolId(3) }))
      phone.release()
      await waitFor(() => expect(screen.queryByText('Decoding the read…')).toBeNull())
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(identified(onIdentified)).toEqual([expect.objectContaining({ id: spoolId(3) })])
      expect(last(onIdentified)).toMatchObject({ id: spoolId(3) })
    })

    it('keeps the spool a typed code names when an older phone call fails (review of 07cf90f)', async () => {
      const phone = holdPhoneDecode('/api/v1/scan/codes', () => HttpResponse.json({ title: 'Error', status: 500, detail: 'the decoder broke' }, { status: 500 }))
      const { user, onIdentified } = show()
      await user.click(screen.getByRole('radio', { name: SCAN }))
      await user.click(await screen.findByRole('button', { name: 'Scan on my phone' }))
      await waitFor(() => expect(phone.out).toBe(true))
      await user.type(screen.getByLabelText('Spool code'), 'S-3{Enter}')
      await waitFor(() => expect(last(onIdentified)).toMatchObject({ id: spoolId(3) }))
      phone.release()
      await waitFor(() => expect(screen.queryByText('Decoding the read…')).toBeNull())
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(last(onIdentified)).toMatchObject({ id: spoolId(3) })
      expect(screen.queryByText(/could not decode the read/)).toBeNull()
    })

    describe('with Web NFC', () => {
      let stub: NdefStub
      beforeEach(() => {
        stub = installNdefStub()
      })
      afterEach(() => stub.restore())

      it('keeps the spool of a Web NFC tap made while a phone tap is out (review of 07cf90f)', async () => {
        const spool = (number: number) => HttpResponse.json({ next: 'open_spool', spool: { id: spoolId(number), number, archived_at: null }, tag: null, decoded: null, draft: null })
        // msw tries the newest handler first: the held phone read, then the browser's tap.
        server.use(http.post('/api/v1/filament/tags/reads', () => spool(5)))
        const phone = holdPhoneDecode('/api/v1/filament/tags/reads', () => spool(3))
        const { user, onIdentified } = show()
        await user.click(screen.getByRole('radio', { name: SCAN }))
        await waitFor(() => expect(stub.scanning).toBe(true))
        await user.click(await screen.findByRole('button', { name: 'Tap on my phone' }))
        await waitFor(() => expect(phone.out).toBe(true))
        stub.tap({ serialNumber: '04:05:05:05:05:05:05', records: [] })
        await waitFor(() => expect(last(onIdentified)).toMatchObject({ id: spoolId(5) }))
        phone.release()
        await waitFor(() => expect(screen.queryByText('Decoding the read…')).toBeNull())
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(identified(onIdentified)).toEqual([expect.objectContaining({ id: spoolId(5) })])
        expect(last(onIdentified)).toMatchObject({ id: spoolId(5) })
      })
    })
  })

  describe('layout (#8758)', () => {
    it('puts the suggestions and the ways side by side from lg up, and grows the list with the window', async () => {
      const onIdentified = vi.fn()
      const pinned = { label: 'Suggested', onPick: vi.fn(), spools: [{ id: 'p1', code: 'S-1', rgba: '#FF0000FF', colourName: 'Red', material: 'PLA', gramsLeft: 600, labelWeightG: 1000, placeName: 'Shelf' }] }
      const { user } = renderPage(<IdentifySpool onIdentified={onIdentified} pinned={pinned} />)
      const grid = screen.getByRole('heading', { name: 'Suggested' }).closest('[data-layout="two-column"]')!
      // One column on a phone (390 px), two from lg (1280 and 2560 px).
      expect(grid).toHaveClass('flex', 'flex-col', 'lg:grid', 'lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]')
      await user.click(screen.getByRole('radio', { name: 'Pick by hand' }))
      const list = await screen.findByRole('radiogroup', { name: 'Spools' })
      expect(list).toHaveClass('max-h-72', 'sm:max-h-[min(55dvh,36rem)]', '@container')
      const row = (await within(list).findAllByRole('radio'))[0]!.parentElement!.querySelector('[data-row="spool"]')!
      expect(row).toHaveClass('@lg:grid-cols-[auto_minmax(0,1.3fr)_minmax(0,1.2fr)_minmax(0,0.9fr)_minmax(0,1fr)]')
    })

    it('draws each row with a 32 px swatch', async () => {
      const { user } = show()
      await user.click(screen.getByRole('radio', { name: 'Pick by hand' }))
      const list = await screen.findByRole('radiogroup', { name: 'Spools' })
      await within(list).findAllByRole('radio')
      const swatch = list.querySelector('[data-testid="rgba-swatch"]') as HTMLElement
      expect(swatch.style.width).toBe('32px')
    })
  })
})

describe('HandWay with several spools (#8756)', () => {
  beforeEach(() => resetMockState())

  /** A HandWay that keeps its own ticks, so a click shows. `onChange` sees every new list. */
  function Several({ max, start = [], onChange, onIdentified, allowArchived }: { max: number; start?: string[]; onChange: (next: string[]) => void; onIdentified?: () => void; allowArchived?: boolean }) {
    const [selected, setSelected] = useState<string[]>(start)
    return (
      <HandWay
        onIdentified={onIdentified}
        allowArchived={allowArchived}
        multiple={{
          selected,
          max,
          onChange: (next) => {
            setSelected(next)
            onChange(next)
          },
        }}
      />
    )
  }

  it('ticks two rows and tells the caller both ids, never onIdentified', async () => {
    const onChange = vi.fn()
    const onIdentified = vi.fn()
    const { user } = renderPage(<Several max={3} onChange={onChange} onIdentified={onIdentified} />)
    const list = await screen.findByRole('group', { name: 'Spools' })
    await user.click(await within(list).findByRole('checkbox', { name: /S-1\b/ }))
    await user.click(within(list).getByRole('checkbox', { name: /S-2\b/ }))
    expect(onChange).toHaveBeenLastCalledWith([spoolId(1), spoolId(2)])
    expect(within(list).getByRole('checkbox', { name: /S-1\b/ })).toBeChecked()
    expect(onIdentified).not.toHaveBeenCalled()
  })

  it('disables the other rows at max, and lets a ticked row be unticked', async () => {
    const onChange = vi.fn()
    const { user } = renderPage(<Several max={1} start={[spoolId(1)]} onChange={onChange} />)
    const list = await screen.findByRole('group', { name: 'Spools' })
    const other = await within(list).findByRole('checkbox', { name: /S-2\b/ })
    expect(other).toBeDisabled()
    const ticked = within(list).getByRole('checkbox', { name: /S-1\b/ })
    expect(ticked).toBeEnabled()
    await user.click(ticked)
    expect(onChange).toHaveBeenLastCalledWith([])
    expect(other).toBeEnabled()
  })

  it('opens a tick list on a remembered Tiles (#8704)', async () => {
    serveSettings({ style: 'tiles', way: null, remember: true })
    renderPage(<Several max={2} onChange={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole('group', { name: 'Spools' })).toHaveAttribute('data-style', 'tiles'))
  })

  it('offers List and Tiles only, and shows the List for a remembered Palette (#8704)', async () => {
    serveSettings({ style: 'palette', way: null, remember: true })
    // A single-pick picker beside it shows when the read has answered: both share the choice.
    renderPage(
      <>
        <section aria-label="Ticks">
          <Several max={2} onChange={vi.fn()} />
        </section>
        <section aria-label="One">
          <HandWay onIdentified={vi.fn()} />
        </section>
      </>,
    )
    const one = screen.getByRole('region', { name: 'One' })
    await waitFor(() => expect(within(one).getByRole('radiogroup', { name: 'Spools' })).toHaveAttribute('data-style', 'palette'))
    const ticks = screen.getByRole('region', { name: 'Ticks' })
    const styles = within(ticks).getByRole('radiogroup', { name: 'Picker style' })
    expect(within(styles).getAllByRole('radio').map((each) => each.getAttribute('aria-label'))).toEqual(['List', 'Tiles'])
    expect(within(styles).getByRole('radio', { name: 'List' })).toHaveAttribute('aria-checked', 'true')
    const list = within(ticks).getByRole('group', { name: 'Spools' })
    expect(list).toHaveAttribute('data-style', 'list')
    expect(await within(list).findByRole('checkbox', { name: /S-1\b/ })).toBeInTheDocument()
  })

  it('ticks tiles up to max, as the List does, and never calls onIdentified (#8704)', async () => {
    const onChange = vi.fn()
    const onIdentified = vi.fn()
    const { user } = renderPage(<Several max={1} start={[spoolId(1)]} onChange={onChange} onIdentified={onIdentified} />)
    await user.click(screen.getByRole('radio', { name: 'Tiles' }))
    const grid = await screen.findByRole('group', { name: 'Spools' })
    expect(grid).toHaveAttribute('data-style', 'tiles')
    const other = await within(grid).findByRole('checkbox', { name: /^S-2\b/ })
    expect(other).toBeDisabled()
    const ticked = within(grid).getByRole('checkbox', { name: /^S-1\b/ })
    expect(ticked).toBeChecked()
    await user.click(ticked)
    expect(onChange).toHaveBeenLastCalledWith([])
    expect(other).toBeEnabled()
    await user.click(other)
    expect(onChange).toHaveBeenLastCalledWith([spoolId(2)])
    expect(onIdentified).not.toHaveBeenCalled()
  })

  it('shows an archived row only with Show archived on', async () => {
    const { user } = renderPage(<Several max={3} onChange={vi.fn()} allowArchived />)
    const list = await screen.findByRole('group', { name: 'Spools' })
    await within(list).findByRole('checkbox', { name: /S-1\b/ })
    expect(within(list).queryByRole('checkbox', { name: /S-19\b/ })).toBeNull()
    await user.click(screen.getByRole('switch', { name: 'Show archived' }))
    expect(await within(list).findByRole('checkbox', { name: /S-19\b/ })).toBeInTheDocument()
  })
})

/** A promise a test opens by hand, so no timer decides the order. */
function gate() {
  let open!: () => void
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { opened, open }
}

/** Answers `GET /settings` with `spool_picker`, once `until` is open; records every PUT body. */
function serveSettings(spoolPicker: Settings['spool_picker'], until?: Promise<void>) {
  const puts: Record<string, unknown>[] = []
  server.use(
    http.get('/api/v1/settings', async () => {
      await until
      return HttpResponse.json({ ...mockSettings(), spool_picker: spoolPicker })
    }),
    http.put('/api/v1/settings', async ({ request }) => {
      const body = (await request.json()) as Record<string, unknown>
      puts.push(body)
      return HttpResponse.json({ ...mockSettings(), ...body })
    }),
  )
  return puts
}

describe('HandWay styles (#8704)', () => {
  beforeEach(() => resetMockState())

  /** The codes S-1 to S-30 that the list shows, in no order. */
  const codesIn = (list: HTMLElement) =>
    Array.from({ length: 30 }, (_, i) => `S-${i + 1}`).filter((code) => within(list).queryByRole('radio', { name: new RegExp(`^${code}\\b`) }))

  function hand() {
    const onIdentified = vi.fn()
    const view = renderPage(<HandWay onIdentified={onIdentified} />)
    return { ...view, onIdentified }
  }

  it('offers List, Tiles and Palette, List first', () => {
    serveSettings(null)
    hand()
    const styles = screen.getByRole('radiogroup', { name: 'Picker style' })
    expect(within(styles).getAllByRole('radio').map((one) => one.getAttribute('aria-label'))).toEqual(['List', 'Tiles', 'Palette'])
    expect(within(styles).getByRole('radio', { name: 'List' })).toHaveAttribute('aria-checked', 'true')
  })

  it('lists the same spools in each style for the same search', async () => {
    serveSettings(null)
    const { user } = hand()
    await user.type(screen.getByRole('searchbox', { name: 'Find a spool' }), 'pla')
    const list = await screen.findByRole('radiogroup', { name: 'Spools' })
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/spools match/))
    const shown = codesIn(list)
    expect(shown.length).toBeGreaterThan(1)
    for (const style of ['Tiles', 'Palette', 'List']) {
      await user.click(screen.getByRole('radio', { name: style }))
      const now = screen.getByRole('radiogroup', { name: 'Spools' })
      expect(now).toHaveAttribute('data-style', style.toLowerCase())
      expect(codesIn(now)).toEqual(shown)
    }
  })

  it('names the spool a tile picks', async () => {
    serveSettings(null)
    const { user, onIdentified } = hand()
    await user.click(screen.getByRole('radio', { name: 'Tiles' }))
    await user.type(screen.getByRole('searchbox', { name: 'Find a spool' }), 'teal')
    const grid = screen.getByRole('radiogroup', { name: 'Spools' })
    await waitFor(() => expect(within(grid).getAllByRole('radio')).toHaveLength(1))
    await user.click(within(grid).getByRole('radio', { name: /^S-6\b/ }))
    expect(identified(onIdentified)).toEqual([expect.objectContaining({ id: spoolId(6) })])
    expect(within(grid).getByRole('radio', { name: /^S-6\b/ })).toHaveAttribute('aria-checked', 'true')
  })

  it('focuses the search in Palette, and names the spool a row picks', async () => {
    serveSettings(null)
    const { user, onIdentified } = hand()
    await user.click(screen.getByRole('radio', { name: 'Palette' }))
    const box = screen.getByRole('searchbox', { name: 'Find a spool' })
    expect(box).toHaveFocus()
    await user.type(box, 'teal')
    const rows = screen.getByRole('radiogroup', { name: 'Spools' })
    await waitFor(() => expect(within(rows).getAllByRole('radio')).toHaveLength(1))
    await user.click(within(rows).getByRole('radio', { name: /^S-6\b/ }))
    expect(identified(onIdentified)).toEqual([expect.objectContaining({ id: spoolId(6) })])
  })

  it('never calls onIdentified from the switch, and keeps the pick in each style', async () => {
    serveSettings(null)
    const { user, onIdentified } = hand()
    const list = screen.getByRole('radiogroup', { name: 'Spools' })
    await user.click(await within(list).findByRole('radio', { name: /^S-6\b/ }))
    const calls = onIdentified.mock.calls.length
    for (const style of ['Tiles', 'Palette', 'List', 'Tiles']) {
      await user.click(screen.getByRole('radio', { name: style }))
      expect(screen.getByRole('radio', { name: /^S-6\b/ })).toHaveAttribute('aria-checked', 'true')
    }
    // A press on the chosen style again keeps it.
    await user.click(screen.getByRole('radio', { name: 'Tiles' }))
    expect(screen.getByRole('radio', { name: 'Tiles' })).toHaveAttribute('aria-checked', 'true')
    expect(onIdentified.mock.calls.length).toBe(calls)
    expect(screen.getByRole('button', { name: 'Details of S-6' })).toBeInTheDocument()
  })

  it('saves the chosen style through the remembered choice', async () => {
    const puts = serveSettings(null)
    const { user } = hand()
    await user.click(screen.getByRole('radio', { name: 'Tiles' }))
    await waitFor(() => expect(puts).toContainEqual({ spool_picker: { style: 'tiles', way: null, remember: true } }))
  })

  it('opens on the remembered style', async () => {
    serveSettings({ style: 'tiles', way: null, remember: true })
    hand()
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Tiles' })).toHaveAttribute('aria-checked', 'true'))
    expect(screen.getByRole('radiogroup', { name: 'Spools' })).toHaveAttribute('data-style', 'tiles')
  })

  describe('a remembered Palette, through IdentifySpool', () => {
    const PALETTE = { style: 'palette', way: null, remember: true } as const

    it('focuses the search when "Pick by hand" opens it', async () => {
      serveSettings(PALETTE)
      const { user } = show()
      await user.click(screen.getByRole('radio', { name: 'Pick by hand' }))
      await waitFor(() => expect(screen.getByRole('radiogroup', { name: 'Spools' })).toHaveAttribute('data-style', 'palette'))
      expect(screen.getByRole('searchbox', { name: 'Find a spool' })).toHaveFocus()
    })

    it('focuses the search when the read answers after "Pick by hand"', async () => {
      const read = gate()
      serveSettings(PALETTE, read.opened)
      const { user } = show()
      await user.click(screen.getByRole('radio', { name: 'Pick by hand' }))
      expect(screen.getByRole('radiogroup', { name: 'Spools' })).toHaveAttribute('data-style', 'list')
      expect(screen.getByRole('radio', { name: 'Pick by hand' })).toHaveFocus()
      read.open()
      await waitFor(() => expect(screen.getByRole('radiogroup', { name: 'Spools' })).toHaveAttribute('data-style', 'palette'))
      expect(screen.getByRole('searchbox', { name: 'Find a spool' })).toHaveFocus()
    })

    it('keeps the focus in another field the person moved it to before the read answers', async () => {
      const read = gate()
      serveSettings(PALETTE, read.opened)
      const { user } = renderPage(
        <>
          <input aria-label="Note" />
          <IdentifySpool onIdentified={vi.fn()} />
        </>,
      )
      await user.click(screen.getByRole('radio', { name: 'Pick by hand' }))
      await user.click(screen.getByRole('textbox', { name: 'Note' }))
      read.open()
      await waitFor(() => expect(screen.getByRole('radiogroup', { name: 'Spools' })).toHaveAttribute('data-style', 'palette'))
      expect(screen.getByRole('textbox', { name: 'Note' })).toHaveFocus()
    })
  })
})

describe('IdentifySpool remembered way (#8704)', () => {
  beforeEach(() => {
    resetMockState()
    stubCanvas()
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('opens on the remembered scan way', async () => {
    serveSettings({ style: 'list', way: 'scan', remember: true })
    show()
    await waitFor(() => expect(screen.getByRole('radio', { name: SCAN })).toHaveAttribute('aria-checked', 'true'))
    expect(screen.getByRole('radio', { name: 'Pick by hand' })).toHaveAttribute('aria-checked', 'false')
  })

  it('opens on Pick by hand for a remembered pick', async () => {
    serveSettings({ style: 'list', way: 'pick', remember: true })
    show()
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Pick by hand' })).toHaveAttribute('aria-checked', 'true'))
  })

  it('opens the hand way with initialSearch as its search', async () => {
    const puts = serveSettings(null)
    renderPage(<IdentifySpool onIdentified={vi.fn()} initialSearch="PETG" openOnHand />)
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Pick by hand' })).toHaveAttribute('aria-checked', 'true'))
    expect(screen.getByRole('searchbox', { name: 'Find a spool' })).toHaveValue('PETG')
    // openOnHand is the caller's choice for this picker, not the person's: nothing is stored.
    expect(puts).toEqual([])
  })

  it('keeps a remembered scan way over openOnHand', async () => {
    serveSettings({ style: 'list', way: 'scan', remember: true })
    renderPage(<IdentifySpool onIdentified={vi.fn()} openOnHand />)
    await waitFor(() => expect(screen.getByRole('radio', { name: SCAN })).toHaveAttribute('aria-checked', 'true'))
    expect(screen.getByRole('button', { name: 'Start scan' })).toBeInTheDocument()
  })

  it('stores pick when the person chooses Pick by hand, and names no spool', async () => {
    const puts = serveSettings(null)
    const { user, onIdentified } = show()
    await user.click(screen.getByRole('radio', { name: 'Pick by hand' }))
    await waitFor(() => expect(puts).toContainEqual({ spool_picker: { style: 'list', way: 'pick', remember: true } }))
    expect(identified(onIdentified)).toEqual([])
  })

  it('stops the writes and keeps switching when Remember is off', async () => {
    const puts = serveSettings(null)
    const { user } = show()
    await user.click(screen.getByRole('switch', { name: 'Remember my picker choice' }))
    await waitFor(() => expect(puts).toEqual([{ spool_picker: { style: 'list', way: null, remember: false } }]))
    await user.click(screen.getByRole('radio', { name: 'Pick by hand' }))
    expect(screen.getByRole('radio', { name: 'Pick by hand' })).toHaveAttribute('aria-checked', 'true')
    await user.click(screen.getByRole('radio', { name: SCAN }))
    expect(screen.getByRole('radio', { name: SCAN })).toHaveAttribute('aria-checked', 'true')
    expect(puts).toHaveLength(1)
  })

  it('keeps the caller suggestions on top whatever the way', async () => {
    serveSettings({ style: 'list', way: 'scan', remember: true })
    const pinned = { label: 'Suggested', onPick: vi.fn(), spools: [{ id: 'p1', code: 'S-1', rgba: '#FF0000FF', colourName: 'Red', material: 'PLA', gramsLeft: 600, labelWeightG: 1000, placeName: 'Shelf' }] }
    renderPage(<IdentifySpool onIdentified={vi.fn()} pinned={pinned} />)
    await waitFor(() => expect(screen.getByRole('radio', { name: SCAN })).toHaveAttribute('aria-checked', 'true'))
    expect(screen.getByRole('heading', { name: 'Suggested' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /S-1\b/ })).toBeInTheDocument()
  })

  it('shows no way before a slow read answers, and keeps a way clicked meanwhile', async () => {
    const read = gate()
    serveSettings({ style: 'list', way: 'scan', remember: true }, read.opened)
    const { user } = show()
    expect(screen.getByRole('radio', { name: SCAN })).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByRole('radio', { name: 'Pick by hand' })).toHaveAttribute('aria-checked', 'false')
    await user.click(screen.getByRole('radio', { name: 'Pick by hand' }))
    read.open()
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Pick by hand' })).toHaveAttribute('aria-checked', 'true'))
    expect(screen.getByRole('radio', { name: SCAN })).toHaveAttribute('aria-checked', 'false')
  })

  describe('with a remembered scan way and two pickers', () => {
    let stub: NdefStub
    beforeEach(() => {
      stub = installNdefStub()
    })
    afterEach(() => stub.restore())

    it('starts no reader until Start scan, then only in that picker; a way change stays in its picker', async () => {
      serveSettings({ style: 'list', way: 'scan', remember: true })
      const camera = installCamera('x')
      const getUserMedia = vi.spyOn(navigator.mediaDevices, 'getUserMedia')
      const first = vi.fn()
      const second = vi.fn()
      const { user } = renderPage(
        <>
          <section aria-label="First">
            <IdentifySpool onIdentified={first} />
          </section>
          <section aria-label="Second">
            <IdentifySpool onIdentified={second} />
          </section>
        </>,
      )
      const one = within(screen.getByRole('region', { name: 'First' }))
      const two = within(screen.getByRole('region', { name: 'Second' }))
      await waitFor(() => expect(one.getByRole('radio', { name: SCAN })).toHaveAttribute('aria-checked', 'true'))
      await waitFor(() => expect(two.getByRole('radio', { name: SCAN })).toHaveAttribute('aria-checked', 'true'))
      expect(one.getByRole('button', { name: 'Start scan' })).toBeInTheDocument()
      expect(two.getByRole('button', { name: 'Start scan' })).toBeInTheDocument()
      expect(stub.scans).toBe(0)
      expect(getUserMedia).not.toHaveBeenCalled()

      await user.click(one.getByRole('button', { name: 'Start scan' }))
      await waitFor(() => expect(stub.scans).toBe(1))
      await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1))
      expect(one.queryByRole('button', { name: 'Start scan' })).toBeNull()
      expect(two.getByRole('button', { name: 'Start scan' })).toBeInTheDocument()

      await user.click(one.getByRole('radio', { name: 'Pick by hand' }))
      expect(two.getByRole('radio', { name: SCAN })).toHaveAttribute('aria-checked', 'true')
      expect(two.getByRole('button', { name: 'Start scan' })).toBeInTheDocument()
      expect(first).toHaveBeenLastCalledWith(null)
      expect(second).not.toHaveBeenCalled()
      camera.restore()
    })
  })
})

describe('"Pick by hand" by colour (#11628)', () => {
  beforeEach(() => window.localStorage.clear())
  afterEach(() => window.localStorage.clear())

  it('sorts the spools by colour, and remembers it for the next picker', async () => {
    const { user, unmount } = renderPage(<HandWay onIdentified={() => undefined} />)
    const first = async () => (await screen.findAllByRole('radio', { name: /^S-/ }))[0]!
    expect(await first()).toHaveAccessibleName(/^S-1 /)
    await user.click(screen.getByRole('switch', { name: 'Sort by colour' }))
    expect(await first()).toHaveAccessibleName(/^S-10 Red/)
    unmount()
    renderPage(<HandWay onIdentified={() => undefined} />)
    expect(await first()).toHaveAccessibleName(/^S-10 Red/)
  })
})
