import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UnknownSpoolTray } from '../../api/unknownTrays'
import { listUnknownTrays } from '../../api/unknownTrays'
import { spoolId } from '../../mocks/features/filament/seed'
import { resolvePendingOnce, resolveWritesOff, seedUnknownTray } from '../../mocks/features/filament/unknownTrays'
import { resetMockState } from '../../mocks/handlers'
import { server } from '../../mocks/server'
import { NeedsYouContext, type NeedsYou } from '../../lib/needsYou'
import { installCamera } from '../../test/cameraStub'
import { installNdefStub, type NdefStub } from '../../test/ndefStub'
import { renderPage } from '../../test/utils'
import { UnknownSpoolDialog } from './UnknownSpoolDialog'

const RESOLVE = '/api/v1/filament/unknown-trays/:id/resolve'

/** The bodies of every resolve request, read as they leave. */
function recorded() {
  const bodies: unknown[] = []
  server.events.on('request:start', ({ request }) => {
    if (request.method === 'POST' && /\/unknown-trays\/[^/]+\/resolve$/.test(new URL(request.url).pathname)) void request.clone().json().then((body) => bodies.push(body), () => {})
  })
  return bodies
}

const problem = (status: number, code: string | null, detail: string) =>
  HttpResponse.json({ title: detail, status, detail, ...(code ? { code } : {}) }, { status, headers: { 'Content-Type': 'application/problem+json' } })

async function show(change: Partial<UnknownSpoolTray> = {}) {
  seedUnknownTray()
  const listed = (await listUnknownTrays()).trays[0]!
  const tray = { ...listed, ...change }
  const refresh = vi.fn()
  const onResolved = vi.fn()
  const onOpenChange = vi.fn()
  const needs: NeedsYou = { items: [], more: 0, refresh, openSession: null }
  const ui = (now: UnknownSpoolTray, gone = false) => (
    <NeedsYouContext.Provider value={needs}>
      <UnknownSpoolDialog tray={now} gone={gone} open onOpenChange={onOpenChange} onResolved={onResolved} />
    </NeedsYouContext.Provider>
  )
  const { rerender } = renderPage(ui(tray))
  const dialog = await screen.findByRole('dialog', { name: 'Unknown spool in 3DP-31B-598 AMS-A slot 2' })
  return { tray, dialog, refresh, onResolved, onOpenChange, ui, rerender }
}

