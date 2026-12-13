import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { choose } from '../../test/select'
import type { RackPickView } from '../../api/types'
import { RackNozzleLine, RackNozzleStep } from './RackNozzle'

const two = { position: 2, nozzle_diameter: '0.4', flow: 'standard', color: '#00629B', nozzle_type: 'HS01', material: null, prints: 4, print_seconds: 7200, pending: 0 } as const
const three = { position: 3, nozzle_diameter: '0.4', flow: 'standard', color: '#FF6A13', nozzle_type: 'HS01', material: null, prints: 0, print_seconds: 0, pending: 0 } as const
const rack: RackPickView = {
  group_id: null,
  position: 3,
  reason: 'already loaded with this color',
  unsafe_material: false,
  glow_unchecked: false,
  options: [two, three],
}

describe('RackNozzleLine (#836)', () => {
  it('names the position, its size and flow, and the reason', () => {
    render(<RackNozzleLine rack={rack} algorithm="least_used" />)
    expect(screen.getByTestId('rack-nozzle-line')).toHaveTextContent(
      'Right nozzle from the rack: position 3 (0.4 Standard) — already loaded with this color',
    )
  })

  it('names the pick without a dash when there is no reason', () => {
    render(<RackNozzleLine rack={{ ...rack, reason: null }} algorithm="least_used" />)
    expect(screen.getByTestId('rack-nozzle-line').textContent).toBe('Right nozzle from the rack: position 3 (0.4 Standard)')
  })

  it('says Bambuddy picks when the algorithm leaves it to Bambuddy', () => {
    render(<RackNozzleLine rack={{ ...rack, position: null, reason: null }} algorithm="bambuddy" route="bambuddy" />)
    expect(screen.getByTestId('rack-nozzle-line')).toHaveTextContent('Right nozzle from the rack: Bambuddy picks at dispatch')
  })

  // #10313 — Bambuddy is an optional integration: only a print on its route names it.
  it.each([
    ['native', 'Right nozzle from the rack: the printer picks'],
    [null, 'Right nozzle from the rack: picked when the print is sent'],
  ] as const)('names no Bambuddy for that algorithm on the route %s', (route, text) => {
    render(<RackNozzleLine rack={{ ...rack, position: null, reason: null }} algorithm="bambuddy" route={route} />)
    expect(screen.getByTestId('rack-nozzle-line')).toHaveTextContent(text)
    expect(screen.getByTestId('rack-nozzle-line')).not.toHaveTextContent('Bambuddy')
  })

  it('says when Glow could not be checked', () => {
    render(<RackNozzleLine rack={{ ...rack, glow_unchecked: true }} algorithm="least_used" />)
    expect(screen.getByText(/Glow could not be checked/)).toBeInTheDocument()
  })

  it('names each slot Glow could not be checked on, and links the Filament page (#6872)', () => {
    render(
      <MemoryRouter>
        <RackNozzleLine
          rack={{
            ...rack,
            glow_unchecked: true,
            unchecked: [
              { slot_id: 1, reason: 'not_in_inventory', spool_number: 45 },
              { slot_id: 2, reason: 'not_in_inventory', tray: 'HT-A', material: 'PETG', colour: '#A7AEB2', colour_word: 'grey' },
              { slot_id: 3, reason: 'empty_tray', tray: 'AMS-A slot 2' },
              { slot_id: 4, reason: 'no_spool', material: 'PLA', colour: '#FFFFFF', colour_word: 'white' },
              { slot_id: 5, reason: 'no_type', tray: 'AMS-A slot 1', material: 'PLA' },
              { slot_id: 6, reason: 'no_type', spool_number: 12 },
              { slot_id: 7, reason: 'no_type' },
            ],
          }}
          algorithm="least_used"
        />
      </MemoryRouter>,
    )
    const lines = screen.getAllByTestId('rack-glow-unchecked').map((line) => line.textContent)
    expect(lines).toEqual([
      'Slot 1: spool #45 is not in the inventory, so Glow could not be checked. Open Filament',
      'Slot 2: the grey PETG in HT-A is not in the inventory, so Glow could not be checked. Open Filament',
      'Slot 3: AMS-A slot 2 has no spool in it, so Glow could not be checked.',
      'Slot 4 (white PLA) has no spool chosen, so Glow could not be checked.',
      // R-6876-6: the tray's material is no stand-in for the spool's type.
      'Slot 5: the spool in AMS-A slot 1 has no type, so Glow could not be checked. Open Filament',
      'Slot 6: spool #12 has no type, so Glow could not be checked. Open Filament',
      'Slot 7: its spool has no type, so Glow could not be checked. Open Filament',
    ])
    expect(screen.queryByText(/A spool is not in the inventory/)).toBeNull()
    for (const link of screen.getAllByRole('link', { name: 'Open Filament' })) {
      expect(link).toHaveAttribute('href', '/filament/spools')
    }
  })

  it('shows nothing without a rack', () => {
    const { container } = render(<RackNozzleLine rack={null} algorithm="least_used" />)
    expect(container).toBeEmptyDOMElement()
  })
})

