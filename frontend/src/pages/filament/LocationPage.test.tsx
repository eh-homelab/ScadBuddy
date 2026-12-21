import { cleanup, screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { Link } from 'react-router'
import { describe, expect, it } from 'vitest'
import { getLocation, listSpools, moveSpool, upsertLocation } from '../../api/filament'
import { H2C, L, LK, spoolId } from '../../mocks/features/filament/seed'
import { server } from '../../mocks/server'
import { seedUnknownTray } from '../../mocks/features/filament/unknownTrays'
import { NeedsYouHarness } from '../../test/needsYou'
import { installNdefStub } from '../../test/ndefStub'
import { Address } from '../../test/address'
import { choose, optionsOf } from '../../test/select'
import { renderPage } from '../../test/utils'
import { LocationPage } from './LocationPage'

const open = (id: string) => renderPage(<LocationPage />, { route: `/filament/locations/${id}`, path: '/filament/locations/:id' })

describe('the location page', () => {
  it('opens a place by its code and puts its id in the address (#8530)', async () => {
    renderPage(
      <>
        <LocationPage />
        <Address />
      </>,
      { route: '/filament/locations/l04', path: '/filament/locations/:id' },
    )
    expect(await screen.findByRole('heading', { level: 1, name: 'H2C AMS-A slot 1' })).toBeInTheDocument()
    expect(screen.getByRole('status', { name: 'Address' })).toHaveTextContent(`/filament/locations/${L.AMS_A1}`)
  })

  it('says no place has an unknown code (#8530)', async () => {
    open('L-999')
    expect(await screen.findByRole('alert')).toHaveTextContent('No place has the code L-999.')
  })

  it('says a spool code is not a place, and links to the spool (#8530)', async () => {
    open('S-4')
    expect(await screen.findByRole('alert')).toHaveTextContent('S-4 is not a place.')
    expect(screen.getByRole('link', { name: 'Open Spool S-4' })).toHaveAttribute('href', `/filament/spools/${spoolId(4)}`)
  })

  it('shows a slot: name, code, path, its spool and a label link', async () => {
    open(L.AMS_A1)
    expect(await screen.findByRole('heading', { level: 1, name: 'H2C AMS-A slot 1' })).toBeInTheDocument()
    expect(screen.getByText('L-4')).toBeInTheDocument()
    const path = screen.getByRole('navigation', { name: 'Path' })
    expect(within(path).getByRole('link', { name: '3DP-31B-598' })).toHaveAttribute('href', `/filament/locations/${L.H2C}`)
    expect(within(path).getByRole('link', { name: 'H2C AMS-A' })).toHaveAttribute('href', `/filament/locations/${L.AMS_A}`)
    const spool = screen.getByRole('link', { name: /S-4/ })
    expect(spool).toHaveAttribute('href', `/filament/spools/${spoolId(4)}`)
    expect(spool).toHaveTextContent('120 g')
    expect(screen.getByRole('link', { name: 'Print label' })).toHaveAttribute('href', `/filament/labels?locations=${L.AMS_A1}`)
    expect(screen.queryByRole('link', { name: 'Printer settings' })).toBeNull()
    expect(screen.queryByRole('link', { name: "Print this printer's labels" })).toBeNull()
    expect(screen.getByRole('link', { name: 'View spools' })).toHaveAttribute('href', `/filament/spools?place=${L.AMS_A1}`)
    expect(screen.queryByText('Archived')).toBeNull()
    expect(screen.getByRole('region', { name: 'Files and links' })).toBeInTheDocument()
  })

  it('makes a spool from an empty tray and places it there (#7150)', async () => {
    await moveSpool(spoolId(8), null)
    const { user } = open(L.AMS_A4)
    expect(await screen.findByRole('heading', { level: 1, name: 'H2C AMS-A slot 4' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'New spool from this tray' }))
    await waitFor(async () => expect((await getLocation(L.AMS_A4)).spools).toHaveLength(1))
    const made = (await listSpools()).find((one) => one.location_id === L.AMS_A4)!
    expect(made.number).toBe(20)
  })

  it('carries no error and no key from one tray to the next (#7150)', async () => {
    await moveSpool(spoolId(4), null)
    await moveSpool(spoolId(8), null)
    const keys: (string | null)[] = []
    server.use(
      http.post('*/api/v1/printers/:printer/trays/:ams/:tray/new-spool', ({ request }) => {
        keys.push(request.headers.get('Idempotency-Key'))
        return HttpResponse.json({ detail: 'The printer reports no filament in this tray.' }, { status: 409 })
      }),
    )
    const { user } = renderPage(
      <>
        <LocationPage />
        <Link to={`/filament/locations/${L.AMS_A4}`}>Go to slot 4</Link>
      </>,
      { route: `/filament/locations/${L.AMS_A1}`, path: '/filament/locations/:id' },
    )
    expect(await screen.findByRole('heading', { level: 1, name: 'H2C AMS-A slot 1' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'New spool from this tray' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('no filament in this tray')
    await user.click(screen.getByRole('link', { name: 'Go to slot 4' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'H2C AMS-A slot 4' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'New spool from this tray' }))
    await waitFor(() => expect(keys).toHaveLength(2))
    expect(keys[1]).toBeTruthy()
    expect(keys[1]).not.toBe(keys[0])
  })

  it('offers no new spool on a place that is not a tray, or a tray that holds one (#7150)', async () => {
    open(L.SHELF_A)
    expect(await screen.findByRole('heading', { level: 1 })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'New spool from this tray' })).toBeNull()
  })

  it('takes the spool out of a tray, and then offers a new spool from it (#7151)', async () => {
    const { user } = open(L.AMS_A1)
    expect(await screen.findByRole('link', { name: /S-4/ })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Take the spool out of this tray' }))
    expect(await screen.findByRole('button', { name: 'New spool from this tray' })).toBeInTheDocument()
    expect((await getLocation(L.AMS_A1)).spools).toHaveLength(0)
    expect((await listSpools()).find((one) => one.id === spoolId(4))!.location_id).toBeNull()
  })

  it('says why a tray could not let its spool go', async () => {
    server.use(http.delete('*/api/v1/printers/:printer/trays/:ams/:tray/spool', () => HttpResponse.json({ detail: 'no printer x' }, { status: 404 })))
    const { user } = open(L.AMS_A1)
    await user.click(await screen.findByRole('button', { name: 'Take the spool out of this tray' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('no printer x')
    expect(screen.getByRole('link', { name: /S-4/ })).toBeInTheDocument()
  })

  it('offers no unassign on a place that is not a tray', async () => {
    open(L.SHELF_A)
    expect(await screen.findByRole('heading', { level: 1 })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Take the spool out of this tray' })).toBeNull()
  })

  it('shows Archived for an archived place', async () => {
    const found = await getLocation(L.SHELF_A)
    server.use(http.get('*/api/v1/filament/locations/:id', () => HttpResponse.json({ ...found, archived_at: '2026-11-01T00:00:00Z' })))
    open(L.SHELF_A)
    expect(await screen.findByText('Archived')).toBeInTheDocument()
  })

  it('marks a station and links to it; a place that is not one has neither (#8521)', async () => {
    const found = await getLocation(L.SHELF_A)
    open(L.SHELF_A)
    await screen.findByRole('heading', { level: 1, name: found.name })
    expect(screen.queryByText('Station')).toBeNull()
    expect(screen.queryByRole('link', { name: 'Open the station' })).toBeNull()
    cleanup()
    server.use(http.get('*/api/v1/filament/locations/:id', () => HttpResponse.json({ ...found, station: true })))
    open(L.SHELF_A)
    expect(await screen.findByText('Station')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open the station' })).toHaveAttribute('href', `/station/${L.SHELF_A}`)
  })

  it('shows a printer place: its units, the settings link and its labels link', async () => {
    open(L.H2C)
    expect(await screen.findByRole('heading', { level: 1, name: '3DP-31B-598' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'H2C AMS-A' })).toHaveAttribute('href', `/filament/locations/${L.AMS_A}`)
    expect(screen.getByRole('link', { name: 'Printer settings' })).toHaveAttribute('href', '/settings/printers/printers#printers')
    expect(screen.getByRole('link', { name: "Print this printer's labels" })).toHaveAttribute('href', `/filament/labels?printers=${H2C.printer_id}`)
  })

  it('says so for an unknown id', async () => {
    open('00000000-0000-4000-8000-000000000000')
    expect(await screen.findByText('No such location')).toBeInTheDocument()
  })

  it('has no fixed width that is wider than a phone', async () => {
    // jsdom has no layout, so a real 390 px check is not possible here: the root must be fluid and its long text must wrap or truncate.
    const { container } = open(L.AMS_A1)
    await screen.findByRole('heading', { level: 1 })
    const root = container.firstElementChild!.firstElementChild as HTMLElement
    expect(root.className).toMatch(/\bmax-w-/)
    expect(root.className).not.toMatch(/(^|\s)(min-)?w-\[?[1-9]/)
    expect(screen.getByRole('heading', { level: 1 }).className).toMatch(/break-words|truncate/)
  })
})

describe('the location page · unknown spool (#7143)', () => {
  const slot2 = async () => {
    const real = await getLocation(L.AMS_A1)
    server.use(http.get('*/api/v1/filament/locations/:id', () => HttpResponse.json({ ...real, tray_id: 1, spools: [] })))
  }

  it('says an unknown spool is loaded in this slot and links one', async () => {
    seedUnknownTray()
    await slot2()
    const { user } = renderPage(
      <NeedsYouHarness>
        <LocationPage />
      </NeedsYouHarness>,
      { route: `/filament/locations/${L.AMS_A1}`, path: '/filament/locations/:id' },
    )
    expect(await screen.findByText('An unknown spool is loaded here. Prints to this printer wait until you link it.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Tell ScadBuddy which spool…' }))
    const dialog = await screen.findByRole('dialog', { name: 'Unknown spool in 3DP-31B-598 AMS-A slot 2' })
    await user.click(within(dialog).getByRole('radio', { name: /S-9\b/ }))
    await user.type(within(dialog).getByLabelText('Weight on the scale (g)'), '980')
    await user.click(within(dialog).getByRole('button', { name: 'Link spool' }))
    await waitFor(() => expect(screen.queryByText(/An unknown spool is loaded here/)).toBeNull())
  })

  it('says nothing for a place with no unknown tray', async () => {
    seedUnknownTray()
    renderPage(
      <NeedsYouHarness>
        <LocationPage />
      </NeedsYouHarness>,
      { route: `/filament/locations/${L.AMS_A1}`, path: '/filament/locations/:id' },
    )
    expect(await screen.findByRole('heading', { level: 1, name: 'H2C AMS-A slot 1' })).toBeInTheDocument()
    expect(screen.queryByText(/An unknown spool is loaded here/)).toBeNull()
  })
})

describe('the location page · edit in place (#9827)', () => {
  /** The bodies of the location PATCHes the page sends, in order. */
  function patches() {
    const sent: unknown[] = []
    const reads: Promise<void>[] = []
    const listen = ({ request }: { request: Request }) => {
      if (request.method === 'PATCH' && /\/filament\/locations\/[^/]+$/.test(new URL(request.url).pathname)) {
        reads.push(request.clone().json().then((body: unknown) => void sent.push(body)))
      }
    }
    server.events.on('request:start', listen)
    return {
      sent: async () => {
        await Promise.all(reads)
        return sent
      },
      stop: () => server.events.removeListener('request:start', listen),
    }
  }

  async function edit(id: string) {
    const page = open(id)
    await screen.findByRole('heading', { level: 1 })
    await page.user.click(screen.getByRole('button', { name: 'Edit details' }))
    return { ...page, form: await screen.findByRole('form', { name: 'Place details' }) }
  }

  it('edits its name in place', async () => {
    const watch = patches()
    try {
      const { user, form } = await edit(L.SHELF_A)
      const name = within(form).getByLabelText('Name')
      await user.clear(name)
      await user.type(name, 'Shelf B')
      await user.click(within(form).getByRole('button', { name: 'Save details' }))
      expect(await screen.findByRole('heading', { level: 1, name: 'Shelf B' })).toBeInTheDocument()
      expect(screen.queryByRole('form', { name: 'Place details' })).toBeNull()
      expect(await watch.sent()).toEqual([{ name: 'Shelf B' }])
    } finally {
      watch.stop()
    }
  })

  it('puts a dry box on a shelf', async () => {
    const watch = patches()
    try {
      const { user, form } = await edit(L.DRY_BOX)
      await choose(user, within(form).getByRole('combobox', { name: 'Inside' }), 'Workshop / Shelf A')
      await user.click(within(form).getByRole('button', { name: 'Save details' }))
      await waitFor(() => expect(within(screen.getByRole('navigation', { name: 'Path' })).getByRole('link', { name: 'Shelf A' })).toHaveAttribute('href', `/filament/locations/${L.SHELF_A}`))
      expect(await watch.sent()).toEqual([{ parent_id: L.SHELF_A }])
      expect((await getLocation(L.DRY_BOX)).parent_id).toBe(L.SHELF_A)
    } finally {
      watch.stop()
    }
  })

  it('offers no place under itself, no archived place and no printer place to go into', async () => {
    await upsertLocation({ name: 'Bin 1', kind_id: LK.SHELF, parent_id: L.SHELF_A, sort_order: 0 })
    const old = await upsertLocation({ name: 'Old shelf', kind_id: LK.SHELF, parent_id: L.WORKSHOP, sort_order: 0 })
    await upsertLocation({ archived: true }, old.id)
    const { user, form } = await edit(L.SHELF_A)
    // Until the place tree is read, "Inside" offers only the place's own parent.
    let offered: string[] = []
    await waitFor(async () => {
      offered = await optionsOf(user, within(form).getByRole('combobox', { name: 'Inside' }))
      expect(offered).toEqual(expect.arrayContaining(['Nowhere (top level)', 'Workshop', 'Workshop / Dry box 1']))
    })
    expect(offered.filter((name) => /Shelf A|Bin 1|Old shelf|H2C|3DP-31B-598/.test(name))).toEqual([])
  })

  it('shows a taken name in place, with the API detail, and keeps the form', async () => {
    const { user, form } = await edit(L.DRY_BOX)
    const name = within(form).getByLabelText('Name')
    await user.clear(name)
    await user.type(name, 'Shelf A')
    await user.click(within(form).getByRole('button', { name: 'Save details' }))
    expect(await within(form).findByRole('alert')).toHaveTextContent('a place with that name, that tray or that AMS unit already exists')
    expect(screen.getByRole('heading', { level: 1, name: 'Dry box 1' })).toBeInTheDocument()
  })

  it('shows a full box in place: a place that holds two spools cannot be made a dry box', async () => {
    const { user, form } = await edit(L.DRY_BOX)
    // The switch shows once the location kinds are read.
    await user.click(await within(form).findByRole('switch', { name: 'Dry box' }))
    await user.click(within(form).getByRole('button', { name: 'Save details' }))
    expect(await within(form).findByRole('alert')).toHaveTextContent('the place holds more than one spool, so it cannot be a dry box')
  })

  it('shows a loop the API refuses in place', async () => {
    server.use(http.patch('*/api/v1/filament/locations/:id', () => HttpResponse.json({ detail: 'a place cannot be its own parent or sit under one of its own' }, { status: 409 })))
    const { user, form } = await edit(L.DRY_BOX)
    await choose(user, within(form).getByRole('combobox', { name: 'Inside' }), 'Workshop / Shelf A')
    await user.click(within(form).getByRole('button', { name: 'Save details' }))
    expect(await within(form).findByRole('alert')).toHaveTextContent('a place cannot be its own parent or sit under one of its own')
  })

  it("moves a printer's own place, and keeps its name the printer's", async () => {
    const watch = patches()
    try {
      const { user, form } = await edit(L.H2C)
      expect(within(form).queryByLabelText('Name')).toBeNull()
      expect(within(form).queryByRole('combobox', { name: 'Kind' })).toBeNull()
      await choose(user, within(form).getByRole('combobox', { name: 'Inside' }), 'Workshop')
      await user.click(within(form).getByRole('button', { name: 'Save details' }))
      await waitFor(() => expect(screen.queryByRole('form', { name: 'Place details' })).toBeNull())
      expect(await watch.sent()).toEqual([{ parent_id: L.WORKSHOP }])
    } finally {
      watch.stop()
    }
  })

  it('archives a place and restores it', async () => {
    const { user } = open(L.SHELF_A)
    await screen.findByRole('heading', { level: 1, name: 'Shelf A' })
    await user.click(screen.getByRole('button', { name: 'Archive' }))
    expect(await screen.findByText('Archived')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Restore' }))
    await waitFor(() => expect(screen.queryByText('Archived')).toBeNull())
    expect((await getLocation(L.SHELF_A)).archived_at).toBeNull()
  })

  it.each([
    ['archive', 'Archive', 'Shelf A', null, 'a place cannot be archived while it holds spools'],
    ['restore', 'Restore', 'Shelf A', '2026-11-01T00:00:00Z', 'a place with that name already exists'],
  ])('shows a refused %s with the API detail and keeps the place as it was', async (_name, button, heading, archivedAt, detail) => {
    const found = await getLocation(L.SHELF_A)
    server.use(
      http.get('*/api/v1/filament/locations/:id', () => HttpResponse.json({ ...found, archived_at: archivedAt })),
      http.patch('*/api/v1/filament/locations/:id', () => HttpResponse.json({ detail }, { status: 409 })),
    )
    const { user } = open(L.SHELF_A)
    await screen.findByRole('heading', { level: 1, name: heading })
    await user.click(screen.getByRole('button', { name: button }))
    expect(await screen.findByRole('alert')).toHaveTextContent(detail)
    expect(screen.getByRole('heading', { level: 1, name: heading })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: button })).toBeInTheDocument()
    if (archivedAt) expect(screen.getByText('Archived')).toBeInTheDocument()
    else expect(screen.queryByText('Archived')).toBeNull()
  })

  it('sends no PATCH for an untouched form when the stored note is empty', async () => {
    const found = await getLocation(L.SHELF_A)
    server.use(http.get('*/api/v1/filament/locations/:id', () => HttpResponse.json({ ...found, note: '', identifier: '' })))
    const watch = patches()
    try {
      const { user, form } = await edit(L.SHELF_A)
      await user.click(within(form).getByRole('button', { name: 'Save details' }))
      await waitFor(() => expect(screen.queryByRole('form', { name: 'Place details' })).toBeNull())
      expect(await watch.sent()).toEqual([])
    } finally {
      watch.stop()
    }
  })

  it('strips the spaces around a stored note when saved untouched (#9839)', async () => {
    const found = await getLocation(L.SHELF_A)
    server.use(http.get('*/api/v1/filament/locations/:id', () => HttpResponse.json({ ...found, note: ' x ', identifier: null })))
    const watch = patches()
    try {
      const { user, form } = await edit(L.SHELF_A)
      await user.click(within(form).getByRole('button', { name: 'Save details' }))
      await waitFor(() => expect(screen.queryByRole('form', { name: 'Place details' })).toBeNull())
      expect(await watch.sent()).toEqual([{ note: 'x' }])
    } finally {
      watch.stop()
    }
  })

  it('renames an AMS unit, and leaves a tray read only', async () => {
    const { form } = await edit(L.AMS_A)
    expect(within(form).getByLabelText('Name')).toHaveValue('H2C AMS-A')
    expect(within(form).queryByRole('combobox', { name: 'Inside' })).toBeNull()
    cleanup()
    open(L.AMS_A1)
    await screen.findByRole('heading', { level: 1 })
    expect(screen.queryByRole('button', { name: 'Edit details' })).toBeNull()
    expect(screen.getByText("A printer's tray: the printer names it, so it is not edited here.")).toBeInTheDocument()
  })

  describe('"Write tag" (#10365)', () => {
    it('writes the place tag from the page, as the Swap wizard does', async () => {
      const stub = installNdefStub()
      try {
        const { user } = open(L.AMS_A1)
        await user.click(await screen.findByRole('button', { name: 'Write tag for H2C AMS-A slot 1' }))
        expect(await screen.findByText(/A tap on the tag opens/)).toHaveTextContent(`/x/L-4`)
        expect(screen.queryByRole('button', { name: 'Write tag for H2C AMS-A slot 1' })).toBeNull()
      } finally {
        stub.restore()
      }
    })

    it('opens the write at once from the deep link a flow task gives', async () => {
      const stub = installNdefStub()
      try {
        renderPage(<LocationPage />, { route: `/filament/locations/${L.AMS_A1}?write=tag`, path: '/filament/locations/:id' })
        expect(await screen.findByText(/A tap on the tag opens/)).toHaveTextContent('H2C AMS-A slot 1')
      } finally {
        stub.restore()
      }
    })

    it('says where tags work when the browser has no NFC, offers no button, and closes the note', async () => {
      const { user } = renderPage(<LocationPage />, { route: `/filament/locations/${L.AMS_A1}?write=tag`, path: '/filament/locations/:id' })
      const note = 'Writing a tag needs NFC in the browser: open this page in Chrome on an Android phone.'
      expect(await screen.findByText(note)).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /^Write tag for/ })).toBeNull()
      await user.click(screen.getByRole('button', { name: 'Close' }))
      expect(screen.queryByText(note)).toBeNull()
    })

    it('says to open the page in its own tab when it is inside Bambuddy (#10686)', async () => {
      const top = window.top
      Object.defineProperty(window, 'top', { value: {}, configurable: true })
      try {
        renderPage(<LocationPage />, { route: `/filament/locations/${L.AMS_A1}?write=tag`, path: '/filament/locations/:id' })
        expect(
          await screen.findByText('Open this page in its own tab to write the tag: a page inside Bambuddy cannot use NFC.'),
        ).toBeInTheDocument()
        expect(screen.queryByText(/open this page in Chrome on an Android phone/)).toBeNull()
        expect(screen.queryByRole('button', { name: /^Write tag for/ })).toBeNull()
      } finally {
        Object.defineProperty(window, 'top', { value: top, configurable: true })
      }
    })
  })
})
