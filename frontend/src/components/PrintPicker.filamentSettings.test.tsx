import { fireEvent, screen, waitFor } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client'
import type { OrderItemPrintRequest, Output, PrintRunRequest } from '../api/types'
import { choicesView } from '../mocks/choices'
import * as fixtures from '../mocks/fixtures'
import { resetMockState } from '../mocks/handlers'
import { server } from '../mocks/server'
import { renderPage } from '../test/utils'
import { PrintPicker } from './PrintPicker'

// #9230 — the filament settings Simple sends: never on Bambuddy's slicer, which refuses
// them; an order item's quote's, never the remembered ones; and the notice names only the
// slots the output prints. An order item's print on Bambuddy's slicer says its quote needs
// a new quote (#9243) and holds Print (#9294), and the settings go as before while the
// slicer is not known.

const output = fixtures.outputs[0] as Output

/** Remembered settings for slot 1, which the output prints, and slot 9, which it does not. */
const REMEMBERED = { '1': { cooling_slowdown_logic: '1' }, '9': { nozzle_temperature: '230' } }

beforeEach(() => {
  resetMockState()
  server.use(
    http.get('/api/v1/print/outputs/:id/choices', () =>
      HttpResponse.json({
        ...choicesView,
        model_choices: { printer_id: null, filament_plan: [], filament_settings: REMEMBERED },
      }),
    ),
  )
})
afterEach(() => vi.restoreAllMocks())

function onSlicer(slicer: 'native' | 'bambuddy') {
  server.use(http.get('/api/v1/settings', () => HttpResponse.json({ ...fixtures.settings, slicer_backend: slicer })))
}

function printButton() {
  return screen.getByRole('button', { name: /^Print$/ })
}

describe('PrintPicker · remembered filament settings in Simple (#9230)', () => {
  it('sends them on the native slicer and names only the slots the output prints', async () => {
    onSlicer('native')
    const run = vi.spyOn(api, 'runPrint')
    renderPage(<PrintPicker open source={{ kind: 'output', output }} onClose={vi.fn()} onRan={vi.fn()} />)
    const notice = await screen.findByTestId('simple-filament-settings')
    await waitFor(() => expect(notice).toHaveTextContent('This print has filament settings you chose before'))
    expect(notice).toHaveTextContent('slot 1 cooling_slowdown_logic 1')
    expect(notice).not.toHaveTextContent('slot 9')

    await waitFor(() => expect(printButton()).toBeEnabled())
    fireEvent.click(printButton())
    await waitFor(() => expect(run).toHaveBeenCalled())
    expect(run.mock.calls[0]?.[1]).toMatchObject({ filament_settings: { '1': { cooling_slowdown_logic: '1' } } })
  })

  it("leaves them out on Bambuddy's slicer and says so", async () => {
    onSlicer('bambuddy')
    const run = vi.spyOn(api, 'runPrint')
    renderPage(<PrintPicker open source={{ kind: 'output', output }} onClose={vi.fn()} onRan={vi.fn()} />)
    const notice = await screen.findByTestId('simple-filament-settings')
    await waitFor(() => expect(notice).toHaveTextContent("because Bambuddy's slicer takes none"))
    expect(notice).toHaveTextContent('slot 1 cooling_slowdown_logic 1')
    expect(notice).toHaveTextContent('Switch on Advanced to remove them.')

    await waitFor(() => expect(printButton()).toBeEnabled())
    fireEvent.click(printButton())
    await waitFor(() => expect(run).toHaveBeenCalled())
    expect(run.mock.calls[0]?.[1]).not.toHaveProperty('filament_settings')
  })

  // #9243 — the backend refusal stays the guard while the slicer is not known.
  async function expectSentAsBefore(settingsRead: () => boolean) {
    const run = vi.spyOn(api, 'runPrint')
    renderPage(<PrintPicker open source={{ kind: 'output', output }} onClose={vi.fn()} onRan={vi.fn()} />)
    const notice = await screen.findByTestId('simple-filament-settings')
    await waitFor(() => expect(settingsRead()).toBe(true))
    expect(notice).toHaveTextContent('This print has filament settings you chose before')
    expect(notice).not.toHaveTextContent('Bambuddy')

    await waitFor(() => expect(printButton()).toBeEnabled())
    fireEvent.click(printButton())
    await waitFor(() => expect(run).toHaveBeenCalled())
    expect(run.mock.calls[0]?.[1]).toMatchObject({ filament_settings: { '1': { cooling_slowdown_logic: '1' } } })
  }

  it('sends them as before when the settings read fails', async () => {
    let read = false
    server.use(
      http.get('/api/v1/settings', () => {
        read = true
        return HttpResponse.json({ detail: 'settings unavailable' }, { status: 500 })
      }),
    )
    await expectSentAsBefore(() => read)
  })

  it('sends them as before while the settings read is still open', async () => {
    let read = false
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    server.use(
      http.get('/api/v1/settings', async () => {
        read = true
        await held
        return HttpResponse.json(fixtures.settings)
      }),
    )
    try {
      await expectSentAsBefore(() => read)
    } finally {
      // `api.getSettings` shares a read in flight: one left open would hold the next tests'.
      release()
      await api.getSettings()
    }
  })
})

