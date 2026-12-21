import { act, screen, waitFor, within } from '@testing-library/react'
import { Route, Routes, useLocation } from 'react-router'
import { HttpResponse, http } from 'msw'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { server } from '../../mocks/server'
import { PHONE, setStepMs } from '../../mocks/features/devices'
import { NO_TAG_UID } from '../devices/phoneReads'
import { queueScanCodes } from '../../mocks/features/scan'
import { resetRealtime } from '../../lib/realtime'
import { seedEntityProperties } from '../../mocks/features/entities'
import { spoolId, T } from '../../mocks/features/filament/seed'
import { PICKER_FILTERS_KEY } from '../../lib/filamentPickerFilters'
import { installCamera } from '../../test/cameraStub'
import { installNdefStub, type NdefStub } from '../../test/ndefStub'
import { renderPage } from '../../test/utils'
import { FilamentQuickFind } from './FilamentQuickFind'
import type { QueryField } from '../search/QueryBox'
import { ScanQueryBox } from './ScanQueryBox'

// #6894: the quick find over the spools and types, on the Filament page.

function Here() {
  const location = useLocation()
  return (
    <>
      <output data-testid="here">{location.pathname}</output>
      <output data-testid="back">{JSON.stringify(location.state)}</output>
    </>
  )
}

function render(route = '/filament/spools') {
  return renderPage(
    <Routes>
      <Route
        path="*"
        element={
          <>
            <FilamentQuickFind />
            <textarea aria-label="Composer" />
            <ScanQueryBox value="" fields={[]} onChange={() => {}} label="Search spools" placeholder="Search" />
            <Here />
          </>
        }
      />
    </Routes>,
    { route },
  )
}

const list = () => screen.findByRole('listbox', { name: 'Spools and types' })
/** The quick find's own search, in its dialog (the tab's query box is a combobox too). */
const finder = async () => within(await screen.findByRole('dialog')).findByRole('combobox')
const options = async () => within(await list()).getAllByRole('option')

afterEach(() => localStorage.removeItem(PICKER_FILTERS_KEY))

