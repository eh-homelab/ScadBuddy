import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { bulkArchiveSpools, getSpool, listSpools } from '../../api/filament'
import type { UnknownSpoolTray } from '../../api/unknownTrays'
import { listUnknownTrays } from '../../api/unknownTrays'
import { seedHomeReturn } from '../../mocks/features/filament'
import { spoolId } from '../../mocks/features/filament/seed'
import { seedSlotOffer } from '../../mocks/features/filament/spoolOffers'
import { resolvePendingOnce, resolveWritesOff, seedUnknownTray, type SeededTrayKind } from '../../mocks/features/filament/unknownTrays'
import type { PrinterRow } from '../../api/types'
import { amsSent, setAmsLoaded, setAmsTrayNow } from '../../mocks/features/printerAmsSlots'
import { initialPrinters, setLanLinked } from '../../mocks/features/printers'
import { resetMockState } from '../../mocks/handlers'
import { server } from '../../mocks/server'
import { NeedsYouContext, type NeedsYou } from '../../lib/needsYou'
import { getToasts } from '../../lib/toast'
import { NO_MATERIAL } from '../../lib/unknownSpools'
import { installNdefStub, type NdefStub } from '../../test/ndefStub'
import { NeedsYouHarness } from '../../test/needsYou'
import { renderPage } from '../../test/utils'
import { NeedsYouList } from '../activity/NeedsYou'
import { UnknownSpoolDialog } from './UnknownSpoolDialog'

const RESOLVE = '/api/v1/filament/unknown-trays/:id/resolve'

const OPENSPOOL_PLA = new TextEncoder().encode('{"protocol":"openspool","version":"1.0","type":"PLA","color_hex":"FFAABB","brand":"Generic","min_temp":"220","max_temp":"240"}')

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

