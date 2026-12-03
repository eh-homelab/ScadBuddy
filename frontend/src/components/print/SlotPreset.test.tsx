import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { SlotNeed, SpoolOption } from '../../api/types'
import { SlotPreset } from './SlotPreset'

const slot: SlotNeed = { slot_id: 1, material: 'PLA', colour: '#000000', used_grams: null, colour_matches: [] }
const silk: SpoolOption = {
  spool_id: 119,
  material: 'PLA',
  slicer_filament: 'sb-151',
  slicer_filament_name: 'DEEPLEE PLA Silk Multi-Color Black / Red (SB) @H2C',
  slicer_filament_from: 'type',
  slicer_filament_size: '0.4',
}

function show(spool: SpoolOption | undefined, size = '0.4') {
  render(<SlotPreset slot={slot} presets={[]} chosen={undefined} size={size} spool={spool} onChange={vi.fn()} />)
  return screen.getByLabelText('Filament preset for slot 1')
}

describe('SlotPreset (#9094)', () => {
  it("names the chosen spool's preset and that its type gives it", () => {
    expect(show(silk)).toHaveTextContent("Spool's preset: DEEPLEE PLA Silk Multi-Color Black / Red (SB) @H2C")
    expect(screen.getByTestId('slot-preset-from-1')).toHaveTextContent("From the spool's filament type, for a 0.4 mm nozzle.")
  })

  it("says the spool's own preset row gives it", () => {
    show({ ...silk, slicer_filament_from: 'spool' })
    expect(screen.getByTestId('slot-preset-from-1')).toHaveTextContent('Set on the spool, for a 0.4 mm nozzle.')
  })

  it("names the tray's preset when the spool has none for the nozzle", () => {
    const tray: SpoolOption = { spool_id: -3, material: 'PLA', slicer_filament: 'GFA00', tray_only: true }
    expect(show(tray)).toHaveTextContent("Tray's preset: GFA00")
    expect(screen.getByTestId('slot-preset-from-1')).toHaveTextContent(
      'The spool has no preset for a 0.4 mm nozzle, so the slicer uses the preset the AMS reports for the tray.',
    )
  })

  it('names the generic fallback when nothing names a preset', () => {
    expect(show({ spool_id: 75, material: 'PLA' })).toHaveTextContent("Bambu's Generic PLA")
    expect(screen.getByTestId('slot-preset-from-1')).toHaveTextContent(
      "The spool has no preset for a 0.4 mm nozzle, so the slicer uses Bambu's Generic PLA.",
    )
  })

  it('names no preset for a nozzle size other than the one it was read for', () => {
    expect(show(silk, '0.6')).toHaveTextContent("The spool's own preset")
    expect(screen.getByTestId('slot-preset-from-1')).toHaveTextContent(
      "The slicer takes the spool's preset for a 0.6 mm nozzle, else the tray's, else Bambu's Generic.",
    )
  })

  it('keeps the plain label while no spool is chosen', () => {
    expect(show(undefined)).toHaveTextContent("The spool's own preset")
    expect(screen.queryByTestId('slot-preset-from-1')).toBeNull()
  })
})