describe('the filament quick find', () => {
  it('opens on Ctrl+K and opens spool #4 on Enter', async () => {
    const { user } = render()
    await user.keyboard('{Control>}k{/Control}')
    const input = await finder()
    await user.type(input, '#4')
    await waitFor(async () => expect((await options()).map((one) => one.textContent)).toEqual([expect.stringContaining('#4 ·')]))
    await user.keyboard('{Enter}')
    await waitFor(() => expect(screen.getByTestId('here').textContent).toBe(`/filament/spools/${spoolId(4)}`))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('opens from its button and finds spools and types together, in groups', async () => {
    const { user } = render()
    await user.click(screen.getByRole('button', { name: /Find filament/ }))
    await user.type(await finder(), 'elegoo gold')
    const listbox = await list()
    await waitFor(() => expect(within(listbox).getAllByRole('option')).toHaveLength(2))
    expect(within(listbox).getByRole('group', { name: 'Spools' })).toHaveTextContent('#9')
    expect(within(listbox).getByRole('group', { name: 'Types' })).toHaveTextContent('EL-PLA-SILK-GOLD')
    await user.keyboard('{ArrowDown}{Enter}')
    await waitFor(() => expect(screen.getByTestId('here').textContent).toBe(`/filament/types/${T.GOLD}`))
  })

  it('finds a spool and a type by a property value (#7026, #7379)', async () => {
    seedEntityProperties(`spool:${spoolId(3)}`, { lot: 'LOT-77' })
    seedEntityProperties(`spool_type:${T.GOLD}`, { gtin: ['0099887766'] })
    const { user } = render()
    await user.keyboard('{Control>}k{/Control}')
    const input = await finder()
    await user.type(input, 'LOT-77')
    await waitFor(async () => expect((await options()).map((one) => one.textContent)).toEqual([expect.stringContaining('#3 ·')]))
    await user.clear(input)
    // #8372: the type's value finds its spool too.
    await user.type(input, '0099887766')
    await waitFor(async () =>
      expect((await options()).map((one) => one.textContent)).toEqual([expect.stringContaining('#9 ·'), expect.stringContaining('EL-PLA-SILK-GOLD')]),
    )
  })

  it("finds a spool by its type's barcode as gtin:<digits> (#8372)", async () => {
    seedEntityProperties(`spool_type:${T.GOLD}`, { gtin: ['6975373321234'] })
    const { user } = render()
    await user.keyboard('{Control>}k{/Control}')
    await user.type(await finder(), 'gtin:6975373321234')
    await waitFor(async () =>
      expect((await options()).map((one) => one.textContent)).toEqual([expect.stringContaining('#9 ·'), expect.stringContaining('EL-PLA-SILK-GOLD')]),
    )
  })

  it('still opens and searches when the property values cannot be read (#7379)', async () => {
    server.use(http.get('/api/v1/entity-kinds/:kind/properties', () => HttpResponse.json({ detail: 'down' }, { status: 503 })))
    const { user } = render()
    await user.keyboard('{Control>}k{/Control}')
    await user.type(await finder(), 'elegoo gold')
    await waitFor(async () => expect(await options()).toHaveLength(2))
  })

  it('finds by hex without # and says when nothing matches', async () => {
    const { user } = render()
    await user.keyboard('{Control>}k{/Control}')
    const input = await finder()
    await user.type(input, 'ff6a13')
    await waitFor(async () => expect(await options()).toHaveLength(2))
    await user.clear(input)
    await user.type(input, 'nothing-like-this')
    expect(await screen.findByText('No spool or type matches “nothing-like-this”.')).toBeInTheDocument()
  })

  it('shares the colour picker remembered loaded-only filter', async () => {
    localStorage.setItem(PICKER_FILTERS_KEY, JSON.stringify({ material: null, loadedOnly: true }))
    const { user } = render()
    await user.keyboard('{Control>}k{/Control}')
    const box = await screen.findByRole('checkbox', { name: 'Loaded in a printer' })
    expect(box).toBeChecked()
    // Spools #8 and #4 are in trays, the fuller first; their types count as loaded.
    await waitFor(async () => expect((await options()).map((one) => /#(\d+) ·/.exec(one.textContent ?? '')?.[1] ?? one.textContent)).toEqual(['8', '4', expect.stringContaining('BL-PLA-BASIC-BLACK'), expect.stringContaining('INS-PETG-CLEAR')]))
    await user.click(box)
    expect(JSON.parse(localStorage.getItem(PICKER_FILTERS_KEY)!)).toEqual({ material: null, loadedOnly: false })
  })

  it('leaves Ctrl+K to another field the person is typing in', async () => {
    const { user } = render()
    const composer = screen.getByRole('textbox', { name: 'Composer' })
    await user.click(composer)
    const event = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true })
    composer.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('opens on Ctrl+K from the tab\'s own search box', async () => {
    const { user } = render()
    await user.click(screen.getByRole('combobox', { name: 'Search spools' }))
    await user.keyboard('{Control>}k{/Control}')
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
  })

  it('hands the open tab search back only on the Spools and Types tabs', async () => {
    const spools = render('/filament/spools?q=gold')
    await spools.user.keyboard('{Control>}k{/Control}')
    await spools.user.type(await finder(), '#4')
    await waitFor(async () => expect(await options()).toHaveLength(1))
    await spools.user.keyboard('{Enter}')
    await waitFor(() => expect(screen.getByTestId('back').textContent).toBe('{"back":"?q=gold"}'))
    spools.unmount()

    const ledger = render('/filament/ledger?since=2026-01-01')
    await ledger.user.keyboard('{Control>}k{/Control}')
    await ledger.user.type(await finder(), '#4')
    await waitFor(async () => expect(await options()).toHaveLength(1))
    await ledger.user.keyboard('{Enter}')
    await waitFor(() => expect(screen.getByTestId('here').textContent).toBe(`/filament/spools/${spoolId(4)}`))
    expect(screen.getByTestId('back').textContent).toBe('null')
  })
})

// #9030 — the scan button on the quick find and on the tabs' search box.
const OPENSPOOL_PLA = new TextEncoder().encode('{"protocol":"openspool","version":"1.0","type":"PLA","color_hex":"FFAABB","brand":"Generic","min_temp":"220","max_temp":"240"}')
/** The seed's tag on spool #3. */
const SPOOL_3_TAG = '04:a1:b2:c3:d4:e5:f6'

// #9041 — the photo of a label, where the device reads nothing itself.
const NOT_FOUND = () => HttpResponse.json({ title: 'Not Found', status: 404, detail: 'not found' }, { status: 404 })
const noDevices = () => server.use(http.get('/api/v1/devices', NOT_FOUND))
const noPhotos = () => server.use(http.post('/api/v1/scan/uploads', NOT_FOUND))
/** jsdom draws nothing: a canvas that "draws" and makes a small JPEG, and a photo it can open. */
function stubCanvas() {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: () => undefined } as unknown as CanvasRenderingContext2D)
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (callback: BlobCallback) {
    callback(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' }))
  })
  vi.stubGlobal('createImageBitmap', async () => ({ width: 4000, height: 3000, close: () => undefined }))
}
const PHOTO = () => new File([new Uint8Array([0xff, 0xd8])], 'label.jpg', { type: 'image/jpeg' })
const NOTHING_READS = 'This device reads no codes or tags, and this server pairs no phones and reads no photos. Type the code.'

describe('the scan button on the quick find (#9030)', () => {
  let camera: ReturnType<typeof installCamera> | null = null
  let nfc: NdefStub | null = null
  afterEach(() => {
    camera?.restore()
    nfc?.restore()
    camera = null
    nfc = null
  })

  async function openFind() {
    const view = render('/filament/ledger')
    await view.user.click(screen.getByRole('button', { name: /Find filament/ }))
    const dialog = await screen.findByRole('dialog')
    await list()
    return { ...view, dialog }
  }

  it('fills the search with a read that names no spool', async () => {
    camera = installCamera('elegoo gold')
    const { user, dialog } = await openFind()
    await user.click(within(dialog).getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(within(dialog).getByRole('combobox')).toHaveValue('elegoo gold'))
    await waitFor(async () => expect(await options()).toHaveLength(2))
  })

  it('opens the spool a label names', async () => {
    camera = installCamera('https://sb.example.com/x/S-04')
    const { user, dialog } = await openFind()
    await user.click(within(dialog).getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(screen.getByTestId('here').textContent).toBe(`/filament/spools/${spoolId(4)}`))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps Enter in the new-tag card from opening a result', async () => {
    nfc = installNdefStub()
    const { user, dialog } = await openFind()
    await user.click(within(dialog).getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: '04:77:66:55:44:33:35', records: [{ recordType: 'mime', mediaType: 'application/json', data: OPENSPOOL_PLA }] })
    const card = await within(dialog).findByRole('group', { name: 'New tag' })
    await user.type(await within(card).findByRole('textbox'), 'L-77{Enter}')
    expect(screen.getByTestId('here').textContent).toBe('/filament/ledger')
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('keeps a typed search over a tag read that answers after it', async () => {
    let release = () => {}
    let held = false
    let answered = false
    server.use(
      http.post('/api/v1/filament/tags/reads', async () => {
        held = true
        await new Promise<void>((resolve) => (release = resolve))
        answered = true
        return undefined
      }),
    )
    nfc = installNdefStub()
    const { user, dialog } = await openFind()
    await user.click(within(dialog).getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: SPOOL_3_TAG, records: [] })
    await waitFor(() => expect(held).toBe(true))
    await user.type(within(dialog).getByRole('combobox'), 'gold')
    release()
    await waitFor(() => expect(answered).toBe(true))
    await act(async () => {})
    expect(screen.getByTestId('here').textContent).toBe('/filament/ledger')
    expect(within(dialog).getByRole('combobox')).toHaveValue('gold')
  })

  it('opens the spool a tag is on', async () => {
    nfc = installNdefStub()
    const { user, dialog } = await openFind()
    await user.click(within(dialog).getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: SPOOL_3_TAG, records: [] })
    await waitFor(() => expect(screen.getByTestId('here').textContent).toBe(`/filament/spools/${spoolId(3)}`))
  })

  it('offers a new spool for an unknown tag, then opens it', async () => {
    nfc = installNdefStub()
    const { user, dialog } = await openFind()
    await user.click(within(dialog).getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: '04:77:66:55:44:33:31', records: [{ recordType: 'mime', mediaType: 'application/json', data: OPENSPOOL_PLA }] })
    expect(await within(dialog).findByText('This tag is not on a spool yet.')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Make a spool from this tag' }))
    await waitFor(() => expect(screen.getByTestId('here').textContent).toMatch(/^\/filament\/spools\/[0-9a-f-]{36}$/))
    expect(screen.getByTestId('here').textContent).not.toBe(`/filament/spools/${spoolId(3)}`)
  })
})

describe('the scan button on the search box (#9030)', () => {
  let camera: ReturnType<typeof installCamera> | null = null
  let nfc: NdefStub | null = null
  afterEach(() => {
    camera?.restore()
    nfc?.restore()
    camera = null
    nfc = null
  })

  const MATERIAL: QueryField[] = [{ key: 'material', label: 'Material', values: () => Promise.resolve([]) }]

  function Box({ onChange, initial = '', fields = [] }: { onChange: (value: string) => void; initial?: string; fields?: QueryField[] }) {
    const [value, setValue] = useState(initial)
    return (
      <ScanQueryBox
        value={value}
        fields={fields}
        onChange={(next) => {
          setValue(next)
          onChange(next)
        }}
        label="Search spools"
        placeholder="Search"
      />
    )
  }

  function show() {
    const onChange = vi.fn()
    const view = renderPage(<Box onChange={onChange} />)
    return { ...view, onChange, box: () => screen.getByRole('combobox', { name: 'Search spools' }) }
  }

  it('fills the box with a read that names no spool', async () => {
    camera = installCamera('6975373321234')
    const { user, onChange, box } = show()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(box()).toHaveValue('6975373321234'))
    expect(onChange).toHaveBeenLastCalledWith('6975373321234')
  })

  it('fills the free text and keeps the box keys (#9487)', async () => {
    camera = installCamera('https://sb.example.com/x/S-04')
    const onChange = vi.fn()
    const { user } = renderPage(<Box onChange={onChange} initial="material:PLA gold gtin:0123" fields={MATERIAL} />)
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Search spools' })).toHaveValue('material:PLA #4'))
    expect(onChange).toHaveBeenLastCalledWith('material:PLA #4')
  })

  it('searches for the spool a label names by its number', async () => {
    camera = installCamera('https://sb.example.com/x/S-04')
    const { user, onChange, box } = show()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(box()).toHaveValue('#4'))
    expect(onChange).toHaveBeenLastCalledWith('#4')
  })

  it('searches for the spool a tag is on by its number', async () => {
    nfc = installNdefStub()
    const { user, box } = show()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: SPOOL_3_TAG, records: [] })
    await waitFor(() => expect(box()).toHaveValue('#3'))
  })

  describe("in the ScadBuddy app, a Bambu tag's MIFARE blocks", () => {
    let bodies: Record<string, unknown>[]
    const listen = async ({ request }: { request: Request }) => {
      if (new URL(request.url).pathname === '/api/v1/filament/tags/reads') bodies.push((await request.clone().json()) as Record<string, unknown>)
    }
    const BLOCKS = { uid: '1A2B3C4D', blocks: [{ index: 1, dataHex: '4131372d503100004746413137000000' }] }
    beforeEach(() => {
      bodies = []
      server.events.on('request:start', listen)
    })
    afterEach(() => {
      server.events.removeListener('request:start', listen)
      delete window.ScadBuddyNfc
    })

    it('go with the tap, and a tag the app read whole has no unseen side', async () => {
      nfc = installNdefStub()
      window.ScadBuddyNfc = { native: true, lastMifare: BLOCKS }
      const { user } = show()
      await user.click(screen.getByRole('button', { name: 'Scan' }))
      await waitFor(() => expect(nfc!.scanning).toBe(true))
      nfc.tap({ serialNumber: '1a:2b:3c:4d', records: [] })
      expect(await screen.findByText('This tag is not on a spool yet.')).toBeInTheDocument()
      expect(bodies).toEqual([{ uid: '1A2B3C4D', tag_type: 'mifare_classic', mifare_blocks: [{ index: 1, data_hex: '4131372d503100004746413137000000' }], records: [] }])
      expect(screen.queryByText(/This side of the Bambu tag/)).toBeNull()
    })

    it('fall back to the plain read when the server cannot decode them', async () => {
      server.use(
        http.post('/api/v1/filament/tags/reads', async ({ request }) => {
          const body = (await request.clone().json()) as { mifare_blocks?: unknown }
          if (body.mifare_blocks) return HttpResponse.json({ title: 'Unprocessable', status: 422, detail: 'unreadable', code: 'mifare_unreadable' }, { status: 422 })
          return undefined
        }),
      )
      nfc = installNdefStub()
      window.ScadBuddyNfc = { native: true, lastMifare: BLOCKS }
      const { user } = show()
      await user.click(screen.getByRole('button', { name: 'Scan' }))
      await waitFor(() => expect(nfc!.scanning).toBe(true))
      nfc.tap({ serialNumber: '1a:2b:3c:4d', records: [] })
      expect(await screen.findByText(/This side of the Bambu tag is on no spool yet/)).toBeInTheDocument()
      expect(bodies).toHaveLength(2)
      expect(bodies[1]).toEqual({ uid: '1a:2b:3c:4d', tag_type: null, records: [] })
      expect(screen.queryByText('This tag is not on a spool yet.')).toBeNull()
    })
  })

  it('keeps a typed search over a tag read that answers after it', async () => {
    let release = () => {}
    let held = false
    let answered = false
    server.use(
      http.post('/api/v1/filament/tags/reads', async () => {
        held = true
        await new Promise<void>((resolve) => (release = resolve))
        answered = true
        return undefined
      }),
    )
    nfc = installNdefStub()
    const { user, box } = show()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: SPOOL_3_TAG, records: [] })
    await waitFor(() => expect(held).toBe(true))
    await user.type(box(), 'gold')
    release()
    await waitFor(() => expect(answered).toBe(true))
    await act(async () => {})
    expect(box()).toHaveValue('gold')
  })

  it('keeps a newer search when an old label answers late', async () => {
    let release = () => {}
    let answered = false
    server.use(
      http.get('/api/v1/filament/spools/:id', async () => {
        await new Promise<void>((resolve) => (release = resolve))
        answered = true
        return undefined
      }),
    )
    camera = installCamera(`scadbuddy:spool:${spoolId(5)}`)
    const { user, box } = show()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Scanner' })).toBeNull())
    await user.type(box(), 'gold')
    release()
    await waitFor(() => expect(answered).toBe(true))
    await act(async () => {})
    expect(box()).toHaveValue('gold')
  })

  it('offers a new spool for an unknown tag, then searches for it', async () => {
    nfc = installNdefStub()
    const { user, box } = show()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: '04:77:66:55:44:33:32', records: [{ recordType: 'mime', mediaType: 'application/json', data: OPENSPOOL_PLA }] })
    expect(await screen.findByText('This tag is not on a spool yet.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Make a spool from this tag' }))
    await waitFor(() => expect((box() as HTMLInputElement).value).toMatch(/^#\d+$/))
    expect(box()).not.toHaveValue('#3')
    expect(screen.queryByText('This tag is not on a spool yet.')).toBeNull()
  })
})

