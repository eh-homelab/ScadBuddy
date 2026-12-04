import { screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { resetRealtime } from '../../lib/realtime'
import { OLD_PHONE, PHONE, setDevices, setStepMs } from '../../mocks/features/devices'
import { setMockSlotTray } from '../../mocks/features/filament/tags'
import { H2C } from '../../mocks/features/printerAmsSlots'
import { setLanLinked } from '../../mocks/features/printers'
import { server } from '../../mocks/server'
import { installNdefStub } from '../../test/ndefStub'
import { renderPage } from '../../test/utils'
import { TagScanPicker } from './TagScanPicker'

afterEach(() => resetRealtime())

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NO_RECORD = 'ScadBuddy read the tag but kept no record of the scan. Try again.'

async function openPicker() {
  const onScan = vi.fn()
  const view = renderPage(<TagScanPicker disabled={false} onScan={onScan} />)
  await view.user.click(screen.getByRole('button', { name: 'Scan' }))
  const popover = await screen.findByRole('dialog', { name: 'Attach a tag scan' })
  return { ...view, onScan, popover }
}

describe('TagScanPicker (#7905)', () => {
  it('offers only the sources that apply: with no callable phone and no Web NFC, it says how to get one', async () => {
    setDevices([OLD_PHONE])
    const { popover } = await openPicker()
    expect(await within(popover).findByText('Pair a phone with the ScadBuddy app, or open this page on a phone with NFC.')).toBeInTheDocument()
    expect(within(popover).getByRole('button', { name: 'Pair a phone' })).toBeInTheDocument()
    expect(within(popover).queryByRole('button', { name: /^Read with/ })).not.toBeInTheDocument()
  })

  it('says the phones could not be read when the devices read fails (500), and offers no pairing', async () => {
    server.use(http.get('*/api/v1/devices', () => HttpResponse.json({ title: 'Internal Server Error', status: 500, detail: 'boom' }, { status: 500 })))
    const { popover } = await openPicker()
    expect(await within(popover).findByText('Could not read your phones.')).toBeInTheDocument()
    expect(within(popover).queryByText(/^Pair a phone with the ScadBuddy app/)).not.toBeInTheDocument()
    expect(within(popover).queryByRole('button', { name: 'Pair a phone' })).not.toBeInTheDocument()
    await waitFor(() => expect(within(popover).queryByText('Looking for sources…')).not.toBeInTheDocument())
  })

  it('offers "Read with this phone" where Web NFC is, and a callable phone by its name', async () => {
    const stub = installNdefStub()
    onTestFinished(() => stub.restore())
    const { popover } = await openPicker()
    expect(await within(popover).findByRole('button', { name: `Read with ${PHONE.name}` })).toBeInTheDocument()
    expect(within(popover).getByRole('button', { name: 'Read with this phone' })).toBeInTheDocument()
    // The offline phone is not a source.
    expect(within(popover).queryByRole('button', { name: `Read with ${OLD_PHONE.name}` })).not.toBeInTheDocument()
    expect(within(popover).queryByText(/^Pair a phone with the ScadBuddy app/)).not.toBeInTheDocument()
  })

  it(`"Read with ${PHONE.name}" runs a call on the phone and gives the read's tag_read_id`, async () => {
    setStepMs(10)
    let answered: { tag_read_id?: string; tag?: { id: string } | null } | undefined
    server.events.on('response:mocked', async ({ request, response }) => {
      if (request.method === 'POST' && new URL(request.url).pathname === '/api/v1/filament/tags/reads') {
        answered = (await response.clone().json()) as typeof answered
      }
    })
    onTestFinished(() => server.events.removeAllListeners())
    const { user, popover, onScan } = await openPicker()
    await user.click(await within(popover).findByRole('button', { name: `Read with ${PHONE.name}` }))
    await waitFor(() => expect(onScan).toHaveBeenCalledTimes(1))
    expect(answered?.tag_read_id).toMatch(UUID)
    expect(answered?.tag?.id).toBeTruthy()
    // The decoder's tag id goes with the ref, so the composer keeps one scan per tag.
    expect(onScan).toHaveBeenCalledWith({ ref: { kind: 'tag_read', id: answered?.tag_read_id }, tagId: answered?.tag?.id })
    // The popover closes with the scan.
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Attach a tag scan' })).not.toBeInTheDocument())
  })

  it('reads a tap on this phone and gives its tag_read_id', async () => {
    const stub = installNdefStub()
    onTestFinished(() => stub.restore())
    const { user, popover, onScan } = await openPicker()
    await user.click(await within(popover).findByRole('button', { name: 'Read with this phone' }))
    expect(await within(popover).findByText('Hold the tag to this phone')).toBeInTheDocument()
    await waitFor(() => expect(stub.scanning).toBe(true))
    const text = new TextEncoder().encode(JSON.stringify({ protocol: 'openspool', version: '1.0', type: 'PLA', color_hex: 'FF0000', brand: 'Generic' }))
    stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [{ recordType: 'mime', mediaType: 'application/json', data: text }] })
    await waitFor(() => expect(onScan).toHaveBeenCalledTimes(1))
    expect(onScan.mock.calls[0]![0]).toEqual({ ref: { kind: 'tag_read', id: expect.stringMatching(UUID) }, tagId: expect.any(String) })
    // Closing the popover stopped the scan.
    await waitFor(() => expect(stub.scanning).toBe(false))
  })

  it("lists the printers' tagged AMS slots and gives the slot read's id, with the read", async () => {
    setLanLinked(H2C)
    const { user, popover, onScan } = await openPicker()
    await user.click(await within(popover).findByRole('button', { name: 'From an AMS slot' }))
    const h2c = await within(popover).findByRole('group', { name: '3DP-31B-598' })
    // Only the slot whose tag the AMS reads (AMS-A slot 1) is offered.
    const slots = await within(h2c).findAllByRole('button')
    expect(slots.map((one) => one.textContent)).toEqual([expect.stringMatching(/^AMS-A slot 1/)])
    // A printer with no LAN link sends no report.
    expect(within(within(popover).getByRole('group', { name: 'Garage' })).getByText('Not linked over the LAN')).toBeInTheDocument()

    await user.click(slots[0]!)
    await waitFor(() => expect(onScan).toHaveBeenCalledTimes(1))
    const scan = onScan.mock.calls[0]![0] as { ref: { kind: string; id: string }; view: { id: string; tag_id: string; source: string; ams_id: number; tray_id: number }; tagId: string }
    expect(scan.ref).toEqual({ kind: 'tag_read', id: expect.stringMatching(UUID) })
    expect(scan.view).toMatchObject({ id: scan.ref.id, source: 'ams', ams_id: 0, tray_id: 0 })
    expect(scan.tagId).toBe(scan.view.tag_id)
  })

  it("shows core's detail when the slot reports no tag (409 no_tag), and gives nothing", async () => {
    setLanLinked(H2C)
    setMockSlotTray(H2C, 0, 0, '', '')
    const { user, popover, onScan } = await openPicker()
    await user.click(await within(popover).findByRole('button', { name: 'From an AMS slot' }))
    await user.click(await within(popover).findByRole('button', { name: /^AMS-A slot 1/ }))
    expect(await within(popover).findByRole('alert')).toHaveTextContent('the AMS tray reports no tag')
    expect(onScan).not.toHaveBeenCalled()
  })

  it("says what to do when ScadBuddy does not know the slot's tag (404 tag_not_found), and gives nothing", async () => {
    setLanLinked(H2C)
    setMockSlotTray(H2C, 0, 0, '00000000000000000000000000000ABC', '')
    const { user, popover, onScan } = await openPicker()
    await user.click(await within(popover).findByRole('button', { name: 'From an AMS slot' }))
    await user.click(await within(popover).findByRole('button', { name: /^AMS-A slot 1/ }))
    expect(await within(popover).findByRole('alert')).toHaveTextContent("ScadBuddy does not know this slot's tag yet. Read it with a phone first, or add its spool.")
    expect(within(popover).getByRole('alert')).not.toHaveTextContent("no tag has the tray's tray UUID or UID")
    expect(onScan).not.toHaveBeenCalled()
  })

  it('says no record was kept when the answer has no tag_read_id, and gives nothing', async () => {
    setStepMs(10)
    server.use(http.post('*/api/v1/filament/tags/reads', () => HttpResponse.json({ next: 'bind_or_create', spool: null, tag: null, decoded: null, draft: null })))
    const { user, popover, onScan } = await openPicker()
    await user.click(await within(popover).findByRole('button', { name: `Read with ${PHONE.name}` }))
    expect(await within(popover).findByRole('alert')).toHaveTextContent(NO_RECORD)
    expect(onScan).not.toHaveBeenCalled()
  })

  it('stops the open call when Escape closes the popover', async () => {
    setStepMs(10_000)
    const cancels: string[] = []
    server.events.on('request:start', ({ request }) => {
      if (request.method === 'POST' && request.url.endsWith('/cancel')) cancels.push(request.url)
    })
    onTestFinished(() => server.events.removeAllListeners())
    const { user, popover } = await openPicker()
    await user.click(await within(popover).findByRole('button', { name: `Read with ${PHONE.name}` }))
    await within(popover).findByText('Hold the tag to the back of the phone.')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Attach a tag scan' })).not.toBeInTheDocument())
    await waitFor(() => expect(cancels).toHaveLength(1))
  })
})
