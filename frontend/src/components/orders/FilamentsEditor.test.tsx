import { screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../api/client'
import { listCatalog, listTypes } from '../../api/filament'
import { T } from '../../mocks/features/filament/seed'
import { server } from '../../mocks/server'
import { mockSettings, resetMockState, setMockSettings } from '../../mocks/handlers'
import { entityMock } from '../../mocks/features/entities'
import { FILAMENT_PLA, seedOrders, state as orders } from '../../mocks/features/orders/state'
import { sortByColour } from '../../lib/colourOrder'
import { renderPage } from '../../test/utils'
import { FilamentsEditor } from './FilamentsEditor'

// #4250 — the price book's filaments, under Settings' Orders section.
describe('FilamentsEditor (#4250)', () => {
  beforeEach(() => resetMockState())

  it('lists, adds, edits and archives the filaments', async () => {
    const { user } = renderPage(<FilamentsEditor />)
    const table = await screen.findByRole('table', { name: 'Filaments' })
    await within(table).findByText(/Sunflower Yellow/)
    const form = screen.getByRole('form', { name: 'Add a filament' })
    await user.type(within(form).getByLabelText('Material'), 'ABS')
    await user.clear(within(form).getByLabelText('Colour'))
    await user.type(within(form).getByLabelText('Colour'), '#123456')
    await user.type(within(form).getByLabelText('Cost per kg'), '22.75')
    await user.click(within(form).getByRole('button', { name: 'Add filament' }))
    await waitFor(async () => expect((await api.priceBook()).filaments.map((f) => f.material)).toContain('ABS'))
    await within(await screen.findByRole('table', { name: 'Filaments' })).findByText('#123456')

    const row = screen.getByTestId(`filament-${FILAMENT_PLA}`)
    await user.click(within(row).getByRole('button', { name: 'Edit' }))
    const edit = screen.getByRole('form', { name: 'Edit filament' })
    await user.clear(within(edit).getByLabelText('Cost per kg'))
    await user.type(within(edit).getByLabelText('Cost per kg'), '30')
    await user.click(within(edit).getByRole('button', { name: 'Save filament' }))
    await waitFor(async () => expect((await api.priceBook()).filaments.find((f) => f.id === FILAMENT_PLA)?.cost_per_kg).toBe('30'))

    await user.click(within(screen.getByTestId(`filament-${FILAMENT_PLA}`)).getByRole('button', { name: /^Archive/ }))
    await waitFor(() => expect(screen.queryByTestId(`filament-${FILAMENT_PLA}`)).toBeNull())
  })

  // #9301: the import may change a cost while the editor is open; a save of another field keeps it.
  it('sends no cost when another field is edited, and sends it when the cost is edited (#9301)', async () => {
    const bodies: Record<string, unknown>[] = []
    server.use(
      http.patch('/api/v1/orders/price-book/filaments/:id', async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>)
        return HttpResponse.json(orders.filaments.find((f) => f.id === FILAMENT_PLA)!)
      }),
    )
    const { user } = renderPage(<FilamentsEditor />)
    await screen.findByRole('table', { name: 'Filaments' })
    const open = async () => {
      await user.click(within(await screen.findByTestId(`filament-${FILAMENT_PLA}`)).getByRole('button', { name: 'Edit' }))
      return screen.getByRole('form', { name: 'Edit filament' })
    }
    let edit = await open()
    await user.type(within(edit).getByLabelText('Brand'), 'X')
    await user.click(within(edit).getByRole('button', { name: 'Save filament' }))
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).not.toHaveProperty('cost_per_kg')

    edit = await open()
    await user.clear(within(edit).getByLabelText('Cost per kg'))
    await user.type(within(edit).getByLabelText('Cost per kg'), '31')
    await user.click(within(edit).getByRole('button', { name: 'Save filament' }))
    await waitFor(() => expect(bodies).toHaveLength(2))
    expect(bodies[1]).toHaveProperty('cost_per_kg', '31')
  })

  // #9301: a cost set by hand is marked, and one click hands it back to the import.
  it("marks a cost set by hand and hands it back with Use spools' cost", async () => {
    const pla = orders.filaments.find((f) => f.id === FILAMENT_PLA)!
    pla.cost_source = 'manual'
    const bodies: Record<string, unknown>[] = []
    server.use(
      http.patch('/api/v1/orders/price-book/filaments/:id', async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>)
        return HttpResponse.json({ ...pla, cost_source: 'import' })
      }),
    )
    const { user } = renderPage(<FilamentsEditor />)
    const row = await screen.findByTestId(`filament-${FILAMENT_PLA}`)
    expect(within(row).getByTestId('cost-set-by-hand')).toHaveTextContent('set by hand')
    for (const other of orders.filaments.filter((f) => f.id !== FILAMENT_PLA && !f.archived_at && f.cost_source === 'import')) {
      const line = screen.getByTestId(`filament-${other.id}`)
      expect(within(line).queryByTestId('cost-set-by-hand')).toBeNull()
      expect(within(line).queryByRole('button', { name: /Use the spools' cost/ })).toBeNull()
    }

    await user.click(within(row).getByRole('button', { name: /^Use the spools' cost/ }))

    await waitFor(() => expect(bodies).toEqual([{ cost_source: 'import' }]))
  })

  it('says a cost set by hand was kept by the import, and the method', async () => {
    server.use(
      http.post('/api/v1/orders/price-book/import-spools', () =>
        HttpResponse.json({
          method: 'average',
          rows: [
            { action: 'unchanged', material: 'PLA', colour: '#FFFFFF', alpha: 255, extra_colours: [], spool_ids: [41], cost_per_kg: '30', previous_cost_per_kg: '30', cost_kept: 'kept_manual', cost_source: 'manual' },
          ],
        }),
      ),
    )
    const { user } = renderPage(<FilamentsEditor />)
    await screen.findByRole('table', { name: 'Filaments' })
    await user.click(await screen.findByRole('button', { name: 'Import from spools' }))
    const status = await screen.findByRole('status', { name: 'Spool import' })
    expect(status).toHaveTextContent('PLA: unchanged, cost kept at 30 per kg, as set by hand')
    expect(status).toHaveTextContent('Costs by the average of the spools left')
    expect(status).not.toHaveTextContent('→')
  })

  // #4977 — an archived record comes back with its id, so its quotes keep naming it.
  it('shows the archived filaments and unarchives one', async () => {
    await api.archiveFilament(FILAMENT_PLA)
    const { user } = renderPage(<FilamentsEditor />)
    await within(await screen.findByRole('table', { name: 'Filaments' })).findByText(/Black/)
    expect(screen.queryByTestId(`filament-${FILAMENT_PLA}`)).toBeNull()

    await user.click(screen.getByRole('checkbox', { name: 'Show archived' }))
    const row = await screen.findByTestId(`filament-${FILAMENT_PLA}`)
    expect(within(row).getByText('Archived')).toBeInTheDocument()
    expect(within(row).queryByRole('button', { name: 'Edit' })).toBeNull()
    await user.click(within(row).getByRole('button', { name: /^Unarchive/ }))
    await waitFor(async () => expect((await api.priceBook()).filaments.map((f) => f.id)).toContain(FILAMENT_PLA))
    await waitFor(() => expect(within(screen.getByTestId(`filament-${FILAMENT_PLA}`)).queryByText('Archived')).toBeNull())
  })

  it('says which record holds the identity when an unarchive is refused', async () => {
    const { material, subtype, brand, colour_name, colour, cost_per_kg, density_g_cm3 } = await api.archiveFilament(FILAMENT_PLA)
    await api.createFilament({ material, subtype, brand, colour_name, colour, cost_per_kg, density_g_cm3 })
    const { user } = renderPage(<FilamentsEditor />)
    await screen.findByRole('table', { name: 'Filaments' })
    await user.click(screen.getByRole('checkbox', { name: 'Show archived' }))
    const row = await screen.findByTestId(`filament-${FILAMENT_PLA}`)
    await user.click(within(row).getByRole('button', { name: /^Unarchive/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('exists')
    expect((await api.priceBook()).filaments.map((f) => f.id)).not.toContain(FILAMENT_PLA)
  })

  it('says what is wrong with a filament before sending it', async () => {
    const { user } = renderPage(<FilamentsEditor />)
    await screen.findByRole('table', { name: 'Filaments' })
    const form = screen.getByRole('form', { name: 'Add a filament' })
    await user.type(within(form).getByLabelText('Material'), 'PLA')
    await user.type(within(form).getByLabelText('Cost per kg'), 'cheap')
    await user.click(within(form).getByRole('button', { name: 'Add filament' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('cost per kilogram')
  })

  // #4253 §8.3 — on click (and, since #9301, by core's price_book subscriber); #6262 Task 9 — from ScadBuddy's spools, Bambuddy or not.
  it("imports the filaments from ScadBuddy's spools", async () => {
    setMockSettings({ ...mockSettings(), bambuddy_url: null })
    const { user } = renderPage(<FilamentsEditor />)
    await screen.findByRole('table', { name: 'Filaments' })
    await user.click(await screen.findByRole('button', { name: 'Import from spools' }))
    const status = await screen.findByRole('status', { name: 'Spool import' })
    expect(status).toHaveTextContent('Bambu Lab PLA Basic Hot Pink: added at 15.91 per kg')
    expect(status).toHaveTextContent('Mistletoe Green: skipped, neither its spools, its types nor the default cost gives a price')
    expect(status).toHaveTextContent('Costs by the newest spool')
    // #9301: a priced type whose spools are all archived gets its row from the type pass.
    expect(status).toHaveTextContent('Inland PLA Black: added at 14 per kg')
    await within(screen.getByRole('table', { name: 'Filaments' })).findByText(/Hot Pink/)
    expect((await api.priceBook()).filaments.find((f) => f.colour_name === 'Hot Pink')?.colour).toBe('#F5547C')
  })

  it('lists type-only import rows without a duplicate key', async () => {
    const typeRow = (id: string, name: string) => ({
      action: 'created' as const,
      material: 'PLA',
      colour_name: name,
      colour: '#112233',
      alpha: 255,
      extra_colours: [],
      spool_ids: [],
      type_ids: [id],
      cost_per_kg: '20',
    })
    server.use(
      http.post('/api/v1/orders/price-book/import-spools', () =>
        HttpResponse.json({ method: 'newest', rows: [typeRow('t1', 'Alpha'), typeRow('t2', 'Beta')] }),
      ),
    )
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { user } = renderPage(<FilamentsEditor />)
    await screen.findByRole('table', { name: 'Filaments' })
    await user.click(await screen.findByRole('button', { name: 'Import from spools' }))
    const status = await screen.findByRole('status', { name: 'Spool import' })
    expect(status).toHaveTextContent('Alpha')
    expect(status).toHaveTextContent('Beta')
    expect(errors.mock.calls.filter((call) => String(call[0]).includes('same key'))).toEqual([])
    errors.mockRestore()
  })

  // #6136 — each density says where it came from; a filament added by hand takes its
  // spools', and "Fill densities" fills the ones born empty, row by row.
  it('shows where each density comes from and fills the empty ones', async () => {
    // Born empty, as a record made before its spools were.
    const pink = { ...orders.filaments[0]!, id: 'f1a00000-0000-4000-8000-0000000000b1', material: 'PLA', subtype: 'Basic', brand: 'Bambu Lab', colour_name: 'Hot Pink', colour: '#F5547C', alpha: 255, cost_per_kg: '20', density_g_cm3: null, density_profile: null }
    seedOrders({ filaments: [...orders.filaments, pink] })
    const none = await api.createFilament({ material: 'PLA', subtype: 'Tri Color', brand: 'Bambu Lab', colour_name: 'Neon City', colour: '#0047BB', cost_per_kg: '25', density_g_cm3: null })
    const { user } = renderPage(<FilamentsEditor />)
    expect(await within(await screen.findByTestId(`filament-${pink.id}`)).findByText('Not set: no estimate')).toBeInTheDocument()
    expect(within(screen.getByTestId(`filament-${FILAMENT_PLA}`)).getByText('1.24 g/cm³')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Fill densities' }))
    const status = await screen.findByRole('status', { name: 'Density fill' })
    expect(status).toHaveTextContent('Bambu Lab PLA Basic Hot Pink: filled, 1.26 g/cm³ from Bambu PLA Basic @base (spool preset GFA00)')
    expect(status).toHaveTextContent('Neon City: no source (none of its spools has a density or names a preset, nor does its tray); enter its density')
    await within(screen.getByTestId(`filament-${pink.id}`)).findByText('1.26 g/cm³, from Bambu PLA Basic @base (spool preset GFA00)')
    expect(within(screen.getByTestId(`filament-${none.id}`)).getByText('Not set: no estimate')).toBeInTheDocument()
  })

  it('fills a filament added by hand from its spools', async () => {
    const made = await api.createFilament({ material: 'PLA', subtype: 'Basic', brand: 'Bambu Lab', colour_name: 'Mistletoe Green', colour: '#3F8E43', cost_per_kg: '20', density_g_cm3: null })
    expect([made.density_g_cm3, made.density_profile]).toEqual(['1.26', 'Bambu PLA Basic @base (spool preset GFA00)'])
  })

  // #6209 — a clear filament is drawn over a checkerboard, with its 8-digit hex, never as
  // black; a colour set by hand says so, and once an import links it to its spools it can
  // be handed back to the spool import.
  it('draws a clear filament as translucent and keeps a colour set by hand', async () => {
    const clear = await api.createFilament({ material: 'PETG', brand: 'Insignia', colour_name: 'Clear', colour: '#000000', alpha: 0, effect: 'translucent', cost_per_kg: '15.91', density_g_cm3: '1.25' })
    const { user } = renderPage(<FilamentsEditor />)
    const row = await screen.findByTestId(`filament-${clear.id}`)
    expect(within(row).getByText('#00000000')).toBeInTheDocument()
    expect(within(row).getByText('translucent, set by hand')).toBeInTheDocument()
    expect(within(row).getByTestId('filament-swatch').style.backgroundImage).toContain('repeating-conic-gradient')
    expect(within(screen.getByTestId(`filament-${FILAMENT_PLA}`)).queryByText(/[0-9A-F]{8}$/)).toBeNull()

    // Linked to no spool yet: the button would recolour nothing. The import links it
    // (its spools' RGB is its colour) and keeps its hand-set look.
    expect(within(row).queryByRole('button', { name: /^Use the spool colour/ })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Import from spools' }))
    await within(screen.getByTestId(`filament-${clear.id}`)).findByRole('button', { name: /^Use the spool colour/ })

    await user.click(within(screen.getByTestId(`filament-${clear.id}`)).getByRole('button', { name: 'Edit' }))
    const edit = screen.getByRole('form', { name: 'Edit filament' })
    expect(within(edit).getByLabelText('Colour')).toHaveValue('#00000000')
    await user.clear(within(edit).getByLabelText('Colour'))
    await user.type(within(edit).getByLabelText('Colour'), '#E3ECEF80')
    await user.click(within(edit).getByRole('button', { name: 'Save filament' }))
    await waitFor(async () => {
      const saved = (await api.priceBook()).filaments.find((f) => f.id === clear.id)
      expect([saved?.colour, saved?.alpha]).toEqual(['#E3ECEF', 128])
    })

    await user.click(within(screen.getByTestId(`filament-${clear.id}`)).getByRole('button', { name: /^Use the spool colour/ }))
    await waitFor(async () => expect((await api.priceBook()).filaments.find((f) => f.id === clear.id)?.colour_source).toBe('import'))
    expect(within(screen.getByTestId(`filament-${clear.id}`)).queryByRole('button', { name: /^Use the spool colour/ })).toBeNull()
  })

  // #6316 — a translucent spool of a hue never fills the opaque record of that hue.
  it('fills a filament only from spools of its alpha', async () => {
    const glass = await api.createFilament({ material: 'PLA', subtype: 'Basic', brand: 'Bambu Lab', colour_name: 'Hot Pink', colour: '#F5547C', alpha: 128, cost_per_kg: '20', density_g_cm3: null })
    expect([glass.density_g_cm3, glass.density_profile]).toEqual([null, null])
    const opaque = await api.createFilament({ material: 'PLA', subtype: 'Basic', brand: 'Bambu Lab', colour_name: 'Hot Pink', colour: '#F5547C', cost_per_kg: '20', density_g_cm3: null })
    expect(opaque.density_g_cm3).toBe('1.26')
  })

  // #6262 Task 16 review: the Type column waits for the types, so no row offers "Make a type" for a type not yet read.
  it('shows the Type column only when the types are given', async () => {
    const first = renderPage(<FilamentsEditor />)
    await screen.findByRole('table', { name: 'Filaments' })
    expect(screen.queryByRole('columnheader', { name: 'Type' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Make a type/ })).toBeNull()
    first.unmount()
    renderPage(<FilamentsEditor types={[]} />)
    expect(await screen.findByRole('columnheader', { name: 'Type' })).toBeInTheDocument()
  })

  // #7344: the choice follows the types while it is open, so it never offers one that is gone.
  it('recomputes the Make a type choice when the types change, and closes it when none is left', async () => {
    const row = await api.createFilament({ material: 'PLA', subtype: 'Silk', brand: 'Elegoo', effect: 'silk', colour: '#D4AF37', cost_per_kg: '22' })
    const types = await listTypes()
    const gold = types.find((type) => type.id === T.GOLD)!
    const clear = { ...gold, id: 'type-clear-gold', code: 'EL-PLA-SILK-GOLD-CLEAR', rgba: '#D4AF3780', filament_id: null }
    /** The type ids the open choice offers, in its order. */
    const codes = () => within(screen.getByRole('dialog')).getAllByRole('radio').map((one) => one.id.replace(/^link-type-/, ''))
    const { user, rerender } = renderPage(<FilamentsEditor types={types} />)
    await user.click(await within(await screen.findByTestId(`filament-${row.id}`)).findByRole('button', { name: /Make a type/ }))
    const dialog = await screen.findByRole('dialog', { name: 'This filament may already have a type' })
    expect(codes()).toEqual([T.GOLD])

    rerender(<FilamentsEditor types={[...types, clear]} />)
    await waitFor(() => expect(codes()).toEqual([T.GOLD, clear.id]))
    expect(within(dialog).getByText('Its opacity differs from this row')).toBeInTheDocument()

    rerender(<FilamentsEditor types={[...types.filter((type) => type.id !== T.GOLD), clear]} />)
    await waitFor(() => expect(codes()).toEqual([clear.id]))
    expect(within(screen.getByRole('dialog')).getByRole('radio', { name: /EL-PLA-SILK-GOLD-CLEAR/ })).toBeChecked()

    rerender(<FilamentsEditor types={types.map((type) => (type.id === T.GOLD ? { ...type, archived_at: '2026-11-23T00:00:00Z' } : type))} />)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    rerender(<FilamentsEditor types={types} />)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  // #7344 review: a reload during the click's catalog reads that leaves no candidate makes the type, not an empty choice.
  it('makes the type when the types reloaded during the click leave no candidate', async () => {
    const row = await api.createFilament({ material: 'PLA', subtype: 'Silk', brand: 'Elegoo', effect: 'silk', colour: '#D4AF37', cost_per_kg: '22' })
    const types = await listTypes()
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    // Falls through to the feature's handler once released.
    server.use(http.get('/api/v1/filament/catalog/:kind/resolve', () => held))
    const { user, rerender } = renderPage(<FilamentsEditor types={types} />)
    await user.click(await within(await screen.findByTestId(`filament-${row.id}`)).findByRole('button', { name: /Make a type/ }))
    rerender(<FilamentsEditor types={types.filter((type) => type.id !== T.GOLD)} />)
    release()
    await waitFor(async () => expect((await listTypes()).some((type) => type.filament_id === row.id)).toBe(true))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  // #7703: "Make a type" asks for the keys a type requires before it makes one.
  it('make a type asks for the required keys and sends them', async () => {
    entityMock.schemas.spool_type = { ...entityMock.schemas.spool_type!, required: ['mpn'] }
    const row = await api.createFilament({ material: 'PETG', brand: 'Polymaker', colour: '#102030', cost_per_kg: '24' })
    const { user } = renderPage(<FilamentsEditor types={[]} />)
    await user.click(await within(await screen.findByTestId(`filament-${row.id}`)).findByRole('button', { name: /Make a type/ }))
    const dialog = await screen.findByRole('dialog', { name: 'The new type needs these properties' })
    await user.type(within(dialog).getByLabelText('mpn'), 'P-1')
    await user.click(within(dialog).getByRole('button', { name: 'Create type' }))
    await waitFor(async () => expect((await listTypes()).some((type) => type.filament_id === row.id)).toBe(true))
    const made = (await listTypes()).find((type) => type.filament_id === row.id)!
    expect(entityMock.properties.get(`spool_type:${made.id}`)?.map((p) => [p.key, p.value])).toEqual([['mpn', 'P-1']])
  })

  // #8228: a refused create in the dialog adds no catalog row, so it names none.
  it('the dialog marks the refused fields and adds no catalog row (#8228)', async () => {
    entityMock.schemas.spool_type = { ...entityMock.schemas.spool_type!, required: ['mpn'] }
    server.use(
      http.post('/api/v1/filament/types', () =>
        HttpResponse.json({ code: 'missing_required_properties', detail: 'refused', missing: ['mpn'], invalid: [] }, { status: 422 }),
      ),
    )
    const row = await api.createFilament({ material: 'PLA', brand: 'Zed', colour: '#FF0000', cost_per_kg: '20' })
    const { user } = renderPage(<FilamentsEditor types={[]} />)
    await user.click(await within(await screen.findByTestId(`filament-${row.id}`)).findByRole('button', { name: /Make a type/ }))
    const dialog = await screen.findByRole('dialog', { name: 'The new type needs these properties' })
    await user.type(within(dialog).getByLabelText('mpn'), 'P-1')
    await user.click(within(dialog).getByRole('button', { name: 'Create type' }))
    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent('Fill the required properties first: mpn.')
    expect(alert).not.toHaveTextContent(/stays in the catalog/)
    expect((await listCatalog('brands', { includeArchived: true })).map((one) => one.name)).not.toContain('Zed')
  })

  // #8215: a refusal with no field errors says the server's text and adds no catalog row either.
  it('the dialog says a refusal with no field errors and adds no catalog row (#8215)', async () => {
    entityMock.schemas.spool_type = { ...entityMock.schemas.spool_type!, required: ['mpn'] }
    server.use(
      http.post('/api/v1/filament/types', () =>
        HttpResponse.json({ code: 'type_code_taken', detail: 'A type already has that code.' }, { status: 409 }),
      ),
    )
    const row = await api.createFilament({ material: 'PLA', brand: 'Yonder', colour: '#00FF00', cost_per_kg: '20' })
    const { user } = renderPage(<FilamentsEditor types={[]} />)
    await user.click(await within(await screen.findByTestId(`filament-${row.id}`)).findByRole('button', { name: /Make a type/ }))
    const dialog = await screen.findByRole('dialog', { name: 'The new type needs these properties' })
    await user.type(within(dialog).getByLabelText('mpn'), 'P-1')
    await user.click(within(dialog).getByRole('button', { name: 'Create type' }))
    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent('A type already has that code.')
    expect(within(dialog).getByLabelText('mpn')).not.toHaveAttribute('aria-invalid')
    expect((await listCatalog('brands', { includeArchived: true })).map((one) => one.name)).not.toContain('Yonder')
  })
})

describe('FilamentsEditor by colour (#11628)', () => {
  beforeEach(() => resetMockState())

  it('sorts from the Colour header, reverses, then goes back to the order of the book', async () => {
    await api.createFilament({ material: 'ABS', subtype: null, brand: null, colour_name: 'Red', colour: '#C0392B', alpha: 255, cost_per_kg: '20', density_g_cm3: null })
    const { user } = renderPage(<FilamentsEditor />)
    const table = await screen.findByRole('table', { name: 'Filaments' })
    await within(table).findByText(/Sunflower Yellow/)
    const hexes = () => within(table).getAllByText(/^#[0-9A-F]{6,8}$/).map((cell) => cell.textContent)
    const own = hexes()
    const sorted = sortByColour(own, (rgba) => ({ rgba }))
    expect(sorted).not.toEqual(own)
    const header = within(table).getByRole('button', { name: 'Colour' })
    await user.click(header)
    expect(hexes()).toEqual(sorted)
    expect(within(table).getByRole('columnheader', { name: 'Colour' })).toHaveAttribute('aria-sort', 'ascending')
    await user.click(header)
    expect(hexes()).toEqual([...sorted].reverse())
    await user.click(header)
    expect(hexes()).toEqual(own)
  })
})
