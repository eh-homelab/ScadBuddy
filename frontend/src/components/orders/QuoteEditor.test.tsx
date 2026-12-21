import { screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError } from '../../api/client'
import type { OrderItem, Quote, SliceQuoteRequest } from '../../api/types'
import { verifiedFixDiagnostic } from '../../mocks/analyzers'
import { setMockAnalyzerDiagnostics } from '../../mocks/features/analyzers'
import { http, HttpResponse } from 'msw'
import { reset, seedUnitCost } from '../../mocks/features/orders/history'
import { server } from '../../mocks/server'
import { printersState } from '../../mocks/features/printers'
import { mockSettings, resetMockState, setMockSettings } from '../../mocks/handlers'
import { FILAMENT_PETG, FILAMENT_PLA, ITEM_DRAFT, ORDER_ACCEPTED, ORDER_DRAFT, item, state } from '../../mocks/features/orders/state'
import { acceptTimelapseFix } from '../../test/analyzerFix'
import { choose, selectOption } from '../../test/select'
import { readSpec } from '../../test/spec'
import { renderPage } from '../../test/utils'
import { CHECK_DEBOUNCE_MS, QuoteEditor } from './QuoteEditor'
import { NO_SLICE_SOURCE } from './itemActions'
import { groupName } from './printSetups'
import type { SliceQuoteRun } from './useSliceQuotes'

/** `ArchiveQuoteRequest.units`'s `maximum` in the exported spec: the backend's
 * `ARCHIVE_UNITS_MAX`, read rather than restated (#6500). */
function specArchiveUnitsMax(): number {
  const { json, path } = readSpec()
  const spec = json as { components?: { schemas?: { ArchiveQuoteRequest?: { properties?: { units?: { maximum?: unknown } } } } } }
  const max = spec.components?.schemas?.ArchiveQuoteRequest?.properties?.units?.maximum
  if (typeof max !== 'number') throw new Error(`ArchiveQuoteRequest.units.maximum not in the spec at ${path}`)
  return max
}

/** Prices one slot of the slice dialog with a filament other than its spool's, in the modal. */
/** An order item's last slice quote, whose setup a new quote opens on (#9476). */
function lastSliceQuote(): Quote {
  return {
    id: 'q-last',
    order_item_id: ITEM_DRAFT,
    revision_id: null,
    created_at: '2026-11-02T00:00:00Z',
    source: 'slice',
    accepted: false,
    plates: [],
    lines: [],
    unit_cost_minor: 1,
    unit_price_minor: 1,
    quantity: 1,
    total_minor: 1,
    created_by: { kind: 'browser' },
    filament_plan: null,
    choices: {
      printer_id: null,
      printer: null,
      path: null,
      choices: { nozzles: [{ size: '0.4', flow: 'standard' }], tier: 'draft', process_name: null },
      prime_tower: null,
      supports: null,
      print_sequence: 'by object',
      process_overrides: { skirt_loops: '3' },
    },
  } as unknown as Quote
}

async function priceWith(user: ReturnType<typeof renderPage>['user'], slot: HTMLElement, name: RegExp) {
  await user.click(within(slot).getByRole('checkbox', { name: 'Price with this spool' }))
  const picker = await screen.findByRole('dialog', { name: /^Price slot \d+ with$/ })
  await user.click(within(picker).getByRole('option', { name }))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: /^Price slot \d+ with$/ })).toBeNull())
}