describe('UnknownSpoolDialog (#7143)', () => {
  beforeEach(() => resetMockState())

  it('links the picked candidate with the typed weight, and sends seen_at as it was listed', async () => {
    const posts = recorded()
    const { tray, dialog, onResolved } = await show()
    // The seeded value has microseconds, which a Date round trip would cut to milliseconds.
    expect(new Date(tray.seen_at).toISOString()).not.toBe(tray.seen_at)
    await userEvent.click(within(dialog).getByRole('radio', { name: /S-9\b/ }))
    await userEvent.type(within(dialog).getByLabelText('Net weight (g)'), '980')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
    expect(posts).toEqual([{ spool_id: spoolId(9), net_weight_g: 980, seen_at: tray.seen_at }])
    expect((posts[0] as { seen_at: string }).seen_at).toBe('2026-11-26T09:30:00.123456Z')
    expect(onResolved.mock.calls[0]?.[0]).toMatchObject({ id: spoolId(9), number: 9, code: 'S-9' })
  })

  it('names the material the printer reports', async () => {
    const { dialog } = await show({ colour_rgba: '#FF0000FF' })
    const description = within(dialog).getByText('The printer reports').parentElement!
    expect(within(description).getByText('PLA')).toBeInTheDocument()
    // The order reads "The printer reports [swatch] PLA".
    expect([...description.children].map((child) => child.getAttribute('data-testid') ?? child.textContent).slice(0, 3)).toEqual([
      'The printer reports',
      'rgba-swatch',
      'PLA',
    ])
    expect(within(dialog).queryByText(/No material reported/)).not.toBeInTheDocument()
  })

  it('says "No material reported" for a tray that nobody set a type for (#8661)', async () => {
    const { dialog } = await show({ material: '', colour_rgba: null })
    expect(within(dialog).getByText('No material reported.')).toBeInTheDocument()
    expect(within(dialog).getByText('No spool is linked to the tray.')).toBeInTheDocument()
    expect(within(dialog).queryByText('The printer reports')).not.toBeInTheDocument()
  })

  it('takes a scanned label URL as a code', async () => {
    const posts = recorded()
    const { dialog, onResolved } = await show()
    const code = within(dialog).getByLabelText('Spool code')
    await userEvent.type(code, 'https://x/x/S-1')
    expect(code).toHaveValue('S-1')
    await userEvent.type(within(dialog).getByLabelText('Net weight (g)'), '640')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
    expect(posts).toHaveLength(1)
    expect(posts[0]).toMatchObject({ code: 'S-1', net_weight_g: 640 })
  })

  it('takes a pasted label URL as a code', async () => {
    const { dialog } = await show()
    const code = within(dialog).getByLabelText('Spool code')
    await userEvent.click(code)
    await userEvent.paste('https://sb.example/x/s-142')
    expect(code).toHaveValue('S-142')
  })

  it('fills the weight from the remain percent when a candidate is picked and the field is empty', async () => {
    const { dialog } = await show({ remain_pct: 50 })
    // Spool #6 has a label weight of 1000 g.
    await userEvent.click(within(dialog).getByRole('radio', { name: /S-6\b/ }))
    expect(within(dialog).getByLabelText('Net weight (g)')).toHaveValue('500')
    // A weight the person typed stays.
    await userEvent.clear(within(dialog).getByLabelText('Net weight (g)'))
    await userEvent.type(within(dialog).getByLabelText('Net weight (g)'), '480')
    await userEvent.click(within(dialog).getByRole('radio', { name: /S-9\b/ }))
    expect(within(dialog).getByLabelText('Net weight (g)')).toHaveValue('480')
  })

  it('says when the tray changed, and reads the list again', async () => {
    server.use(http.post(RESOLVE, () => problem(409, 'tray_changed', 'the tray changed')))
    const { dialog, refresh } = await show()
    await userEvent.click(within(dialog).getByRole('radio', { name: /S-9\b/ }))
    await userEvent.type(within(dialog).getByLabelText('Net weight (g)'), '980')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('This tray changed since the dialog opened. Close it and open it again.')
    expect(refresh).toHaveBeenCalled()
  })

  it('says when no spool has the code', async () => {
    const { dialog, onResolved } = await show()
    await userEvent.type(within(dialog).getByLabelText('Spool code'), 'S-999')
    await userEvent.type(within(dialog).getByLabelText('Net weight (g)'), '500')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('No spool has the code S-999.')
    expect(onResolved).not.toHaveBeenCalled()
  })

  it('says when the spool is archived (the mock answers as Go does)', async () => {
    const { dialog, onResolved } = await show()
    await userEvent.type(within(dialog).getByLabelText('Spool code'), 'S-19')
    await userEvent.type(within(dialog).getByLabelText('Net weight (g)'), '500')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('That spool is archived. Choose a spool that is in use.')
    expect(onResolved).not.toHaveBeenCalled()
  })

  it.each([
    [404, 'spool_missing', 'no spool x', 'That spool does not exist now. Choose another spool.'],
    [409, 'no_ams_kind', 'no kind', 'No location kind is marked AMS, so the tray has no place. Mark one in Filament, Catalog, Location kinds, then try again.'],
    [409, 'tag_clash', 'The tag on AMS-A slot 2 is on S-3.', 'The tag in this tray is on another spool. The tag on AMS-A slot 2 is on S-3.'],
    [422, 'invalid_input', 'net_weight_g: more than 0 and at most 100000', 'The server refused the request: net_weight_g: more than 0 and at most 100000.'],
    [500, null, 'Internal Server Error', 'The server could not link the spool. Try again.'],
  ])('says what a %i %s means', async (status, code, detail, text) => {
    server.use(http.post(RESOLVE, () => problem(status, code, detail)))
    const { dialog, onResolved } = await show()
    await userEvent.type(within(dialog).getByLabelText('Spool code'), 'S-1')
    await userEvent.type(within(dialog).getByLabelText('Net weight (g)'), '500')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(text)
    expect(onResolved).not.toHaveBeenCalled()
  })

  it('says a link that did not answer in time may still finish, and reads the list again', async () => {
    resolvePendingOnce()
    const { dialog, refresh, onResolved } = await show()
    await userEvent.type(within(dialog).getByLabelText('Spool code'), 'S-1')
    await userEvent.type(within(dialog).getByLabelText('Net weight (g)'), '500')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('The link did not finish in time, and it can still finish.')
    expect(refresh).toHaveBeenCalled()
    expect(onResolved).not.toHaveBeenCalled()
  })

  it('points to the slot page when the server has no Temporal for the link', async () => {
    resolveWritesOff()
    const { dialog } = await show()
    await userEvent.type(within(dialog).getByLabelText('Spool code'), 'S-1')
    await userEvent.type(within(dialog).getByLabelText('Net weight (g)'), '500')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
    await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent('New spool from this tray'))
    expect(within(dialog).getByRole('link', { name: 'Open Locations' })).toHaveAttribute('href', '/filament/locations')
  })

  it('says what the server answered, and where to link when it has no such route', async () => {
    server.use(http.post(RESOLVE, () => problem(409, null, 'Something else is in the way.')))
    const { dialog } = await show()
    await userEvent.type(within(dialog).getByLabelText('Spool code'), 'S-1')
    await userEvent.type(within(dialog).getByLabelText('Net weight (g)'), '500')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Something else is in the way.')
    server.use(http.post(RESOLVE, () => problem(404, null, 'Not Found')))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
    await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent('Filament, then Locations'))
    expect(within(dialog).getByRole('alert')).toHaveTextContent('New spool from this tray')
    expect(within(dialog).getByRole('link', { name: 'Open Locations' })).toHaveAttribute('href', '/filament/locations')
  })

  it('needs a weight', async () => {
    const { dialog } = await show()
    const link = within(dialog).getByRole('button', { name: 'Link spool' })
    await userEvent.type(within(dialog).getByLabelText('Spool code'), 'S-1')
    expect(link).toBeDisabled()
    await userEvent.type(within(dialog).getByLabelText('Net weight (g)'), '500')
    expect(link).toBeEnabled()
  })

  it('links to the invoices page and dismisses a tray that is gone', async () => {
    const { dialog, onOpenChange, refresh } = await show()
    expect(within(dialog).getByRole('link', { name: 'Add from an invoice' })).toHaveAttribute('href', '/filament/invoices')
    expect(within(dialog).getByText('Only for a slot that is no longer there; if a spool is still loaded, it comes back on the next report.')).toBeInTheDocument()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    expect(refresh).toHaveBeenCalled()
    expect((await listUnknownTrays()).trays).toEqual([])
  })

  it('keeps the seen_at of the tray as it was opened when a poll changes the listed tray', async () => {
    const posts = recorded()
    const { tray, dialog, onResolved, ui, rerender } = await show()
    // A poll lists the same tray with a newer `seen_at` while the dialog is open.
    rerender(ui({ ...tray, seen_at: '2026-11-26T09:45:00.654321Z' }))
    await userEvent.click(within(dialog).getByRole('radio', { name: /S-9\b/ }))
    await userEvent.type(within(dialog).getByLabelText('Net weight (g)'), '980')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
    expect(posts).toEqual([{ spool_id: spoolId(9), net_weight_g: 980, seen_at: '2026-11-26T09:30:00.123456Z' }])
  })

  it('stays open when the tray is gone, says so, and only closes on Close dialog', async () => {
    const { dialog, onOpenChange, ui, rerender, tray } = await show()
    await userEvent.type(within(dialog).getByLabelText('Spool code'), 'S-1')
    await userEvent.type(within(dialog).getByLabelText('Net weight (g)'), '500')
    rerender(ui(tray, true))
    expect(within(dialog).getByRole('status')).toHaveTextContent('This tray is not waiting any more.')
    expect(within(dialog).getByRole('button', { name: 'Link spool' })).toBeDisabled()
    expect(within(dialog).getByLabelText('Spool code')).toHaveValue('S-1')
    expect(onOpenChange).not.toHaveBeenCalled()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Close dialog' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('submits with Enter from the weight field', async () => {
    const posts = recorded()
    const { dialog, onResolved } = await show()
    await userEvent.type(within(dialog).getByLabelText('Spool code'), 'S-1')
    await userEvent.type(within(dialog).getByLabelText('Net weight (g)'), '640{Enter}')
    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
    expect(posts).toHaveLength(1)
    expect(within(dialog).getByRole('button', { name: 'Link spool' })).toHaveAttribute('type', 'submit')
  })

  it('does not submit with Enter while the weight is missing', async () => {
    const posts = recorded()
    const { dialog, onResolved } = await show()
    await userEvent.type(within(dialog).getByLabelText('Spool code'), 'S-1{Enter}')
    expect(onResolved).not.toHaveBeenCalled()
    expect(posts).toEqual([])
  })
})