describe("the scan button's photo of a label (#9041)", () => {
  beforeEach(() => stubCanvas())
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  function Box() {
    const [value, setValue] = useState('')
    return <ScanQueryBox value={value} fields={[]} onChange={setValue} label="Search spools" placeholder="Search" />
  }
  const box = () => screen.getByRole('combobox', { name: 'Search spools' })
  const attach = () => screen.findByRole('button', { name: 'Attach a photo' })

  it('shows the button with no reader and no phones, and a photo of a spool label opens the spool', async () => {
    noDevices()
    queueScanCodes([{ format: 'ean_13', text: '4006381333931' }, { format: 'qr_code', text: `scadbuddy:spool:${spoolId(5)}` }])
    const { user } = render('/filament/ledger')
    await user.click(screen.getByRole('button', { name: /Find filament/ }))
    const dialog = await screen.findByRole('dialog')
    // A spool code opens its spool only once the spools are read; before, it fills the search.
    await waitFor(() => expect(within(dialog).queryByRole('status', { name: 'Reading the spools and types' })).toBeNull())
    await user.click(within(dialog).getByRole('button', { name: 'Scan' }))
    expect(await within(dialog).findByText('This browser reads no codes or tags. Attach a photo of the label, or type the code.')).toBeInTheDocument()
    await attach()
    await user.upload(within(dialog).getByLabelText('Photo of the label'), PHOTO())
    await waitFor(() => expect(screen.getByTestId('here').textContent).toBe(`/filament/spools/${spoolId(5)}`))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('fills the search box with the code a photo reads', async () => {
    noDevices()
    queueScanCodes([{ format: 'qr_code', text: 'S-7' }])
    const { user } = renderPage(<Box />)
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await user.upload(screen.getByLabelText('Photo of the label'), PHOTO())
    await waitFor(() => expect(box()).toHaveValue('#7'))
    expect(screen.queryByRole('group', { name: 'Scanner' })).toBeNull()
  })

  it('says so when the photo holds no code', async () => {
    noDevices()
    const { user } = renderPage(<Box />)
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await user.upload(screen.getByLabelText('Photo of the label'), PHOTO())
    expect(await screen.findByText('No label or barcode was found in the photo. Take it again, or type the code.')).toBeInTheDocument()
    expect(box()).toHaveValue('')
    expect(await attach()).toBeEnabled()
  })

  it('keeps a typed search over a photo that answers after it', async () => {
    let release = () => {}
    let held = false
    let answered = false
    server.use(
      http.post('/api/v1/scan/codes', async () => {
        held = true
        await new Promise<void>((resolve) => (release = resolve))
        answered = true
        return undefined
      }),
    )
    queueScanCodes([{ format: 'qr_code', text: 'S-7' }])
    noDevices()
    const { user } = renderPage(<Box />)
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await user.upload(screen.getByLabelText('Photo of the label'), PHOTO())
    await waitFor(() => expect(held).toBe(true))
    expect(screen.getByRole('button', { name: 'Reading the photo…' })).toBeDisabled()
    await user.type(box(), 'gold')
    release()
    await waitFor(() => expect(answered).toBe(true))
    await act(async () => {})
    expect(box()).toHaveValue('gold')
  })

  it('takes Attach a photo out when the photo route answers 404, and says the server reads no photos', async () => {
    noPhotos()
    const { user } = renderPage(<Box />)
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    expect(await screen.findByText(`On ${PHONE.name}.`)).toBeInTheDocument()
    await user.upload(screen.getByLabelText('Photo of the label'), PHOTO())
    expect(await screen.findByText('This server reads no photos. Type the code from the label.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Attach a photo' })).toBeNull()
    // The phone's ways stay, so the button does too.
    expect(screen.getByRole('button', { name: 'Scan on my phone' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Scan' })).toBeInTheDocument()
  })

  it('keeps Attach a photo when the decode answers 404 image_not_found: the photo route is there', async () => {
    noDevices()
    server.use(
      http.post('/api/v1/scan/codes', () =>
        HttpResponse.json({ title: 'Not Found', status: 404, detail: 'no such scan photo', reason: 'image_not_found' }, { status: 404 }),
      ),
    )
    const { user } = renderPage(<Box />)
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await user.upload(screen.getByLabelText('Photo of the label'), PHOTO())
    expect(await screen.findByText('The photo did not go through: no such scan photo.')).toBeInTheDocument()
    expect(await attach()).toBeEnabled()
    expect(screen.queryByText('This server reads no photos. Type the code from the label.')).toBeNull()
    expect(screen.queryByText(NOTHING_READS)).toBeNull()
  })

  it('ends a detail that has its own full stop with one full stop', async () => {
    noDevices()
    server.use(
      http.post('/api/v1/scan/codes', () =>
        HttpResponse.json({ title: 'Unprocessable', status: 422, detail: 'The photo is too small.', reason: 'image_too_small' }, { status: 422 }),
      ),
    )
    const { user } = renderPage(<Box />)
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await user.upload(screen.getByLabelText('Photo of the label'), PHOTO())
    expect(await screen.findByText('The photo did not go through: The photo is too small.')).toBeInTheDocument()
  })

  it('says no way to read once when the photo 404 comes first and the devices 404 after it', async () => {
    const { user } = renderPage(<Box />)
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    expect(await screen.findByText(`On ${PHONE.name}.`)).toBeInTheDocument()
    noPhotos()
    await user.upload(screen.getByLabelText('Photo of the label'), PHOTO())
    expect(await screen.findByText('This server reads no photos. Type the code from the label.')).toBeInTheDocument()
    // Close the scanner, then open it again: its phone row reads the devices again and gets a 404.
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    noDevices()
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    expect(await screen.findByText(NOTHING_READS)).toBeInTheDocument()
    expect(screen.queryByText('This server reads no photos. Type the code from the label.')).toBeNull()
  })

  it('hides the button, and says why, once the device reads nothing and core pairs no phones and reads no photos', async () => {
    noDevices()
    noPhotos()
    const { user } = renderPage(<Box />)
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await user.upload(screen.getByLabelText('Photo of the label'), PHOTO())
    expect(await screen.findByText(NOTHING_READS)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Scan' })).toBeNull()
    expect(screen.queryByRole('group', { name: 'Scanner' })).toBeNull()
    expect(screen.queryByText('This server reads no photos. Type the code from the label.')).toBeNull()
    expect(box()).toBeInTheDocument()
  })

  it('starts a new box without the button, and with the sentence why, once another found all three missing', async () => {
    noDevices()
    noPhotos()
    const first = renderPage(<Box />)
    await first.user.click(screen.getByRole('button', { name: 'Scan' }))
    await first.user.upload(screen.getByLabelText('Photo of the label'), PHOTO())
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Scan' })).toBeNull())
    first.unmount()
    renderPage(<Box />)
    expect(box()).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Scan' })).toBeNull()
    expect(screen.getByText(NOTHING_READS)).toBeInTheDocument()
  })

  it('keeps the button on a new box that knows only of the devices 404: the photo still reads', async () => {
    let asked = false
    server.use(
      http.get('/api/v1/devices', () => {
        asked = true
        return NOT_FOUND()
      }),
    )
    const first = renderPage(<Box />)
    await first.user.click(screen.getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(asked).toBe(true))
    await act(async () => {})
    first.unmount()
    const { user } = renderPage(<Box />)
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    expect(await attach()).toBeInTheDocument()
    expect(screen.queryByText(NOTHING_READS)).toBeNull()
  })
})

describe('the scan button with a paired phone (#9030)', () => {
  beforeEach(() => setStepMs(10))
  afterEach(() => resetRealtime())

  function Box() {
    const [value, setValue] = useState('')
    return <ScanQueryBox value={value} fields={[]} onChange={setValue} label="Search spools" placeholder="Search" />
  }
  const box = () => screen.getByRole('combobox', { name: 'Search spools' })

  it('offers the phone on a device that reads nothing itself, and its label scan fills the search box', async () => {
    queueScanCodes([{ format: 'qr_code', text: 'S-7' }])
    const { user } = renderPage(<Box />)
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    expect(await screen.findByText(`On ${PHONE.name}.`)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Scan on my phone' }))
    await waitFor(() => expect(box()).toHaveValue('#7'))
    expect(screen.queryByRole('group', { name: 'Scanner' })).toBeNull()
  })

  it('offers a new spool for a tag the phone taps that no spool holds', async () => {
    const { user } = renderPage(<Box />)
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await user.click(await screen.findByRole('button', { name: 'Tap on my phone' }))
    expect(await screen.findByText('This tag is not on a spool yet.')).toBeInTheDocument()
    expect(box()).toHaveValue('')
  })

  it('offers no new spool for a tag the phone taps whose read names no UID, and says to read it again (#9836)', async () => {
    server.use(
      http.post('/api/v1/filament/tags/reads', () => HttpResponse.json({ next: 'bind_or_create', spool: null, resolved: null, tag: null, decoded: null, draft: null })),
    )
    const { user } = renderPage(<Box />)
    await user.click(screen.getByRole('button', { name: 'Scan' }))
    await user.click(await screen.findByRole('button', { name: 'Tap on my phone' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(NO_TAG_UID)
    expect(screen.queryByText('This tag is not on a spool yet.')).toBeNull()
    expect(box()).toHaveValue('')
  })

  it("opens the spool whose label the phone scans, from the quick find", async () => {
    queueScanCodes([{ format: 'qr_code', text: 'S-7' }])
    const { user } = render('/filament/ledger')
    await user.click(screen.getByRole('button', { name: /Find filament/ }))
    const dialog = await screen.findByRole('dialog')
    await list()
    await user.click(within(dialog).getByRole('button', { name: 'Scan' }))
    await user.click(await within(dialog).findByRole('button', { name: 'Scan on my phone' }))
    await waitFor(() => expect(screen.getByTestId('here').textContent).toBe(`/filament/spools/${spoolId(7)}`))
  })

  it('opens the spool whose tag the phone taps, from the quick find', async () => {
    server.use(
      http.post('/api/v1/filament/tags/reads', async ({ request }) => {
        const body = (await request.clone().json()) as { read_id?: string }
        if (!body.read_id) return undefined
        // Core loads the phone's read: here, spool 3's tag.
        const read = await fetch(new URL('/api/v1/filament/tags/reads', request.url), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ uid: SPOOL_3_TAG, tag_type: null, records: [] }),
        })
        return HttpResponse.json(await read.json())
      }),
    )
    const { user } = render('/filament/ledger')
    await user.click(screen.getByRole('button', { name: /Find filament/ }))
    const dialog = await screen.findByRole('dialog')
    await list()
    await user.click(within(dialog).getByRole('button', { name: 'Scan' }))
    await user.click(await within(dialog).findByRole('button', { name: 'Tap on my phone' }))
    await waitFor(() => expect(screen.getByTestId('here').textContent).toBe(`/filament/spools/${spoolId(3)}`))
  })
})