/** Long enough for a debounced price check to be sent and its answer to land. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 2 * CHECK_DEBOUNCE_MS))

vi.mock('../print/PlateScene', () => ({ PlateScene: () => <div data-testid="plate-scene" /> }))

// #4250 — "Quote from a slice…" opens the print dialog in its quote mode: the spools slice,
// a price-book filament per slot prices, and Quote posts the item's slice quote.
describe('QuoteEditor · a quote from a slice (#4250)', () => {
  beforeEach(() => resetMockState())

  it('hands the dialog’s choices and a filament per slot to the page, and closes (#4693)', async () => {
    const start = vi.fn<(body: SliceQuoteRequest) => Promise<void>>().mockResolvedValue(undefined)
    const draft = item(ITEM_DRAFT, ORDER_DRAFT, 'draft', { quantity: 2 })
    const { user } = renderPage(
      <QuoteEditor orderId={ORDER_DRAFT} itemId={ITEM_DRAFT} currency="USD" exponent={2} quotes={[]} editable onChanged={vi.fn()} item={draft} slice={{ start, dismiss: vi.fn() }} />,
    )
    await user.click(screen.getByTestId('quote-from-slice'))
    const dialog = await screen.findByRole('dialog', { name: 'Quote from a slice' })
    const slots = await within(dialog).findAllByRole('group', { name: /^Price for slot/ })
    expect(slots.length).toBeGreaterThan(0)
    const quote = within(dialog).getByTestId('run-quote')
    for (const [index, slot] of slots.entries()) {
      await priceWith(user, slot, index % 2 === 0 ? /^Bambu PLA/ : /^Bambu PETG/)
    }
    await waitFor(() => expect(quote).toBeEnabled())
    expect(within(dialog).queryByRole('button', { name: 'Print' })).toBeNull()
    // #2998: any slicer setting by key, which the quote slices with and records.
    await user.click(within(dialog).getByRole('switch', { name: 'Advanced' }))
    await user.click(await within(dialog).findByTestId('slicer-settings-toggle'))
    await user.type(within(dialog).getByTestId('slicer-settings-new-key'), 'skirt_loops')
    await user.type(within(dialog).getByTestId('slicer-settings-new-value'), '2')
    await user.click(within(dialog).getByTestId('slicer-settings-add'))
    await waitFor(() => expect(quote).toBeEnabled())
    await user.click(quote)
    // The dialog does not wait on the operation: its modal would hold the page (#4693).
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Quote from a slice' })).toBeNull())
    expect(start).toHaveBeenCalledTimes(1)
    const body = start.mock.calls[0]?.[0]
    expect(body?.filaments).toEqual(
      Object.fromEntries(slots.map((_, index) => [String(index), index % 2 === 0 ? FILAMENT_PLA : FILAMENT_PETG])),
    )
    expect(body?.filament_plan.slots?.length).toBeGreaterThan(0)
    expect(body).not.toHaveProperty('project_id')
    expect(body?.process_overrides).toEqual({ skirt_loops: '2' })
    // #4551: the registry row beside the Bambuddy id, as the run names them.
    const linked = printersState().find((row) => row.bambuddy_printer_id === body?.printer_id)
    expect(linked).toBeDefined()
    expect(body?.printer).toBe(linked?.id)
    // #9492: no fix accepted, none named.
    expect(body).not.toHaveProperty('accepted_fixes')
  })

  // #9492 — the quote's slice applies the accepted analyzer fixes and records them, so the
  // dialog offers the fixes and Quote names the accepted ones.
  it('offers the analyzer fixes and sends the accepted ones with the quote', async () => {
    setMockAnalyzerDiagnostics([verifiedFixDiagnostic])
    const start = vi.fn<(body: SliceQuoteRequest) => Promise<void>>().mockResolvedValue(undefined)
    const draft = item(ITEM_DRAFT, ORDER_DRAFT, 'draft', { quantity: 2 })
    const { user } = renderPage(
      <QuoteEditor orderId={ORDER_DRAFT} itemId={ITEM_DRAFT} currency="USD" exponent={2} quotes={[]} editable onChanged={vi.fn()} item={draft} slice={{ start, dismiss: vi.fn() }} />,
    )
    await user.click(screen.getByTestId('quote-from-slice'))
    const dialog = await screen.findByRole('dialog', { name: 'Quote from a slice' })
    const slots = await within(dialog).findAllByRole('group', { name: /^Price for slot/ })
    for (const [index, slot] of slots.entries()) {
      await priceWith(user, slot, index % 2 === 0 ? /^Bambu PLA/ : /^Bambu PETG/)
    }
    const decision = await acceptTimelapseFix(user, dialog)
    const quote = within(dialog).getByTestId('run-quote')
    await waitFor(() => expect(quote).toBeEnabled())
    await user.click(quote)
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1))
    expect(start.mock.calls[0]?.[0].accepted_fixes).toEqual([decision])
  })

  it('prices each slot with its spool’s filament, and asks where the book has none', async () => {
    // The print mock's spool 21 (`fixtures.ts` `filamentOptions`), as the spool import records it.
    const silk = await api.createFilament({ material: 'PLA', subtype: 'Silk', brand: 'Bambu Lab', colour_name: 'Blue', colour: '#0047BB', cost_per_kg: '32' })
    const start = vi.fn<(body: SliceQuoteRequest) => Promise<void>>().mockResolvedValue(undefined)
    const draft = item(ITEM_DRAFT, ORDER_DRAFT, 'draft')
    const { user } = renderPage(
      <QuoteEditor orderId={ORDER_DRAFT} itemId={ITEM_DRAFT} currency="USD" exponent={2} quotes={[]} editable onChanged={vi.fn()} item={draft} slice={{ start, dismiss: vi.fn() }} />,
    )
    await user.click(screen.getByTestId('quote-from-slice'))
    const dialog = await screen.findByRole('dialog', { name: 'Quote from a slice' })
    // Spool 21 is Bambu Lab PLA Silk Blue, which the book holds; spool 27 (Elegoo) it does not.
    expect(await within(dialog).findByTestId('slot-priced-with-1')).toHaveTextContent('Bambu Lab PLA Silk Blue')
    expect(within(dialog).getByTestId('slot-unpriced-2')).toHaveTextContent('no filament in the price book')
    const quote = within(dialog).getByTestId('run-quote')
    expect(quote).toBeDisabled()
    await user.click(within(dialog).getByTestId('slot-price-choose-2'))
    const picker = await screen.findByRole('dialog', { name: 'Price slot 2 with' })
    await user.click(within(picker).getByRole('option', { name: /^Bambu PLA/ }))
    await waitFor(() => expect(quote).toBeEnabled())
    await user.click(quote)
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1))
    expect(start.mock.calls[0]?.[0].filaments).toEqual({ '0': silk.id, '1': FILAMENT_PLA })
  })

  // #5544, the PR #5610 review: a library file item before its first quote has no output
  // and no colours, so the dialog opens on the file with an empty filaments map.
  it('slices a library file item with no colours yet, on its file (#5544)', async () => {
    const start = vi.fn<(body: SliceQuoteRequest) => Promise<void>>().mockResolvedValue(undefined)
    const plates = vi.spyOn(api, 'getLibraryPlates')
    const library = {
      ...item(ITEM_DRAFT, ORDER_DRAFT, 'draft'),
      kind: 'library_file' as const,
      reference: null,
      output_id: null,
      colours: [],
      library_file: { id: 120, filename: 'drawer-label.3mf', library: 'bambuddy' as const },
    }
    const { user } = renderPage(
      <QuoteEditor orderId={ORDER_DRAFT} itemId={ITEM_DRAFT} currency="USD" exponent={2} quotes={[]} editable onChanged={vi.fn()} item={library} slice={{ start, dismiss: vi.fn() }} />,
    )
    expect(screen.queryByText(/Render the item first/)).toBeNull()
    await user.click(screen.getByTestId('quote-from-slice'))
    const dialog = await screen.findByRole('dialog', { name: 'Quote from a slice' })
    const slots = await within(dialog).findAllByRole('group', { name: /^Price for slot/ })
    expect(slots.length).toBeGreaterThan(0)
    expect(plates).toHaveBeenCalledWith(120)
    const quote = within(dialog).getByTestId('run-quote')
    expect(quote).toBeDisabled()
    for (const slot of slots) await priceWith(user, slot, /^Bambu PLA/)
    await waitFor(() => expect(quote).toBeEnabled())
    await user.click(quote)
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1))
    expect(start.mock.calls[0]?.[0].filaments).toEqual(Object.fromEntries(slots.map((_, index) => [String(index), FILAMENT_PLA])))
  })

  it('quotes an item taken from a past print from that print (#4777)', async () => {
    const added = await api.addOrderItem(ORDER_DRAFT, { archive_id: 9101, quantity: 1 })
    const onChanged = vi.fn()
    const quoted = vi.spyOn(api, 'quoteItemFromArchive')
    const { user } = renderPage(
      <QuoteEditor orderId={ORDER_DRAFT} itemId={added.id} currency="USD" exponent={2} quotes={[]} editable onChanged={onChanged} item={added} slice={{ start: vi.fn(), dismiss: vi.fn() }} />,
    )
    await user.click(screen.getByTestId('quote-from-print'))
    const form = screen.getByRole('group', { name: 'Quote from the print' })
    const quote = within(form).getByRole('button', { name: 'Quote' })
    for (const slot of within(form).queryAllByRole('combobox', { name: /^Filament for slot/ })) {
      if (quote.hasAttribute('disabled')) await choose(user, slot, /^Bambu PLA/)
    }
    await waitFor(() => expect(quote).toBeEnabled())
    await user.click(quote)
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
    expect(quoted).toHaveBeenCalledWith(ORDER_DRAFT, added.id, { filaments: Object.fromEntries(added.colours.map((c) => [String(c.slot), c.filament_id ?? FILAMENT_PLA])) })
  })

  it('quotes one unit when the print made several (#6500)', async () => {
    const added = await api.addOrderItem(ORDER_DRAFT, { archive_id: 9101, quantity: 1 })
    const onChanged = vi.fn()
    const quoted = vi.spyOn(api, 'quoteItemFromArchive')
    const { user } = renderPage(
      <QuoteEditor orderId={ORDER_DRAFT} itemId={added.id} currency="USD" exponent={2} quotes={[]} editable onChanged={onChanged} item={added} slice={{ start: vi.fn(), dismiss: vi.fn() }} />,
    )
    await user.click(screen.getByTestId('quote-from-print'))
    const form = screen.getByRole('group', { name: 'Quote from the print' })
    const units = within(form).getByLabelText('Units this print made')
    expect(units).toHaveValue(1)
    expect(units).toHaveAttribute('min', '1')
    expect(units).toHaveAttribute('max', String(specArchiveUnitsMax()))
    const quote = within(form).getByRole('button', { name: 'Quote' })
    for (const slot of within(form).queryAllByRole('combobox', { name: /^Filament for slot/ })) {
      if (quote.hasAttribute('disabled')) await choose(user, slot, /^Bambu PLA/)
    }
    // An empty count or one out of bounds sends nothing.
    await user.clear(units)
    expect(quote).toBeDisabled()
    await user.type(units, '1001')
    expect(quote).toBeDisabled()
    await user.clear(units)
    await user.type(units, '4')
    await waitFor(() => expect(quote).toBeEnabled())
    await user.click(quote)
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
    expect(quoted).toHaveBeenCalledWith(ORDER_DRAFT, added.id, { filaments: Object.fromEntries(added.colours.map((c) => [String(c.slot), c.filament_id ?? FILAMENT_PLA])), units: 4 })
  })

  it('offers no quote from a print to an item from elsewhere (#4777)', () => {
    renderPage(
      <QuoteEditor orderId={ORDER_DRAFT} itemId={ITEM_DRAFT} currency="USD" exponent={2} quotes={[]} editable onChanged={vi.fn()} item={item(ITEM_DRAFT, ORDER_DRAFT, 'draft')} slice={{ start: vi.fn(), dismiss: vi.fn() }} />,
    )
    expect(screen.queryByTestId('quote-from-print')).toBeNull()
  })

  it('keeps the dialog and its choices open when the check refuses the quote (#4693)', async () => {
    const start = vi.fn<(body: SliceQuoteRequest) => Promise<void>>().mockRejectedValue(new ApiError(409, 'The order is not open for quotes.'))
    const draft = item(ITEM_DRAFT, ORDER_DRAFT, 'draft')
    const { user } = renderPage(
      <QuoteEditor orderId={ORDER_DRAFT} itemId={ITEM_DRAFT} currency="USD" exponent={2} quotes={[]} editable onChanged={vi.fn()} item={draft} slice={{ start, dismiss: vi.fn() }} />,
    )
    await user.click(screen.getByTestId('quote-from-slice'))
    const dialog = await screen.findByRole('dialog', { name: 'Quote from a slice' })
    const slots = await within(dialog).findAllByRole('group', { name: /^Price for slot/ })
    for (const slot of slots) await priceWith(user, slot, /^Bambu PLA/)
    const quote = within(dialog).getByTestId('run-quote')
    await waitFor(() => expect(quote).toBeEnabled())
    await user.click(quote)
    expect(await within(dialog).findByTestId('quote-error')).toHaveTextContent('The order is not open for quotes.')
    expect(screen.getByRole('dialog', { name: 'Quote from a slice' })).toBeInTheDocument()
  })

  it('offers to stop waiting on a quote the page no longer follows (#4693)', async () => {
    const dismiss = vi.fn()
    const draft = item(ITEM_DRAFT, ORDER_DRAFT, 'draft')
    const { user } = renderPage(
      <QuoteEditor
        orderId={ORDER_DRAFT}
        itemId={ITEM_DRAFT}
        currency="USD"
        exponent={2}
        quotes={[]}
        editable
        onChanged={vi.fn()}
        item={draft}
        slice={{ run: { startedAt: Date.now(), error: null, detached: true, known: [] }, start: vi.fn(), dismiss }}
      />,
    )
    expect(screen.getByTestId('quote-running')).toHaveTextContent(/may still be slicing/)
    await user.click(screen.getByRole('button', { name: 'Stop waiting' }))
    expect(dismiss).toHaveBeenCalledTimes(1)
  })

  it('shows a running slice quote and holds its button (#4693)', () => {
    const draft = item(ITEM_DRAFT, ORDER_DRAFT, 'draft')
    renderPage(
      <QuoteEditor
        orderId={ORDER_DRAFT}
        itemId={ITEM_DRAFT}
        currency="USD"
        exponent={2}
        quotes={[]}
        editable
        onChanged={vi.fn()}
        item={draft}
        slice={{ run: { startedAt: Date.now(), error: null, known: [] }, start: vi.fn(), dismiss: vi.fn() }}
      />,
    )
    expect(screen.getByTestId('quote-running')).toHaveTextContent(/Slicing every plate/)
    expect(screen.getByTestId('quote-from-slice')).toBeDisabled()
  })

  it('shows the render stage of a slice of an item with no output (#6324)', () => {
    const draft = { ...item(ITEM_DRAFT, ORDER_DRAFT, 'draft'), output_id: null }
    renderPage(
      <QuoteEditor
        orderId={ORDER_DRAFT}
        itemId={ITEM_DRAFT}
        currency="USD"
        exponent={2}
        quotes={[]}
        editable
        onChanged={vi.fn()}
        item={draft}
        slice={{ run: { startedAt: Date.now(), error: null, known: [], stage: 'rendering' }, start: vi.fn(), render: vi.fn(), dismiss: vi.fn() }}
      />,
    )
    expect(screen.getByTestId('quote-running')).toHaveTextContent(/Rendering the design/)
    expect(screen.getByTestId('quote-from-slice')).toBeDisabled()
  })

  it.each([
    [false, /The render finished\. Reading the order again for its output/],
    [true, /The render finished, but the order could not be read again/],
  ])('a landed render (read failed: %s) says so and offers Stop waiting (#6324)', async (detached, text) => {
    const draft = { ...item(ITEM_DRAFT, ORDER_DRAFT, 'draft'), output_id: null }
    const dismiss = vi.fn()
    const { user } = renderPage(
      <QuoteEditor
        orderId={ORDER_DRAFT}
        itemId={ITEM_DRAFT}
        currency="USD"
        exponent={2}
        quotes={[]}
        editable
        onChanged={vi.fn()}
        item={draft}
        slice={{ run: { startedAt: Date.now(), error: null, known: [], stage: 'rendering', landed: true, detached }, start: vi.fn(), render: vi.fn(), dismiss }}
      />,
    )
    expect(screen.getByTestId('quote-running')).toHaveTextContent(text)
    expect(screen.getByTestId('quote-from-slice')).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Stop waiting' }))
    expect(dismiss).toHaveBeenCalledTimes(1)
  })

  it('offers Quote from a slice… for a design with no output, and says why only when there is no design (#6324)', async () => {
    const render = vi.fn<() => Promise<boolean>>().mockResolvedValue(false)
    const editor = (fields: Partial<OrderItem>) => (
      <QuoteEditor
        orderId={ORDER_DRAFT}
        itemId={ITEM_DRAFT}
        currency="USD"
        exponent={2}
        quotes={[]}
        editable
        onChanged={vi.fn()}
        item={{ ...item(ITEM_DRAFT, ORDER_DRAFT, 'draft'), output_id: null, ...fields }}
        slice={{ start: vi.fn(), render, dismiss: vi.fn() }}
      />
    )
    const { user, rerender } = renderPage(editor({}))
    expect(screen.getByTestId('quote-from-slice')).toBeEnabled()
    expect(screen.queryByText(NO_SLICE_SOURCE)).toBeNull()
    await user.click(screen.getByTestId('quote-from-slice'))
    expect(render).toHaveBeenCalledTimes(1)
    rerender(editor({ kind: 'request', reference: null, colours: [] }))
    expect(screen.getByTestId('quote-from-slice')).toBeDisabled()
    expect(screen.getByText(NO_SLICE_SOURCE)).toBeInTheDocument()
    expect(NO_SLICE_SOURCE).not.toMatch(/render/i)
  })

  it('shows a failed slice quote, and offers another and a dismiss (#4693)', async () => {
    const dismiss = vi.fn()
    const draft = item(ITEM_DRAFT, ORDER_DRAFT, 'draft')
    const { user } = renderPage(
      <QuoteEditor
        orderId={ORDER_DRAFT}
        itemId={ITEM_DRAFT}
        currency="USD"
        exponent={2}
        quotes={[]}
        editable
        onChanged={vi.fn()}
        item={draft}
        slice={{ run: { startedAt: Date.now(), error: 'No printer.', known: [] }, start: vi.fn(), dismiss }}
      />,
    )
    expect(screen.getByTestId('quote-error')).toHaveTextContent('No printer.')
    expect(screen.getByTestId('quote-from-slice')).toBeEnabled()
    await user.click(within(screen.getByTestId('quote-error')).getByRole('button', { name: 'Dismiss' }))
    expect(dismiss).toHaveBeenCalledTimes(1)
  })

  it('shows a slice quote’s lines and the digest of its file', () => {
    const draft = item(ITEM_DRAFT, ORDER_DRAFT, 'quoted')
    renderPage(
      <QuoteEditor
        orderId={ORDER_DRAFT}
        itemId={ITEM_DRAFT}
        currency="USD"
        exponent={2}
        editable
        onChanged={vi.fn()}
        item={draft}
        quotes={[
          {
            id: 'q-slice',
            order_item_id: ITEM_DRAFT,
            created_at: '2026-10-22T10:00:00Z',
            source: 'slice',
            accepted: false,
            sliced_sha256: 'abcdef0123456789'.repeat(4),
            sliced_blob_key: 'quote-x',
            plates: [],
            lines: [
              { kind: 'filament', label: 'PLA Basic, 12.5 g at 25.5 per kg', quantity: 1, unit_minor: 32, amount_minor: 32 },
              { kind: 'machine_time', label: 'Machine time, 1 h at 1.5 per hour', quantity: 1, unit_minor: 150, amount_minor: 150 },
              { kind: 'rounding', label: 'Rounded up to a whole unit', quantity: 1, unit_minor: 18, amount_minor: 18 },
            ],
            unit_cost_minor: 182,
            unit_price_minor: 200,
            quantity: 1,
            total_minor: 200,
            created_by: { kind: 'browser', principal: null, session: null },
          },
        ]}
      />,
    )
    const lines = screen.getByRole('list', { name: 'Quote lines' })
    expect(within(lines).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Filament PLA Basic, 12.5 g at 25.5 per kg$0.32',
      'Machine time Machine time, 1 h at 1.5 per hour$1.50',
      'Rounding Rounded up to a whole unit$0.18',
    ])
    expect(screen.getByText(/abcdef012345/)).toBeInTheDocument()
  })

  // #4625 §6.3 — a slot that prints only support is priced with its own filament.
  it('sends a support slot with its filament, and no slot without one', async () => {
    const start = vi.fn<(body: SliceQuoteRequest) => Promise<void>>().mockResolvedValue(undefined)
    const draft = item(ITEM_DRAFT, ORDER_DRAFT, 'draft')
    const { user } = renderPage(
      <QuoteEditor orderId={ORDER_DRAFT} itemId={ITEM_DRAFT} currency="USD" exponent={2} quotes={[]} editable onChanged={vi.fn()} item={draft} slice={{ start, dismiss: vi.fn() }} />,
    )
    await user.click(screen.getByTestId('quote-from-slice'))
    const dialog = await screen.findByRole('dialog', { name: 'Quote from a slice' })
    const slots = await within(dialog).findAllByRole('group', { name: /^Price for slot/ })
    for (const slot of slots) await priceWith(user, slot, /^Bambu PLA/)
    const support = within(dialog).getByRole('group', { name: 'Support filaments' })
    await user.type(within(support).getByLabelText('Support slot'), '1')
    expect(within(support).getByLabelText('Support slot')).toHaveAccessibleDescription('A slot the slice uses')
    await user.click(within(support).getByRole('button', { name: 'Add support filament' }))
    expect(within(support).getByRole('alert')).toHaveTextContent('Slot 1 is a colour slot')
    await user.clear(within(support).getByLabelText('Support slot'))
    await user.type(within(support).getByLabelText('Support slot'), '6')
    await user.click(within(support).getByRole('button', { name: 'Add support filament' }))
    await user.type(within(support).getByLabelText('Support slot'), '7')
    await user.click(within(support).getByRole('button', { name: 'Add support filament' }))
    await selectOption(user, within(support).getByRole('combobox', { name: 'Support filament for slot 6' }), /^Bambu PETG/)
    const quote = within(dialog).getByTestId('run-quote')
    await waitFor(() => expect(quote).toBeEnabled())
    await user.click(quote)
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1))
    // Slot 7 has no filament chosen: it prices nothing, so it is not sent.
    expect(start.mock.calls[0]?.[0].support_filaments).toEqual({ '5': FILAMENT_PETG })
  })

  // #4625 §6.2 — the rate a slice quote was priced at, kept with it, explains its machine time.
  it('shows the machine rate a slice quote was priced at, and its parts', async () => {
    const draft = item(ITEM_DRAFT, ORDER_DRAFT, 'quoted')
    const { user } = renderPage(
      <QuoteEditor
        orderId={ORDER_DRAFT}
        itemId={ITEM_DRAFT}
        currency="USD"
        exponent={2}
        editable
        onChanged={vi.fn()}
        item={draft}
        quotes={[
          {
            id: 'q-rate',
            order_item_id: ITEM_DRAFT,
            created_at: '2026-10-22T10:00:00Z',
            source: 'slice',
            accepted: false,
            sliced_sha256: null,
            sliced_blob_key: null,
            plates: [],
            lines: [{ kind: 'machine_time', label: 'Machine time, 1 h at 0.665 per hour', quantity: 1, unit_minor: 67, amount_minor: 67 }],
            unit_cost_minor: 67,
            unit_price_minor: 67,
            quantity: 1,
            total_minor: 67,
            created_by: { kind: 'browser', principal: null, session: null },
            printer: 'p-1',
            machine_rate_breakdown: {
              printer: 'p-1',
              printer_name: 'Garage',
              source: 'profile',
              rate_per_hour: '0.665',
              currency: 'USD',
              intervals: 'stored',
              purchase_price: '2400',
              watts: '200',
              kwh_price: '0.15',
              depreciation_per_hour: '0.48',
              power_per_hour: '0.03',
              wear_per_hour: '0.035',
              maintenance_per_hour: '0.12',
              actuals: false,
            },
          },
        ]}
      />,
    )
    const rate = screen.getByTestId('quote-machine-rate')
    expect(rate).toHaveTextContent('Machine rate 0.665 per hour for Garage, with the intervals last read: Bambuddy did not answer')
    // #6665: the same tag as the job cost's.
    expect(within(rate).getByTestId('quote-machine-tag')).toHaveTextContent('estimate')
    await user.click(within(rate).getByRole('button', { name: /Machine rate 0.665/ }))
    expect(within(rate).getByRole('list', { name: 'Machine rate parts' })).toHaveTextContent('Depreciation 0.48 per hour')
  })

  // #6665 (machine-rate actuals spec §6): a quote priced partly from actuals says so, and names the least-backed part.
  it("tags a quote's machine line actuals with its confidence and the least-backed part", () => {
    const draft = item(ITEM_DRAFT, ORDER_DRAFT, 'quoted')
    const wear = (name: string, have: number, confidence: number) => ({
      name,
      cost: '35',
      life_hours: '1000',
      per_hour: '0.05',
      priced_by: 'actual' as const,
      basis: have >= 3 ? ('actual' as const) : ('estimate' as const),
      have,
      need: 3,
      confidence,
      partly_typed: false,
    })
    renderPage(
      <QuoteEditor
        orderId={ORDER_DRAFT}
        itemId={ITEM_DRAFT}
        currency="USD"
        exponent={2}
        editable
        onChanged={vi.fn()}
        item={draft}
        quotes={[
          {
            id: 'q-actuals',
            order_item_id: ITEM_DRAFT,
            created_at: '2026-11-18T10:00:00Z',
            source: 'slice',
            accepted: false,
            sliced_sha256: null,
            sliced_blob_key: null,
            plates: [],
            lines: [{ kind: 'machine_time', label: 'Machine time, 1 h at 0.7 per hour', quantity: 1, unit_minor: 70, amount_minor: 70 }],
            unit_cost_minor: 70,
            unit_price_minor: 70,
            quantity: 1,
            total_minor: 70,
            created_by: { kind: 'browser', principal: null, session: null },
            printer: 'p-1',
            machine_rate_breakdown: {
              printer: 'p-1',
              printer_name: 'Garage',
              source: 'profile',
              rate_per_hour: '0.7',
              currency: 'USD',
              intervals: 'typed',
              purchase_price: '2400',
              watts: '200',
              kwh_price: '0.15',
              depreciation_per_hour: '0.48',
              power_per_hour: '0.03',
              wear_per_hour: '0.1',
              maintenance_per_hour: '0.09',
              actuals: true,
              actuals_window: 3,
              confidence: 66,
              wear: [wear('Nozzle', 3, 100), wear('Plate', 2, 66)],
            },
          },
        ]}
      />,
    )
    const tag = within(screen.getByTestId('quote-machine-rate')).getByTestId('quote-machine-tag')
    expect(tag).toHaveTextContent('actuals, 66 % confidence')
    expect(tag).toHaveAttribute('title', 'Least backed: Plate: 2 of 3 replacements logged')
  })
})

// #5328, job cost spec §6.3: the quote warning, advice only, and one click to its price.
describe('QuoteEditor · the quote warning (#5328)', () => {
  beforeEach(() => {
    resetMockState()
    // 9.00 a unit over 4 jobs, failed prints the main reason; no markup, thin below 15 %.
    setMockSettings({ ...mockSettings(), pricing_markup_percent: '0', orders_thin_margin_percent: '15' })
    seedUnitCost('name-keychain', { jobs: 4, units: 6, unit_cost_minor: 900, estimated: false, main_reason: 'failed_prints', main_reason_minor: 250 })
  })

  function editor(quotes: Quote[] = []) {
    const draft = item(ITEM_DRAFT, ORDER_DRAFT, 'draft')
    return renderPage(
      <QuoteEditor
        orderId={ORDER_DRAFT}
        itemId={ITEM_DRAFT}
        currency="USD"
        exponent={2}
        quotes={quotes}
        editable
        onChanged={vi.fn()}
        item={draft}
        slice={{ start: vi.fn(), dismiss: vi.fn() }}
      />,
    )
  }

  it('warns on a typed price below the real cost, and one click uses the suggested price', async () => {
    const { user } = editor()
    const field = screen.getByLabelText('Price per unit (USD)')
    await user.type(field, '8')
    const warning = await screen.findByTestId('quote-warning')
    expect(warning).toHaveTextContent("$8.00 a unit is below this model's real cost: $9.00 a unit over its last 4 jobs.")
    expect(warning).toHaveTextContent('Main reason: failed prints, $2.50 a unit.')
    // 9.00 / 0.85 = 10.588…, up to 10.59: the lowest price that is not thin.
    await user.click(within(warning).getByRole('button', { name: 'Use $10.59' }))
    expect(field).toHaveValue('10.59')
    expect(screen.queryByTestId('quote-warning')).toBeNull()
    // Advice only: the quote can still be recorded.
    expect(screen.getByRole('button', { name: 'Record only' })).toBeEnabled()
  })

  // A slice quote not yet accepted, at 6.00 a unit: below the 9.00 real cost.
  const lowSlice = (): Quote => ({
    id: 'q-low',
    order_item_id: ITEM_DRAFT,
    created_at: '2026-11-05T10:00:00Z',
    source: 'slice',
    accepted: false,
    sliced_sha256: null,
    sliced_blob_key: null,
    plates: [],
    lines: [],
    unit_cost_minor: 500,
    unit_price_minor: 600,
    quantity: 1,
    total_minor: 600,
    created_by: { kind: 'browser', principal: null, session: null },
  })

  it("reads the history again when the item's parts change (#5549 review)", async () => {
    const draft = item(ITEM_DRAFT, ORDER_DRAFT, 'draft')
    const view = (parts: string) => (
      <QuoteEditor orderId={ORDER_DRAFT} itemId={ITEM_DRAFT} currency="USD" exponent={2} quotes={[]} editable onChanged={vi.fn()} item={draft} parts={parts} slice={{ start: vi.fn(), dismiss: vi.fn() }} />
    )
    const { user, rerender } = renderPage(view(''))
    await user.type(screen.getByLabelText('Price per unit (USD)'), '8')
    expect(await screen.findByTestId('quote-warning')).toHaveTextContent('real cost: $9.00 a unit')
    // Two hooks saved in the Parts editor: the page passes the item's new parts.
    seedUnitCost('name-keychain', { jobs: 4, units: 6, unit_cost_minor: 1100, estimated: false, main_reason: 'other', main_reason_minor: 200 })
    rerender(view('hook:2'))
    await waitFor(() => expect(screen.getByTestId('quote-warning')).toHaveTextContent('real cost: $11.00 a unit'))
  })

  it('warns on a slice quote not yet accepted, and says nothing on a price that is not thin', async () => {
    const { user } = editor([lowSlice()])
    expect(await screen.findByTestId('quote-warning')).toHaveTextContent('$6.00 a unit is below')
    await user.type(screen.getByLabelText('Price per unit (USD)'), '12')
    await waitFor(() => expect(screen.queryByTestId('quote-warning')).toBeNull())
  })

  it('warns about nothing while the typed price does not parse, and about the pending quote once the field is empty (#5533)', async () => {
    const { user } = editor([lowSlice()])
    const field = screen.getByLabelText('Price per unit (USD)')
    expect(await screen.findByTestId('quote-warning')).toHaveTextContent('$6.00 a unit is below')
    await user.type(field, 'abc')
    await waitFor(() => expect(screen.queryByTestId('quote-warning')).toBeNull())
    // The pending quote's answer does not come back while the field holds 'abc'.
    await settled()
    expect(screen.queryByTestId('quote-warning')).toBeNull()
    await user.clear(field)
    expect(await screen.findByTestId('quote-warning')).toHaveTextContent('$6.00 a unit is below')
  })

  it('calls a price above the cost but under the thin threshold a thin margin, not a loss', async () => {
    const { user } = editor()
    // 10.00 over 9.00: a 10 % margin, under 15 %, and above the cost.
    await user.type(screen.getByLabelText('Price per unit (USD)'), '10')
    const warning = await screen.findByTestId('quote-warning')
    expect(warning).toHaveTextContent("$10.00 a unit leaves a thin margin, below 15 %, over this model's real cost: $9.00 a unit over its last 4 jobs.")
    expect(warning).not.toHaveTextContent('is below')
  })

  it('follows the route on the thin boundary and sends it the price', async () => {
    const { user } = editor()
    const field = screen.getByLabelText('Price per unit (USD)')
    // 9.00 / 0.85 = 10.588…: 10.58 is a 14.9 % margin, thin; 10.59 is 15.0 %, not thin.
    await user.type(field, '10.58')
    expect(await screen.findByTestId('quote-warning')).toHaveTextContent('$10.58 a unit leaves a thin margin')
    await user.clear(field)
    await user.type(field, '10.59')
    await waitFor(() => expect(screen.queryByTestId('quote-warning')).toBeNull())
    // Nothing shows for 10.59 once its own answer has landed either.
    await settled()
    expect(screen.queryByTestId('quote-warning')).toBeNull()
  })

  it('reads the history again after a quote is recorded', async () => {
    const { user } = editor()
    const field = screen.getByLabelText('Price per unit (USD)')
    await user.type(field, '8')
    // The first read has landed: 8.00 is below its 9.00.
    await screen.findByTestId('quote-warning')
    await user.clear(field)
    await user.type(field, '11')
    // 11.00 over the 9.00 read at first is an 18 % margin: no warning.
    expect(screen.queryByTestId('quote-warning')).toBeNull()
    // A job fulfilled while the editor is open: the real cost is now 12.00.
    seedUnitCost('name-keychain', { jobs: 5, units: 7, unit_cost_minor: 1200, estimated: false, main_reason: null, main_reason_minor: null })
    await user.click(screen.getByRole('button', { name: 'Record only' }))
    await waitFor(() => expect(field).toHaveValue(''))
    await user.type(field, '11')
    expect(await screen.findByTestId('quote-warning')).toHaveTextContent('$11.00 a unit is below this model')
  })

  it('shows nothing for a model with no history', async () => {
    reset()
    const { user } = editor()
    await user.type(screen.getByLabelText('Price per unit (USD)'), '1')
    await settled()
    expect(screen.queryByTestId('quote-warning')).toBeNull()
  })
})

// #5554 — a quote, a running slice and a failed one each say when, in the viewer's local
// time, with the full timestamp on hover. The cases run in New York (EST in November), so
// 14:04Z reads 09:04 whether the locale writes 12 or 24 hours.
describe('QuoteEditor · times (#5554)', () => {
  const zone = process.env.TZ
  const NOW = Date.parse('2026-11-06T14:07:00Z')
  beforeEach(() => {
    resetMockState()
    process.env.TZ = 'America/New_York'
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
  })
  afterEach(() => {
    vi.useRealTimers()
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  })

  const at = (iso: string) => Date.parse(iso)

  function quote(id: string, createdAt: string, accepted: boolean): Quote {
    return {
      id,
      order_item_id: ITEM_DRAFT,
      created_at: createdAt,
      source: 'manual',
      accepted,
      sliced_sha256: null,
      sliced_blob_key: null,
      plates: [],
      lines: [{ kind: 'manual', label: 'Quoted by hand', quantity: 1, unit_minor: 900, amount_minor: 900 }],
      unit_cost_minor: 900,
      unit_price_minor: 900,
      quantity: 1,
      total_minor: 900,
      created_by: { kind: 'browser', principal: null, session: null },
    }
  }

  function editor(quotes: Quote[], run?: SliceQuoteRun) {
    const draft = item(ITEM_DRAFT, ORDER_DRAFT, 'draft')
    return renderPage(
      <QuoteEditor
        orderId={ORDER_DRAFT}
        itemId={ITEM_DRAFT}
        currency="USD"
        exponent={2}
        quotes={quotes}
        editable
        onChanged={vi.fn()}
        item={draft}
        slice={{ run, start: vi.fn(), dismiss: vi.fn() }}
      />,
    )
  }

  it('shows when a running slice started and how long it has run', () => {
    editor([], { startedAt: at('2026-11-06T14:04:00Z'), error: null, known: [] })
    const running = screen.getByTestId('quote-running')
    expect(running).toHaveTextContent(/Started 09:04/)
    expect(screen.getByTestId('quote-elapsed')).toHaveTextContent('3m')
    const time = within(running).getByText(/09:04/)
    expect(time.tagName).toBe('TIME')
    expect(time).toHaveAttribute('dateTime', '2026-11-06T14:04:00.000Z')
    expect(time.getAttribute('title')).toMatch(/2026.*9:04:00.*(EST|GMT-5)/)
  })

  it('shows when a failed slice started and ended, with its error', () => {
    editor([], { startedAt: at('2026-11-06T14:04:00Z'), finishedAt: at('2026-11-06T14:06:00Z'), error: 'No printer.', known: [] })
    expect(screen.getByTestId('quote-error')).toHaveTextContent('The slice quote failed: No printer.')
    expect(screen.getByTestId('quote-error-times')).toHaveTextContent(/Started 09:04.*ended 09:06/)
  })

  it('shows when each quote was made, and marks the newest and the accepted one', () => {
    editor([quote('q-old', '2026-11-05T13:00:00Z', true), quote('q-new', '2026-11-06T14:00:00Z', false), quote('q-mid', '2026-11-06T13:30:00Z', false)])
    const old = screen.getByTestId('quote-q-old')
    const fresh = screen.getByTestId('quote-q-new')
    // Another day carries its date.
    expect(old).toHaveTextContent(/Quoted Nov 5, 08:00/)
    expect(old).toHaveTextContent('Accepted')
    expect(within(old).queryByTestId('quote-newest')).toBeNull()
    expect(fresh).toHaveTextContent(/Quoted 09:00/)
    expect(within(fresh).getByTestId('quote-newest')).toHaveTextContent('Newest')
    expect(screen.getAllByTestId('quote-newest')).toHaveLength(1)
  })

  it('marks no newest quote when there is only one', () => {
    editor([quote('q-only', '2026-11-06T14:00:00Z', false)])
    expect(screen.queryByTestId('quote-newest')).toBeNull()
  })
})

// #4673 PR 4 (order operations spec §5.2) — Quote from a slice… on the item's design, its inputs
// editable in place; and the item's print setups, grouped by revision.
describe('QuoteEditor · print setups (#4673)', () => {
  beforeEach(() => resetMockState())

  it('sends the inputs edited in the dialog, and none while they are the item’s', async () => {
    const start = vi.fn<(body: SliceQuoteRequest) => Promise<void>>().mockResolvedValue(undefined)
    const draft = item(ITEM_DRAFT, ORDER_DRAFT, 'draft', { quantity: 2 })
    const { user } = renderPage(
      <QuoteEditor orderId={ORDER_DRAFT} itemId={ITEM_DRAFT} currency="USD" exponent={2} quotes={[]} editable onChanged={vi.fn()} item={draft} slice={{ start, dismiss: vi.fn() }} startSlicing={1} />,
    )
    const dialog = await screen.findByRole('dialog', { name: 'Quote from a slice' })
    const inputs = within(dialog).getByTestId('design-inputs')
    await user.click(within(inputs).getByRole('button', { name: /^Inputs/ }))
    const name = await within(inputs).findByRole('textbox', { name: /Name on the tag/ })
    // Typed back to the item's own value, nothing is changed (#5797 review).
    await user.clear(name)
    await user.type(name, 'Reagan')
    expect(within(inputs).getByRole('button', { name: /^Inputs/ })).toHaveTextContent(/^Inputs$/)
    await user.clear(name)
    await user.type(name, 'Ada')
    expect(within(inputs).getByRole('button', { name: /changed: a new revision/ })).toBeInTheDocument()
    const slots = await within(dialog).findAllByRole('group', { name: /^Price for slot/ })
    for (const slot of slots) await priceWith(user, slot, /^Bambu PLA/)
    const quote = within(dialog).getByTestId('run-quote')
    await waitFor(() => expect(quote).toBeEnabled())
    await user.click(quote)
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1))
    const body = start.mock.calls[0]![0]
    expect(body.inputs).toEqual({ ...draft.reference!.inputs, params: { ...(draft.reference!.inputs as { params: object }).params, name: 'Ada' } })
  })

  it('groups the setups by revision, and holds Accept on an older one with the reason', async () => {
    const draft = item(ITEM_DRAFT, ORDER_DRAFT, 'quoted', { quantity: 1 })
    const reference = draft.reference!
    const revisions = [
      { id: 'r1', item_id: ITEM_DRAFT, number: 1, reference: { ...reference, inputs: { params: { name: 'Reagan' }, v: 1 } }, colours: [], note: '', created_at: '2026-11-01T00:00:00Z', created_by: { kind: 'browser' } },
      { id: 'r2', item_id: ITEM_DRAFT, number: 2, reference: { ...reference, inputs: { params: { name: 'Ada' }, v: 1 } }, colours: [], note: '', created_at: '2026-11-02T00:00:00Z', created_by: { kind: 'browser' } },
    ] as unknown as NonNullable<Parameters<typeof QuoteEditor>[0]['item']>['revisions']
    const sliced = (id: string, revision: string, at: string, accepted: boolean, tier: string): Quote =>
      ({
        id,
        order_item_id: ITEM_DRAFT,
        revision_id: revision,
        created_at: at,
        source: 'slice',
        accepted,
        sliced_sha256: 'b'.repeat(64),
        sliced_blob_key: `quote-${'b'.repeat(64)}`,
        plates: [{ index: 1, print_seconds: 3720, filaments: [{ slot: 0, used_g: '12.5' }] }],
        lines: [],
        unit_cost_minor: 500,
        unit_price_minor: 900,
        quantity: 1,
        total_minor: 900,
        created_by: { kind: 'browser' },
        choices: { printer_id: 1, printer: null, path: null, choices: { tier, nozzles: [] }, prime_tower: null, supports: null, print_sequence: null },
        filament_plan: null,
      }) as unknown as Quote
    const quotes = [sliced('qa', 'r1', '2026-11-01T01:00:00Z', false, 'standard'), sliced('qb', 'r2', '2026-11-02T01:00:00Z', false, 'draft')]
    renderPage(
      <QuoteEditor
        orderId={ORDER_DRAFT}
        itemId={ITEM_DRAFT}
        currency="USD"
        exponent={2}
        quotes={quotes}
        editable
        onChanged={vi.fn()}
        item={{ ...draft, revisions, current_revision_id: 'r2' }}
        slice={{ start: vi.fn(), dismiss: vi.fn() }}
      />,
    )
    expect(screen.getAllByTestId('setup-group').map((h) => h.textContent)).toEqual(['Revision 2 (current)', 'Revision 1'])
    const old = screen.getByTestId('quote-qa')
    expect(within(old).getByRole('button', { name: 'Accept' })).toBeDisabled()
    expect(within(old).getByTestId('setup-old-revision')).toHaveTextContent('older revision')
    const current = screen.getByTestId('quote-qb')
    expect(within(current).getByRole('button', { name: 'Accept' })).toBeEnabled()
    expect(within(current).getByTestId('setup-facts')).toHaveTextContent('1 plate · 1h 2m · 12.5 g')
    expect(within(current).getByRole('img', { name: 'Plate 1' })).toHaveAttribute('src', expect.stringContaining(`/quotes/qb/plates/1/thumbnail`))
  })

  // #9476 — a new quote opens on the last slice quote's setup, not the model's remembered one.
  it("opens a new quote on the last slice quote's setup", async () => {
    const start = vi.fn<(body: SliceQuoteRequest) => Promise<void>>().mockResolvedValue(undefined)
    const draft = item(ITEM_DRAFT, ORDER_DRAFT, 'quoted', { quantity: 2 })
    const last = lastSliceQuote()
    const { user } = renderPage(
      <QuoteEditor orderId={ORDER_DRAFT} itemId={ITEM_DRAFT} currency="USD" exponent={2} quotes={[last]} editable onChanged={vi.fn()} item={draft} slice={{ start, dismiss: vi.fn() }} startSlicing={1} />,
    )
    const dialog = await screen.findByRole('dialog', { name: 'Quote from a slice' })
    const slots = await within(dialog).findAllByRole('group', { name: /^Price for slot/ })
    for (const slot of slots) await priceWith(user, slot, /^Bambu PLA/)
    const quote = within(dialog).getByTestId('run-quote')
    await waitFor(() => expect(quote).toBeEnabled())
    await user.click(quote)
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1))
    const body = start.mock.calls[0]![0]
    expect(body.choices).toMatchObject({ tier: 'draft' })
    expect(body).toMatchObject({ print_sequence: 'by object', process_overrides: { skirt_loops: '3' } })
  })

  // The seed waits for the default project's answer, so Quote waits for the seed: a Quote
  // before it would send the dialog's own choices, not the last quote's.
  it("holds Quote until the last slice quote's setup is applied", async () => {
    let answer: () => void = () => undefined
    const answered = new Promise<void>((resolve) => { answer = resolve })
    server.use(http.get('*/print/projects/default', async () => { await answered }))
    const start = vi.fn<(body: SliceQuoteRequest) => Promise<void>>().mockResolvedValue(undefined)
    const draft = item(ITEM_DRAFT, ORDER_DRAFT, 'quoted', { quantity: 2 })
    const last = lastSliceQuote()
    const { user } = renderPage(
      <QuoteEditor orderId={ORDER_DRAFT} itemId={ITEM_DRAFT} currency="USD" exponent={2} quotes={[last]} editable onChanged={vi.fn()} item={draft} slice={{ start, dismiss: vi.fn() }} startSlicing={1} />,
    )
    const dialog = await screen.findByRole('dialog', { name: 'Quote from a slice' })
    const slots = await within(dialog).findAllByRole('group', { name: /^Price for slot/ })
    for (const slot of slots) await priceWith(user, slot, /^Bambu PLA/)
    const quote = within(dialog).getByTestId('run-quote')
    expect(quote).toBeDisabled()
    expect(await within(dialog).findByText("Loading the last quote's setup…")).toBeInTheDocument()
    answer()
    await waitFor(() => expect(quote).toBeEnabled())
    expect(within(dialog).queryByText("Loading the last quote's setup…")).toBeNull()
    await user.click(quote)
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1))
    expect(start.mock.calls[0]![0].choices).toMatchObject({ tier: 'draft' })
  })

  it("names a failed print choices read, not a loading setup, and Retry applies the last quote's setup (#11158)", async () => {
    let reads = 0
    server.use(
      http.get('*/choices', () => {
        reads += 1
        if (reads === 1) return HttpResponse.json({ detail: 'Bambuddy did not answer.' }, { status: 502 })
        return undefined
      }),
    )
    const start = vi.fn<(body: SliceQuoteRequest) => Promise<void>>().mockResolvedValue(undefined)
    const draft = item(ITEM_DRAFT, ORDER_DRAFT, 'quoted', { quantity: 2 })
    const { user } = renderPage(
      <QuoteEditor orderId={ORDER_DRAFT} itemId={ITEM_DRAFT} currency="USD" exponent={2} quotes={[lastSliceQuote()]} editable onChanged={vi.fn()} item={draft} slice={{ start, dismiss: vi.fn() }} startSlicing={1} />,
    )
    const dialog = await screen.findByRole('dialog', { name: 'Quote from a slice' })
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Bambuddy did not answer.')
    expect(within(dialog).queryByText("Loading the last quote's setup…")).toBeNull()
    expect(within(dialog).getByTestId('run-quote')).toBeDisabled()
    await user.click(within(dialog).getByRole('button', { name: 'Retry' }))
    const slots = await within(dialog).findAllByRole('group', { name: /^Price for slot/ })
    for (const slot of slots) await priceWith(user, slot, /^Bambu PLA/)
    await waitFor(() => expect(within(dialog).getByTestId('run-quote')).toBeEnabled())
    expect(within(dialog).queryByText(/quote's setup/)).toBeNull()
    await user.click(within(dialog).getByTestId('run-quote'))
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1))
    expect(start.mock.calls[0]![0].choices).toMatchObject({ tier: 'draft' })
  })

  it('names what a setup changed from the accepted one', () => {
    const draft = item(ITEM_DRAFT, ORDER_DRAFT, 'approved', { quantity: 1 })
    const base = { order_item_id: ITEM_DRAFT, revision_id: null, source: 'slice', plates: [], lines: [], unit_cost_minor: 1, unit_price_minor: 1, quantity: 1, total_minor: 1, created_by: { kind: 'browser' }, filament_plan: null }
    const setup = (tier: string) => ({ printer_id: 1, printer: null, path: null, choices: { tier, nozzles: [] }, prime_tower: null, supports: null, print_sequence: null })
    const quotes = [
      { ...base, id: 'qa', created_at: '2026-11-01T00:00:00Z', accepted: true, choices: setup('standard') },
      { ...base, id: 'qb', created_at: '2026-11-02T00:00:00Z', accepted: false, choices: setup('draft') },
    ] as unknown as Quote[]
    renderPage(<QuoteEditor orderId={ORDER_DRAFT} itemId={ITEM_DRAFT} currency="USD" exponent={2} quotes={quotes} editable={false} onChanged={vi.fn()} item={draft} />)
    expect(within(screen.getByTestId('quote-qb')).getByTestId('setup-changes')).toHaveTextContent('Changed from the accepted: quality standard → draft')
    expect(within(screen.getByTestId('quote-qa')).queryByTestId('setup-changes')).toBeNull()
  })
})

