import { fireEvent, render as renderRoot, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { upsertLocation } from '../../api/filament'
import { MAX_LABELS } from '../../components/filament/labelSheet'
import { L, LK } from '../../mocks/features/filament/seed'
import { addToQueryBox } from '../../test/queryBox'
import { renderPage } from '../../test/utils'
import { LabelsPage } from './LabelsPage'
import { LocationsTab } from './LocationsTab'

// #9828: filter the Locations list, pick places and print their labels.

function Search() {
  return <output data-testid="search">{useLocation().search}</output>
}

function render(route = '/filament/locations') {
  return renderPage(
    <>
      <LocationsTab />
      <Search />
    </>,
    { route },
  )
}

/** The Locations tab and the labels page in one router, with the browser's Back as a button. */
function renderWithLabels(route = '/filament/locations') {
  const user = userEvent.setup()
  function BrowserBack() {
    const navigate = useNavigate()
    return (
      <button type="button" onClick={() => void navigate(-1)}>
        Browser back
      </button>
    )
  }
  renderRoot(
    <MemoryRouter initialEntries={[route]}>
      <Routes>
        <Route path="/filament/locations" element={<LocationsTab />} />
        <Route path="/filament/labels" element={<LabelsPage />} />
      </Routes>
      <BrowserBack />
      <Search />
    </MemoryRouter>,
  )
  return { user }
}

const KEPT = 'scadbuddy.locations.selected'
const kept = () => JSON.parse(sessionStorage.getItem(KEPT) ?? '[]') as string[]
const addBins = () =>
  Promise.all(Array.from({ length: MAX_LABELS }, (_, i) => upsertLocation({ name: `Bin ${String(i).padStart(3, '0')}`, kind_id: LK.SHELF, sort_order: 0 })))

const tree = () => screen.findByRole('list', { name: 'Locations' })
/** The places the filters show, in the order the list draws them (a parent kept only for its path is not one). */
const shown = async () =>
  within(await tree())
    .getAllByRole('listitem')
    .filter((item) => item.dataset.match === 'true')
    .map((item) => item.dataset.place)
const box = () => screen.getByRole('combobox', { name: 'Search places' })
const bar = () => screen.queryByRole('toolbar', { name: 'Selected places' })
const pick = async (name: string) => within(await tree()).getByRole('checkbox', { name: `Select ${name}` })
const printIds = () => {
  const href = within(bar()!).getByRole('link', { name: /Print/ }).getAttribute('href') ?? ''
  expect(href.startsWith('/filament/labels?locations=')).toBe(true)
  return new URLSearchParams(href.split('?')[1]).get('locations')!.split(',')
}

const EVERY = [L.WORKSHOP, L.SHELF_A, L.DRY_BOX, L.H2C, L.AMS_A, L.AMS_A1, L.AMS_A4]

describe('the Locations tab filters (#9828)', () => {
  it('shows every place with no filter', async () => {
    render()
    await waitFor(async () => expect(await shown()).toEqual(EVERY))
  })

  it('narrows the list by name, and keeps the parent greyed for its path', async () => {
    const { user } = render()
    await tree()
    await addToQueryBox(user, 'Search places', 'shelf')
    await waitFor(async () => expect(await shown()).toEqual([L.SHELF_A]))
    const workshop = within(await tree()).getAllByRole('listitem').find((item) => item.dataset.place === L.WORKSHOP)!
    expect(workshop.dataset.match).toBe('false')
    expect(within(await tree()).queryByRole('checkbox', { name: 'Select Workshop' })).toBeNull()
    expect(screen.getByTestId('search')).toHaveTextContent('q=shelf')
  })

  it('narrows the list by code', async () => {
    const { user } = render()
    await tree()
    await addToQueryBox(user, 'Search places', 'l-3')
    await waitFor(async () => expect(await shown()).toEqual([L.DRY_BOX]))
  })

  it('narrows the list by kind, kept in the URL by id', async () => {
    const { user } = render()
    await tree()
    await addToQueryBox(user, 'Search places', 'kind:Shelf')
    await waitFor(async () => expect(await shown()).toEqual([L.SHELF_A]))
    expect(screen.getByTestId('search')).toHaveTextContent(`kind=${LK.SHELF}`)
  })

  it('reads a kind from the URL into the box', async () => {
    render(`/filament/locations?kind=${LK.DRY_BOX}`)
    await waitFor(async () => expect(await shown()).toEqual([L.DRY_BOX]))
    expect(box()).toHaveValue('kind:"Dry box"')
  })

  it('narrows the list to the places inside another, at any depth', async () => {
    const { user } = render()
    await tree()
    await addToQueryBox(user, 'Search places', 'inside:3DP-31B-598')
    await waitFor(async () => expect(await shown()).toEqual([L.AMS_A, L.AMS_A1, L.AMS_A4]))
    expect(screen.getByTestId('search')).toHaveTextContent(`inside=${L.H2C}`)
  })

  it('hides the printer places, or shows only them', async () => {
    const { user } = render()
    await tree()
    await addToQueryBox(user, 'Search places', 'not:printer')
    await waitFor(async () => expect(await shown()).toEqual([L.WORKSHOP, L.SHELF_A, L.DRY_BOX]))
    await user.clear(box())
    await addToQueryBox(user, 'Search places', 'is:printer')
    await waitFor(async () => expect(await shown()).toEqual([L.H2C, L.AMS_A, L.AMS_A1, L.AMS_A4]))
  })

  it('shows the archived places, the active ones or both', async () => {
    await upsertLocation({ archived: true }, L.DRY_BOX)
    const { user } = render()
    await waitFor(async () => expect(await shown()).not.toContain(L.DRY_BOX))
    await user.click(screen.getByRole('button', { name: 'Archived' }))
    await waitFor(async () => expect(await shown()).toEqual([L.DRY_BOX]))
    expect(screen.getByTestId('search')).toHaveTextContent('status=archived')
    await user.click(screen.getByRole('button', { name: 'All' }))
    await waitFor(async () => expect(await shown()).toEqual(EVERY))
  })

  it('says when no place matches the filters', async () => {
    const { user } = render()
    await tree()
    await addToQueryBox(user, 'Search places', 'nothing-like-this')
    expect(await screen.findByText('No place matches these filters.')).toBeInTheDocument()
  })
})

describe('the Locations tab selection and labels (#9828)', () => {
  it('selects only the places shown', async () => {
    const { user } = render()
    await tree()
    await addToQueryBox(user, 'Search places', 'inside:Workshop')
    await waitFor(async () => expect(await shown()).toEqual([L.SHELF_A, L.DRY_BOX]))
    await user.click(screen.getByRole('checkbox', { name: 'Select all shown' }))
    expect(bar()).toHaveTextContent('2 places selected')
    expect(printIds()).toEqual([L.SHELF_A, L.DRY_BOX])
    await user.clear(box())
    await waitFor(async () => expect(await shown()).toEqual(EVERY))
    expect(await pick('Workshop')).not.toBeChecked()
    expect(await pick('Shelf A')).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Select all shown' })).toHaveAttribute('data-state', 'indeterminate')
  })

  it('keeps the selection while the filters change, and links the chosen places', async () => {
    const { user } = render()
    await user.click(await pick('Dry box 1'))
    expect(bar()).toHaveTextContent('1 place selected')
    await addToQueryBox(user, 'Search places', 'is:printer')
    await waitFor(async () => expect(await shown()).toEqual([L.H2C, L.AMS_A, L.AMS_A1, L.AMS_A4]))
    expect(bar()).toHaveTextContent('1 place selected')
    await user.click(await pick('H2C AMS-A slot 1'))
    expect(bar()).toHaveTextContent('2 places selected')
    expect(printIds()).toEqual([L.DRY_BOX, L.AMS_A1])
    await user.click(within(bar()!).getByRole('button', { name: 'Clear selection' }))
    expect(bar()).toBeNull()
  })

  it('keeps a place archived while Status is Active selected, and links it after the shown places (#9840)', async () => {
    const { user } = render()
    await user.click(await pick('Dry box 1'))
    await user.click(await pick('3DP-31B-598'))
    expect(printIds()).toEqual([L.DRY_BOX, L.H2C])
    await user.click(within(await tree()).getByRole('button', { name: 'Archive Dry box 1' }))
    await waitFor(async () => expect(await shown()).not.toContain(L.DRY_BOX))
    expect(screen.getByRole('button', { name: 'Active' })).toHaveAttribute('aria-pressed', 'true')
    expect(bar()).toHaveTextContent('2 places selected')
    expect(printIds()).toEqual([L.H2C, L.DRY_BOX])
  })

  it(`links the first ${MAX_LABELS} places past the label limit, and says how many fit`, async () => {
    await addBins()
    const { user } = render()
    await waitFor(async () => expect(await shown()).toHaveLength(MAX_LABELS + EVERY.length))
    await user.click(screen.getByRole('checkbox', { name: 'Select all shown' }))
    expect(bar()).toHaveTextContent(`${MAX_LABELS + EVERY.length} places selected`)
    expect(bar()).toHaveTextContent(`At most ${MAX_LABELS} labels print at a time`)
    expect(printIds()).toEqual((await shown()).slice(0, MAX_LABELS))
    expect(bar()).toHaveTextContent(`The link takes these ${MAX_LABELS} out of the selection; the other ${EVERY.length} places stay selected.`)
  })

  it('keeps the places not printed selected after the labels page and Back', async () => {
    await addBins()
    const { user } = renderWithLabels()
    await waitFor(async () => expect(await shown()).toHaveLength(MAX_LABELS + EVERY.length))
    const order = await shown()
    await user.click(screen.getByRole('checkbox', { name: 'Select all shown' }))
    await user.click(within(bar()!).getByRole('link', { name: `Print the first ${MAX_LABELS} labels` }))
    expect(await screen.findByRole('heading', { name: 'Printer labels' })).toBeInTheDocument()
    expect(kept().sort()).toEqual(order.slice(MAX_LABELS).sort())

    // The labels page's Back.
    await user.click(screen.getByRole('link', { name: 'Locations' }))
    await waitFor(async () => expect(await shown()).toHaveLength(MAX_LABELS + EVERY.length))
    expect(bar()).toHaveTextContent(`${EVERY.length} places selected`)
    expect(within(bar()!).getByRole('link', { name: 'Print labels' })).toBeInTheDocument()
    const boxes = within(await tree()).getAllByRole('checkbox', { name: /^Select (?!all)/ })
    expect(boxes.filter((one) => one.getAttribute('data-state') === 'checked')).toHaveLength(EVERY.length)
    expect(printIds()).toEqual(order.slice(MAX_LABELS))

    // Print the rest, then the browser's Back: nothing is left selected.
    await user.click(within(bar()!).getByRole('link', { name: 'Print labels' }))
    expect(await screen.findByRole('heading', { name: 'Printer labels' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Browser back' }))
    await waitFor(async () => expect(await shown()).toHaveLength(MAX_LABELS + EVERY.length))
    expect(bar()).toBeNull()
    expect(sessionStorage.getItem(KEPT)).toBeNull()
  })

  it('shows the selection kept after the browser\'s Back from the labels page', async () => {
    const { user } = renderWithLabels()
    await user.click(await pick('Shelf A'))
    await user.click(await pick('Dry box 1'))
    await user.click(within(bar()!).getByRole('link', { name: 'Print labels' }))
    expect(await screen.findByRole('heading', { name: 'Printer labels' })).toBeInTheDocument()
    expect(sessionStorage.getItem(KEPT)).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Browser back' }))
    expect(await pick('Shelf A')).not.toBeChecked()
    expect(bar()).toBeNull()
  })

  it('empties the kept selection on "Clear selection"', async () => {
    const { user } = render()
    await user.click(await pick('Shelf A'))
    expect(kept()).toEqual([L.SHELF_A])
    await user.click(within(bar()!).getByRole('button', { name: 'Clear selection' }))
    expect(bar()).toBeNull()
    expect(sessionStorage.getItem(KEPT)).toBeNull()
  })

  it('still selects when the browser blocks storage', async () => {
    const blocked = () => {
      throw new DOMException('blocked', 'SecurityError')
    }
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(blocked)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked)
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(blocked)
    try {
      const { user } = render()
      await user.click(await pick('Shelf A'))
      expect(bar()).toHaveTextContent('1 place selected')
      expect(printIds()).toEqual([L.SHELF_A])
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('returns to the filtered list from the labels page\'s Back', async () => {
    const { user } = renderWithLabels('/filament/locations?q=shelf')
    await waitFor(async () => expect(await shown()).toEqual([L.SHELF_A]))
    await user.click(await pick('Shelf A'))
    await user.click(within(bar()!).getByRole('link', { name: 'Print labels' }))
    expect(await screen.findByRole('heading', { name: 'Printer labels' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Locations' })).toHaveAttribute('href', '/filament/locations?q=shelf')
    await user.click(screen.getByRole('link', { name: 'Locations' }))
    await waitFor(async () => expect(await shown()).toEqual([L.SHELF_A]))
    expect(screen.getByTestId('search')).toHaveTextContent('q=shelf')
  })

  it('returns to the filtered list from the labels page\'s Back after a row\'s "Print label"', async () => {
    const { user } = renderWithLabels('/filament/locations?q=shelf')
    await waitFor(async () => expect(await shown()).toEqual([L.SHELF_A]))
    await user.click(await screen.findByRole('link', { name: 'Print label for Shelf A' }))
    expect(await screen.findByRole('heading', { name: 'Printer labels' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Locations' })).toHaveAttribute('href', '/filament/locations?q=shelf')
  })

  it('keeps the selection on a Ctrl-click, Shift-click or middle click of "Print labels"', async () => {
    const { user } = renderWithLabels()
    await user.click(await pick('Shelf A'))
    const link = within(bar()!).getByRole('link', { name: 'Print labels' })
    await user.keyboard('{Control>}')
    await user.click(link)
    await user.keyboard('{/Control}{Shift>}')
    await user.click(link)
    await user.keyboard('{/Shift}')
    fireEvent(link, new MouseEvent('click', { bubbles: true, cancelable: true, button: 1 }))
    expect(kept()).toEqual([L.SHELF_A])
    expect(bar()).toHaveTextContent('1 place selected')
  })

  it('drops a kept place that no longer exists once every place has loaded', async () => {
    sessionStorage.setItem(KEPT, JSON.stringify([L.SHELF_A, 'deleted-place']))
    render('/filament/locations?status=all')
    await waitFor(() => expect(bar()).toHaveTextContent('1 place selected'))
    await waitFor(() => expect(kept()).toEqual([L.SHELF_A]))
    expect(printIds()).toEqual([L.SHELF_A])
  })

  it('links the labels page\'s Back to the whole list on a direct visit', async () => {
    renderPage(<LabelsPage />, { route: `/filament/labels?locations=${L.SHELF_A}` })
    expect(await screen.findByRole('link', { name: 'Locations' })).toHaveAttribute('href', '/filament/locations')
  })
})

describe('the old archived link (#9828)', () => {
  it('reads ?archived=true as status=all', async () => {
    await upsertLocation({ archived: true }, L.DRY_BOX)
    render('/filament/locations?archived=true')
    await waitFor(async () => expect(await shown()).toEqual(EVERY))
    expect(screen.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true')
  })
})
