import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { HttpResponse, http } from 'msw'
import { describe, expect, it } from 'vitest'
import type { LanRunControl } from '../../api/types'
import { server } from '../../mocks/server'
import { LanRunControls } from './LanRunControls'

const RUN = 'fedcba9876543210fedcba9876543210'

function posted(action: 'stop' | 'plate-cleared' | 'supports-confirmed', status = 202) {
  const calls: string[] = []
  server.use(
    http.post(`/api/v1/print/runs/:id/${action}`, ({ params }) => {
      calls.push(String(params.id))
      return status === 202
        ? HttpResponse.json({ id: RUN }, { status })
        : HttpResponse.json({ title: 'Conflict', detail: 'This run has no prints still to start.' }, { status })
    }),
  )
  return calls
}

function controls(control: Partial<LanRunControl> = {}) {
  render(<LanRunControls control={{ run_id: RUN, waiting: 2, awaiting_clear: false, queued: false, queued_for_print: false, printer_idle: false, awaiting_spools: [], waiting_for_trays: false, clear_said: false, awaiting_supports: false, ...control }} printerName="H2C" />)
}

describe('LanRunControls (#4942, #4939)', () => {
  it('stops the rest only after the confirmation, saying the print on the printer carries on', async () => {
    const calls = posted('stop')
    controls()
    const user = userEvent.setup()
    expect(screen.getByTestId('lan-run-controls')).toHaveTextContent('2 prints still to start')
    expect(screen.queryByRole('button', { name: /Plate is clear/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Stop the rest' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveTextContent('The print on H2C now carries on')
    expect(calls).toEqual([])
    await user.click(within(dialog).getByRole('button', { name: 'Stop them' }))
    await waitFor(() => expect(calls).toEqual([RUN]))
    expect(await screen.findByText(/Stopping the prints still to start/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Stop the rest' })).toBeDisabled()
  })

  it('keeps them when the confirmation is dismissed', async () => {
    const calls = posted('stop')
    controls()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Stop the rest' }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Keep them' }))
    expect(calls).toEqual([])
  })

  it('asks for the plate to be cleared, and starts the next print once it is', async () => {
    const calls = posted('plate-cleared')
    controls({ awaiting_clear: true })
    const user = userEvent.setup()
    expect(screen.getByTestId('lan-run-controls')).toHaveTextContent('Clear the plate of H2C')
    await user.click(screen.getByRole('button', { name: 'Plate is clear — start the next print' }))
    await waitFor(() => expect(calls).toEqual([RUN]))
    expect(await screen.findByText(/Starting the next print/)).toBeInTheDocument()
  })

  it('offers no second clear once the run recorded one, as a refresh reads it (#9155)', () => {
    controls({ awaiting_clear: false, clear_said: true })
    const strip = screen.getByTestId('lan-run-controls')
    expect(strip).toHaveTextContent('The plate of H2C was said clear. 2 prints still to start.')
    expect(strip).toHaveTextContent('Starting the next print…')
    expect(screen.queryByRole('button', { name: /Plate is clear/ })).not.toBeInTheDocument()
  })

  it('says the next print starts, not that it is queued, for a queued run said clear (#9155)', () => {
    controls({ waiting: 1, queued: true, clear_said: true })
    const strip = screen.getByTestId('lan-run-controls')
    expect(strip).toHaveTextContent('The plate of H2C was said clear. 1 print still to start.')
    expect(strip).not.toHaveTextContent('Queued until')
  })

  it('lets a run held for its supports print without them (#10167)', async () => {
    const calls = posted('supports-confirmed')
    controls({ waiting: 1, awaiting_supports: true })
    const user = userEvent.setup()
    const strip = screen.getByTestId('lan-run-controls')
    expect(strip).toHaveTextContent('the slicer warned that this print needs supports')
    expect(screen.queryByRole('button', { name: /Plate is clear/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Print without supports' }))
    await waitFor(() => expect(calls).toEqual([RUN]))
    expect(await screen.findByText('Reading H2C, then starting the print…')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Print without supports' })).toBeDisabled()
  })

  it('keeps saying the print starts once the supports wait has ended, until it starts (#11246)', async () => {
    posted('supports-confirmed')
    const base: LanRunControl = { run_id: RUN, waiting: 1, awaiting_clear: false, queued: false, queued_for_print: false, printer_idle: false, awaiting_spools: [], waiting_for_trays: false, clear_said: false, awaiting_supports: true }
    const { rerender } = render(<LanRunControls control={base} printerName="H2C" />)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Print without supports' }))
    expect(await screen.findByText('Reading H2C, then starting the print…')).toBeInTheDocument()
    rerender(<LanRunControls control={{ ...base, awaiting_supports: false }} printerName="H2C" />)
    expect(screen.getByText('Reading H2C, then starting the print…')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Stop the rest' })).toBeEnabled()
    rerender(<LanRunControls control={{ ...base, awaiting_supports: false, queued: true, queued_for_print: true }} printerName="H2C" />)
    expect(screen.queryByText('Reading H2C, then starting the print…')).not.toBeInTheDocument()
    rerender(<LanRunControls control={{ ...base, awaiting_supports: false, waiting: 0 }} printerName="H2C" />)
    expect(screen.queryByText('Reading H2C, then starting the print…')).not.toBeInTheDocument()
  })

  it('says why the backend refused', async () => {
    posted('stop', 409)
    controls()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Stop the rest' }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Stop them' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('no prints still to start')
  })
})

// #6871 — a run queued on a busy printer has started nothing yet.
describe('LanRunControls · a run queued on a busy printer', () => {
  it('says it waits for the print the printer runs', () => {
    controls({ waiting: 1, queued: true, queued_for_print: true })
    expect(screen.getByTestId('lan-run-controls')).toHaveTextContent(
      'Queued until H2C has finished the print it is running. 1 print still to start.',
    )
  })

  it('says the plate may still hold the print before when the printer reads idle', () => {
    controls({ waiting: 1, queued: true, queued_for_print: false, printer_idle: true })
    const text = screen.getByTestId('lan-run-controls')
    expect(text).toHaveTextContent(
      'Queued until the plate of H2C is said clear. It reads idle, but its plate may still hold the print before: clear it if so.',
    )
    expect(text).not.toHaveTextContent('holds a print that has ended')
  })

  it('says it waits for a cleared plate when no print is running', () => {
    controls({ waiting: 1, queued: true, queued_for_print: false })
    const text = screen.getByTestId('lan-run-controls')
    expect(text).toHaveTextContent('Queued until the plate of H2C is clear: it holds a print that has ended.')
    expect(text).not.toHaveTextContent('the print it is running')
  })

  it('names each spool a run waits for and where it is, and still stops it (#8683)', async () => {
    const calls = posted('stop')
    controls({
      waiting: 1,
      awaiting_spools: [
        { slot_id: 1, sb_number: 12, label: 'S-12 Bambu PLA Red', storage_location: 'Shelf A', loaded_in: null, unread: false },
        { slot_id: 2, sb_number: 13, label: 'S-13 PLA Blue', storage_location: null, loaded_in: 'X1C', unread: false },
        // Only a tray on the left nozzle's side can feed it (no Filament Track Switch).
        { slot_id: 3, sb_number: 14, label: 'S-14 PETG Grey', storage_location: 'Shelf B', loaded_in: null, side: 'L', unread: false },
      ],
    })
    const strip = screen.getByTestId('lan-run-awaiting-spools')
    expect(strip).toHaveTextContent('Waiting for these spools to be loaded into H2C')
    expect(strip).toHaveTextContent('S-12 Bambu PLA Red, stored in Shelf A')
    expect(strip).toHaveTextContent('S-13 PLA Blue, in X1C')
    expect(strip).toHaveTextContent('S-14 PETG Grey, stored in Shelf B; load it into the left AMS')
    expect(screen.queryByRole('button', { name: /Plate is clear/ })).not.toBeInTheDocument()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Stop the rest' }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Stop them' }))
    await waitFor(() => expect(calls).toEqual([RUN]))
  })

  it('says the trays are read again while they cannot be read, and asks for no spool (#8842)', () => {
    controls({ waiting: 1, waiting_for_trays: true })
    const text = screen.getByTestId('lan-run-controls')
    expect(text).toHaveTextContent('Waiting to read the trays of H2C: ScadBuddy reads them again shortly. 1 print still to start.')
    expect(text).not.toHaveTextContent('each once the printer has finished the one before')
    expect(screen.queryByTestId('lan-run-awaiting-spools')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Stop the rest' })).toBeEnabled()
  })
})