// #5283: on a storefront order the customer accepts a price; the shop accepts for them with a reason.
describe('QuoteEditor · a storefront order (#5283)', () => {
  beforeEach(() => resetMockState())

  it('offers Accept for the customer… and records a typed price only', async () => {
    const quote = await api.quoteOrderItem(ORDER_DRAFT, ITEM_DRAFT, { unit_price_minor: 1000 })
    const accept = vi.spyOn(api, 'acceptOrderQuote')
    const record = vi.spyOn(api, 'quoteOrderItem')
    const { user } = renderPage(
      <QuoteEditor orderId={ORDER_DRAFT} itemId={ITEM_DRAFT} currency="USD" exponent={2} quotes={[quote]} editable onChanged={vi.fn()} storefront />,
    )
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Record and accept' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Accept for the customer…' })).toBeInTheDocument()
    await user.type(screen.getByLabelText('Price per unit (USD)'), '12')
    await user.click(screen.getByRole('button', { name: 'Record' }))
    await waitFor(() => expect(record).toHaveBeenCalledTimes(1))
    expect(accept).not.toHaveBeenCalled()
  })
})

// #5828 review — the page's slice request is used once: the dialog that opened for it says
// so, and the page then passes no request, so a remount leaves the dialog closed.
describe('QuoteEditor · a slice request is used once (#4673)', () => {
  beforeEach(() => resetMockState())

  it('reports the dialog it opened, and a remount with no request opens none', async () => {
    const draft = item(ITEM_DRAFT, ORDER_DRAFT, 'draft', { quantity: 1 })
    const opened = vi.fn()
    const editor = (asked: number) => (
      <QuoteEditor orderId={ORDER_DRAFT} itemId={ITEM_DRAFT} currency="USD" exponent={2} quotes={[]} editable onChanged={vi.fn()} item={draft} slice={{ start: vi.fn(), dismiss: vi.fn() }} startSlicing={asked} onSliceOpened={opened} />
    )
    const first = renderPage(editor(1))
    expect(await screen.findByRole('dialog', { name: 'Quote from a slice' })).toBeInTheDocument()
    expect(opened).toHaveBeenCalledTimes(1)
    first.unmount()
    renderPage(editor(0))
    await screen.findByTestId('quote-from-slice')
    expect(screen.queryByRole('dialog', { name: 'Quote from a slice' })).toBeNull()
    expect(opened).toHaveBeenCalledTimes(1)
  })

  it('names a group of a revision the list lacks by its id, current or not', () => {
    const quotes: Quote[] = []
    expect(groupName({ key: 'abcdef123456', revision: null, current: true, quotes })).toBe('Revision abcdef12 (current)')
    expect(groupName({ key: 'abcdef123456', revision: null, current: false, quotes })).toBe('Revision abcdef12')
    expect(groupName({ key: null, revision: null, current: false, quotes })).toBe('No revision')
  })
})

