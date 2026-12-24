import { screen, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { beforeEach, describe, expect, it } from 'vitest'
import { upsertCatalog } from '../../api/filament'
import { server } from '../../mocks/server'
import { renderPage } from '../../test/utils'
import { ColourCollection } from './ColourCollection'

// #8071: a line's owned and missing colours.

beforeEach(() => window.localStorage.clear())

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
    // Jade White by its material name.
    expect(names('Owned colours')).toEqual(['Jade White'])
    expect(within(screen.getByRole('list', { name: 'Owned colours' })).getByRole('link', { name: '#1' })).toBeInTheDocument()
    // Another line's colour (PLA Matte) is not this line's.
    expect(names('Missing colours')).toEqual(['Cyan'])
    // The line's spools whose colour the catalog lacks. Hot Pink has no material name, so it is a
    // colour of the line with no subtype only.
    expect(names('Spools not in the catalog')).toEqual(expect.arrayContaining(['Black', 'Hot Pink']))
    expect(screen.getByText('1 of 2 colours owned')).toBeInTheDocument()
  })

  it('switches the line', async () => {
    const { user } = await open()
    await user.click(await screen.findByRole('combobox', { name: 'Line' }))
    await user.click(await screen.findByRole('option', { name: 'Elegoo PLA Silk' }))
    expect(await screen.findByText('The catalog has no colour of this line. Add its colours in the Colours list below, then read again.')).toBeInTheDocument()
  })

  it('reads the catalog and the spools again on "Read again"', async () => {
    const { user } = await open()
    await screen.findByRole('list', { name: 'Owned colours' })
    expect(screen.queryByRole('list', { name: 'Missing colours' })).not.toBeInTheDocument()
    await upsertCatalog('colours', { name: 'Cyan', manufacturer: 'Bambu Lab', material_name: 'PLA Basic', rgba: '#0086D6FF' })
    await user.click(screen.getByRole('button', { name: 'Read again' }))
    expect(await screen.findByRole('list', { name: 'Missing colours' })).toBeInTheDocument()
    expect(names('Missing colours')).toEqual(['Cyan'])
  })

  it('names the brands when their read fails', async () => {
    server.use(http.get('/api/v1/filament/catalog/brands', () => HttpResponse.json({ detail: 'down' }, { status: 500 })))
    await open()
    expect(await screen.findByRole('alert')).toHaveTextContent(/^The brands could not be loaded/)
  })
})

describe('ColourCollection by colour (#11628)', () => {
  it('sorts the tiles by colour, and remembers it', async () => {
    for (const [name, rgba] of [['Alpine Blue', '#0A2989FF'], ['Zinnia', '#C12E1FFF'], ['Moss', '#00AE42FF']] as const) {
      await upsertCatalog('colours', { name, manufacturer: 'Bambu Lab', material_name: 'PLA Basic', rgba })
    }
    const { user, unmount } = await open()
    await screen.findByRole('list', { name: 'Missing colours' })
    expect(names('Missing colours')).toEqual(['Alpine Blue', 'Moss', 'Zinnia'])
    await user.click(screen.getByRole('checkbox', { name: 'Sort by colour' }))
    expect(names('Missing colours')).toEqual(['Zinnia', 'Moss', 'Alpine Blue'])
    unmount()
    await open()
    await screen.findByRole('list', { name: 'Missing colours' })
    expect(names('Missing colours')).toEqual(['Zinnia', 'Moss', 'Alpine Blue'])
  })
})
