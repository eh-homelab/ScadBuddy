import { screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { Filament, SpoolOption } from '../../api/types'
import { renderPage } from '../../test/utils'
import { spoolFilament } from '../../lib/spoolFilament'
import { QuoteSupport, SlotPricing } from './QuoteFilaments'

const record = (extra: Partial<Filament>): Filament => ({
  id: 'f1',
  material: 'PLA',
  subtype: 'Silk',
  brand: 'Bambu Lab',
  colour_name: 'Blue',
  colour: '#0047BB',
  alpha: 255,
  extra_colours: [],
  effect: null,
  colour_source: 'import',
  cost_source: 'import',
  spool_linked: true,
  cost_per_kg: '32',
  density_g_cm3: '1.24',
  density_profile: null,
  archived_at: null,
  created_at: '2026-10-18T10:00:00Z',
  updated_at: '2026-10-18T10:00:00Z',
  ...extra,
})

const spool = (extra: Partial<SpoolOption> = {}): SpoolOption => ({
  spool_id: 21,
  material: 'PLA',
  subtype: 'Silk',
  brand: 'Bambu Lab',
  colour: '#0047BB',
  rgba: '#0047BBFF',
  remaining_g: 800,
  ...extra,
})

describe('spoolFilament', () => {
  it('finds the record of the spool’s names and colour, case aside', () => {
    const blue = record({})
    expect(spoolFilament(spool({ brand: 'bambu lab' }), [record({ id: 'other', colour: '#000000' }), blue])).toBe(blue)
  })

  it('finds no record for a spool with no rgba, as the backend does', () => {
    expect(spoolFilament(spool({ rgba: null }), [record({})])).toBeNull()
  })

  it('tells a translucent spool from an opaque record, and skips an archived one', () => {
    expect(spoolFilament(spool({ rgba: '#0047BB80' }), [record({})])).toBeNull()
    expect(spoolFilament(spool({ rgba: '#0047BB80' }), [record({ alpha: 0x80 })])?.id).toBe('f1')
    expect(spoolFilament(spool(), [record({ archived_at: '2026-10-19T00:00:00Z' })])).toBeNull()
  })

  it('reads the SB spool’s names on a tray choice', () => {
    expect(spoolFilament(spool({ material: 'PLA-S', subtype: null, sb_material: 'PLA', sb_subtype: 'Silk' }), [record({})])?.id).toBe('f1')
  })
})

describe('SlotPricing', () => {
  it('prices with the spool’s filament, and unticked asks for one in a modal', async () => {
    const onBySpool = vi.fn()
    const onChoose = vi.fn()
    const blue = record({})
    const yellow = record({ id: 'f2', subtype: 'Basic', brand: 'Bambu', colour: '#F9D72C', colour_name: 'Sunflower Yellow' })
    const { user } = renderPage(
      <SlotPricing slotId={1} spool={spool()} spoolFilament={blue} bySpool chosen={null} filaments={[blue, yellow]} onBySpool={onBySpool} onChoose={onChoose} />,
    )
    expect(screen.getByTestId('slot-priced-with-1')).toHaveTextContent('Priced as Bambu Lab PLA Silk Blue · 32/kg')
    await user.click(screen.getByRole('checkbox', { name: 'Price with this spool' }))
    expect(onBySpool).toHaveBeenCalledWith(false)
    const picker = await screen.findByRole('dialog', { name: 'Price slot 1 with' })
    await user.click(within(picker).getByRole('option', { name: /Sunflower Yellow/ }))
    expect(onChoose).toHaveBeenCalledWith('f2')
  })

  it('says a spool with no price-book filament, and offers the choice', async () => {
    const { user } = renderPage(
      <SlotPricing slotId={2} spool={spool()} spoolFilament={null} bySpool chosen={null} filaments={[record({})]} onBySpool={vi.fn()} onChoose={vi.fn()} />,
    )
    expect(screen.getByTestId('slot-unpriced-2')).toHaveTextContent('This spool has no filament in the price book.')
    await user.click(screen.getByRole('button', { name: 'Choose a filament' }))
    expect(await screen.findByRole('dialog', { name: 'Price slot 2 with' })).toBeInTheDocument()
  })
})

describe('QuoteSupport', () => {
  it('sends an empty price book to the Filament section, where it is edited', () => {
    renderPage(<QuoteSupport colourSlots={new Set()} filaments={[]} value={{}} onChange={() => {}} />)
    expect(screen.getByText(/The price book has no filaments yet/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Filament → Types' })).toHaveAttribute('href', expect.stringContaining('/filament/types'))
  })
})
