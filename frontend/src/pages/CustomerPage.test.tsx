import { screen, waitFor, within } from '@testing-library/react'
import { Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it } from 'vitest'
import { api } from '../api/client'
import { resetMockState } from '../mocks/handlers'
import { mergeCustomer } from '../api/customerMerge'
import { setCustomerMergeServed } from '../mocks/features/orders/customers'
import { CUSTOMER_ADA, state } from '../mocks/features/orders/state'
import { renderPage } from '../test/utils'
import { CustomerPage } from './CustomerPage'

describe('CustomerPage (#4249)', () => {
  beforeEach(() => resetMockState())

  it('shows the record with its orders, and saves an edit keeping the rows by id', async () => {
    const { user } = renderPage(
      <Routes>
        <Route path="/customers/:id" element={<CustomerPage />} />
      </Routes>,
      { route: `/customers/${CUSTOMER_ADA}` },
    )
    expect(await screen.findByRole('heading', { name: 'Ada Lovelace' })).toBeInTheDocument()
    const orders = await screen.findByRole('table', { name: 'Customer orders' })
    expect(within(orders).getAllByRole('link').map((l) => l.textContent)).toEqual(['ORD-2026-3', 'ORD-2026-2'])
    const before = await api.customer(CUSTOMER_ADA)
    const name = screen.getByLabelText('Name')
    await user.clear(name)
    await user.type(name, 'Ada King')
    await user.click(screen.getByRole('button', { name: 'Save customer' }))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Ada King' })).toBeInTheDocument())
    const after = await api.customer(CUSTOMER_ADA)
    expect(after.addresses[0]?.id).toBe(before.addresses[0]?.id)
    expect(after.contacts.map((c) => c.id)).toEqual(before.contacts.map((c) => c.id))
  })

  const renderAt = (id: string) =>
    renderPage(
      <Routes>
        <Route path="/customers/:id" element={<CustomerPage />} />
      </Routes>,
      { route: `/customers/${id}` },
    )

  // #8701: a storefront order without an account made a second customer with Ada's email.
  const storefrontAda = async () => {
    const made = await api.createCustomer({ display_name: 'Ada L.', contacts: [{ kind: 'email', value: ' ADA@example.test ', primary: true }] })
    const order = state.orders.find((o) => o.number === 'ORD-2026-3')!
    order.customer_id = made.id
    return made.id
  }

  it('offers the customer with the same email for a merge, and merges it after a confirm', async () => {
    const made = await storefrontAda()
    const { user } = renderAt(CUSTOMER_ADA)
    const section = await screen.findByRole('region', { name: 'Possible duplicates' })
    expect(within(section).getByRole('link', { name: 'Ada L.' })).toHaveAttribute('href', `/customers/${made}`)
    expect(within(section).getByText('ada@example.test, 1 order')).toBeInTheDocument()
    await user.click(within(section).getByRole('button', { name: 'Merge into this customer' }))
    expect(within(section).getByText('Move 1 order here and archive Ada L.?')).toBeInTheDocument()
    await user.click(within(section).getByRole('button', { name: 'Merge' }))
    expect(await within(section).findByRole('status')).toHaveTextContent('Merged Ada L.: 1 order moved here.')
    const orders = await screen.findByRole('table', { name: 'Customer orders' })
    await waitFor(() => expect(within(orders).getAllByRole('link').map((l) => l.textContent)).toContain('ORD-2026-3'))
    const merged = await api.customer(made)
    expect(merged.archived_at).not.toBeNull()
    expect(merged.merged_into).toBe(CUSTOMER_ADA)
  })

  it('cancels a merge it asked about', async () => {
    const made = await storefrontAda()
    const { user } = renderAt(CUSTOMER_ADA)
    const section = await screen.findByRole('region', { name: 'Possible duplicates' })
    await user.click(within(section).getByRole('button', { name: 'Merge into this customer' }))
    await user.click(within(section).getByRole('button', { name: 'Cancel' }))
    expect(within(section).getByRole('button', { name: 'Merge into this customer' })).toBeInTheDocument()
    expect((await api.customer(made)).archived_at).toBeNull()
  })

  it('shows no duplicates when the server has no merge', async () => {
    setCustomerMergeServed(false)
    await storefrontAda()
    renderAt(CUSTOMER_ADA)
    await screen.findByRole('heading', { name: 'Ada Lovelace' })
    await screen.findByRole('table', { name: 'Customer orders' })
    expect(screen.queryByRole('region', { name: 'Possible duplicates' })).toBeNull()
  })

  it('names the customer a merged one went into', async () => {
    const made = await storefrontAda()
    await mergeCustomer(CUSTOMER_ADA, made)
    renderAt(made)
    expect(await screen.findByRole('link', { name: 'Ada Lovelace' })).toHaveAttribute('href', `/customers/${CUSTOMER_ADA}`)
    expect(screen.getByText(/Merged into/)).toBeInTheDocument()
  })

  it('archives the customer', async () => {
    const { user } = renderPage(
      <Routes>
        <Route path="/customers/:id" element={<CustomerPage />} />
      </Routes>,
      { route: `/customers/${CUSTOMER_ADA}` },
    )
    await screen.findByRole('heading', { name: 'Ada Lovelace' })
    await user.click(screen.getByRole('button', { name: 'Archive' }))
    await waitFor(() => expect(screen.getByText(/^Archived /)).toBeInTheDocument())
  })
})
