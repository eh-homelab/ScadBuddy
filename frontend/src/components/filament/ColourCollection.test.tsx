import { screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { upsertCatalog } from '../../api/filament'
import { renderPage } from '../../test/utils'
import { ColourCollection } from './ColourCollection'

// #8071: a line's owned and missing colours.

async function open() {
  const view = renderPage(<ColourCollection />)
  await view.user.click(screen.getByRole('button', { name: /My collection/ }))
  return view
}

const names = (label: string) =>
  within(screen.getByRole('list', { name: label }))
    .getAllByRole('listitem')
    .map((item) => item.dataset.name)

describe('ColourCollection (#8071)', () => {
  it("opens on the line with the most spools and splits the maker's colours into owned and missing", async () => {
    await upsertCatalog('colours', { name: 'Cyan', manufacturer: 'Bambu Lab', material_name: 'PLA Basic', rgba: '#0086D6FF' })
    await upsertCatalog('colours', { name: 'Ivory', manufacturer: 'Bambu Lab', material_name: 'PLA Matte', rgba: '#FFFFF0FF' })
    await open()
    expect(await screen.findByRole('combobox', { name: 'Line' })).toHaveTextContent('Bambu Lab PLA Basic')
    await screen.findByRole('list', { name: 'Missing colours' })
    // Jade White by its material name, Hot Pink by its material (it has no material name).
    expect(names('Owned colours')).toEqual(['Hot Pink', 'Jade White'])
    expect(within(screen.getByRole('list', { name: 'Owned colours' })).getByRole('link', { name: '#1' })).toBeInTheDocument()
    // Another line's colour (PLA Matte) is not this line's.
    expect(names('Missing colours')).toEqual(['Cyan'])
    // The line's spools whose colour the catalog lacks.
    expect(names('Spools not in the catalog')).toContain('Black')
    expect(screen.getByText('2 of 3 colours owned')).toBeInTheDocument()
  })

  it('switches the line', async () => {
    const { user } = await open()
    await user.click(await screen.findByRole('combobox', { name: 'Line' }))
    await user.click(await screen.findByRole('option', { name: 'Elegoo PLA Silk' }))
    expect(await screen.findByText('The catalog has no colour of this line. Add its colours in the Colours list below.')).toBeInTheDocument()
  })
})
