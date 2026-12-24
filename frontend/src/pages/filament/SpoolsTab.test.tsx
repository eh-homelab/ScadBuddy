import { screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { L, spoolId } from '../../mocks/features/filament/seed'
import { server } from '../../mocks/server'
import { entityMock, seedEntityProperties } from '../../mocks/features/entities'
import { useLocation } from 'react-router'
import { addToQueryBox } from '../../test/queryBox'
import { renderPage } from '../../test/utils'
import { SpoolsTab } from './SpoolsTab'

function Where() {
  return <output data-testid="where">{useLocation().search}</output>
}

function render(route = '/filament/spools') {
  return renderPage(<SpoolsTab />, { route })
}

const table = () => screen.findByRole('table', { name: 'Spools' })
const spoolRows = (body: HTMLElement) => within(body).getAllByRole('row').filter((row) => row.dataset.spool)
const searchBox = () => screen.getByRole('combobox', { name: 'Search spools' })

describe('the Spools tab', () => {
  it('lists the spools in one place by its id, and names the place by its path in the box (#6869)', async () => {
    const { user } = render(`/filament/spools?place=${L.SHELF_A}`)
    await waitFor(async () => expect(spoolRows(await table()).map((row) => row.dataset.spool)).toEqual(['1', '3']))
    const box = searchBox()
    await waitFor(() => expect(box).toHaveValue('place:"Workshop / Shelf A"'))
    await user.clear(box)
    await waitFor(async () => expect(spoolRows(await table()).length).toBe(11))
  })

  it('shows the 11 active seed spools, the translucent one over a checker as #…80', async () => {
    render()
    const rows = spoolRows(await table())
    expect(rows.map((row) => row.dataset.spool)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11'])
    const translucent = rows[1]!.querySelector('[data-colour]')
    expect(translucent).toHaveAttribute('data-colour', '#FF6A1380')
    expect(within(rows[0]!).getByRole('link', { name: '#1' })).toHaveAttribute('href', '/filament/spools/62620000-0000-4000-8000-000000000001')
  })

  it('marks the spools that need a type, #6 and #7 (whose material is Unknown), with Set type', async () => {
    render()
    const rows = spoolRows(await table())
    const badge = (number: string) => rows.find((one) => one.dataset.spool === number)!
    for (const number of ['6', '7']) {
      expect(within(badge(number)).getByRole('link', { name: `Set type for spool #${number}` })).toBeInTheDocument()
      expect(within(badge(number)).getByText('Needs type')).toBeInTheDocument()
    }
    expect(within(rows[0]!).queryByRole('link', { name: /Set type/ })).toBeNull()
  })

  it('marks a spool whose newest weighing drifted past the notice setting, #1 (#7682)', async () => {
    render()
    const rows = spoolRows(await table())
    expect(within(rows[0]!).getByText('Drift')).toBeInTheDocument()
    expect(within(rows[1]!).queryByText('Drift')).toBeNull()
  })

  it('flags a spool whose tray reports something else, naming what it reports (#6713)', async () => {
    render()
    const rows = spoolRows(await table())
    const row = (number: string) => rows.find((one) => one.dataset.spool === number)!
    expect(await within(row('8')).findByText('Check this tray')).toBeInTheDocument()
    expect(within(row('8')).getByRole('link', { name: '3DP-31B-598 AMS-A slot 4' }).parentElement).toHaveTextContent('3DP-31B-598 AMS-A slot 4 reports PETG #A7AEB2')
    expect(within(row('4')).queryByText('Check this tray')).toBeNull()
  })

  it('shows the spools when the trays cannot be read', async () => {
    server.use(http.get('/api/v1/filament/inventory', () => HttpResponse.json({ detail: 'down' }, { status: 503 })))
    render()
    expect(spoolRows(await table())).toHaveLength(11)
    expect(screen.queryByText('Check this tray')).toBeNull()
  })

  it('offers no printer tray in Move to', async () => {
    const { user } = render()
    const rows = spoolRows(await table())
    await user.click(within(rows[0]!).getByRole('checkbox'))
    await user.click(await screen.findByRole('button', { name: /Move to/ }))
    expect(await screen.findByRole('menuitem', { name: /Dry box 1/ })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: /AMS/ })).toBeNull()
  })

  it('names only actions the tab has when there are no spools', async () => {
    server.use(http.get('/api/v1/filament/spools', () => HttpResponse.json([])))
    render()
    expect(await screen.findByText('No spools yet. Add a spool, or import a CSV.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /New spool/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Import CSV/ })).toBeInTheDocument()
  })

  it('filters to low stock from its tile', async () => {
    const { user } = render()
    await table()
    await user.click(await screen.findByRole('button', { name: /Low stock/ }))
    await waitFor(async () => expect(spoolRows(await table()).map((row) => row.dataset.spool)).toEqual(['4']))
  })

  it('bulk Delete skips an in-use spool and names it', async () => {
    const { user } = render()
    const rows = spoolRows(await table())
    await user.click(within(rows[3]!).getByRole('checkbox', { name: 'Select spool #4' }))
    await user.click(within(rows[8]!).getByRole('checkbox', { name: 'Select spool #9' }))
    const bar = screen.getByRole('toolbar', { name: 'Selected spools' })
    await user.click(within(bar).getByRole('button', { name: 'Delete' }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText(/Skipped #4: it has printed; archive it instead\./)).toBeInTheDocument()
    await waitFor(async () => expect(spoolRows(await table()).map((row) => row.dataset.spool)).not.toContain('9'))
    expect(spoolRows(await table()).map((row) => row.dataset.spool)).toContain('4')
  })

  it('keeps Needs type to spools with no type: the two seed spools, 6 and 7', async () => {
    render('/filament/spools?needs_type=true')
    await waitFor(async () => expect(spoolRows(await table()).map((row) => row.dataset.spool)).toEqual(['6', '7']))
  })

  it('filters by insert type with the insert key', async () => {
    const { user } = render()
    await table()
    await addToQueryBox(user, 'Search spools', 'insert:')
    await user.click(await screen.findByRole('option', { name: 'Cardboard spool' }))
    expect(searchBox()).toHaveValue('insert:"Cardboard spool" ')
    await waitFor(async () => expect(spoolRows(await table()).length).toBeLessThan(11))
    const rows = spoolRows(await table())
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.length).toBeLessThan(11)
  })

  it('keeps a URL filter that differs in case from the list name, and matches in any case', async () => {
    render('/filament/spools?material=petg')
    expect(searchBox()).toHaveValue('material:petg')
    await waitFor(async () => expect(spoolRows(await table()).length).toBeLessThan(11))
    expect(spoolRows(await table()).length).toBeGreaterThan(0)
  })

  it('filters by material, and by use with is: and not:; the URL keeps the state', async () => {
    const { user } = renderPage(
      <>
        <SpoolsTab />
        <Where />
      </>,
      { route: '/filament/spools' },
    )
    await table()
    await addToQueryBox(user, 'Search spools', 'material:')
    await user.click(await screen.findByRole('option', { name: 'PETG' }))
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('?material=PETG'))
    const rows = spoolRows(await table())
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.length).toBeLessThan(11)
    await user.clear(searchBox())
    await addToQueryBox(user, 'Search spools', 'is:')
    await user.click(await screen.findByRole('option', { name: /^Used/ }))
    expect(screen.getByTestId('where')).toHaveTextContent('?used=true')
    await addToQueryBox(user, 'Search spools', 'not:loaded')
    expect(screen.getByTestId('where')).toHaveTextContent('?used=true&loaded=false')
  })

  it('shows the grams every plate used in the Consumed tile (#6269): 140 g by the one plate rule', async () => {
    render()
    const tiles = await screen.findByRole('group', { name: 'Inventory' })
    await waitFor(() => expect(within(tiles).getByText('Consumed').parentElement).toHaveTextContent('Consumed140g'))
  })

  it('shows the forecast view from its button, with the types to reorder', async () => {
    const { user } = render()
    await table()
    await user.click(screen.getByRole('button', { name: 'Forecast' }))
    expect(screen.getByRole('button', { name: 'Forecast' })).toHaveAttribute('aria-pressed', 'true')
    expect(await screen.findByRole('table', { name: 'Spool forecast' })).toBeInTheDocument()
    expect(await screen.findByRole('table', { name: 'Days of stock by type' })).toBeInTheDocument()
    expect(screen.queryByRole('table', { name: 'Spools' })).toBeNull()
  })

  it('shows the types to reorder in the forecast view when no spool matches the filters (R-T8-8)', async () => {
    render('/filament/spools?view=forecast&material=Nylon')
    expect(await screen.findByText('No spool matches these filters.')).toBeInTheDocument()
    expect(await screen.findByRole('table', { name: 'Days of stock by type' })).toBeInTheDocument()
    expect(screen.queryByRole('table', { name: 'Spool forecast' })).toBeNull()
  })

  describe('"Remember my view" (R-T8-10)', () => {
    beforeEach(() => window.localStorage.clear())
    afterEach(() => window.localStorage.clear())

    it('opens the remembered view on a visit with no query while it is on', async () => {
      const { user, unmount } = render()
      await table()
      await user.click(screen.getByRole('switch', { name: 'Remember my view' }))
      await user.click(screen.getByRole('button', { name: 'Forecast' }))
      unmount()
      render()
      expect(await screen.findByRole('table', { name: 'Days of stock by type' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Forecast' })).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByRole('switch', { name: 'Remember my view' })).toBeChecked()
    })

    it('opens the table on a visit with no query while it is off', async () => {
      const { user, unmount } = render()
      await table()
      await user.click(screen.getByRole('button', { name: 'Cards' }))
      unmount()
      render()
      await table()
      expect(screen.getByRole('button', { name: 'Table' })).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByRole('switch', { name: 'Remember my view' })).not.toBeChecked()
    })
  })

  it('marks a spool its required keys leave incomplete, and filters to those (#7703)', async () => {
    entityMock.schemas.spool = { ...entityMock.schemas.spool!, required: ['lot_number'] }
    seedEntityProperties(`spool:${spoolId(1)}`, { lot_number: 'L-1' })
    const { user } = render()
    const rows = spoolRows(await table())
    const one = rows.find((row) => row.dataset.spool === '1')!
    const two = rows.find((row) => row.dataset.spool === '2')!
    expect(within(two).getByText('Missing required: lot_number')).toBeVisible()
    expect(within(one).queryByText(/Missing required/)).toBeNull()
    await addToQueryBox(user, 'Search spools', 'is:incomplete')
    await waitFor(async () => expect(spoolRows(await table()).map((row) => row.dataset.spool)).not.toContain('1'))
    expect(spoolRows(await table()).length).toBe(rows.length - 1)
  })
})

describe('colours on the Spools tab (#11628)', () => {
  const colourOf = (row: HTMLElement) => row.querySelector('[data-colour]')!.getAttribute('data-colour')

  it('sorts the table by the colour itself, and reverses it', async () => {
    const { user } = render()
    await user.click(within(await table()).getByRole('button', { name: 'Colour' }))
    // Red, orange, yellow, green, blue, pink, white, grey, black, then the clear ones.
    const inOrder = ['10', '2', '9', '11', '6', '3', '1', '7', '4', '5', '8']
    expect(spoolRows(await table()).map((row) => row.dataset.spool)).toEqual(inOrder)
    await user.click(within(await table()).getByRole('button', { name: 'Colour' }))
    expect(spoolRows(await table()).map((row) => row.dataset.spool)).toEqual([...inOrder].reverse())
  })

  it('groups by colour family from the Group menu, and keeps it in the address', async () => {
    const { user } = renderPage(<><SpoolsTab /><Where /></>, { route: '/filament/spools' })
    await table()
    await user.click(screen.getByRole('button', { name: 'Group: No grouping' }))
    await user.click(await screen.findByRole('menuitemradio', { name: 'Colour family' }))
    const heads = within(await table()).getAllByRole('rowheader').map((head) => head.textContent)
    expect(heads.slice(0, 3)).toEqual(['Red 1', 'Orange 1', 'Yellow 1'])
    expect(heads.at(-1)).toBe('Clear 2')
    expect(screen.getByTestId('where')).toHaveTextContent('?group=family')
  })

  it('groups the cards by hex, each group with its swatch, and sorts the cards from the Sort menu', async () => {
    const { user } = render('/filament/spools?view=cards&group=colour')
    const red = await screen.findByRole('region', { name: '#C0392B, Red' })
    expect(colourOf(within(red).getByRole('heading'))).toBe('#C0392BFF')
    await user.click(screen.getByRole('button', { name: 'Group: Colour' }))
    await user.click(await screen.findByRole('menuitemradio', { name: 'No grouping' }))
    await user.click(screen.getByRole('button', { name: 'Sort: Spool number' }))
    await user.click(await screen.findByRole('menuitemradio', { name: 'Colour' }))
    const cards = () => within(screen.getByRole('region', { name: 'Spools' })).getAllByRole('listitem').map((card) => card.dataset.spool)
    await waitFor(() => expect(cards()[0]).toBe('10'))
    await user.click(screen.getByRole('button', { name: 'Reverse the order' }))
    await waitFor(() => expect(cards().at(-1)).toBe('10'))
  })
})