async function show(change: Partial<UnknownSpoolTray> = {}, kind?: SeededTrayKind) {
  seedUnknownTray(kind)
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

/** Names the spool by its code, the Scan way of `IdentifySpool`, and waits until the dialog has it. */
async function byCode(dialog: HTMLElement, code: string) {
  await userEvent.click(within(dialog).getByRole('radio', { name: 'Scan a label, barcode or tag' }))
  await userEvent.type(within(dialog).getByLabelText('Spool code'), `${code}{Enter}`)
  // Wait for the line to name the code's spool: an earlier pick's line can be on screen meanwhile.
  const spool = /S-\d+$/.exec(code)![0]
  await waitFor(() => expect(within(dialog).getByRole('status', { name: 'What happens' })).toHaveTextContent(new RegExp(`\\b${spool}\\b`)))
}

/** Opens "Pick by hand" and gives the list of every spool once it has rows. */
async function byHand(dialog: HTMLElement) {
  await userEvent.click(within(dialog).getByRole('radio', { name: 'Pick by hand' }))
  const list = await within(dialog).findByRole('radiogroup', { name: 'Spools' })
  await waitFor(() => expect(within(list).getAllByRole('radio').length).toBeGreaterThan(0))
  return list
}

/** The codes of the rows a list shows, in order. */
const codes = (list: HTMLElement) =>
  within(list)
    .queryAllByRole('radio')
    .map((row) => /S-\d+/.exec((row as HTMLButtonElement).labels?.[0]?.textContent ?? '')?.[0])

/** The method and path of every request, as they leave. */
function requests() {
  const sent: string[] = []
  server.events.on('request:start', ({ request }) => void sent.push(`${request.method} ${new URL(request.url).pathname}`))
  return sent
}

describe('UnknownSpoolDialog (#7143)', () => {
  beforeEach(() => resetMockState())

  it('links the picked candidate with the typed weight, and sends seen_at as it was listed', async () => {
    const posts = recorded()
    const { tray, dialog, onResolved } = await show()
    // The seeded value has microseconds, which a Date round trip would cut to milliseconds.
    expect(new Date(tray.seen_at).toISOString()).not.toBe(tray.seen_at)
    await userEvent.click(within(dialog).getByRole('radio', { name: /S-9\b/ }))
    await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '980')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
    expect(posts).toEqual([{ spool_id: spoolId(9), reading_g: 980, seen_at: tray.seen_at }])
    expect((posts[0] as { seen_at: string }).seen_at).toBe('2026-11-26T09:30:00.123456Z')
    expect(onResolved.mock.calls[0]?.[0]).toMatchObject({ id: spoolId(9), number: 9, code: 'S-9' })
  })

  it.each([
    ['a skipped configure', { outcome: 'skipped', code: 'printer_busy', detail: 'H2C is printing.' }, 'H2C is printing.'],
    ['a configure the printer did not confirm', { outcome: 'unconfirmed' }, 'Check the tray on the printer.'],
  ])('says that the spool is linked but its slot is not set up, for %s (#11774)', async (_, configure, detail) => {
    server.use(http.post(RESOLVE, () => HttpResponse.json({ id: spoolId(9), number: 9, code: 'S-9', location_id: null, configure })))
    const { dialog, onResolved } = await show()
    await userEvent.click(within(dialog).getByRole('radio', { name: /S-9\b/ }))
    await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '980')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(getToasts().map((toast) => toast.detail)).toContain(detail))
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

  it('fills the scale reading from the remain percent and the empty weight when a candidate is picked and the field is empty (#8760)', async () => {
    const { dialog } = await show({ remain_pct: 50 })
    // Spool #9 holds 1000 g on a 180 g cardboard spool: half of it weighs 680 g on the scale.
    await userEvent.click(within(dialog).getByRole('radio', { name: /S-9\b/ }))
    expect(within(dialog).getByLabelText('Weight on the scale (g)')).toHaveValue('680')
    expect(within(dialog).getByText('The whole spool as it goes into the AMS.')).toBeInTheDocument()
    expect(within(dialog).getByText('The empty spool weighs 180 g; it is taken off the reading.')).toBeInTheDocument()
    // A weight the person typed stays.
    await userEvent.clear(within(dialog).getByLabelText('Weight on the scale (g)'))
    await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '480')
    await userEvent.click(within(dialog).getByRole('radio', { name: /S-10\b/ }))
    expect(within(dialog).getByLabelText('Weight on the scale (g)')).toHaveValue('480')
  })

  it("fills the reading again from the new spool's weights when the field holds only the last prefill", async () => {
    const { dialog } = await show({ remain_pct: 50 })
    await userEvent.click(within(dialog).getByRole('radio', { name: /S-9\b/ }))
    expect(within(dialog).getByLabelText('Weight on the scale (g)')).toHaveValue('680')
    // Spool #10 has a label weight of 500 g on a 180 g cardboard spool.
    await userEvent.click(within(dialog).getByRole('radio', { name: /S-10\b/ }))
    expect(within(dialog).getByLabelText('Weight on the scale (g)')).toHaveValue('430')
    // Spool #6 has no empty weight: no prefill.
    await userEvent.click(within(dialog).getByRole('radio', { name: /S-6\b/ }))
    expect(within(dialog).getByLabelText('Weight on the scale (g)')).toHaveValue('')
    expect(within(dialog).getByRole('alert')).toHaveTextContent('ScadBuddy knows no empty weight for S-6')
  })

  it('prefills the reading of a spool named by its code from its insert (#8760)', async () => {
    const { dialog } = await show({ remain_pct: 50 })
    await byCode(dialog, 'S-1')
    await waitFor(() => expect(within(dialog).getByLabelText('Weight on the scale (g)')).toHaveValue('750'))
  })

  it('links no earlier pick while the named spool\'s empty weight is read (#8766 review)', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    server.use(
      http.get('/api/v1/filament/catalog/insert-types', async () => {
        await gate
        return undefined
      }),
    )
    const posts = recorded()
    const { dialog } = await show()
    await userEvent.click(within(dialog).getByRole('radio', { name: /S-6\b/ }))
    await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '500')
    expect(within(dialog).getByRole('status', { name: 'What happens' })).toHaveTextContent('S-6')
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Scan a label, barcode or tag' }))
    await userEvent.type(within(dialog).getByLabelText('Spool code'), 'S-1{Enter}')
    // S-1 is named, but its empty weight is not read yet: S-6 is not the target any more.
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Link spool' })).toBeDisabled())
    release()
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Link spool' })).toBeEnabled())
    await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
    await waitFor(() => expect(posts).toHaveLength(1))
    expect(posts[0]).toMatchObject({ spool_id: spoolId(1) })
  })

  it('says nothing of the empty weight when the insert catalog cannot be read (#8766 review)', async () => {
    server.use(http.get('/api/v1/filament/catalog/insert-types', () => problem(503, 'unavailable', 'down')))
    const { dialog } = await show()
    await byCode(dialog, 'S-1')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(within(dialog).queryByText(/knows no empty weight/)).toBeNull()
    expect(within(dialog).queryByText(/The empty spool weighs/)).toBeNull()
    expect(within(dialog).getByRole('button', { name: 'Link spool' })).toBeDisabled()
  })

  it('offers the filament-left choice at once for a spool known to have no empty weight, and sends no reading (#8832)', async () => {
    const posts = recorded()
    const { tray, dialog, onResolved } = await show()
    await userEvent.click(within(dialog).getByRole('radio', { name: /S-6\b/ }))
    const alert = within(dialog).getByRole('alert')
    expect(alert).toHaveTextContent('ScadBuddy knows no empty weight for S-6, so it cannot take the spool off the reading.')
    expect(within(alert).getByRole('link', { name: 'Set the empty weight of S-6' })).toHaveAttribute('href', `/filament/spools/${spoolId(6)}`)
    expect(within(dialog).getByRole('status', { name: 'What happens' })).toHaveTextContent('Link with … g of filament links S-6 to this tray.')
    // Enter in the field submits the form: the guard sends nothing, and Link spool cannot be clicked.
    await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '500{Enter}')
    expect(within(dialog).getByRole('button', { name: 'Link spool' })).toBeDisabled()
    expect(posts).toEqual([])
    expect(onResolved).not.toHaveBeenCalled()
    await userEvent.click(within(alert).getByRole('button', { name: 'Link with 500 g of filament' }))
    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
    expect(posts).toEqual([{ spool_id: spoolId(6), net_weight_g: 500, seen_at: tray.seen_at }])
  })

  it('names the filament button for an archived spool known to have no empty weight (#8880)', async () => {
    await bulkArchiveSpools([spoolId(6)], true)
    const { dialog } = await show()
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Scan a label, barcode or tag' }))
    await userEvent.type(within(dialog).getByLabelText('Spool code'), 'S-6{Enter}')
    await waitFor(() =>
      expect(within(dialog).getByRole('status', { name: 'What happens' })).toHaveTextContent(
        'S-6 is archived. Link with … g of filament restores it, then links it to this tray.',
      ),
    )
  })

  it('still sends the reading when the insert catalog cannot be read, and offers the choice on a 422 (#8832)', async () => {
    server.use(
      http.get('/api/v1/filament/catalog/insert-types', () => problem(503, 'unavailable', 'down')),
      http.post(RESOLVE, () => problem(422, 'no_empty_weight', 'S-1 has no empty weight.')),
    )
    const posts = recorded()
    const { dialog } = await show()
    await byCode(dialog, 'S-1')
    expect(within(dialog).queryByRole('alert')).toBeNull()
    await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '500')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
    expect(await within(dialog).findByRole('button', { name: 'Link with 500 g of filament' })).toBeInTheDocument()
    expect(posts).toMatchObject([{ spool_id: spoolId(1), reading_g: 500 }])
  })

  it('says when the tray changed, and reads the list again', async () => {
    server.use(http.post(RESOLVE, () => problem(409, 'tray_changed', 'the tray changed')))
    const { dialog, refresh } = await show()
    await userEvent.click(within(dialog).getByRole('radio', { name: /S-9\b/ }))
    await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '980')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('This tray changed since the dialog opened. Close it and open it again.')
    expect(refresh).toHaveBeenCalled()
  })

  it('says when no spool has the code, and links nothing', async () => {
    const { dialog } = await show()
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Scan a label, barcode or tag' }))
    await userEvent.type(within(dialog).getByLabelText('Spool code'), 'S-999{Enter}')
    expect(await within(dialog).findByText('No spool has the code S-999.')).toBeInTheDocument()
    await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '500')
    expect(within(dialog).getByRole('button', { name: 'Link spool' })).toBeDisabled()
  })

  it('says when the server refuses an archived spool', async () => {
    server.use(http.post(RESOLVE, () => problem(409, 'spool_archived', 'That spool is archived.')))
    const { dialog, onResolved } = await show()
    await userEvent.click(within(dialog).getByRole('radio', { name: /S-9\b/ }))
    await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '500')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('That spool is archived now. Turn on Show archived in Pick by hand and pick it again. Link spool restores it.')
    expect(onResolved).not.toHaveBeenCalled()
  })

  it.each([
    [404, 'spool_missing', 'no spool x', 'That spool does not exist now. Choose another spool.'],
    [409, 'no_ams_kind', 'no kind', 'No location kind is marked AMS, so the tray has no place. Mark one in Filament, Catalog, Location kinds, then try again.'],
    [409, 'tag_clash', 'The tag on AMS-A slot 2 is on S-3.', 'The tag in this tray is on another spool. The tag on AMS-A slot 2 is on S-3.'],
    [422, 'invalid_input', 'reading_g: more than 0 and at most 100000', 'The server refused the request: reading_g: more than 0 and at most 100000.'],
    [422, 'reading_below_empty', "The reading is below the spool's empty weight.", 'The number is less than the empty spool weighs. Weigh the whole spool, as it goes into the AMS.'],
    [500, null, 'Internal Server Error', 'The server could not link the spool. Try again.'],
  ])('says what a %i %s means', async (status, code, detail, text) => {
    server.use(http.post(RESOLVE, () => problem(status, code, detail)))
    const { dialog, onResolved } = await show()
    await byCode(dialog, 'S-1')
    await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '500')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(text)
    expect(onResolved).not.toHaveBeenCalled()
  })

  it('says a link that did not answer in time may still finish, and reads the list again', async () => {
    resolvePendingOnce()
    const { dialog, refresh, onResolved } = await show()
    await byCode(dialog, 'S-1')
    await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '500')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('The link did not finish in time, and it can still finish.')
    expect(refresh).toHaveBeenCalled()
    expect(onResolved).not.toHaveBeenCalled()
  })

  it('points to the slot page when the server has no Temporal for the link', async () => {
    resolveWritesOff()
    const { dialog } = await show()
    await byCode(dialog, 'S-1')
    await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '500')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
    await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent('New spool from this tray'))
    expect(within(dialog).getByRole('link', { name: 'Open Locations' })).toHaveAttribute('href', '/filament/locations')
  })

  it('says what the server answered, and where to link when it has no such route', async () => {
    server.use(http.post(RESOLVE, () => problem(409, null, 'Something else is in the way.')))
    const { dialog } = await show()
    await byCode(dialog, 'S-1')
    await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '500')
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
    await byCode(dialog, 'S-1')
    expect(link).toBeDisabled()
    await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '500')
    expect(link).toBeEnabled()
  })

  it('links to the invoices page and dismisses a tray that is gone', async () => {
    const { dialog, onOpenChange, refresh } = await show()
    expect(within(dialog).getByRole('link', { name: 'Add from an invoice' })).toHaveAttribute('href', '/inventory/invoices')
    expect(within(dialog).getByText('Dismiss is only for a slot that is no longer there. If a spool is still loaded, the slot comes back on the next report.')).toBeInTheDocument()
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
    await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '980')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
    expect(posts).toEqual([{ spool_id: spoolId(9), reading_g: 980, seen_at: '2026-11-26T09:30:00.123456Z' }])
  })

  it('stays open when the tray is gone, says so, and only closes on Close dialog', async () => {
    const { dialog, onOpenChange, ui, rerender, tray } = await show()
    await byCode(dialog, 'S-1')
    await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '500')
    rerender(ui(tray, true))
    expect(within(dialog).getByText(/This tray is not waiting any more\./)).toHaveAttribute('role', 'status')
    expect(within(dialog).getByRole('button', { name: 'Link spool' })).toBeDisabled()
    expect(within(dialog).getByText(/Link spool links/)).toHaveTextContent('Link spool links S-1 to this tray.')
    expect(onOpenChange).not.toHaveBeenCalled()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Close dialog' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('submits with Enter from the weight field', async () => {
    const posts = recorded()
    const { dialog, onResolved } = await show()
    await byCode(dialog, 'S-1')
    await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '640{Enter}')
    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
    expect(posts).toHaveLength(1)
    expect(within(dialog).getByRole('button', { name: 'Link spool' })).toHaveAttribute('type', 'submit')
  })

  it('does not submit with Enter while the weight is missing', async () => {
    const posts = recorded()
    const { dialog, onResolved } = await show()
    await byCode(dialog, 'S-1')
    await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '{Enter}')
    expect(onResolved).not.toHaveBeenCalled()
    expect(posts).toEqual([])
  })

  describe('the spool picker (#8699)', () => {
    it('shows the suggested candidates first, then the other ways to name a spool', async () => {
      const { dialog } = await show()
      const suggested = within(dialog).getByRole('radiogroup', { name: 'Suggested' })
      const ways = within(dialog).getByRole('radiogroup', { name: 'How do you name the spool?' })
      expect(within(suggested).getAllByRole('radio').length).toBeGreaterThan(0)
      expect(suggested.compareDocumentPosition(ways) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(within(dialog).getByRole('heading', { name: 'Another spool' })).toBeInTheDocument()
    })

    it('links a spool named by a scanned code, and a suggested pick and a code replace each other', async () => {
      const posts = recorded()
      const { dialog, onResolved, tray } = await show()
      await byCode(dialog, 'https://x/x/S-1')
      expect(within(dialog).getByText(/Link spool links/)).toHaveTextContent('Link spool links S-1 to this tray.')
      await userEvent.click(within(dialog).getByRole('radio', { name: /S-9\b/ }))
      expect(within(dialog).getByText(/Link spool links/)).toHaveTextContent('Link spool links S-9 to this tray.')
      // The pick started the other ways afresh: no way is chosen, so the code field is gone.
      expect(within(dialog).queryByLabelText('Spool code')).toBeNull()
      await byCode(dialog, 'S-1')
      expect(within(within(dialog).getByRole('radiogroup', { name: 'Suggested' })).getByRole('radio', { name: /S-9\b/ })).toHaveAttribute('aria-checked', 'false')
      await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '640')
      await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
      await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
      expect(posts).toEqual([{ spool_id: spoolId(1), reading_g: 640, seen_at: tray.seen_at }])
    })

    it('narrows the list by the search box', async () => {
      const { dialog } = await show()
      const list = await byHand(dialog)
      const all = codes(list).length
      expect(all).toBeGreaterThan(1)
      await userEvent.type(within(dialog).getByRole('searchbox', { name: 'Find a spool' }), 'teal')
      await waitFor(() => expect(codes(list)).toEqual(['S-6']))
      expect(within(dialog).getByText(/spools match\./)).toHaveTextContent(`1 of ${all} spools match.`)
    })

    it('narrows the list by material and by where the spool is', async () => {
      const { dialog } = await show()
      const list = await byHand(dialog)
      const material = within(dialog).getByRole('group', { name: 'Material' })
      await userEvent.click(within(material).getByRole('button', { name: 'TPU' }))
      await waitFor(() => expect(codes(list)).toEqual(['S-10']))
      await userEvent.click(within(material).getByRole('button', { name: 'All' }))
      const where = await within(dialog).findByRole('group', { name: 'Where' })
      await userEvent.click(within(where).getByRole('button', { name: 'In a tray' }))
      await waitFor(() => expect(codes(list)).toEqual(['S-4', 'S-8']))
      await userEvent.click(within(where).getByRole('button', { name: 'No place' }))
      await waitFor(() => expect(codes(list)).toContain('S-6'))
      expect(codes(list)).not.toContain('S-1')
    })

    it('shows the details of the picked spool only, outside the list', async () => {
      const { dialog } = await show()
      const list = await byHand(dialog)
      // The list holds only radios: one tab stop.
      expect(within(list).queryAllByRole('button')).toEqual([])
      expect(within(dialog).queryByRole('button', { name: /^Details of/ })).toBeNull()
      await userEvent.click(within(list).getByRole('radio', { name: /^S-7\b/ }))
      const details = within(dialog).getByRole('button', { name: 'Details of S-7' })
      expect(details).toHaveAttribute('aria-expanded', 'false')
      await userEvent.click(details)
      expect(details).toHaveAttribute('aria-expanded', 'true')
      expect(within(dialog).getByText('Pulled from Bambuddy spool 41.')).toBeInTheDocument()
      expect(within(dialog).getByText('No type yet')).toBeInTheDocument()
      // Another pick shows that spool's details in the same place.
      await userEvent.click(within(list).getByRole('radio', { name: /^S-6\b/ }))
      expect(within(dialog).queryByRole('button', { name: 'Details of S-7' })).toBeNull()
      expect(within(dialog).getByRole('button', { name: 'Details of S-6' })).toHaveAttribute('aria-expanded', 'true')
      expect(within(dialog).queryByText('Pulled from Bambuddy spool 41.')).toBeNull()
    })

    it('shows the archived spools only with Show archived, and marks them', async () => {
      const { dialog } = await show()
      const list = await byHand(dialog)
      expect(codes(list)).not.toContain('S-19')
      await userEvent.click(within(dialog).getByRole('switch', { name: 'Show archived' }))
      await waitFor(() => expect(codes(list)).toContain('S-19'))
      expect(within(list).getByRole('radio', { name: /S-19\b.*Archived/ })).toBeInTheDocument()
    })

    it('restores an archived spool, then links it', async () => {
      const posts = recorded()
      const sent = requests()
      const { dialog, onResolved, tray } = await show()
      const list = await byHand(dialog)
      await userEvent.click(within(dialog).getByRole('switch', { name: 'Show archived' }))
      await userEvent.click(await within(list).findByRole('radio', { name: /S-19\b/ }))
      expect(await within(dialog).findByText(/is archived\./)).toHaveTextContent('S-19 is archived. Link spool restores it, then links it to this tray.')
      await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '500')
      await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
      await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
      const restore = sent.indexOf('POST /api/v1/filament/spools/bulk-restore')
      const resolve = sent.findIndex((line) => /\/unknown-trays\/[^/]+\/resolve$/.test(line))
      expect(restore).toBeGreaterThanOrEqual(0)
      expect(restore).toBeLessThan(resolve)
      expect(posts).toEqual([{ spool_id: spoolId(19), reading_g: 500, seen_at: tray.seen_at }])
    })

    it('links nothing when the restore fails, and says why', async () => {
      server.use(http.post('/api/v1/filament/spools/bulk-restore', () => problem(409, 'invalid_input', 'spool_ids: not valid')))
      const posts = recorded()
      const { dialog, onResolved } = await show()
      const list = await byHand(dialog)
      await userEvent.click(within(dialog).getByRole('switch', { name: 'Show archived' }))
      await userEvent.click(await within(list).findByRole('radio', { name: /S-19\b/ }))
      // The pick names its spool once the spool is read.
      await within(dialog).findByText(/is archived\./)
      await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '500')
      await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
      expect(await within(dialog).findByRole('alert')).toHaveTextContent('ScadBuddy could not restore the spool: spool_ids: not valid')
      expect(onResolved).not.toHaveBeenCalled()
      expect(posts).toEqual([])
    })

    it('restores an archived spool once when the reading becomes the filament left (#8766 review)', async () => {
    let first = true
    server.use(
      http.post(RESOLVE, () => {
        if (!first) return undefined
        first = false
        return problem(422, 'no_empty_weight', 'S-19 has no empty weight.')
      }),
    )
    const sent = requests()
    const { dialog, onResolved } = await show()
    await byCode(dialog, 'S-19')
    await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '500')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Link with 500 g of filament' }))
    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
    expect(sent.filter((line) => line === 'POST /api/v1/filament/spools/bulk-restore')).toHaveLength(1)
  })

  it('says the spool is restored but not linked when the link fails after the restore', async () => {
      server.use(http.post(RESOLVE, () => problem(409, 'tag_clash', 'The tag on AMS-A slot 2 is on S-3.')))
      const sent = requests()
      const { dialog, onResolved } = await show()
      await byCode(dialog, 'S-19')
      await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '500')
      await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        'S-19 is restored, but it is not linked to the tray. The tag in this tray is on another spool. The tag on AMS-A slot 2 is on S-3.',
      )
      expect(onResolved).not.toHaveBeenCalled()
      // The target is in use now: the next Link spool does not restore again.
      expect(within(dialog).getByText(/Link spool links/)).toHaveTextContent('Link spool links S-19 to this tray.')
      expect(sent.filter((line) => line === 'POST /api/v1/filament/spools/bulk-restore')).toHaveLength(1)
    })

    it('names an archived spool by its code, and restores it before the link', async () => {
      const sent = requests()
      const { dialog, onResolved } = await show()
      await byCode(dialog, 'S-19')
      expect(within(dialog).getByText(/is archived\./)).toHaveTextContent('S-19 is archived.')
      await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '500')
      await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
      await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
      expect(sent).toContain('POST /api/v1/filament/spools/bulk-restore')
    })

    describe('with Web NFC', () => {
      let stub: NdefStub
      beforeEach(() => {
        stub = installNdefStub()
      })
      afterEach(() => stub.restore())

      it('links the spool a tapped tag is on', async () => {
        const posts = recorded()
        const { dialog, onResolved, tray } = await show()
        await userEvent.click(within(dialog).getByRole('radio', { name: 'Scan a label, barcode or tag' }))
        await waitFor(() => expect(stub.scanning).toBe(true))
        stub.tap({ serialNumber: '04:a1:b2:c3:d4:e5:f6', records: [] })
        expect(await within(dialog).findByText(/Link spool links/)).toHaveTextContent('Link spool links S-3 to this tray.')
        await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '900')
        await userEvent.click(within(dialog).getByRole('button', { name: 'Link spool' }))
        await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
        expect(posts).toEqual([{ spool_id: spoolId(3), reading_g: 900, seen_at: tray.seen_at }])
      })

      it('makes a spool from a new tag, then links it', async () => {
        const posts = recorded()
        const { dialog, onResolved } = await show()
        await userEvent.click(within(dialog).getByRole('radio', { name: 'Scan a label, barcode or tag' }))
        await waitFor(() => expect(stub.scanning).toBe(true))
        stub.tap({ serialNumber: '04:77:66:55:44:33:22', records: [{ recordType: 'mime', mediaType: 'application/json', data: OPENSPOOL_PLA }] })
        const before = (await listSpools({ includeArchived: true })).map((spool) => spool.id)
        await userEvent.click(await within(dialog).findByRole('button', { name: 'Make a spool from this tag' }))
        // A spool made from a tag has no insert, so no empty weight: the number is linked as the filament (#8760).
        await within(dialog).findByText(/Link with … g of filament links/)
        await userEvent.type(within(dialog).getByLabelText('Weight on the scale (g)'), '1000')
        expect(within(dialog).getByRole('button', { name: 'Link spool' })).toBeDisabled()
        await userEvent.click(await within(dialog).findByRole('button', { name: 'Link with 1000 g of filament' }))
        await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
        const sentId = (posts[0] as { spool_id: string }).spool_id
        expect(sentId).toMatch(/^[0-9a-f-]{36}$/)
        expect(before).not.toContain(sentId)
      })

      it('keeps a suggestion picked while a spool made from a tag was still on its way', async () => {
        let release!: () => void
        const held = new Promise<void>((resolve) => (release = resolve))
        // Holds the create, then falls through to the mock's own handler.
        server.use(
          http.post('/api/v1/filament/spools', async () => {
            await held
          }),
        )
        const { dialog } = await show()
        await userEvent.click(within(dialog).getByRole('radio', { name: 'Scan a label, barcode or tag' }))
        await waitFor(() => expect(stub.scanning).toBe(true))
        stub.tap({ serialNumber: '04:77:66:55:44:33:23', records: [{ recordType: 'mime', mediaType: 'application/json', data: OPENSPOOL_PLA }] })
        const make = await within(dialog).findByRole('button', { name: 'Make a spool from this tag' })
        const before = (await listSpools({ includeArchived: true })).length
        await userEvent.click(make)
        await userEvent.click(within(dialog).getByRole('radio', { name: /S-9\b/ }))
        expect(within(dialog).getByText(/Link spool links/)).toHaveTextContent('Link spool links S-9 to this tray.')
        const binds: string[] = []
        const onMocked = ({ request }: { request: Request }) => {
          if (request.method === 'POST' && new URL(request.url).pathname === '/api/v1/filament/tags/reads') binds.push(request.url)
        }
        server.events.on('response:mocked', onMocked)
        onTestFinished(() => server.events.removeListener('response:mocked', onMocked))
        release()
        // The create and the bind go through, and the made spool names nothing.
        await waitFor(() => expect(binds).toHaveLength(1))
        expect((await listSpools({ includeArchived: true })).length).toBe(before + 1)
        expect(within(dialog).getByText(/Link spool links/)).toHaveTextContent('Link spool links S-9 to this tray.')
        expect(within(within(dialog).getByRole('radiogroup', { name: 'Suggested' })).getByRole('radio', { name: /S-9\b/ })).toHaveAttribute('aria-checked', 'true')
      })
    })
  })

  describe('Read the tag again (#8758)', () => {
    const [h2cRow] = initialPrinters() as [PrinterRow]
    beforeEach(() => {
      setLanLinked(h2cRow.id)
      setAmsLoaded(null)
      setAmsTrayNow(null)
    })

    it('offers it for a Bambu tag whose type the AMS has not read yet (#8819)', async () => {
      const { tray, dialog } = await show({ printer_id: h2cRow.id }, 'untyped-tag')
      expect(tray.material).toBe('')
      expect(tray.tag_read).toBe(false)
      // The dialog says the tray has no type and names no material (#8661).
      expect(within(dialog).getByText(`${NO_MATERIAL}.`)).toBeInTheDocument()
      expect(within(dialog).queryByText('The printer reports')).toBeNull()
      expect(await within(dialog).findByRole('button', { name: 'Read the tag again' })).toBeEnabled()
    })

    it('asks, then sends the AMS slot refresh, and says what happens next', async () => {
      const { dialog } = await show({ printer_id: h2cRow.id })
      const user = userEvent.setup()
      await user.click(await within(dialog).findByRole('button', { name: 'Read the tag again' }))
      const ask = await screen.findByRole('alertdialog')
      expect(ask).toHaveTextContent(`Read the tag again AMS-A slot 2 on 3DP-31B-598?`)
      expect(amsSent()).toEqual([])
      await user.click(within(ask).getByRole('button', { name: 'Read the tag' }))
      expect(await within(dialog).findByText(/The AMS reads the tag in AMS-A slot 2 now\. When it reads a Bambu tag, ScadBuddy names the spool on the next report/)).toBeInTheDocument()
      expect(amsSent()).toEqual(['refresh 0/1'])
    })

    it('is off while the hotend is loaded, as Settings has it', async () => {
      setAmsLoaded(0)
      const { dialog } = await show({ printer_id: h2cRow.id })
      expect(await within(dialog).findByRole('button', { name: 'Read the tag again' })).toBeDisabled()
      expect(within(dialog).getByText('Unload the hotend to read a tag again.')).toBeInTheDocument()
    })

    it('is not offered for a tray whose tag the AMS read', async () => {
      const { dialog } = await show({ printer_id: h2cRow.id, tag_read: true })
      await within(dialog).findByLabelText('Weight on the scale (g)')
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(within(dialog).queryByRole('button', { name: 'Read the tag again' })).toBeNull()
    })

    it('asks for no AMS view of a tray whose tag the AMS read', async () => {
      const sent = requests()
      const { dialog } = await show({ printer_id: h2cRow.id, tag_read: true })
      await within(dialog).findByLabelText('Weight on the scale (g)')
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(sent.filter((one) => one.endsWith('/ams'))).toEqual([])
    })

    it('reads the AMS again when the tab shows again, so the line follows the hotend', async () => {
      const { dialog } = await show({ printer_id: h2cRow.id })
      const button = await within(dialog).findByRole('button', { name: 'Read the tag again' })
      expect(button).toBeEnabled()
      setAmsLoaded(0)
      document.dispatchEvent(new Event('visibilitychange'))
      await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Read the tag again' })).toBeDisabled())
    })

    it('reads the AMS again every 10 seconds while it is shown', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
      try {
        const { dialog } = await show({ printer_id: h2cRow.id })
        expect(await within(dialog).findByRole('button', { name: 'Read the tag again' })).toBeEnabled()
        setAmsLoaded(0)
        await act(async () => {
          vi.advanceTimersByTime(10_000)
        })
        await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Read the tag again' })).toBeDisabled())
      } finally {
        vi.useRealTimers()
      }
    })

    it('reads nothing on the 10 second timer while the tab is hidden (#8800)', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
      const shown = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState')
      try {
        const sent = requests()
        const { dialog } = await show({ printer_id: h2cRow.id })
        await within(dialog).findByRole('button', { name: 'Read the tag again' })
        const before = sent.filter((one) => one.endsWith('/ams')).length
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
        await act(async () => {
          vi.advanceTimersByTime(30_000)
        })
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(sent.filter((one) => one.endsWith('/ams'))).toHaveLength(before)
      } finally {
        delete (document as unknown as { visibilityState?: unknown }).visibilityState
        if (shown) Object.defineProperty(Document.prototype, 'visibilityState', shown)
        vi.useRealTimers()
      }
    })

    it('is not offered where the printer has no LAN link', async () => {
      const { dialog } = await show()
      await within(dialog).findByLabelText('Weight on the scale (g)')
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(within(dialog).queryByRole('button', { name: 'Read the tag again' })).toBeNull()
    })
  })

  it('grows with the screen, and shows the reported colour large (#8758)', async () => {
    const { dialog } = await show()
    // Full width on a phone (390 px); 896 px from lg (1280 px); 1152 px from xl (2560 px).
    expect(dialog).toHaveClass('sm:max-w-xl', 'lg:max-w-4xl', 'xl:max-w-6xl')
    const swatch = within(dialog).getAllByTestId('rgba-swatch')[0] as HTMLElement
    expect(swatch.style.width).toBe('44px')
  })
})