describe('RackNozzleStep (#836, #2166)', () => {
  it('is one list, Automatic or a position by hand, with how Automatic ranks them', async () => {
    const user = userEvent.setup()
    const onAlgorithm = vi.fn()
    const onPosition = vi.fn()
    render(
      <RackNozzleStep rack={rack} algorithm="least_used" position={null} onAlgorithm={onAlgorithm} onPosition={onPosition} />,
    )
    expect(screen.getByRole('radio', { name: 'Automatic' })).toBeChecked()
    await choose(user, screen.getByRole('combobox', { name: 'Rack algorithm' }), 'Oldest first')
    expect(onAlgorithm).toHaveBeenCalledWith('oldest_first')
    fireEvent.click(screen.getByRole('radio', { name: /Position 2/ }))
    expect(onPosition).toHaveBeenLastCalledWith(2)
  })

  // #10313 — the ranking that leaves the pick to whoever sends the print, by route.
  it.each([
    ['bambuddy', 'Let Bambuddy pick'],
    ['native', 'Let the printer pick'],
    [null, 'Decide when the print is sent'],
  ] as const)('names that ranking on the route %s, in the list and when it is chosen', async (route, label) => {
    const user = userEvent.setup()
    const onAlgorithm = vi.fn()
    const { rerender } = render(
      <RackNozzleStep rack={rack} algorithm="least_used" position={null} onAlgorithm={onAlgorithm} onPosition={vi.fn()} route={route} />,
    )
    await choose(user, screen.getByRole('combobox', { name: 'Rack algorithm' }), label)
    expect(onAlgorithm).toHaveBeenCalledWith('bambuddy')

    rerender(<RackNozzleStep rack={rack} algorithm="bambuddy" position={null} onAlgorithm={onAlgorithm} onPosition={vi.fn()} route={route} />)
    const trigger = screen.getByRole('combobox', { name: 'Rack algorithm' })
    expect(trigger).toHaveTextContent(label)
    if (route !== 'bambuddy') expect(trigger).not.toHaveTextContent('Bambuddy')
  })

  it('says a LAN print leaves Let Bambuddy pick to the printer', () => {
    const { rerender } = render(
      <RackNozzleStep rack={rack} algorithm="bambuddy" position={null} onAlgorithm={vi.fn()} onPosition={vi.fn()} />,
    )
    expect(screen.getByTestId('rack-algorithm-bambuddy')).toHaveTextContent(
      'Printed over the LAN, the printer picks the hotends itself. A position picked above is sent only when the plate prints from one rack nozzle group; with several, the printer picks them all.',
    )
    rerender(<RackNozzleStep rack={rack} algorithm="least_used" position={null} onAlgorithm={vi.fn()} onPosition={vi.fn()} />)
    expect(screen.queryByTestId('rack-algorithm-bambuddy')).toBeNull()
  })

  it('names each hotend by the filament it last ran, never by a hex', () => {
    const ran: RackPickView = {
      ...rack,
      options: [{ ...two, filament_type: 'PLA', color_word: 'blue' }, three],
    }
    render(<RackNozzleStep rack={ran} algorithm="least_used" position={2} onAlgorithm={vi.fn()} onPosition={vi.fn()} />)
    const step = screen.getByTestId('rack-step')
    expect(step).toHaveTextContent('Position 2 · 0.4 Standard · last ran blue PLA')
    expect(step.textContent).not.toMatch(/#00629B/i)
    expect(screen.getByRole('radio', { name: /Position 2/ })).toBeChecked()
  })

  it('says how many prints are queued on a position but not settled (#1079)', () => {
    const queued: RackPickView = { ...rack, options: [{ ...two, pending: 2 }, three] }
    render(<RackNozzleStep rack={queued} algorithm="least_used" position={null} onAlgorithm={vi.fn()} onPosition={vi.fn()} />)
    expect(screen.getByTestId('rack-step')).toHaveTextContent('4 prints · 2 queued')
  })
})
