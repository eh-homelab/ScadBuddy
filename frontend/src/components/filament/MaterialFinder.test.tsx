import { screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { seedEntityProperties } from '../../mocks/features/entities'
import { M } from '../../mocks/features/filament/seed'
import { renderPage } from '../../test/utils'
import { entityApi } from '../entities/api'
import { MaterialFinder } from './MaterialFinder'

// #8071: the material filters, the use presets and the compare.

function seed() {
  seedEntityProperties(`material:${M.PLA}`, { heat_deflection_temp: 55, tensile_strength: 48, food_contact: true })
  seedEntityProperties(`material:${M.PETG}`, { heat_deflection_temp: 70, tensile_strength: 50, uv_resistant: true })
}

async function open() {
  const view = renderPage(<MaterialFinder />)
  await view.user.click(screen.getByRole('button', { name: /Find a material/ }))
  await screen.findByRole('list', { name: 'Matching materials' })
  return view
}

const matches = () => within(screen.getByRole('list', { name: 'Matching materials' })).getAllByRole('listitem').map((item) => item.dataset.name)

describe('MaterialFinder (#8071)', () => {
  it('reads nothing until it is opened, then lists every material', async () => {
    seed()
    await open()
    expect(matches()).toEqual(['PETG', 'PLA', 'TPU', 'Unknown'])
  })

  it('filters by a use preset, says what a missing value hid, and lets the person change it', async () => {
    seed()
    const { user } = await open()
    await user.click(screen.getByRole('button', { name: 'Outdoor' }))
    expect(screen.getByRole('button', { name: 'Outdoor' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('checkbox', { name: 'UV resistant' })).toBeChecked()
    expect(screen.getByRole('spinbutton', { name: 'Lowest heat deflection (°C)' })).toHaveValue(60)
    expect(matches()).toEqual(['PETG'])
    expect(screen.getByText(/2 more have no value, or a value in another unit, for a filter/)).toBeInTheDocument()

    // A changed value leaves the preset.
    const lowest = screen.getByRole('spinbutton', { name: 'Lowest heat deflection (°C)' })
    await user.clear(lowest)
    await user.type(lowest, '80')
    expect(screen.getByRole('button', { name: 'Outdoor' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByText('No material matches.')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Clear the filters' }))
    expect(matches()).toEqual(['PETG', 'PLA', 'TPU', 'Unknown'])
  })

  it('filters on the catalog column for flexible', async () => {
    const { user } = await open()
    await user.click(screen.getByRole('button', { name: 'Flexible' }))
    expect(matches()).toEqual(['TPU'])
  })

  it('compares two materials, marks the better value, and drops the oldest pick for a third', async () => {
    seed()
    await entityApi.setDetails(`material:${M.PLA}`, { tensile_strength: { unit: 'MPa', basis: 'datasheet' } })
    const { user } = await open()
    expect(screen.getByText('Pick two materials to compare them.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Compare PLA' }))
    await user.click(screen.getByRole('button', { name: 'Compare PETG' }))
    const table = await screen.findByRole('table', { name: 'PLA and PETG compared' })
    const tensile = await within(table).findByRole('row', { name: /^Tensile strength/ })
    const [pla, petg] = within(tensile).getAllByRole('cell')
    expect(pla).toHaveTextContent('48 MPa')
    expect(within(pla!).getByText('Datasheet')).toBeInTheDocument()
    expect(petg).toHaveTextContent('50 MPa')
    expect(petg).toHaveAttribute('data-better', 'true')
    expect(pla).not.toHaveAttribute('data-better')
    expect(within(petg!).getByText('Better')).toBeInTheDocument()
    // Hygroscopic is PETG's column only: false is better.
    const wet = within(table).getByRole('row', { name: /^Hygroscopic/ })
    expect(within(wet).getAllByRole('cell')[0]).toHaveAttribute('data-better', 'true')
    // A flag that only describes gets no mark; food contact helps.
    const food = within(table).getByRole('row', { name: /^Food contact/ })
    expect(within(food).getAllByRole('cell')[0]).toHaveTextContent('Yes')

    await user.click(screen.getByRole('button', { name: 'Compare TPU' }))
    expect(await screen.findByRole('table', { name: 'PETG and TPU compared' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Compare PLA' })).toHaveAttribute('aria-pressed', 'false')
  })

  it("counts a value in another unit than the filter's as no value, and says how to add it", async () => {
    seed()
    await entityApi.setDetails(`material:${M.PETG}`, { heat_deflection_temp: { unit: '°F' } })
    const { user } = await open()
    await user.click(screen.getByRole('button', { name: 'Outdoor' }))
    expect(screen.getByText('No material matches.')).toBeInTheDocument()
    expect(screen.getByText("3 more have no value, or a value in another unit, for a filter. Add it in the material's properties below, then read again.")).toBeInTheDocument()
  })

  it('reads the materials and their values again on "Read again"', async () => {
    seed()
    const { user } = await open()
    await user.click(screen.getByRole('button', { name: 'Outdoor' }))
    expect(matches()).toEqual(['PETG'])
    seedEntityProperties(`material:${M.PLA}`, { heat_deflection_temp: 65, uv_resistant: true })
    await user.click(screen.getByRole('button', { name: 'Read again' }))
    await waitFor(() => expect(matches()).toEqual(['PETG', 'PLA']))
  })

  it('reads the two compared materials again on "Read again"', async () => {
    seed()
    const { user } = await open()
    await user.click(screen.getByRole('button', { name: 'Compare PLA' }))
    await user.click(screen.getByRole('button', { name: 'Compare PETG' }))
    const table = await screen.findByRole('table', { name: 'PLA and PETG compared' })
    const tensile = await within(table).findByRole('row', { name: /^Tensile strength/ })
    expect(within(tensile).getAllByRole('cell')[0]).toHaveTextContent('48')
    seedEntityProperties(`material:${M.PLA}`, { tensile_strength: 61 })
    await user.click(screen.getByRole('button', { name: 'Read again' }))
    await waitFor(() => {
      const reread = screen.getByRole('table', { name: 'PLA and PETG compared' })
      const row = within(reread).getByRole('row', { name: /^Tensile strength/ })
      expect(within(row).getAllByRole('cell')[0]).toHaveTextContent('61')
    })
  })

  it('keeps a pick that a filter hides, with a way to unpick it', async () => {
    seed()
    const { user } = await open()
    await user.click(screen.getByRole('button', { name: 'Compare PLA' }))
    await user.click(screen.getByRole('button', { name: 'Compare PETG' }))
    await user.click(screen.getByRole('button', { name: 'Flexible' }))
    expect(matches()).toEqual(['TPU'])
    expect(await screen.findByRole('table', { name: 'PLA and PETG compared' })).toBeInTheDocument()
    const hidden = screen.getByRole('list', { name: 'Picked, hidden by the filters' })
    expect(within(hidden).getAllByRole('listitem').map((item) => item.dataset.name)).toEqual(['PLA', 'PETG'])
    await user.click(within(hidden).getByRole('button', { name: 'Compare PLA' }))
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
    expect(screen.getByText('Pick two materials to compare them.')).toBeInTheDocument()
    expect(within(screen.getByRole('list', { name: 'Picked, hidden by the filters' })).getAllByRole('listitem').map((item) => item.dataset.name)).toEqual(['PETG'])
  })
})