// #9091 — an accepted item takes a slice quote of other slicer settings: Quote from a slice…
// on its own design, and Accept on a slice quote only. No typed price, no inputs.
describe('QuoteEditor · a settings re-quote of an accepted item (#9091)', () => {
  beforeEach(() => resetMockState())

  function quote(id: string, source: Quote['source'], accepted: boolean): Quote {
    return {
      id,
      order_item_id: ITEM_DRAFT,
      created_at: accepted ? '2026-11-05T13:00:00Z' : '2026-11-06T14:00:00Z',
      source,
      accepted,
      sliced_sha256: null,
      sliced_blob_key: null,
      plates: [],
      lines: [],
      unit_cost_minor: 900,
      unit_price_minor: 900,
      quantity: 1,
      total_minor: 900,
      created_by: { kind: 'browser', principal: null, session: null },
    }
  }

  /** A slice quote recorded as a settings re-quote of `agreed` (`record_slice_quote`). */
  function requote(id: string, agreed = 'q-agreed'): Quote {
    return { ...quote(id, 'slice', false), requotes_quote_id: agreed }
  }

  function editor(settingsRequote: boolean) {
    return renderPage(
      <QuoteEditor
        orderId={ORDER_DRAFT}
        itemId={ITEM_DRAFT}
        currency="USD"
        exponent={2}
        quotes={[quote('q-agreed', 'manual', true), quote('q-hand', 'manual', false), requote('q-slice')]}
        editable={false}
        settingsRequote={settingsRequote}
        onChanged={vi.fn()}
        item={item(ITEM_DRAFT, ORDER_DRAFT, 'approved')}
        slice={{ start: vi.fn(), dismiss: vi.fn() }}
      />,
    )
  }

  it('offers a slice quote and its Accept, and no typed price or other Accept', async () => {
    const { user } = editor(true)
    expect(within(screen.getByTestId('quote-q-slice')).getByRole('button', { name: 'Accept' })).toBeInTheDocument()
    expect(within(screen.getByTestId('quote-q-hand')).queryByRole('button', { name: 'Accept' })).toBeNull()
    expect(screen.queryByLabelText('Price per unit (USD)')).toBeNull()
    expect(screen.getByText(/The accepted price stands until you accept the new quote\./)).toBeInTheDocument()
    await user.click(screen.getByTestId('quote-from-slice'))
    const dialog = await screen.findByRole('dialog', { name: 'Quote from a slice' })
    expect(within(dialog).queryByTestId('design-inputs')).toBeNull()
  })

  it('accepts a storefront order\'s settings re-quote with a plain Accept, the shop\'s own', async () => {
    const order = state.orders.find((o) => o.id === ORDER_ACCEPTED)!
    order.source = 'storefront'
    const approved = state.items.find((i) => i.order_id === ORDER_ACCEPTED && i.status === 'approved')!
    // As the mock's slice quote route records a settings re-quote: it names the agreed quote.
    const agreed = state.quotes.find((q) => q.order_item_id === approved.id && q.accepted)!.id
    state.quotes.push({ ...requote('q-settings', agreed), order_item_id: approved.id, revision_id: approved.current_revision_id, quantity: approved.quantity, total_minor: 900 * approved.quantity })
    const changed = vi.fn()
    const { user } = renderPage(
      <QuoteEditor
        orderId={ORDER_ACCEPTED}
        itemId={approved.id}
        currency="USD"
        exponent={2}
        quotes={state.quotes.filter((q) => q.order_item_id === approved.id)}
        editable={false}
        settingsRequote
        storefront
        onChanged={changed}
        item={approved}
        slice={{ start: vi.fn(), dismiss: vi.fn() }}
      />,
    )
    const row = screen.getByTestId('quote-q-settings')
    expect(within(row).queryByRole('button', { name: /Accept for the customer/ })).toBeNull()
    await user.click(within(row).getByRole('button', { name: 'Accept' }))
    await waitFor(() => expect(changed).toHaveBeenCalled())
    expect(state.quotes.find((q) => q.id === 'q-settings')?.accepted).toBe(true)
  })

  it('offers Accept on the newest slice quote only, never an older one the API calls stale', () => {
    renderPage(
      <QuoteEditor
        orderId={ORDER_DRAFT}
        itemId={ITEM_DRAFT}
        currency="USD"
        exponent={2}
        quotes={[{ ...quote('q-before', 'slice', false), created_at: '2026-11-05T09:00:00Z' }, { ...quote('q-agreed', 'manual', true), created_at: '2026-11-05T15:00:00Z' }, requote('q-old'), { ...requote('q-new'), created_at: '2026-11-07T09:00:00Z' }]}
        editable={false}
        settingsRequote
        onChanged={vi.fn()}
        item={item(ITEM_DRAFT, ORDER_DRAFT, 'approved')}
        slice={{ start: vi.fn(), dismiss: vi.fn() }}
      />,
    )
    expect(within(screen.getByTestId('quote-q-new')).getByRole('button', { name: 'Accept' })).toBeInTheDocument()
    for (const id of ['q-before', 'q-old']) expect(within(screen.getByTestId(`quote-${id}`)).queryByRole('button', { name: 'Accept' })).toBeNull()
  })

  it('offers no Accept on a newest slice quote that re-quotes nothing, which the API calls stale', () => {
    renderPage(
      <QuoteEditor
        orderId={ORDER_DRAFT}
        itemId={ITEM_DRAFT}
        currency="USD"
        exponent={2}
        quotes={[quote('q-agreed', 'manual', true), quote('q-unlinked', 'slice', false)]}
        editable={false}
        settingsRequote
        onChanged={vi.fn()}
        item={item(ITEM_DRAFT, ORDER_DRAFT, 'approved')}
        slice={{ start: vi.fn(), dismiss: vi.fn() }}
      />,
    )
    expect(within(screen.getByTestId('quote-q-unlinked')).queryByRole('button', { name: 'Accept' })).toBeNull()
  })

  it('offers neither without the re-quote', () => {
    editor(false)
    expect(within(screen.getByTestId('quote-q-slice')).queryByRole('button', { name: 'Accept' })).toBeNull()
    expect(screen.queryByTestId('quote-from-slice')).toBeNull()
  })
})
