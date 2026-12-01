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
// slots the output prints.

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

    await waitFor(() => expect(printButton()).toBeEnabled())
    fireEvent.click(printButton())
    await waitFor(() => expect(run).toHaveBeenCalled())
    expect(run.mock.calls[0]?.[1]).not.toHaveProperty('filament_settings')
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
  })
})
