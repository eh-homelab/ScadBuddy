import { screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { listCatalog } from '../../api/filament'
import { entityMock, seedEntityProperties } from '../../mocks/features/entities'
import { renderPage } from '../../test/utils'
import { CatalogList } from './CatalogList'

const row = (name: string) => screen.getByRole('row', { name: new RegExp(`^${name}\\b`) })

describe('the catalog aliases (#6706)', () => {
  it('shows each row’s aliases as chips beside its name', async () => {
    renderPage(<CatalogList kind="effects" />)
    const translucent = await screen.findByRole('row', { name: /^Translucent/ })
    expect(within(translucent).getByText('Transparent')).toBeInTheDocument()
  })

  it('adds and removes an alias from the edit form, and saves each change at once', async () => {
    const { user } = renderPage(<CatalogList kind="effects" />)
    await screen.findByRole('row', { name: /^Clear/ })
    await user.click(screen.getByRole('button', { name: 'Edit Clear' }))
    const form = await screen.findByRole('form', { name: 'Edit Clear' })
    await user.type(within(form).getByRole('textbox', { name: 'New alias' }), ' See-through {Enter}')
    await within(form).findByRole('button', { name: 'Remove alias See-through' })
    expect((await listCatalog('effects')).find((one) => one.name === 'Clear')?.aliases).toEqual(['See-through'])

    await user.click(within(form).getByRole('button', { name: 'Remove alias See-through' }))
    await waitFor(() => expect(within(form).queryByRole('button', { name: 'Remove alias See-through' })).not.toBeInTheDocument())
    expect((await listCatalog('effects')).find((one) => one.name === 'Clear')?.aliases).toEqual([])
  })

  it('says inline which row holds a taken alias, and keeps the typed text', async () => {
    const { user } = renderPage(<CatalogList kind="effects" />)
    await screen.findByRole('row', { name: /^Clear/ })
    await user.click(screen.getByRole('button', { name: 'Edit Clear' }))
    const form = await screen.findByRole('form', { name: 'Edit Clear' })
    const input = within(form).getByRole('textbox', { name: 'New alias' })
    await user.type(input, 'transparent{Enter}')
    expect(await within(form).findByText("the effect 'Translucent' already has a name or alias that matches 'transparent'")).toBeInTheDocument()
    expect(input).toHaveValue('transparent')
    expect(row('Clear')).not.toHaveTextContent('transparent')
  })

  it('offers no aliases in a catalog without them', async () => {
    const { user } = renderPage(<CatalogList kind="insert-materials" />)
    await screen.findByRole('row', { name: /^Plastic/ })
    await user.click(screen.getByRole('button', { name: 'Edit Plastic' }))
    const form = await screen.findByRole('form', { name: 'Edit Plastic' })
    expect(within(form).queryByRole('textbox', { name: 'New alias' })).not.toBeInTheDocument()
  })
})

describe('the catalog row’s Properties panel (#8227)', () => {
  it('lists only the keys the form does not show', async () => {
    entityMock.schemas.effect = { type: 'object', properties: { sheen: { type: 'string' } } }
    const { user } = renderPage(<CatalogList kind="effects" />)
    const clear = (await listCatalog('effects')).find((one) => one.name === 'Clear')!
    seedEntityProperties(`effect:${clear.id}`, { sheen: 'matte', shelf_note: 'top' })
    await screen.findByRole('row', { name: /^Clear/ })
    await user.click(screen.getByRole('button', { name: 'Edit Clear' }))
    const panel = await screen.findByRole('region', { name: 'Properties' })
    expect(await within(panel).findByText('shelf_note')).toBeVisible()
    expect(within(panel).queryByText('sheen')).not.toBeInTheDocument()
    expect(await screen.findByLabelText('sheen')).toHaveValue('matte')
  })
})

describe('how a catalog colour is known (#8070)', () => {
  it('draws an approximate hex dashed and says how each hex is known', async () => {
    renderPage(<CatalogList kind="colours" />)
    const jade = await screen.findByRole('row', { name: /^Jade White/ })
    expect(within(jade).getByTestId('rgba-swatch')).not.toHaveAttribute('data-approximate')
    expect(jade).toHaveTextContent("Exact: the maker's own hex")
    expect(within(row('Hot Pink')).getByTestId('rgba-swatch')).toHaveAttribute('data-approximate', 'true')
    expect(row('Hot Pink')).toHaveTextContent('Approximate')
    // A corrected hex keeps the maker's wrong one beside it.
    expect(row('Translucent Orange')).toHaveTextContent("Exact: corrected, the maker's hex is wrong")
    expect(row('Translucent Orange')).toHaveTextContent("The maker's wrong hex: #FF8C0080")
  })

  it('makes a new hex approximate until the person says how it is known, and keeps the maker’s hex on a correction', async () => {
    const { user } = renderPage(<CatalogList kind="colours" />)
    await screen.findByRole('row', { name: /^Jade White/ })
    await user.click(screen.getByRole('button', { name: 'Edit Jade White' }))
    const form = await screen.findByRole('form', { name: 'Edit Jade White' })
    const basis = within(form).getByRole('combobox', { name: 'How the colour is known' })
    expect(basis).toHaveTextContent("Exact: the maker's own hex")

    const hex = within(form).getByRole('textbox', { name: 'Colour (hex)' })
    await user.clear(hex)
    await user.type(hex, '#F4F4F0')
    expect(basis).toHaveTextContent('Approximate')
    await user.click(basis)
    await user.click(await screen.findByRole('option', { name: "Exact: corrected, the maker's hex is wrong" }))
    await user.click(within(form).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(screen.queryByRole('form', { name: 'Edit Jade White' })).not.toBeInTheDocument())
    const saved = (await listCatalog('colours')).find((one) => one.name === 'Jade White')!
    expect([saved.rgba, saved.rgba_basis, saved.vendor_rgba]).toEqual(['#F4F4F0FF', 'corrected', '#FFFFFFFF'])
  })

  it('keeps the saved basis when the hex goes back to the saved one, and saves no basis change (#9533)', async () => {
    const { user } = renderPage(<CatalogList kind="colours" />)
    await screen.findByRole('row', { name: /^Jade White/ })
    await user.click(screen.getByRole('button', { name: 'Edit Jade White' }))
    const form = await screen.findByRole('form', { name: 'Edit Jade White' })
    const basis = within(form).getByRole('combobox', { name: 'How the colour is known' })
    const hex = within(form).getByRole('textbox', { name: 'Colour (hex)' })
    await user.clear(hex)
    await user.type(hex, '#F4F4F0')
    expect(basis).toHaveTextContent('Approximate')
    await user.clear(hex)
    await user.type(hex, '#FFFFFF')
    expect(basis).toHaveTextContent("Exact: the maker's own hex")
    await user.click(within(form).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(screen.queryByRole('form', { name: 'Edit Jade White' })).not.toBeInTheDocument())
    const saved = (await listCatalog('colours')).find((one) => one.name === 'Jade White')!
    // No basis was sent: the row stays the sync's, with its basis.
    expect([saved.rgba, saved.rgba_basis, saved.synced_at]).toEqual(['#FFFFFFFF', 'official', expect.any(String)])
  })

  it('keeps a basis the person picked when the hex goes back to the saved one, and saves it (#9533)', async () => {
    const { user } = renderPage(<CatalogList kind="colours" />)
    await screen.findByRole('row', { name: /^Jade White/ })
    await user.click(screen.getByRole('button', { name: 'Edit Jade White' }))
    const form = await screen.findByRole('form', { name: 'Edit Jade White' })
    const basis = within(form).getByRole('combobox', { name: 'How the colour is known' })
    const hex = within(form).getByRole('textbox', { name: 'Colour (hex)' })
    await user.clear(hex)
    await user.type(hex, '#F4F4F0')
    await user.click(basis)
    await user.click(await screen.findByRole('option', { name: 'Exact: measured from a printed sample' }))
    await user.clear(hex)
    await user.type(hex, '#FFFFFF')
    expect(basis).toHaveTextContent('Exact: measured from a printed sample')
    await user.click(within(form).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(screen.queryByRole('form', { name: 'Edit Jade White' })).not.toBeInTheDocument())
    const saved = (await listCatalog('colours')).find((one) => one.name === 'Jade White')!
    expect([saved.rgba, saved.rgba_basis]).toEqual(['#FFFFFFFF', 'measured'])
  })
})
