import { render, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { OpenPrintTagFields, type OpenPrintTag } from './OpenPrintTagFields'

// The OpenPrintTag specification's vector 01 (tests/encode_decode/01, #8067) as core decodes it,
// with 250 g used written to its aux section.
const read: OpenPrintTag = {
  format: 'openprinttag',
  decoder_version: 1,
  regions: { meta: { offset: 0, size: 4 }, main: { offset: 4, size: 206 }, aux: { offset: 210, size: 35 } },
  main: {
    brand_name: 'Prusament',
    material_name: 'PLA Prusa Galaxy Black',
    material_type: 'PLA',
    material_type_id: 0,
    primary_color: '#3D3E3DFF',
    primary_color_ral: '270 30 20',
    nominal_netto_full_weight: 1000,
    actual_netto_full_weight: 1012,
    empty_container_weight: 280,
    density: 1.240234375,
    min_print_temperature: 205,
    max_print_temperature: 225,
    min_bed_temperature: 40,
    max_bed_temperature: 60,
    manufactured_date: '2025-09-24T10:28:39Z',
    gtin: 8594173675001,
  },
  aux: { consumed_weight: 250 },
}

describe('OpenPrintTagFields (#8067)', () => {
  it('lists what the tag says, as the Bambu card does', () => {
    render(<OpenPrintTagFields tag={read} />)
    const panel = screen.getByRole('region', { name: 'On the OpenPrintTag tag' })
    for (const text of [
      'Prusament PLA Prusa Galaxy Black',
      '#3D3E3DFF',
      'RAL 270 30 20',
      '1012 g (1000 g on the label)',
      '250 g',
      '280 g',
      '1.24 g/cm³',
      '205–225 °C',
      '40–60 °C',
      '2025-09-24',
      '8594173675001',
    ]) {
      expect(panel).toHaveTextContent(text)
    }
  })

  it('shows how much filament the tag says is left', () => {
    render(<OpenPrintTagFields tag={read} />)
    const meter = screen.getByRole('meter', { name: 'Filament left, by the tag' })
    expect(meter).toHaveAttribute('aria-valuenow', '762')
    expect(meter).toHaveAttribute('aria-valuemax', '1012')
    expect(screen.getByText('762 of 1012 g left, by the tag')).toBeInTheDocument()
  })

  it('shows no meter when the tag gives no use', () => {
    render(<OpenPrintTagFields tag={{ ...read, aux: {} }} />)
    expect(screen.queryByRole('meter')).toBeNull()
  })

  it('says when the tag holds usage data that does not read, or fields it left out', () => {
    render(<OpenPrintTagFields tag={{ ...read, aux: null, aux_corrupt: true, invalid_fields: ['main.material_abbreviation'] }} />)
    const panel = screen.getByRole('region', { name: 'On the OpenPrintTag tag' })
    expect(within(panel).getByText(/The tag's usage data does not read/)).toBeInTheDocument()
    expect(within(panel).getByText(/Some fields on the tag do not read and are not shown/)).toBeInTheDocument()
  })
})