describe('UnknownSpoolDialog scans a label (#8723)', () => {
  let camera: ReturnType<typeof installCamera> | null = null
  let nfc: NdefStub | null = null
  beforeEach(() => resetMockState())
  afterEach(() => {
    camera?.restore()
    nfc?.restore()
    camera = null
    nfc = null
  })

  async function scan(dialog: HTMLElement) {
    await userEvent.click(within(dialog).getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(within(dialog).queryByRole('group', { name: 'Scanner' })).not.toBeInTheDocument())
  }

  async function linkWith(dialog: HTMLElement, grams: string) {
    const weight = within(dialog).getByLabelText('Net weight (g)')
    await userEvent.clear(weight)
    await userEvent.type(weight, grams)
    await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
  }

  it.each(['S-36', 's36', 'https://sb.example/x/S-36'])('fills the code field from a camera read of %j', async (text) => {
    camera = installCamera(text)
    const { dialog } = await show()
    await scan(dialog)
    expect(within(dialog).getByLabelText('Spool code')).toHaveValue('S-36')
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument()
  })

  it('fills the code field from an NFC tag', async () => {
    nfc = installNdefStub()
    const { dialog } = await show()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Scan' }))
    await waitFor(() => expect(nfc!.scanning).toBe(true))
    nfc.tap({ serialNumber: '04:aa', records: [{ recordType: 'url', data: new TextEncoder().encode('https://sb.example/x/S-36') }] })
    await waitFor(() => expect(within(dialog).getByLabelText('Spool code')).toHaveValue('S-36'))
  })

  it('picks the candidate an old label names, and sends its spool_id', async () => {
    const posts = recorded()
    camera = installCamera(`scadbuddy:spool:${spoolId(9)}`)
    const { tray, dialog, onResolved } = await show()
    await scan(dialog)
    expect(within(dialog).getByRole('radio', { name: /S-9\b/ })).toBeChecked()
    expect(within(dialog).getByLabelText('Spool code')).toHaveValue('')
    expect(within(dialog).getByRole('status')).toHaveTextContent('Read S-9 from the label.')
    await linkWith(dialog, '500')
    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
    expect(posts).toEqual([{ spool_id: spoolId(9), net_weight_g: 500, seen_at: tray.seen_at }])
  })

  it('sends the spool_id of an old label that no candidate has, and shows no uuid', async () => {
    const posts = recorded()
    camera = installCamera(`scadbuddy:spool:${spoolId(9).toUpperCase()}`)
    const { tray, dialog, onResolved } = await show({ candidates: [] })
    await scan(dialog)
    expect(within(dialog).getByLabelText('Spool code')).toHaveValue('')
    expect(within(dialog).getByRole('status')).toHaveTextContent('Spool from label.')
    await linkWith(dialog, '500')
    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
    expect(posts).toEqual([{ spool_id: spoolId(9), net_weight_g: 500, seen_at: tray.seen_at }])
  })

  it.each([
    ['L-29', 'L-29 is a place, not a spool. Scan the spool’s label.'],
    ['hello', 'This is not a spool label. Scan the spool’s label, or type its code.'],
  ])('refuses a read of %j and changes nothing', async (text, said) => {
    camera = installCamera(text)
    const { dialog } = await show()
    const code = within(dialog).getByLabelText('Spool code')
    await userEvent.type(code, 'S-1')
    await scan(dialog)
    expect(within(dialog).getByRole('alert')).toHaveTextContent(said)
    expect(code).toHaveValue('S-1')
  })

  it('takes a pasted old label by its spool', async () => {
    const posts = recorded()
    const { tray, dialog, onResolved } = await show({ candidates: [] })
    const code = within(dialog).getByLabelText('Spool code')
    await userEvent.click(code)
    await userEvent.paste(`scadbuddy:spool:${spoolId(9)}`)
    expect(code).toHaveValue('')
    expect(within(dialog).getByRole('status')).toHaveTextContent('Spool from label.')
    await linkWith(dialog, '500')
    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
    expect(posts).toEqual([{ spool_id: spoolId(9), net_weight_g: 500, seen_at: tray.seen_at }])
  })

  it('refuses a pasted place code', async () => {
    const { dialog } = await show()
    const code = within(dialog).getByLabelText('Spool code')
    await userEvent.click(code)
    await userEvent.paste('L-29')
    expect(code).toHaveValue('')
    expect(within(dialog).getByRole('alert')).toHaveTextContent('L-29 is a place, not a spool.')
  })

  it('takes an old label that a scanner types, and says a typed place code is no spool', async () => {
    const posts = recorded()
    const { dialog } = await show({ candidates: [] })
    const code = within(dialog).getByLabelText('Spool code')
    await userEvent.type(code, `scadbuddy:spool:${spoolId(9)}`)
    expect(code).toHaveValue('')
    expect(within(dialog).getByRole('status')).toHaveTextContent('Spool from label.')
    await userEvent.type(code, 'L-29')
    await linkWith(dialog, '500')
    expect(within(dialog).getByRole('alert')).toHaveTextContent('L-29 is a place, not a spool. Type the spool’s code.')
    expect(posts).toEqual([])
  })
})