describe('UnknownSpoolDialog with an offer (#11554)', () => {
  beforeEach(() => resetMockState())

  /** S-11 came out of a slot, and an unknown spool showed in AMS-A slot 2: the tray's row, opened. */
  async function offered() {
    seedHomeReturn({ empty: true })
    seedSlotOffer(11, seedUnknownTray())
    const { user } = renderPage(
      <NeedsYouHarness>
        <NeedsYouList />
      </NeedsYouHarness>,
    )
    const why = 'S-11 came out of 3DP-31B-598 AMS-A slot 1 shortly before a spool showed in AMS-A slot 2, so it may be that one.'
    const row = (await screen.findByText(new RegExp(`^${why.replaceAll('.', '\\.')} Prints to`))).closest('article')!
    // The offer stands in for S-11's own dry box question.
    expect(screen.getAllByTestId('needs-you-item').filter((one) => one.dataset.kind === 'home-return')).toEqual([])
    await user.click(within(row).getByRole('button', { name: 'Tell ScadBuddy which spool…' }))
    const dialog = await screen.findByRole('dialog', { name: /^Unknown spool in/ })
    expect(within(dialog).getByText(`${why} Pick another if that is wrong.`)).toBeInTheDocument()
    return { user, dialog }
  }

  it('fills in the offered spool and its weight, first among the suggestions, and links it on one press', async () => {
    const bodies = recorded()
    const { user, dialog } = await offered()
    await waitFor(() => expect(within(dialog).getByRole('status', { name: 'What happens' })).toHaveTextContent('S-11'))
    const suggested = within(dialog).getByRole('radiogroup', { name: 'Suggested' })
    const radios = within(suggested).getAllByRole('radio')
    expect(radios[0]).toHaveAccessibleName(/^S-11\b/)
    expect(radios[0]).toHaveAttribute('aria-checked', 'true')
    expect(within(suggested).getAllByRole('radio', { name: /^S-11\b/ })).toHaveLength(1)
    const left = Math.round((await getSpool(spoolId(11))).grams_left!)
    expect(within(dialog).getByText(new RegExp(`S-11 has ${left} g on record`))).toBeInTheDocument()
    expect(within(dialog).getByLabelText('Weight on the scale (g)')).not.toHaveValue('')
    expect(bodies).toEqual([])
    await user.click(within(dialog).getByRole('button', { name: /^Link (spool|with .* of filament)$/ }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(bodies).toEqual([expect.objectContaining({ spool_id: spoolId(11) })])
  })

  it('takes another suggestion', async () => {
    const { user, dialog } = await offered()
    await waitFor(() => expect(within(dialog).getByRole('status', { name: 'What happens' })).toHaveTextContent('S-11'))
    const other = within(within(dialog).getByRole('radiogroup', { name: 'Suggested' })).getAllByRole('radio')[1]!
    await user.click(other)
    await waitFor(() => expect(within(dialog).getByRole('status', { name: 'What happens' })).not.toHaveTextContent('S-11'))
    expect(within(dialog).queryByText(/S-11 has .* on record/)).toBeNull()
  })
})