describe("PrintPicker · an order item's print in Simple (#9230)", () => {
  function renderItemPrint(seed: PrintRunRequest) {
    const start = vi.fn<(body: OrderItemPrintRequest) => Promise<void>>(() => Promise.resolve())
    renderPage(
      <PrintPicker
        open
        source={{ kind: 'output', output }}
        onClose={vi.fn()}
        onRan={vi.fn()}
        itemPrint={{ orderId: 'o1', itemId: 'i1', seed, start }}
      />,
    )
    return start
  }

  async function printItem(start: ReturnType<typeof renderItemPrint>) {
    await screen.findByTestId('filament-slot-1')
    await waitFor(() => expect(screen.getByTestId('run-item-print')).toBeEnabled())
    fireEvent.click(screen.getByTestId('run-item-print'))
    await waitFor(() => expect(start).toHaveBeenCalled())
    return (start.mock.calls[0] as unknown[])[0] as OrderItemPrintRequest
  }

  const quoted = {
    printer_id: 1,
    choices: { nozzles: [{ size: '0.4', flow: 'standard' }] },
    all_plates: true,
  } as PrintRunRequest

  it('sends none when its quote recorded none, whatever is remembered', async () => {
    onSlicer('native')
    const start = renderItemPrint(quoted)
    const sent = await printItem(start)
    expect(sent.filament_settings).toBeNull()
  })

  it("sends its quote's", async () => {
    onSlicer('native')
    const start = renderItemPrint({ ...quoted, filament_settings: { '1': { nozzle_temperature: '220' } } })
    const sent = await printItem(start)
    expect(sent.filament_settings).toEqual({ '1': { nozzle_temperature: '220' } })
    expect(screen.queryByTestId('item-quote-filament-settings')).not.toBeInTheDocument()
  })

  // #9243 — Advanced cannot help: a print without the quote's settings is refused too.
  // #9294 — so Print is held, and the notice says why.
  it("holds Print on Bambuddy's slicer and says its quote's settings need a new quote", async () => {
    onSlicer('bambuddy')
    const start = renderItemPrint({ ...quoted, filament_settings: { '1': { nozzle_temperature: '220' } } })
    // The notice names the slots the output prints, so it waits for them, as a print does.
    await screen.findByTestId('filament-slot-1')
    const notice = await screen.findByTestId('item-quote-filament-settings')
    await waitFor(() =>
      expect(notice).toHaveTextContent(
        'The quote of this line item has filament settings: slot 1 nozzle_temperature 220.',
      ),
    )
    expect(notice).toHaveTextContent('Quote the item again without them, or use the native slicer.')
    expect(notice).not.toHaveTextContent('Switch on Advanced')
    expect(screen.getByTestId('run-item-print')).toBeDisabled()
    fireEvent.click(screen.getByTestId('run-item-print'))
    expect(start).not.toHaveBeenCalled()
  })

  // #9305 — Advanced cannot print it either, so Print stays held there.
  it("keeps Print held on Bambuddy's slicer after Advanced is switched on", async () => {
    onSlicer('bambuddy')
    const start = renderItemPrint({ ...quoted, filament_settings: { '1': { nozzle_temperature: '220' } } })
    await screen.findByTestId('filament-slot-1')
    await waitFor(() => expect(screen.getByTestId('run-item-print')).toBeDisabled())
    fireEvent.click(await screen.findByRole('switch', { name: 'Advanced' }))
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Advanced' })).toBeChecked())
    expect(screen.getByTestId('item-quote-filament-settings')).toHaveTextContent('Quote the item again without them')
    expect(screen.getByTestId('run-item-print')).toBeDisabled()
    fireEvent.click(screen.getByTestId('run-item-print'))
    expect(start).not.toHaveBeenCalled()
  })

  it('does not hold Print for the same item on the native slicer', async () => {
    onSlicer('native')
    renderItemPrint({ ...quoted, filament_settings: { '1': { nozzle_temperature: '220' } } })
    await screen.findByTestId('filament-slot-1')
    await waitFor(() => expect(screen.getByTestId('run-item-print')).toBeEnabled())
    expect(screen.queryByTestId('item-quote-filament-settings')).not.toBeInTheDocument()
  })

  it("shows no notice on Bambuddy's slicer when its quote recorded none", async () => {
    onSlicer('bambuddy')
    renderItemPrint(quoted)
    await screen.findByTestId('filament-slot-1')
    await waitFor(() => expect(screen.getByTestId('run-item-print')).toBeEnabled())
    expect(screen.queryByTestId('item-quote-filament-settings')).not.toBeInTheDocument()
  })
})
