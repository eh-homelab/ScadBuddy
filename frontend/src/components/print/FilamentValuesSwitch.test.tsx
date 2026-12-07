import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ColourMatchSwitch } from './ColourMatchSwitch'
import { FILAMENT_VALUES_NONE_TEXT, FilamentValuesSwitch } from './FilamentValuesSwitch'

const MAY = "A spool's ScadBuddy filament preset may give the slice its filament process values."

function show(ownPresets: boolean | null, slots: Parameters<typeof FilamentValuesSwitch>[0]['slots'] = null) {
  return render(<FilamentValuesSwitch checked onChange={vi.fn()} applied slots={slots} ownPresets={ownPresets} />)
}

describe('FilamentValuesSwitch (#10073)', () => {
  it('says that no spool\'s preset sets process values when no chosen slot has a ScadBuddy preset', () => {
    show(false)
    expect(screen.getByText(FILAMENT_VALUES_NONE_TEXT)).toBeInTheDocument()
    expect(screen.queryByText(MAY)).not.toBeInTheDocument()
  })

  it('says "may" while a slot has a ScadBuddy preset, or its preset is not known', () => {
    show(true)
    expect(screen.getByText(MAY)).toBeInTheDocument()
    show(null)
    expect(screen.getAllByText(MAY)).toHaveLength(2)
    expect(screen.queryByText(FILAMENT_VALUES_NONE_TEXT)).not.toBeInTheDocument()
  })

  it('keeps the slot list once the values are read', () => {
    show(false, [{ slot: 1, ref: 'sb-41', name: 'PLA Speedy @H2C', per_part: {}, print_wide: { skirt_loops: '2' } }])
    expect(screen.getByTestId('filament-values-slots')).toHaveTextContent('Slot 1: PLA Speedy @H2C')
    expect(screen.queryByText(FILAMENT_VALUES_NONE_TEXT)).not.toBeInTheDocument()
  })

  it('lays out its help as "Wait for the right colour" does: under the label', () => {
    show(true)
    render(<ColourMatchSwitch value onChange={vi.fn()} />)
    const values = document.getElementById('print-filament-values-help')!
    const colour = document.getElementById('print-colour-match-help')!
    expect(values.parentElement!.className).toBe(colour.parentElement!.className)
    expect(values.className).toBe(colour.className)
    // The help starts a line of its own, in the label's column.
    expect(values.className).toContain('col-start-2')
  })
})
