import { screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { entityMock, seedEntityProperties } from '../../mocks/features/entities'
import { renderPage } from '../../test/utils'
import { entityApi } from './api'
import { ValueSources } from './ValueSources'

const PLA = 'material:pla-test'

describe('ValueSources (#8070)', () => {
  it('lists each number value with its unit, test method and source, a guess dashed', async () => {
    seedEntityProperties(PLA, { tensile_strength: 48, elongation_at_break: 6, note: 'text' })
    await entityApi.setDetails(PLA, {
      tensile_strength: { unit: 'MPa', method: 'ISO 527', basis: 'datasheet' },
      elongation_at_break: { unit: '%', basis: 'approximate' },
    })
    renderPage(<ValueSources entity={PLA} schema={entityMock.schemas.material!} />)
    const panel = await screen.findByRole('region', { name: 'Values and sources' })
    const row = (await within(panel).findByText('Tensile strength')).closest('li')!
    expect(row).toHaveTextContent('48 MPa')
    expect(row).toHaveTextContent('ISO 527')
    expect(within(row).getByText('Datasheet')).toHaveAttribute('data-basis', 'datasheet')
    expect(within(row).getByText('Datasheet').className).not.toContain('border-dashed')
    const guess = within(panel).getByText('Approximate')
    expect(guess.className).toContain('border-dashed')
    expect(guess.closest('li')).toHaveTextContent('No test method')
    // Only number values have a source here.
    expect(within(panel).queryByText('note')).not.toBeInTheDocument()
  })

  it('saves a detail, and a new value clears it', async () => {
    seedEntityProperties(PLA, { heat_deflection_temp: 55 })
    const { user } = renderPage(<ValueSources entity={PLA} schema={entityMock.schemas.material!} />)
    await user.click(await screen.findByRole('button', { name: 'Edit the source of Heat deflection temperature' }))
    const form = screen.getByRole('form', { name: 'Source of Heat deflection temperature' })
    expect(form).toHaveTextContent('give the load in the method')
    await user.type(within(form).getByRole('textbox', { name: 'Unit' }), '°C')
    await user.type(within(form).getByRole('textbox', { name: 'Test method' }), 'ISO 75 at 0.45 MPa')
    await user.click(within(form).getByRole('combobox', { name: 'Source' }))
    await user.click(await screen.findByRole('option', { name: 'Measured' }))
    await user.click(within(form).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('form')).not.toBeInTheDocument())
    expect(screen.getByText('Measured')).toBeInTheDocument()
    expect(screen.getByText('ISO 75 at 0.45 MPa')).toBeInTheDocument()

    // The same value keeps its detail; a new value clears it.
    const same = await entityApi.setProperties(PLA, { heat_deflection_temp: 55 })
    expect(same.find((p) => p.key === 'heat_deflection_temp')).toMatchObject({ unit: '°C', basis: 'measured' })
    const changed = await entityApi.setProperties(PLA, { heat_deflection_temp: 57 })
    expect(changed.find((p) => p.key === 'heat_deflection_temp')?.basis ?? null).toBeNull()
  })

  it('refuses a detail of a key with no value', async () => {
    await expect(entityApi.setDetails(PLA, { impact_strength: { basis: 'datasheet' } })).rejects.toThrow('a detail needs a value')
  })
})
