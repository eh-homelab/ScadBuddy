import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it, onTestFinished } from 'vitest'
import { listLocations, upsertLocation } from '../../api/filament'
import { L, LK, spoolId } from '../../mocks/features/filament/seed'
import { seedUnknownTray } from '../../mocks/features/filament/unknownTrays'
import { server } from '../../mocks/server'
import { NeedsYouHarness } from '../../test/needsYou'
import { renderPage } from '../../test/utils'
import { choose, optionsOf } from '../../test/select'
import { LocationsTab } from './LocationsTab'

const tree = () => screen.findByRole('list', { name: 'Locations' })
/** The place's row, once the list shows it: a filter's change reads the list again. */
const place = (id: string) =>
  waitFor(async () => {
    const found = within(await tree()).getAllByRole('listitem').find((item) => item.dataset.place === id)
    if (!found) throw new Error(`no place ${id}`)
    return found
  })

describe('the Locations tab', () => {
  it('links to the printer labels', async () => {
    renderPage(<LocationsTab />)
    expect(await screen.findByRole('link', { name: 'Print printer labels' })).toHaveAttribute('href', '/filament/labels?printers=all')
  })

  it('shows the tree with each place spool count and its spools', async () => {
    renderPage(<LocationsTab />)
    await tree()
    const shelf = await place(L.SHELF_A)
    await waitFor(() => expect(within(shelf).getByRole('link', { name: /#1/ })).toBeInTheDocument())
    expect(within(shelf).getByLabelText('2 spools in Shelf A')).toBeInTheDocument()
    expect(within(shelf).getByRole('link', { name: /#1/ })).toHaveAttribute('href', `/filament/spools/${spoolId(1)}`)
    expect(within(shelf).getByRole('link', { name: /#3/ })).toBeInTheDocument()
    expect(within(await place(L.WORKSHOP)).getAllByText('Shelf A').length).toBeGreaterThan(0)
  })

  it('leaves an AMS tray read only', async () => {
    renderPage(<LocationsTab />)
    const tray = await place(L.AMS_A1)
    expect(within(tray).getByText('AMS tray, read only')).toBeInTheDocument()
    expect(within(tray).queryByRole('button', { name: /Edit|Archive/ })).toBeNull()
  })

  it('offers no place under the place itself, and shows a 409 the API sends inline (#9830)', async () => {
    const { user } = renderPage(<LocationsTab />)
    await user.click(within(await place(L.WORKSHOP)).getByRole('button', { name: 'Edit Workshop' }))
    expect(await optionsOf(user, await screen.findByRole('combobox', { name: 'Inside' }))).toEqual(['Nowhere (top level)'])
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    server.use(http.patch('*/api/v1/filament/locations/:id', () => HttpResponse.json({ detail: 'a place cannot be its own parent or sit under one of its own' }, { status: 409 })))
    await user.click(within(await place(L.SHELF_A)).getByRole('button', { name: 'Edit Shelf A' }))
    await choose(user, await screen.findByRole('combobox', { name: 'Inside' }), 'Workshop / Dry box 1')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('a place cannot be its own parent or sit under one of its own')
    expect(screen.getByRole('form', { name: 'Place' })).toBeInTheDocument()
  })

  it('links a place name to its page and its spool count to the spools filter', async () => {
    renderPage(<LocationsTab />)
    const shelf = await place(L.SHELF_A)
    expect(within(shelf).getByRole('link', { name: 'Shelf A' })).toHaveAttribute('href', `/filament/locations/${L.SHELF_A}`)
    expect(within(shelf).getByRole('link', { name: /spools? in Shelf A/ })).toHaveAttribute('href', `/filament/spools?place=${L.SHELF_A}`)
  })

  it('renames a place', async () => {
    const { user } = renderPage(<LocationsTab />)
    await user.click(within(await place(L.SHELF_A)).getByRole('button', { name: 'Edit Shelf A' }))
    const name = await screen.findByLabelText('Name')
    await user.clear(name)
    await user.type(name, 'Shelf B')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Saved')
    await waitFor(async () => expect(within(await place(L.SHELF_A)).getAllByText('Shelf B').length).toBeGreaterThan(0))
  })

  it('renames an AMS unit place (#7153), while its trays stay read only', async () => {
    const { user } = renderPage(<LocationsTab />)
    await user.click(within(await place(L.AMS_A)).getByRole('button', { name: 'Edit H2C AMS-A' }))
    const name = await screen.findByLabelText('Name')
    await user.clear(name)
    await user.type(name, 'Left rack')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Saved')
    await waitFor(async () => expect((await listLocations()).flatMap(function all(n): typeof n[] {
      return [n, ...(n.children ?? []).flatMap(all)]
    }).find((n) => n.id === L.AMS_A)?.name).toBe('Left rack'))
    expect(within(await place(L.AMS_A1)).queryByRole('button', { name: /Edit/ })).toBeNull()
  })

  it('adds a place under another', async () => {
    const { user } = renderPage(<LocationsTab />)
    await tree()
    await user.click(screen.getByRole('button', { name: 'Add a place' }))
    await user.type(await screen.findByLabelText('Name'), 'Drawer 2')
    await choose(user, screen.getByRole('combobox', { name: 'Kind' }), 'Shelf')
    await choose(user, screen.getByRole('combobox', { name: 'Inside' }), 'Workshop')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(async () => expect(((await listLocations())[0]!.children ?? []).map((child) => child.name)).toContain('Drawer 2'))
  })

  it('does not add a copy when the place being changed has left the list', async () => {
    const { user } = renderPage(<LocationsTab />)
    await user.click(within(await place(L.DRY_BOX)).getByRole('button', { name: 'Archive Dry box 1' }))
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Locations' })).queryByText('Dry box 1')).toBeNull())
    await user.click(screen.getByRole('button', { name: 'All' }))
    await user.click(within(await place(L.DRY_BOX)).getByRole('button', { name: 'Edit Dry box 1' }))
    // A change to save: an untouched form sends nothing (#9837).
    await user.type(await screen.findByLabelText('Name'), ' old')
    // Active hides the place at once and reads the list again without it. Nothing on screen
    // changes when that read lands, so the test waits for the load's reads to be answered.
    const answered = new Set<string>()
    const onAnswer = ({ request }: { request: Request }) => {
      const url = new URL(request.url)
      if (request.method === 'GET' && !url.searchParams.has('include_archived')) answered.add(url.pathname)
    }
    server.events.on('response:mocked', onAnswer)
    onTestFinished(() => server.events.removeListener('response:mocked', onAnswer))
    await user.click(screen.getByRole('button', { name: 'Active' }))
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Locations' })).queryByText('Dry box 1')).toBeNull())
    await waitFor(() => expect([...answered]).toEqual(expect.arrayContaining(['/api/v1/filament/locations', '/api/v1/filament/catalog/location-kinds', '/api/v1/filament/spools'])))
    await act(async () => {})
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('That place is no longer in the list')
    expect(JSON.stringify(await listLocations({ includeArchived: true })).split('"name":"Dry box 1"')).toHaveLength(2)
  })

  it("names an active place's archived parent under Inside, never by its id (#9843)", async () => {
    await upsertLocation({ archived: true }, L.WORKSHOP)
    const { user } = renderPage(<LocationsTab />)
    await user.click(within(await place(L.SHELF_A)).getByRole('button', { name: 'Edit Shelf A' }))
    const inside = await screen.findByRole('combobox', { name: 'Inside' })
    await waitFor(() => expect(inside).toHaveTextContent('Workshop'))
    expect(inside).not.toHaveTextContent(L.WORKSHOP)
  })

  it('says "(a place that could not be read)" under Inside when the parent read fails (#9843)', async () => {
    await upsertLocation({ archived: true }, L.WORKSHOP)
    server.use(http.get('*/api/v1/filament/locations/:id', () => HttpResponse.json({ detail: 'no' }, { status: 500 })))
    const { user } = renderPage(<LocationsTab />)
    await user.click(within(await place(L.SHELF_A)).getByRole('button', { name: 'Edit Shelf A' }))
    const inside = await screen.findByRole('combobox', { name: 'Inside' })
    await waitFor(() => expect(inside).toHaveTextContent('(a place that could not be read)'))
    expect(inside).not.toHaveTextContent('(archived place)')
    expect(inside).not.toHaveTextContent(L.WORKSHOP)
  })

  it('reads the parent again on the next load after a failed read (#9845)', async () => {
    await upsertLocation({ archived: true }, L.WORKSHOP)
    let fail = true
    server.use(http.get(`*/api/v1/filament/locations/${L.WORKSHOP}`, () => (fail ? HttpResponse.json({ detail: 'no' }, { status: 500 }) : undefined)))
    const { user } = renderPage(<LocationsTab />)
    await user.click(within(await place(L.SHELF_A)).getByRole('button', { name: 'Edit Shelf A' }))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Inside' })).toHaveTextContent('(a place that could not be read)'))
    fail = false
    // Another place's archive reloads the tab while the editor stays open.
    await user.click(within(await place(L.DRY_BOX)).getByRole('button', { name: 'Archive Dry box 1' }))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Inside' })).toHaveTextContent('Workshop'))
    expect(screen.getByRole('combobox', { name: 'Inside' })).not.toHaveTextContent('(a place that could not be read)')
  })

  it('reads the parent once while each load after a good read keeps it (#9849)', async () => {
    await upsertLocation({ archived: true }, L.WORKSHOP)
    const drawer = await upsertLocation({ name: 'Drawer 2', kind_id: LK.SHELF, sort_order: 0, parent_id: L.SHELF_A })
    let reads = 0
    server.events.on('request:start', ({ request }) => {
      if (request.method === 'GET' && new URL(request.url).pathname.endsWith(`/filament/locations/${L.WORKSHOP}`)) reads += 1
    })
    const { user } = renderPage(<LocationsTab />)
    await user.click(within(await place(L.SHELF_A)).getByRole('button', { name: 'Edit Shelf A' }))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Inside' })).toHaveTextContent('Workshop'))
    // Two loads while the editor stays open.
    await user.click(within(await place(L.DRY_BOX)).getByRole('button', { name: 'Archive Dry box 1' }))
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Locations' })).queryByText('Dry box 1')).toBeNull())
    await user.click(within(await place(drawer.id)).getByRole('button', { name: 'Archive Drawer 2' }))
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Locations' })).queryByText('Drawer 2')).toBeNull())
    server.events.removeAllListeners()
    expect(screen.getByRole('combobox', { name: 'Inside' })).toHaveTextContent('Workshop')
    expect(reads).toBe(1)
  })

  it('reads an out-of-list parent again at each opening of the editor (#9853)', async () => {
    await upsertLocation({ archived: true }, L.WORKSHOP)
    const { user } = renderPage(<LocationsTab />)
    await user.click(within(await place(L.SHELF_A)).getByRole('button', { name: 'Edit Shelf A' }))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Inside' })).toHaveTextContent('Workshop'))
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await upsertLocation({ name: 'Garage' }, L.WORKSHOP)
    await user.click(within(await place(L.SHELF_A)).getByRole('button', { name: 'Edit Shelf A' }))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Inside' })).toHaveTextContent('Garage'))
  })

  it('keeps the values the form last showed when the edited place leaves the list (#9849)', async () => {
    const { user } = renderPage(<LocationsTab />)
    await user.click(within(await place(L.SHELF_A)).getByRole('button', { name: 'Edit Shelf A' }))
    await upsertLocation({ name: 'Shelf North', note: 'Left side' }, L.SHELF_A)
    // A load while the editor is open moves the untouched fields forward.
    await user.click(within(await place(L.DRY_BOX)).getByRole('button', { name: 'Archive Dry box 1' }))
    await waitFor(() => expect(screen.getByLabelText('Name')).toHaveValue('Shelf North'))
    // Someone else archives the place; the next load (Active) leaves it out.
    await upsertLocation({ archived: true }, L.SHELF_A)
    await user.click(within(await place(L.WORKSHOP)).getByRole('button', { name: 'Archive Workshop' }))
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Locations' })).queryByText('Workshop')).toBeNull())
    expect(screen.getByLabelText('Name')).toHaveValue('Shelf North')
    expect(screen.getByLabelText('Note')).toHaveValue('Left side')
  })

  it('shows the reloaded name, parent and note of a place while the person has not changed them (#9845)', async () => {
    const { user } = renderPage(<LocationsTab />)
    await user.click(within(await place(L.SHELF_A)).getByRole('button', { name: 'Edit Shelf A' }))
    await user.type(await screen.findByLabelText('Label'), 'A9')
    await upsertLocation({ name: 'Shelf North', parent_id: L.DRY_BOX, note: 'Left side' }, L.SHELF_A)
    await user.click(screen.getByRole('button', { name: 'All' }))
    await waitFor(() => expect(screen.getByLabelText('Name')).toHaveValue('Shelf North'))
    expect(screen.getByRole('combobox', { name: 'Inside' })).toHaveTextContent('Dry box 1')
    expect(screen.getByLabelText('Note')).toHaveValue('Left side')
    expect(screen.getByLabelText('Label')).toHaveValue('A9')
    let sent: unknown
    server.events.on('request:start', async ({ request }) => {
      if (request.method === 'PATCH') sent = await request.clone().json()
    })
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Saved')
    server.events.removeAllListeners()
    expect(sent).toEqual({ identifier: 'A9' })
  })

  it('sends a name set back to its value when the editor opened, after another user renamed the place (#9845)', async () => {
    const { user } = renderPage(<LocationsTab />)
    await user.click(within(await place(L.SHELF_A)).getByRole('button', { name: 'Edit Shelf A' }))
    await upsertLocation({ name: 'Shelf North' }, L.SHELF_A)
    await user.click(screen.getByRole('button', { name: 'All' }))
    const name = screen.getByLabelText('Name')
    await waitFor(() => expect(name).toHaveValue('Shelf North'))
    await user.clear(name)
    await user.type(name, 'Shelf A')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Saved')
    expect((await listLocations())[0]!.children?.find((one) => one.id === L.SHELF_A)?.name).toBe('Shelf A')
  })

  it('refuses a capacity the browser cannot read, and saves nothing (#9843)', async () => {
    const { user } = renderPage(<LocationsTab />)
    await user.click(within(await place(L.SHELF_A)).getByRole('button', { name: 'Edit Shelf A' }))
    const capacity = await screen.findByLabelText('Capacity (spools)')
    // A number field holding text it cannot parse ("1e") reports an empty value and `validity.badInput`.
    Object.defineProperty(capacity, 'validity', { configurable: true, get: () => ({ badInput: true }) })
    fireEvent.change(capacity, { target: { value: '' } })
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Capacity is a whole number of spools')
    expect(screen.getByRole('form', { name: 'Place' })).toBeInTheDocument()
    expect((await listLocations())[0]!.children?.find((one) => one.id === L.SHELF_A)?.capacity).toBe(12)
  })

  it('refuses unreadable text typed into an already empty capacity field, which fires no change event (#9843)', async () => {
    const { user } = renderPage(<LocationsTab />)
    await user.click(within(await place(L.SHELF_A)).getByRole('button', { name: 'Edit Shelf A' }))
    const capacity = await screen.findByLabelText('Capacity (spools)')
    fireEvent.change(capacity, { target: { value: '' } })
    Object.defineProperty(capacity, 'validity', { configurable: true, get: () => ({ badInput: true }) })
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Capacity is a whole number of spools')
    expect((await listLocations())[0]!.children?.find((one) => one.id === L.SHELF_A)?.capacity).toBe(12)
  })

  it('saves a capacity field that was unreadable and is empty again, which fires no change event (#9843)', async () => {
    const { user } = renderPage(<LocationsTab />)
    await user.click(within(await place(L.SHELF_A)).getByRole('button', { name: 'Edit Shelf A' }))
    const capacity = await screen.findByLabelText('Capacity (spools)')
    let unreadable = true
    Object.defineProperty(capacity, 'validity', { configurable: true, get: () => ({ badInput: unreadable }) })
    fireEvent.change(capacity, { target: { value: '' } })
    unreadable = false
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Saved')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect((await listLocations())[0]!.children?.find((one) => one.id === L.SHELF_A)?.capacity ?? null).toBeNull()
  })

  it('follows a parent another user set while the editor is open, when "Inside" was not touched (#9843)', async () => {
    const { user } = renderPage(<LocationsTab />)
    await user.click(within(await place(L.SHELF_A)).getByRole('button', { name: 'Edit Shelf A' }))
    const inside = await screen.findByRole('combobox', { name: 'Inside' })
    expect(inside).toHaveTextContent('Workshop')
    await upsertLocation({ parent_id: L.DRY_BOX }, L.SHELF_A)
    await user.click(screen.getByRole('button', { name: 'All' }))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Inside' })).toHaveTextContent('Dry box 1'))
    let sent: unknown
    server.events.on('request:start', async ({ request }) => {
      if (request.method === 'PATCH') sent = await request.clone().json()
    })
    const name = screen.getByLabelText('Name')
    await user.clear(name)
    await user.type(name, 'Shelf B')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Saved')
    server.events.removeAllListeners()
    expect(sent).toEqual({ name: 'Shelf B' })
  })

  it("sends only the person's changes, so another user's change to an untouched field stays (#9843)", async () => {
    const { user } = renderPage(<LocationsTab />)
    await user.click(within(await place(L.SHELF_A)).getByRole('button', { name: 'Edit Shelf A' }))
    const name = await screen.findByLabelText('Name')
    // Someone else changes the note and the capacity, and the tab reloads while the editor is open.
    await upsertLocation({ note: 'Left side', capacity: 20 }, L.SHELF_A)
    await user.click(screen.getByRole('button', { name: 'All' }))
    await waitFor(async () => expect(await place(L.SHELF_A)).toHaveTextContent('/ 20'))
    let sent: unknown
    server.events.on('request:start', async ({ request }) => {
      if (request.method === 'PATCH') sent = await request.clone().json()
    })
    await user.clear(name)
    await user.type(name, 'Shelf B')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Saved')
    server.events.removeAllListeners()
    expect(sent).toEqual({ name: 'Shelf B' })
    expect((await listLocations())[0]!.children?.find((one) => one.id === L.SHELF_A)).toMatchObject({ name: 'Shelf B', note: 'Left side', capacity: 20 })
  })

  it('names a field another user also changed, and saves over it only on "Save anyway" (#9843)', async () => {
    const shelf = async () => (await listLocations())[0]!.children?.find((one) => one.id === L.SHELF_A)
    const { user } = renderPage(<LocationsTab />)
    await user.click(within(await place(L.SHELF_A)).getByRole('button', { name: 'Edit Shelf A' }))
    await user.type(await screen.findByLabelText('Note'), 'Right side')
    await upsertLocation({ note: 'Left side', capacity: 20 }, L.SHELF_A)
    await user.click(screen.getByRole('button', { name: 'All' }))
    await waitFor(async () => expect(await place(L.SHELF_A)).toHaveTextContent('/ 20'))
    expect(screen.getByLabelText('Note')).toHaveValue('Right side')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    const form = screen.getByRole('form', { name: 'Place' })
    const changed = await within(form).findByRole('list', { name: 'Changed by someone else' })
    expect(within(changed).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Note: Left side'])
    expect((await shelf())?.note).toBe('Left side')
    await user.click(within(form).getByRole('button', { name: 'Save anyway' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Saved')
    expect((await shelf())?.note).toBe('Right side')
  })

  it('archives a place, which leaves the tree', async () => {
    const { user } = renderPage(<LocationsTab />)
    await user.click(within(await place(L.DRY_BOX)).getByRole('button', { name: 'Archive Dry box 1' }))
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Locations' })).queryByText('Dry box 1')).toBeNull())
  })

  it('sets a place as a station for flow tasks', async () => {
    const { user } = renderPage(<LocationsTab />)
    const workshop = await place(L.WORKSHOP)
    await user.click(within(workshop).getByRole('button', { name: 'Edit Workshop' }))
    const station = await screen.findByRole('switch', { name: 'Station for flow tasks' })
    expect(station).not.toBeChecked()
    await user.click(station)
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(async () => expect((await listLocations({ station: true })).map((node) => node.id)).toEqual([L.WORKSHOP]))
  })
})

describe('the Locations tab · dry boxes (#7167)', () => {
  it('offers Print label on a dry box row, which opens the place label flow, and on no tray', async () => {
    renderPage(<LocationsTab />)
    const box = await place(L.DRY_BOX)
    expect(within(box).getByRole('link', { name: 'Print label for Dry box 1' })).toHaveAttribute('href', `/filament/labels?locations=${L.DRY_BOX}`)
    expect(within(await place(L.AMS_A1)).queryByRole('link', { name: /Print label/ })).toBeNull()
  })

  it('offers the Dry box switch only for a dry-storage kind, and sets capacity 1', async () => {
    const { user } = renderPage(<LocationsTab />)
    await tree()
    await user.click(screen.getByRole('button', { name: 'Add a place' }))
    await user.type(await screen.findByLabelText('Name'), 'Box 9')
    await choose(user, screen.getByRole('combobox', { name: 'Kind' }), 'Shelf')
    expect(screen.queryByRole('switch', { name: 'Dry box' })).toBeNull()
    await choose(user, screen.getByRole('combobox', { name: 'Kind' }), 'Dry box')
    const box = screen.getByRole('switch', { name: 'Dry box' })
    expect(box).not.toBeChecked()
    await user.click(box)
    expect(screen.getByLabelText('Capacity (spools)')).toHaveValue(1)
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(async () => expect((await listLocations()).find((one) => one.name === 'Box 9')?.capacity).toBe(1))
    expect(within(await tree()).getAllByText('Box 9').length).toBeGreaterThan(0)
  })

  it('shows the box_has_many refusal for a place that holds several spools', async () => {
    const { user } = renderPage(<LocationsTab />)
    await user.click(within(await place(L.DRY_BOX)).getByRole('button', { name: 'Edit Dry box 1' }))
    const box = await screen.findByRole('switch', { name: 'Dry box' })
    await user.click(box)
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('the place holds more than one spool, so it cannot be a dry box')
  })
})

describe('the Locations tab · unknown trays (#7143)', () => {
  it('lists the unknown trays above the tree', async () => {
    seedUnknownTray()
    renderPage(
      <NeedsYouHarness>
        <LocationsTab />
      </NeedsYouHarness>,
    )
    expect(await screen.findByText('Unknown spool in 3DP-31B-598 AMS-A slot 2')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Tell ScadBuddy which spool…' })).toBeInTheDocument()
  })
})
