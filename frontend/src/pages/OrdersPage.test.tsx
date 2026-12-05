import { screen, waitFor, within } from '@testing-library/react'
import { useLocation, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client'
import { resetMockState } from '../mocks/handlers'
import { ORDER_ACCEPTED, ORDER_CLOSED, ORDER_DRAFT, ORDER_MODELS, seedCart } from '../mocks/features/orders/state'
import { seedItem, seedLot } from '../mocks/features/inventory'
import type { UserEvent } from '@testing-library/user-event'
import { choose } from '../test/select'
import { addToQueryBox } from '../test/queryBox'
import { renderPage } from '../test/utils'
import type { OrderRow } from '../api/types'
import { sortByMargin } from '../components/orders/marginSort'
import { DEFAULT_ORDERS_QUERY } from '../lib/ordersQuery'
import { ORDERS_MEMORY_KEY, resetOrdersMemory } from '../lib/orderViews'
import { OrdersPage } from './OrdersPage'

/** #6334: the list hides orders closed long ago, so the page's day is pinned: ORDER_CLOSED
 * closed on 2026-10-18, a week before. Only `Date` is faked; the timers run. Each test
 * starts with nothing remembered. */
function pinToday() {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-25T12:00:00Z') })
  window.localStorage.clear()
  resetOrdersMemory()
}

/** Adds `text` at the end of the query box (#9487). */
const search = (user: UserEvent, text: string) => addToQueryBox(user, 'Search orders', text)

function Location() {
  const location = useLocation()
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>
}

function Back() {
  const navigate = useNavigate()
  return (
    <button type="button" onClick={() => navigate(-1)}>
      Go back
    </button>
  )
}

describe('OrdersPage (#4249)', () => {
  beforeEach(() => {
    resetMockState()
    pinToday()
  })
  afterEach(() => vi.useRealTimers())

  it('lists orders newest first with their customer and status', async () => {
    renderPage(
      <>
        <OrdersPage />
        <Location />
      </>,
      { route: '/orders' },
    )
    const table = await screen.findByRole('table', { name: 'Orders' })
    const rows = within(table).getAllByRole('row').slice(1)
    expect(rows.map((r) => within(r).getByRole('link').textContent)).toEqual(['ORD-2026-3', 'ORD-2026-2', 'ORD-2026-1', 'ORD-2026-4'])
    expect(within(screen.getByTestId(`order-row-${ORDER_ACCEPTED}`)).getByText('Ada Lovelace')).toBeInTheDocument()
    expect(within(screen.getByTestId(`order-row-${ORDER_ACCEPTED}`)).getByText('Accepted')).toBeInTheDocument()
  })

  it('says which items are low and links to them in Inventory (#5543, #7067)', async () => {
    const hook = seedItem({ kind_id: 'hardware', name: 'Silver hook', low_stock: '5' })
    seedLot(hook.id, 2, 5.99)
    const ring = seedItem({ kind_id: 'hardware', name: 'Ring', low_stock: '5' })
    seedLot(ring.id, 50, 10)
    // Inventory K1: the parts are the items under `hardware` and `ams_part`.
    const tube = seedItem({ kind_id: 'ams_part', name: 'PTFE tube', low_stock: '5' })
    seedLot(tube.id, 1, 3)
    // R-P2-39: a low item outside those kinds is not an order's part.
    const box = seedItem({ kind_id: 'packaging', name: 'Mailer box', low_stock: '5' })
    seedLot(box.id, 1, 30)
    renderPage(<OrdersPage />, { route: '/orders' })

    const banner = await screen.findByTestId('low-stock')
    expect(banner).toHaveTextContent('Low stock: PTFE tube (1 each), Silver hook (2 each).')
    expect(within(banner).getByRole('link', { name: 'Silver hook' })).toHaveAttribute('href', `/inventory/items/${hook.id}`)
    expect(within(banner).getByRole('link', { name: 'Inventory' })).toHaveAttribute('href', '/inventory?kind=hardware&low=true')
  })

  it('shows no low-stock line while no item is low (#5543)', async () => {
    renderPage(<OrdersPage />, { route: '/orders' })
    await screen.findByRole('table', { name: 'Orders' })
    expect(screen.queryByTestId('low-stock')).not.toBeInTheDocument()
  })

  it('keeps the status and the customer keys in the URL', async () => {
    const { user } = renderPage(
      <>
        <OrdersPage />
        <Location />
      </>,
      { route: '/orders' },
    )
    await screen.findByRole('table', { name: 'Orders' })
    await search(user, 'status:draft ')
    expect(screen.getByTestId('location')).toHaveTextContent('/orders?status=draft')
    await waitFor(() => expect(screen.getByTestId(`order-row-${ORDER_DRAFT}`)).toBeInTheDocument())
    expect(screen.queryByTestId(`order-row-${ORDER_ACCEPTED}`)).toBeNull()
    // The customer's values are the customers, by name.
    await search(user, 'customer:')
    await user.click(await screen.findByRole('option', { name: /Bob Builder/ }))
    expect(screen.getByTestId('location')).toHaveTextContent('status=draft&customer=c1a00000-0000-4000-8000-000000000002')
    // Bob's one draft is the storefront request with his own models (#6133).
    await waitFor(() => expect(screen.queryByTestId(`order-row-${ORDER_DRAFT}`)).toBeNull())
    expect(screen.getByTestId(`order-row-${ORDER_MODELS}`)).toBeInTheDocument()
    // #6334: statuses are several at once, in the list's order.
    await search(user, 'status:accepted ')
    expect(screen.getByTestId('location')).toHaveTextContent('status=draft%2Caccepted&customer=')
    await user.click(screen.getByRole('button', { name: 'Show all' }))
    expect(screen.getByTestId('location')).toHaveTextContent(/\/orders$/)
    expect(screen.getByRole('combobox', { name: 'Search orders' })).toHaveValue('')
  })

  it('clears the search, the range and is: keys with Clear filters (#9670)', async () => {
    const { user } = renderPage(
      <>
        <OrdersPage />
        <Location />
      </>,
      { route: '/orders?q=ada&old=1' },
    )
    await screen.findByRole('table', { name: 'Orders' })
    // The All view: the search and `old` go with every view, so Show all is not offered.
    expect(screen.queryByRole('button', { name: 'Show all' })).toBeNull()
    await search(user, ' is:owing')
    await user.click(screen.getByRole('button', { name: 'Any time' }))
    await user.click(screen.getByRole('button', { name: 'Last 7 days' }))
    expect(screen.getByTestId('location')).toHaveTextContent('/orders?q=ada&from=now-7d&to=now&owing=1&old=1')
    await user.click(screen.getByRole('button', { name: 'Clear filters' }))
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/\/orders$/))
    expect(screen.getByRole('combobox', { name: 'Search orders' })).toHaveValue('')
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull()
    expect(await screen.findByTestId(`order-row-${ORDER_ACCEPTED}`)).toBeInTheDocument()
  })

  it('keeps old=1 with Show all and drops it with Clear filters (#9779)', async () => {
    const { user, unmount } = renderPage(
      <>
        <OrdersPage />
        <Location />
      </>,
      { route: '/orders?status=draft&old=1' },
    )
    await screen.findByRole('table', { name: 'Orders' })
    await user.click(screen.getByRole('button', { name: 'Show all' }))
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/orders\?old=1$/))
    unmount()

    const again = renderPage(
      <>
        <OrdersPage />
        <Location />
      </>,
      { route: '/orders?status=draft&old=1' },
    )
    await screen.findByRole('table', { name: 'Orders' })
    await again.user.click(screen.getByRole('button', { name: 'Clear filters' }))
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/orders$/))
  })

  it('shows the earlier query in the box after Back from a picked value (#9487)', async () => {
    const { user } = renderPage(
      <>
        <OrdersPage />
        <Location />
        <Back />
      </>,
      { route: '/orders' },
    )
    await screen.findByTestId(`order-row-${ORDER_ACCEPTED}`)
    await search(user, 'status:')
    await user.click(await screen.findByRole('option', { name: /^Draft/ }))
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/orders?status=draft'))
    await waitFor(() => expect(screen.queryByTestId(`order-row-${ORDER_ACCEPTED}`)).toBeNull())
    await user.click(screen.getByRole('button', { name: 'Go back' }))
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/\/orders$/))
    expect(screen.getByRole('combobox', { name: 'Search orders' })).toHaveValue('')
    expect(await screen.findByTestId(`order-row-${ORDER_ACCEPTED}`)).toBeInTheDocument()
  })

  it('filters nothing on a customer value that is still being typed (#9487)', async () => {
    const { user } = renderPage(
      <>
        <OrdersPage />
        <Location />
      </>,
      { route: '/orders' },
    )
    await screen.findByTestId(`order-row-${ORDER_DRAFT}`)
    await search(user, 'customer:Ad')
    expect(screen.getByTestId('location')).toHaveTextContent(/\/orders$/)
    expect(screen.getByTestId(`order-row-${ORDER_ACCEPTED}`)).toBeInTheDocument()
  })

  it('reads an old link into the box, and its made-from date into the time range (#9487)', async () => {
    renderPage(<OrdersPage />, { route: '/orders?status=draft,ready&margin=loss_thin&q=ada&from=2026-10-01T00:00:00Z' })
    const box = await screen.findByRole('combobox', { name: 'Search orders' })
    expect(box).toHaveValue('status:draft status:ready margin:loss_thin ada')
    expect(screen.getByRole('button', { name: /^Since / })).toBeInTheDocument()
  })

  it('narrows to the orders made in a time range', async () => {
    const { user } = renderPage(
      <>
        <OrdersPage />
        <Location />
      </>,
      { route: '/orders' },
    )
    await screen.findByTestId(`order-row-${ORDER_DRAFT}`)
    await user.click(screen.getByRole('button', { name: 'Any time' }))
    await user.click(screen.getByRole('button', { name: 'Last 5 minutes' }))
    expect(screen.getByTestId('location')).toHaveTextContent('/orders?from=now-5m&to=now')
    await waitFor(() => expect(screen.getByText('No orders match.')).toBeInTheDocument())
  })

  it('shows a draft as a cart with no customer (#5282)', async () => {
    const cart = seedCart()
    const { user } = renderPage(
      <>
        <OrdersPage />
        <Location />
      </>,
      { route: '/orders' },
    )
    await screen.findByRole('table', { name: 'Orders' })
    // The list leaves the storefront's unsubmitted carts out until they are asked for.
    expect(screen.queryByTestId(`order-row-${cart.id}`)).toBeNull()
    await search(user, 'is:unsubmitted ')
    expect(screen.getByTestId('location')).toHaveTextContent('/orders?unsubmitted=1')
    const row = await screen.findByTestId(`order-row-${cart.id}`)
    expect(within(row).getByRole('link', { name: 'Cart' })).toHaveAttribute('href', `/orders/${cart.id}`)
    expect(within(row).getByText('Visitor')).toBeInTheDocument()
    expect(screen.queryByTestId(`order-row-${ORDER_DRAFT}`)).toBeNull()
    await search(user, 'source:storefront ')
    expect(screen.getByTestId('location')).toHaveTextContent('/orders?source=storefront&unsubmitted=1')
    expect(await screen.findByText('Cart')).toBeInTheDocument()
  })

  it("filters the orders with a customer's own model, a purchase pending or a stuck import (#6133)", async () => {
    const { user } = renderPage(
      <>
        <OrdersPage />
        <Location />
      </>,
      { route: '/orders' },
    )
    await screen.findByTestId(`order-row-${ORDER_MODELS}`)
    expect(screen.getByTestId(`order-row-${ORDER_DRAFT}`)).toBeInTheDocument()
    await search(user, 'is:purchase_pending ')
    expect(screen.getByTestId('location')).toHaveTextContent('/orders?purchase_pending=1')
    await waitFor(() => expect(screen.queryByTestId(`order-row-${ORDER_DRAFT}`)).toBeNull())
    expect(screen.getByTestId(`order-row-${ORDER_MODELS}`)).toBeInTheDocument()
    await search(user, 'is:own_model is:import_stuck ')
    expect(screen.getByTestId('location')).toHaveTextContent('/orders?own_model=1&purchase_pending=1&import_stuck=1')
    expect(await screen.findByTestId(`order-row-${ORDER_MODELS}`)).toBeInTheDocument()
  })

  it('makes a new order for a customer and moves to it', async () => {
    const { user } = renderPage(
      <>
        <OrdersPage />
        <Location />
      </>,
      { route: '/orders' },
    )
    await screen.findByRole('table', { name: 'Orders' })
    await user.click(screen.getByRole('button', { name: 'New order' }))
    await choose(user, screen.getByRole('combobox', { name: 'Customer for the new order' }), 'Bob Builder')
    await user.click(screen.getByRole('button', { name: 'Create order' }))
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/orders\/o-/))
  })

  // #4251: the customer made inside the dialog, with the order's notes and due date.
  it('makes a new customer inline, then the order for them', async () => {
    const createOrder = vi.spyOn(api, 'createOrder')
    const { user } = renderPage(
      <>
        <OrdersPage />
        <Location />
      </>,
      { route: '/orders' },
    )
    await screen.findByRole('table', { name: 'Orders' })
    await user.click(screen.getByRole('button', { name: 'New order' }))
    const dialog = screen.getByRole('dialog', { name: 'New order' })
    await choose(user, within(dialog).getByRole('combobox', { name: 'Customer for the new order' }), 'New customer…')
    await user.type(within(dialog).getByLabelText('Customer name'), 'Grace Hopper')
    await user.type(within(dialog).getByLabelText('Email'), 'grace@example.com')
    await user.type(within(dialog).getByLabelText('Due'), '2026-12-01')
    await user.type(within(dialog).getByLabelText('Notes'), 'Gift wrap')
    await user.click(within(dialog).getByRole('button', { name: 'Create order' }))
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/orders\/o-/))
    const [grace, ...others] = await api.customers({ q: 'grace' })
    expect(others).toHaveLength(0)
    expect(grace?.contacts).toEqual([expect.objectContaining({ kind: 'email', value: 'grace@example.com', primary: true })])
    expect(createOrder).toHaveBeenCalledWith({ customer_id: grace?.id, notes: 'Gift wrap', due_at: '2026-12-01T00:00:00Z' })
    createOrder.mockRestore()
  })

  it('opens New order empty after a cancelled attempt', async () => {
    const { user } = renderPage(<OrdersPage />, { route: '/orders' })
    await screen.findByRole('table', { name: 'Orders' })
    await user.click(screen.getByRole('button', { name: 'New order' }))
    let dialog = screen.getByRole('dialog', { name: 'New order' })
    await choose(user, within(dialog).getByRole('combobox', { name: 'Customer for the new order' }), 'New customer…')
    await user.type(within(dialog).getByLabelText('Customer name'), 'Grace Hopper')
    await user.type(within(dialog).getByLabelText('Due'), '2026-12-01')
    await user.type(within(dialog).getByLabelText('Notes'), 'Gift wrap')
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New order' })).not.toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'New order' }))
    dialog = screen.getByRole('dialog', { name: 'New order' })
    expect(within(dialog).queryByLabelText('Customer name')).toBeNull()
    expect(within(dialog).getByLabelText('Due')).toHaveValue('')
    expect(within(dialog).getByLabelText('Notes')).toHaveValue('')
  })

  it('refuses a new customer with no name, and makes nothing', async () => {
    const createCustomer = vi.spyOn(api, 'createCustomer')
    const { user } = renderPage(<OrdersPage />, { route: '/orders' })
    await screen.findByRole('table', { name: 'Orders' })
    await user.click(screen.getByRole('button', { name: 'New order' }))
    const dialog = screen.getByRole('dialog', { name: 'New order' })
    await user.click(within(dialog).getByRole('button', { name: 'Create order' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Pick a customer, or make a new one.')
    await choose(user, within(dialog).getByRole('combobox', { name: 'Customer for the new order' }), 'New customer…')
    await user.type(within(dialog).getByLabelText('Customer name'), '   ')
    await user.click(within(dialog).getByRole('button', { name: 'Create order' }))
    await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent('Name the new customer.'))
    expect(createCustomer).not.toHaveBeenCalled()
    createCustomer.mockRestore()
  })

  it('refuses a new customer whose email is not an address, and makes nothing (#4691)', async () => {
    const createCustomer = vi.spyOn(api, 'createCustomer')
    const { user } = renderPage(<OrdersPage />, { route: '/orders' })
    await screen.findByRole('table', { name: 'Orders' })
    await user.click(screen.getByRole('button', { name: 'New order' }))
    const dialog = screen.getByRole('dialog', { name: 'New order' })
    await choose(user, within(dialog).getByRole('combobox', { name: 'Customer for the new order' }), 'New customer…')
    await user.type(within(dialog).getByLabelText('Customer name'), 'Grace Hopper')
    await user.type(within(dialog).getByLabelText('Email'), 'grace at example')
    await user.click(within(dialog).getByRole('button', { name: 'Create order' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Enter the email as name@example.com, or leave it empty.')
    expect(createCustomer).not.toHaveBeenCalled()
    await user.clear(within(dialog).getByLabelText('Email'))
    await user.type(within(dialog).getByLabelText('Email'), 'grace@example.com')
    await user.click(within(dialog).getByRole('button', { name: 'Create order' }))
    await waitFor(() => expect(createCustomer).toHaveBeenCalledTimes(1))
    createCustomer.mockRestore()
  })

  it('keeps the customer it made when the order fails, so a retry makes no second', async () => {
    const createOrder = vi.spyOn(api, 'createOrder').mockRejectedValueOnce(new Error('The server is away.'))
    const { user } = renderPage(
      <>
        <OrdersPage />
        <Location />
      </>,
      { route: '/orders' },
    )
    await screen.findByRole('table', { name: 'Orders' })
    await user.click(screen.getByRole('button', { name: 'New order' }))
    const dialog = screen.getByRole('dialog', { name: 'New order' })
    const picker = within(dialog).getByRole('combobox', { name: 'Customer for the new order' })
    await choose(user, picker, 'New customer…')
    await user.type(within(dialog).getByLabelText('Customer name'), 'Grace Hopper')
    const listed = vi.spyOn(api, 'customers')
    await user.click(within(dialog).getByRole('button', { name: 'Create order' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('The server is away.')
    // The list's customers are not re-read under the open dialog (#4728); the picker
    // offers the new one.
    expect(listed).not.toHaveBeenCalled()
    expect(picker).toHaveTextContent('Grace Hopper')
    expect(within(dialog).queryByLabelText('Customer name')).toBeNull()
    await user.click(within(dialog).getByRole('button', { name: 'Create order' }))
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/orders\/o-/))
    // Closed, the list re-reads them, so its names and filter take the new one in.
    expect(listed).toHaveBeenCalled()
    listed.mockRestore()
    expect(await api.customers({ q: 'grace' })).toHaveLength(1)
    expect(createOrder).toHaveBeenCalledTimes(2)
    createOrder.mockRestore()
  })
})

describe('OrdersPage views and memory (#6334)', () => {
  beforeEach(() => {
    resetMockState()
    pinToday()
  })
  afterEach(() => vi.useRealTimers())

  const page = () =>
    renderPage(
      <>
        <OrdersPage />
        <Location />
      </>,
      { route: '/orders' },
    )

  it('lists a view by its rule, and goes back to All', async () => {
    const { user } = page()
    await screen.findByTestId(`order-row-${ORDER_CLOSED}`)
    expect(screen.getByTestId('order-view-all')).toHaveAttribute('aria-pressed', 'true')

    await user.click(screen.getByTestId('order-view-needs_action'))
    expect(screen.getByTestId('location')).toHaveTextContent('/orders?status=draft%2Caccepted%2Cready')
    expect(screen.getByTestId('order-view-needs_action')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('order-view-rule')).toHaveTextContent('the next step is yours')
    await waitFor(() => expect(screen.queryByTestId(`order-row-${ORDER_CLOSED}`)).toBeNull())
    expect(screen.getByTestId(`order-row-${ORDER_DRAFT}`)).toBeInTheDocument()
    expect(screen.getByTestId(`order-row-${ORDER_ACCEPTED}`)).toBeInTheDocument()

    await user.click(screen.getByTestId('order-view-closed'))
    await waitFor(() => expect(screen.queryByTestId(`order-row-${ORDER_DRAFT}`)).toBeNull())
    expect(screen.getByTestId(`order-row-${ORDER_CLOSED}`)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Show all' }))
    expect(screen.getByTestId('location')).toHaveTextContent(/\/orders$/)
    expect(await screen.findByTestId(`order-row-${ORDER_DRAFT}`)).toBeInTheDocument()
  })

  it('lists the orders awaiting payment', async () => {
    await api.requestPayment(ORDER_ACCEPTED, {})
    const { user } = page()
    await screen.findByTestId(`order-row-${ORDER_DRAFT}`)
    await user.click(screen.getByTestId('order-view-owing'))
    expect(screen.getByTestId('location')).toHaveTextContent('/orders?owing=1')
    await waitFor(() => expect(screen.queryByTestId(`order-row-${ORDER_DRAFT}`)).toBeNull())
    expect(screen.getByTestId(`order-row-${ORDER_ACCEPTED}`)).toBeInTheDocument()
  })

  it('hides orders closed more than N days ago, shows them on asking, and remembers N', async () => {
    vi.setSystemTime(new Date('2026-12-01T12:00:00Z'))
    const { user } = page()
    await screen.findByTestId(`order-row-${ORDER_DRAFT}`)
    // ORDER_CLOSED closed on 2026-10-18, past the default 30 days.
    expect(screen.queryByTestId(`order-row-${ORDER_CLOSED}`)).toBeNull()
    expect(screen.getByTestId('orders-hidden-note')).toHaveTextContent('Closed and cancelled orders older than30 daysare hidden.')

    await user.click(screen.getByRole('button', { name: 'Show them' }))
    expect(screen.getByTestId('location')).toHaveTextContent('/orders?old=1')
    expect(await screen.findByTestId(`order-row-${ORDER_CLOSED}`)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Hide the old ones' }))
    await waitFor(() => expect(screen.queryByTestId(`order-row-${ORDER_CLOSED}`)).toBeNull())

    await choose(user, screen.getByRole('combobox', { name: 'Hide closed orders after' }), '90 days')
    expect(await screen.findByTestId(`order-row-${ORDER_CLOSED}`)).toBeInTheDocument()
    expect(JSON.parse(window.localStorage.getItem(ORDERS_MEMORY_KEY) ?? '{}')).toMatchObject({ hideDays: 90 })
  })

  it("lists every order of a profit report row, however long ago it closed", async () => {
    vi.setSystemTime(new Date('2026-12-15T12:00:00Z'))
    // `rowLink`'s query: the orders accepted in October, in USD. ORDER_CLOSED closed on
    // 2026-10-18, past the default 30 days.
    renderPage(<OrdersPage />, { route: '/orders?accepted_from=2026-10-01T00%3A00%3A00Z&accepted_to=2026-11-01T00%3A00%3A00Z&currency=USD' })
    expect(await screen.findByTestId(`order-row-${ORDER_CLOSED}`)).toBeInTheDocument()
    expect(screen.getByTestId(`order-row-${ORDER_ACCEPTED}`)).toBeInTheDocument()
    expect(screen.queryByTestId('orders-hidden-note')).toBeNull()
  })

  it('keeps the remembered view while a profit report row is open', async () => {
    window.localStorage.setItem(ORDERS_MEMORY_KEY, JSON.stringify({ hideDays: 30, remember: true, query: 'status=ready' }))
    renderPage(<OrdersPage />, { route: '/orders?currency=USD' })
    await screen.findByRole('table', { name: 'Orders' })
    expect(JSON.parse(window.localStorage.getItem(ORDERS_MEMORY_KEY) ?? '{}')).toMatchObject({ query: 'status=ready' })
  })

  it("turned on from a profit report row's link, remembers no report filter, then the view once the report is left", async () => {
    window.localStorage.setItem(ORDERS_MEMORY_KEY, JSON.stringify({ hideDays: 30, remember: false, query: '' }))
    const { user } = renderPage(
      <>
        <OrdersPage />
        <Location />
      </>,
      { route: '/orders?currency=USD&status=ready' },
    )
    await screen.findByText('No orders match.')
    await user.click(screen.getByRole('switch', { name: 'Remember my view' }))
    expect(JSON.parse(window.localStorage.getItem(ORDERS_MEMORY_KEY) ?? '{}')).toMatchObject({ remember: true, query: '' })
    await user.click(screen.getByRole('button', { name: 'Show every order' }))
    expect(screen.getByTestId('location')).toHaveTextContent('/orders?status=ready')
    await waitFor(() => expect(JSON.parse(window.localStorage.getItem(ORDERS_MEMORY_KEY) ?? '{}')).toMatchObject({ query: 'status=ready' }))
  })

  it('opens the remembered view, and forgets it once remembering is off', async () => {
    window.localStorage.setItem(ORDERS_MEMORY_KEY, JSON.stringify({ hideDays: 30, remember: true, query: 'status=ready' }))
    const first = page()
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/orders?status=ready'))
    expect(screen.getByTestId('order-view-ready')).toHaveAttribute('aria-pressed', 'true')
    await first.user.click(screen.getByRole('switch', { name: 'Remember my view' }))
    expect(JSON.parse(window.localStorage.getItem(ORDERS_MEMORY_KEY) ?? '{}')).toMatchObject({ remember: false, query: '' })
    first.unmount()

    page()
    await screen.findByRole('table', { name: 'Orders' })
    expect(screen.getByTestId('location')).toHaveTextContent(/\/orders$/)
  })

  it('remembers the last view, never a search or a profit report row', async () => {
    const { user } = page()
    await screen.findByRole('table', { name: 'Orders' })
    await user.click(screen.getByTestId('order-view-in_progress'))
    await search(user, ' ada')
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('q=ada'))
    expect(JSON.parse(window.localStorage.getItem(ORDERS_MEMORY_KEY) ?? '{}')).toMatchObject({ query: 'status=accepted%2Cin_production' })
  })
})

describe('OrdersPage margin (#5327)', () => {
  beforeEach(() => {
    resetMockState()
    pinToday()
  })
  afterEach(() => vi.useRealTimers())

  it('shows each margin, tints a loss, and filters to loss or thin', async () => {
    const { user } = renderPage(
      <>
        <OrdersPage />
        <Location />
      </>,
      { route: '/orders' },
    )
    await screen.findByRole('table', { name: 'Orders' })
    const draft = screen.getByTestId(`order-row-${ORDER_DRAFT}`)
    expect(within(draft).getByText('—')).toBeInTheDocument()
    expect((await api.orderCosts(ORDER_ACCEPTED)).margin_state).toBe('ok')

    await api.addCostEntry(ORDER_ACCEPTED, { kind: 'other', amount_minor: 1_000_000 })
    await search(user, 'margin:')
    await user.click(await screen.findByRole('option', { name: /Loss or thin/ }))
    expect(screen.getByTestId('location')).toHaveTextContent('/orders?margin=loss_thin')
    await waitFor(() => expect(screen.queryByTestId(`order-row-${ORDER_DRAFT}`)).toBeNull())
    const row = screen.getByTestId(`order-row-${ORDER_ACCEPTED}`)
    expect(row.className).toContain('text-destructive')
    const costs = await api.orderCosts(ORDER_ACCEPTED)
    const margin = within(row).getByTestId('order-margin')
    expect(margin).toHaveTextContent(`${costs.margin_percent}%`)
    expect(margin.getAttribute('title')).toMatch(/^Margin /)
  })

  it('cycles the Margin header through ascending, descending and none, with aria-sort (#5515)', async () => {
    await api.addCostEntry(ORDER_ACCEPTED, { kind: 'other', amount_minor: 1_000_000 })
    const loaded = (await api.orders(DEFAULT_ORDERS_QUERY, { limit: 50 })).items
    const { user } = renderPage(<OrdersPage />, { route: '/orders' })
    const table = await screen.findByRole('table', { name: 'Orders' })
    const header = within(table).getByRole('columnheader', { name: 'Margin' })
    const order = () => within(table).getAllByRole('row').slice(1).map((r) => r.getAttribute('data-testid'))
    const ids = (rows: OrderRow[]) => rows.map((r) => `order-row-${r.id}`)
    const unsorted = order()
    expect(unsorted).toEqual(ids(loaded))
    expect(header).toHaveAttribute('aria-sort', 'none')

    await user.click(within(header).getByRole('button', { name: 'Margin' }))
    expect(header).toHaveAttribute('aria-sort', 'ascending')
    expect(order()).toEqual(ids(sortByMargin(loaded, 'ascending')))
    expect(order()[0]).toBe(`order-row-${ORDER_ACCEPTED}`)
    // The two drafts have no margin yet, so they come last (#6133 adds the second).
    expect(order().slice(-2)).toEqual([`order-row-${ORDER_DRAFT}`, `order-row-${ORDER_MODELS}`])

    await user.click(within(header).getByRole('button', { name: 'Margin' }))
    expect(header).toHaveAttribute('aria-sort', 'descending')
    expect(order()).toEqual(ids(sortByMargin(loaded, 'descending')))
    expect(order().slice(-2)).toEqual([`order-row-${ORDER_DRAFT}`, `order-row-${ORDER_MODELS}`])

    await user.click(within(header).getByRole('button', { name: 'Margin' }))
    expect(header).toHaveAttribute('aria-sort', 'none')
    expect(order()).toEqual(unsorted)
  })

  it('keeps Load more on an empty page that still has a cursor (#5515)', async () => {
    const [row] = (await api.orders(DEFAULT_ORDERS_QUERY, { limit: 1 })).items
    if (!row) throw new Error('the mocks hold no order')
    const list = vi.spyOn(api, 'orders')
    // Two empty pages that each end on a cursor, then a page with the match.
    const pages: Record<string, { items: OrderRow[]; next_cursor: string | null }> = {
      first: { items: [], next_cursor: 'c1' },
      c1: { items: [], next_cursor: 'c2' },
      c2: { items: [row], next_cursor: null },
    }
    list.mockImplementation(async (_query, options) => pages[options?.cursor ?? 'first'] ?? { items: [], next_cursor: null })
    const { user } = renderPage(<OrdersPage />, { route: '/orders?margin=loss_thin' })
    expect(await screen.findByText('No matches yet. Load more to search older orders.')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Load more' }))
    await waitFor(() => expect(list.mock.calls.some(([, options]) => options?.cursor === 'c1')).toBe(true))
    expect(await screen.findByRole('button', { name: 'Load more' })).toBeEnabled()
    expect(screen.getByText('No matches yet. Load more to search older orders.')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Load more' }))
    expect(await screen.findByTestId(`order-row-${row.id}`)).toBeInTheDocument()
    expect(list.mock.calls.some(([, options]) => options?.cursor === 'c2')).toBe(true)
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
    list.mockRestore()
  })

  it('sorts by margin, worst first, with no margin last', () => {
    const row = (id: string, margin_minor: number | null, margin_percent: number | null) => ({ id, margin_minor, margin_percent }) as OrderRow
    const rows = [row('none', null, null), row('ok', 500, 50), row('zero', -10, null), row('thin', 50, 5)]
    expect(sortByMargin(rows, 'ascending').map((r) => r.id)).toEqual(['zero', 'thin', 'ok', 'none'])
    expect(sortByMargin(rows, 'descending').map((r) => r.id)).toEqual(['ok', 'thin', 'zero', 'none'])
    expect(sortByMargin(rows, 'none')).toBe(rows)
  })
})
