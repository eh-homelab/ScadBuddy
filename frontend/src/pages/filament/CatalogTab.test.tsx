import { screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { listCatalog, upsertCatalog } from '../../api/filament'
import { server } from '../../mocks/server'
import { entityMock, seedEntityProperties } from '../../mocks/features/entities'
import { M } from '../../mocks/features/filament/seed'
import { renderPage } from '../../test/utils'
import { CATALOGS } from '../../components/filament/catalogs'
import { CatalogTab } from './CatalogTab'

const list = (name: string) => screen.findByRole('table', { name })
const rowOf = (table: HTMLElement, name: string) => {
  const found = within(table).getAllByRole('row').find((row) => row.dataset.name === name)
  if (!found) throw new Error(`no row ${name}`)
  return found
}

describe('the Catalog tab', () => {
  it('archives Wood: it leaves the default list and shows under Archived', async () => {
    await upsertCatalog('materials', { name: 'Wood' })
    const { user } = renderPage(<CatalogTab />)
    const materials = await list('Materials')
    await user.click(within(rowOf(materials, 'Wood')).getByRole('button', { name: 'Archive Wood' }))
    await waitFor(() => expect(within(screen.getByRole('table', { name: 'Materials' })).queryByText('Wood')).toBeNull())
    await user.click(screen.getByRole('checkbox', { name: 'Show archived' }))
    const shown = await list('Materials')
    await waitFor(() => expect(within(shown).getByText('Wood')).toBeInTheDocument())
    expect(within(rowOf(shown, 'Wood')).getByRole('button', { name: 'Restore Wood' })).toBeInTheDocument()
    expect((await listCatalog('materials')).some((row) => row.name === 'Wood')).toBe(false)
  })

  it('shows the material finder over Materials and my collection over Colours (#8071)', async () => {
    const { user } = renderPage(<CatalogTab />)
    await list('Materials')
    expect(screen.getByRole('region', { name: 'Find a material' })).toBeInTheDocument()
    await user.click(screen.getByRole('link', { name: 'Brands' }))
    await list('Brands')
    expect(screen.queryByRole('region', { name: 'Find a material' })).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'My collection' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('link', { name: 'Colours' }))
    await list('Colours')
    expect(screen.getByRole('region', { name: 'My collection' })).toBeInTheDocument()
  })

  it('restores an archived row', async () => {
    const wood = await upsertCatalog('materials', { name: 'Wood' })
    await upsertCatalog('materials', { archived: true }, wood.id)
    const { user } = renderPage(<CatalogTab />, { route: '/filament/catalog?archived=true' })
    await user.click(within(rowOf(await list('Materials'), 'Wood')).getByRole('button', { name: 'Restore Wood' }))
    await waitFor(async () => expect((await listCatalog('materials')).some((row) => row.name === 'Wood')).toBe(true))
  })

  it('picks the catalog from the URL', async () => {
    renderPage(<CatalogTab />, { route: '/filament/catalog?kind=brands' })
    expect(within(await list('Brands')).getByText('Polymaker')).toBeInTheDocument()
  })

  it('adds a row and refuses a name that is taken, with the server text', async () => {
    const { user } = renderPage(<CatalogTab />, { route: '/filament/catalog?kind=brands' })
    await list('Brands')
    await user.type(screen.getByLabelText('New name'), 'Prusament')
    await user.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(within(screen.getByRole('table', { name: 'Brands' })).getByText('Prusament')).toBeInTheDocument())
    await user.type(screen.getByLabelText('New name'), 'Prusament')
    await user.click(screen.getByRole('button', { name: 'Add' }))
    expect(await screen.findByRole('alert')).toHaveTextContent("the brand 'Prusament' already has a name or alias that matches 'Prusament'")
  })

  it('renames a row', async () => {
    const { user } = renderPage(<CatalogTab />, { route: '/filament/catalog?kind=brands' })
    await user.click(within(rowOf(await list('Brands'), 'Sunlu')).getByRole('button', { name: 'Edit Sunlu' }))
    const name = await screen.findByLabelText('Name')
    await user.clear(name)
    await user.type(name, 'SUNLU')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(within(screen.getByRole('table', { name: 'Brands' })).getByText('SUNLU')).toBeInTheDocument())
  })

  it('moves a row up, which renumbers sort_order', async () => {
    const { user } = renderPage(<CatalogTab />, { route: '/filament/catalog?kind=brands' })
    await user.click(within(rowOf(await list('Brands'), 'Inland')).getByRole('button', { name: 'Move Inland up' }))
    await waitFor(async () => {
      const brands = await listCatalog('brands')
      expect(brands.findIndex((row) => row.name === 'Inland')).toBeLessThan(brands.findIndex((row) => row.name === 'Insignia'))
    })
  })

  it('edits a material value columns', async () => {
    const { user } = renderPage(<CatalogTab />)
    await user.click(within(rowOf(await list('Materials'), 'PLA')).getByRole('button', { name: 'Edit PLA' }))
    const max = await screen.findByLabelText('Nozzle max (°C)')
    await user.clear(max)
    await user.type(max, '235')
    await user.click(screen.getByRole('checkbox', { name: 'Abrasive' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(async () => {
      const pla = (await listCatalog('materials')).find((row) => row.id === M.PLA)!
      expect(pla).toMatchObject({ nozzle_temp_max: 235, abrasive: true })
    })
  })

  it('shows an insert type bb_catalog_id read only', async () => {
    const real = await listCatalog('insert-types')
    server.use(
      http.get('/api/v1/filament/catalog/insert-types', () => HttpResponse.json(real.map((row) => ({ ...row, bb_catalog_id: 4242 })))),
    )
    const { user } = renderPage(<CatalogTab />, { route: '/filament/catalog?kind=insert-types' })
    await user.click(within(rowOf(await list('Insert types'), 'Cardboard spool')).getByRole('button', { name: 'Edit Cardboard spool' }))
    const form = await screen.findByRole('form', { name: 'Edit Cardboard spool' })
    expect(within(form).getByText('Bambuddy catalog id')).toBeInTheDocument()
    expect(within(form).getByText('4242')).toBeInTheDocument()
    expect(within(form).queryByDisplayValue('4242')).toBeNull()
  })

  it('names the row whose re-order failed, and reloads', async () => {
    server.use(http.patch('/api/v1/filament/catalog/brands/:id', () => HttpResponse.json({ detail: 'busy' }, { status: 500 })))
    const { user } = renderPage(<CatalogTab />, { route: '/filament/catalog?kind=brands' })
    await user.click(within(rowOf(await list('Brands'), 'Inland')).getByRole('button', { name: 'Move Inland up' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not move .*: busy/)
  })

  it('keeps focus on the moved row after a re-order', async () => {
    const { user } = renderPage(<CatalogTab />, { route: '/filament/catalog?kind=brands' })
    await user.click(within(rowOf(await list('Brands'), 'Inland')).getByRole('button', { name: 'Move Inland up' }))
    await waitFor(() => expect(within(rowOf(screen.getByRole('table', { name: 'Brands' }), 'Inland')).getByRole('button', { name: 'Move Inland up' })).toHaveFocus())
  })

  it('names an archived row a value points at, marked archived', async () => {
    await upsertCatalog('subtypes', { name: 'Tough', material_id: M.TPU })
    await upsertCatalog('materials', { archived: true }, M.TPU)
    renderPage(<CatalogTab />, { route: '/filament/catalog?kind=subtypes' })
    expect(within(rowOf(await list('Subtypes'), 'Tough')).getByText('Material: TPU (archived)')).toBeInTheDocument()
  })

  it('edits the extra colours of a colour as a list of hex values', async () => {
    const { user } = renderPage(<CatalogTab />, { route: '/filament/catalog?kind=colours' })
    await user.click(within(rowOf(await list('Colours'), 'Hot Pink')).getByRole('button', { name: 'Edit Hot Pink' }))
    const extra = await screen.findByLabelText('Extra colours')
    await user.type(extra, '#112233, 445566AA')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(async () => expect((await listCatalog('colours')).find((row) => row.name === 'Hot Pink')?.extra_colours).toEqual(['#112233FF', '#445566AA']))
  })

  it('refuses an extra colour that is not hex, and sends nothing', async () => {
    const { user } = renderPage(<CatalogTab />, { route: '/filament/catalog?kind=colours' })
    await user.click(within(rowOf(await list('Colours'), 'Hot Pink')).getByRole('button', { name: 'Edit Hot Pink' }))
    await user.type(await screen.findByLabelText('Extra colours'), 'teal')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Extra colours')
    expect((await listCatalog('colours')).find((row) => row.name === 'Hot Pink')?.extra_colours).toBeNull()
  })

  it('clears the extra colours when only a comma is left, and refuses more than 16', async () => {
    const { user } = renderPage(<CatalogTab />, { route: '/filament/catalog?kind=colours' })
    await user.click(within(rowOf(await list('Colours'), 'Hot Pink')).getByRole('button', { name: 'Edit Hot Pink' }))
    const extra = await screen.findByLabelText('Extra colours')
    await user.type(extra, Array.from({ length: 17 }, () => '#112233').join(','))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('at most 16')
    expect((await listCatalog('colours')).find((row) => row.name === 'Hot Pink')?.extra_colours).toBeNull()
    await user.clear(extra)
    await user.type(extra, '#112233')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(async () => expect((await listCatalog('colours')).find((row) => row.name === 'Hot Pink')?.extra_colours).toEqual(['#112233FF']))
    await user.click(within(rowOf(await list('Colours'), 'Hot Pink')).getByRole('button', { name: 'Edit Hot Pink' }))
    const again = await screen.findByLabelText('Extra colours')
    await user.clear(again)
    await user.type(again, ',')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(async () => expect((await listCatalog('colours')).find((row) => row.name === 'Hot Pink')?.extra_colours).toBeNull())
  })

  it('edits a colour with the colour field', async () => {
    const { user } = renderPage(<CatalogTab />, { route: '/filament/catalog?kind=colours' })
    const table = await list('Colours')
    expect(within(rowOf(table, 'Hot Pink')).getByTestId('rgba-swatch')).toHaveAttribute('data-colour', '#F5547CFF')
    await user.click(within(rowOf(table, 'Hot Pink')).getByRole('button', { name: 'Edit Hot Pink' }))
    const hex = await screen.findByLabelText('Colour (hex)')
    await user.clear(hex)
    await user.type(hex, '#112233')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(async () => expect((await listCatalog('colours')).find((row) => row.name === 'Hot Pink')?.rgba).toBe('#112233FF'))
  })

  it.each(CATALOGS.map((one) => [one.kind, one.title, one.entity] as const))('keeps files, links and properties on a row of %s', async (kind, title, entity) => {
    const given = kind === 'insert-types' ? { empty_weight_g: 250 } : kind === 'colours' ? { rgba: '#112233FF' } : {}
    const row = await upsertCatalog(kind, { name: 'Kept with files', ...given } as Parameters<typeof upsertCatalog>[1])
    const { user } = renderPage(<CatalogTab />, { route: `/filament/catalog?kind=${kind}` })
    await user.click(await screen.findByRole('button', { name: 'Edit Kept with files' }))

    await user.upload(await screen.findByLabelText('Attach files'), new File(['a datasheet'], 'datasheet.txt', { type: 'text/plain' }))
    expect(await screen.findByRole('listitem', { name: 'datasheet.txt' })).toBeInTheDocument()
    expect(entityMock.uploads.map((upload) => upload.entity)).toEqual([`${entity}:${row.id}`])

    await user.type(screen.getByLabelText('Link address'), 'https://example.com/datasheet')
    await user.type(screen.getByLabelText('Link title'), 'Datasheet page')
    await user.click(screen.getByRole('button', { name: 'Add link' }))
    expect(await screen.findByRole('link', { name: 'Datasheet page' })).toHaveAttribute('href', 'https://example.com/datasheet')
    expect(entityMock.links.get(`${entity}:${row.id}`)).toHaveLength(1)

    await user.type(screen.getByLabelText('New property key'), 'part_number')
    await user.type(screen.getByLabelText('New property value'), 'SB-250')
    await user.click(screen.getByRole('button', { name: 'Add property' }))
    expect(await screen.findByRole('row', { name: /part_number/ })).toHaveTextContent('SB-250')
    expect(entityMock.propertyPatches).toEqual([{ entity: `${entity}:${row.id}`, set: { part_number: 'SB-250' } }])
    // Each is kept on its own: the row's form stays open, unsaved.
    expect(within(screen.getByRole('table', { name: title })).getByRole('form', { name: 'Edit Kept with files' })).toBeInTheDocument()
  })

  it('offers no files, links or properties on a row that is not saved yet', async () => {
    const { user } = renderPage(<CatalogTab />, { route: '/filament/catalog?kind=insert-types' })
    await list('Insert types')
    await user.click(screen.getByRole('button', { name: 'Add' }))
    expect(await screen.findByLabelText('Name')).toBeInTheDocument()
    for (const label of ['Attach files', 'Link address', 'New property key']) expect(screen.queryByLabelText(label)).toBeNull()
  })

  it("sets a catalog's property keys before it has a saved row to open", async () => {
    const { user } = renderPage(<CatalogTab />, { route: '/filament/catalog?kind=insert-types' })
    await list('Insert types')
    await user.click(screen.getByRole('button', { name: 'Property keys' }))
    const form = await screen.findByRole('form', { name: 'Keys of insert_type' })
    await user.click(within(form).getByRole('button', { name: 'Add key' }))
    await user.type(within(form).getByLabelText('Key 1'), 'bore_mm')
    await user.click(within(form).getByRole('button', { name: 'Save keys' }))
    await waitFor(() => expect(entityMock.schemas.insert_type?.properties).toEqual({ bore_mm: { type: 'string' } }))
    expect(screen.queryByRole('form', { name: 'Keys of insert_type' })).toBeNull()
  })

  describe('defined and required properties (#7703)', () => {
    const requireSite = () => {
      entityMock.schemas.brand = { type: 'object', properties: { site: { type: 'string', title: 'Web site' }, note_key: { type: 'string' } }, required: ['site'] }
    }
    const posted = () => {
      const bodies: Record<string, unknown>[] = []
      server.events.on('request:start', ({ request }) => {
        if (request.method === 'POST' && new URL(request.url).pathname === '/api/v1/filament/catalog/brands') void request.clone().json().then((body) => bodies.push(body as Record<string, unknown>))
      })
      return bodies
    }

    it('saves the row and its defined properties with one request', async () => {
      requireSite()
      const bodies = posted()
      const { user } = renderPage(<CatalogTab />, { route: '/filament/catalog?kind=brands' })
      await list('Brands')
      await user.click(screen.getByRole('button', { name: 'Add' }))
      await user.type(await screen.findByLabelText('Name'), 'Prusament')
      await user.type(screen.getByLabelText('Web site'), 'prusa3d.com')
      await user.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(within(screen.getByRole('table', { name: 'Brands' })).getByText('Prusament')).toBeInTheDocument())
      expect(bodies).toEqual([{ name: 'Prusament', properties: { site: 'prusa3d.com' } }])
      const made = (await listCatalog('brands')).find((row) => row.name === 'Prusament')!
      expect(entityMock.properties.get(`brand:${made.id}`)?.map((p) => [p.key, p.value])).toEqual([['site', 'prusa3d.com']])
    })

    it('a refused save marks each missing field and keeps the draft', async () => {
      requireSite()
      const { user } = renderPage(<CatalogTab />, { route: '/filament/catalog?kind=brands' })
      await user.click(within(rowOf(await list('Brands'), 'Sunlu')).getByRole('button', { name: 'Edit Sunlu' }))
      const name = await screen.findByLabelText('Name')
      await user.clear(name)
      await user.type(name, 'SUNLU')
      await user.click(screen.getByRole('button', { name: 'Save' }))
      expect(await screen.findByRole('alert')).toHaveTextContent('Fill the required properties first: site.')
      expect(screen.getByLabelText('Web site')).toHaveAttribute('aria-invalid', 'true')
      expect(screen.getByLabelText('Name')).toHaveValue('SUNLU')
      await user.type(screen.getByLabelText('Web site'), 'sunlu.com')
      await user.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(within(screen.getByRole('table', { name: 'Brands' })).getByText('SUNLU')).toBeInTheDocument())
    })
  })

  // #7953: until the kind's schema answers, a name-only add could be refused for a required key.
  it('offers the name-only add only once the schema says no key is required (#7953)', async () => {
    let answer: () => void = () => {}
    const held = new Promise<void>((resolve) => (answer = resolve))
    server.use(
      http.get('/api/v1/entity-kinds/brand/property-schema', async () => {
        await held
        return HttpResponse.json({ kind: 'brand', schema: { type: 'object' }, keys_in_use: [] })
      }),
    )
    renderPage(<CatalogTab />, { route: '/filament/catalog?kind=brands' })
    await within(await list('Brands')).findByText('Sunlu')
    expect(screen.queryByLabelText('New name')).toBeNull()
    expect(screen.getByRole('button', { name: 'Add' })).toBeVisible()
    answer()
    expect(await screen.findByLabelText('New name')).toBeVisible()
  })

  it('marks a row its required keys leave incomplete, and filters to those (#7703)', async () => {
    entityMock.schemas.brand = { type: 'object', properties: { site: { type: 'string' } }, required: ['site'] }
    const sunlu = (await listCatalog('brands')).find((row) => row.name === 'Sunlu')!
    for (const row of (await listCatalog('brands')).filter((one) => one.id !== sunlu.id)) seedEntityProperties(`brand:${row.id}`, { site: 'x' })
    const { user } = renderPage(<CatalogTab />, { route: '/filament/catalog?kind=brands' })
    const brands = await list('Brands')
    expect(within(rowOf(brands, 'Sunlu')).getByText('Missing required: site')).toBeVisible()
    expect(within(rowOf(brands, 'Polymaker')).queryByText(/Missing required/)).toBeNull()
    await user.click(screen.getByRole('checkbox', { name: 'Only incomplete' }))
    await waitFor(() => expect(within(screen.getByRole('table', { name: 'Brands' })).queryByText('Polymaker')).toBeNull())
    expect(within(screen.getByRole('table', { name: 'Brands' })).getByText('Sunlu')).toBeInTheDocument()
  })

  // #7809 review: the Colours list is searched, and its filter must still apply.
  it('filters the Colours list to incomplete rows too (#7703)', async () => {
    entityMock.schemas.colour = { type: 'object', properties: { site: { type: 'string' } }, required: ['site'] }
    const colours = await listCatalog('colours')
    const lacking = colours[0]!
    for (const row of colours.filter((one) => one.id !== lacking.id)) seedEntityProperties(`colour:${row.id}`, { site: 'x' })
    const other = colours.find((one) => one.id !== lacking.id)!
    const { user } = renderPage(<CatalogTab />, { route: '/filament/catalog?kind=colours' })
    const table = await list('Colours')
    await within(table).findByText(other.name)
    await user.click(screen.getByRole('checkbox', { name: 'Only incomplete' }))
    await waitFor(() => expect(within(screen.getByRole('table', { name: 'Colours' })).queryByText(other.name)).toBeNull())
    expect(within(screen.getByRole('table', { name: 'Colours' })).getByText(lacking.name)).toBeInTheDocument()
  })

  // #7809 review: a filter that leaves no row says so.
  it('says no row is incomplete when the filter leaves none (#7703)', async () => {
    entityMock.schemas.brand = { type: 'object', properties: { site: { type: 'string' } }, required: ['site'] }
    for (const row of await listCatalog('brands')) seedEntityProperties(`brand:${row.id}`, { site: 'x' })
    const { user } = renderPage(<CatalogTab />, { route: '/filament/catalog?kind=brands' })
    await within(await list('Brands')).findByText('Sunlu')
    await user.click(screen.getByRole('checkbox', { name: 'Only incomplete' }))
    expect(await within(screen.getByRole('table', { name: 'Brands' })).findByText('No row is incomplete.')).toBeVisible()
  })
})

describe('the Colours catalog by colour (#11628)', () => {
  const shown = async () => within(await list('Colours')).getAllByRole('row').map((row) => row.dataset.name).filter(Boolean)

  it('sorts by colour and shows one family, both kept in the address', async () => {
    const { user } = renderPage(<CatalogTab />, { route: '/filament/catalog?kind=colours' })
    await list('Colours')
    await user.click(screen.getByRole('checkbox', { name: 'Sort by colour' }))
    // Orange, pink, white, then the one with several colours.
    await waitFor(async () => expect(await shown()).toEqual(['Translucent Orange', 'Hot Pink', 'Jade White', 'Galaxy Duo']))
    const families = screen.getByRole('group', { name: 'Colour family' })
    expect(within(families).getAllByRole('button').map((one) => one.textContent)).toEqual(['All', 'Orange', 'Pink', 'White', 'Several colours'])
    await user.click(within(families).getByRole('button', { name: 'Pink' }))
    expect(await shown()).toEqual(['Hot Pink'])
  })

  it('drops a family that a search leaves no colour of, and does not bring it back (#11669)', async () => {
    const { user } = renderPage(<CatalogTab />, { route: '/filament/catalog?kind=colours' })
    await list('Colours')
    await user.click(within(screen.getByRole('group', { name: 'Colour family' })).getByRole('button', { name: 'Pink' }))
    expect(await shown()).toEqual(['Hot Pink'])
    const search = screen.getByRole('searchbox', { name: 'Search colours' })
    await user.type(search, 'Jade')
    await waitFor(async () => expect(await shown()).toEqual(['Jade White']))
    await user.clear(search)
    await waitFor(async () => expect(await shown()).toHaveLength(4))
    expect(within(screen.getByRole('group', { name: 'Colour family' })).getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('drops a family that "Only incomplete" leaves no colour of, and does not bring it back', async () => {
    entityMock.schemas.colour = { type: 'object', properties: { site: { type: 'string' } }, required: ['site'] }
    for (const row of await listCatalog('colours')) if (row.name !== 'Jade White') seedEntityProperties(`colour:${row.id}`, { site: 'x' })
    const { user } = renderPage(<CatalogTab />, { route: '/filament/catalog?kind=colours' })
    await list('Colours')
    await user.click(within(screen.getByRole('group', { name: 'Colour family' })).getByRole('button', { name: 'Pink' }))
    expect(await shown()).toEqual(['Hot Pink'])
    const incomplete = await screen.findByRole('checkbox', { name: 'Only incomplete' })
    await user.click(incomplete)
    await waitFor(async () => expect(await shown()).toEqual(['Jade White']))
    await user.click(incomplete)
    await waitFor(async () => expect(await shown()).toHaveLength(4))
    expect(within(screen.getByRole('group', { name: 'Colour family' })).getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true')
  })
})
