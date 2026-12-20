import { screen, waitFor, within } from '@testing-library/react'
import { useLocation } from 'react-router'
import { beforeEach, describe, expect, it } from 'vitest'
import { resetMockState } from '../mocks/handlers'
import { renderPage } from '../test/utils'
import { CustomersPage } from './CustomersPage'

function Location() {
  const location = useLocation()
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>
}

describe('CustomersPage (#4249)', () => {
  beforeEach(() => resetMockState())

  it('lists customers by name and searches by any contact point', async () => {
    const { user } = renderPage(
      <>
        <CustomersPage />
        <Location />
      </>,
      { route: '/customers' },
    )
    const table = await screen.findByRole('table', { name: 'Customers' })
    expect(within(table).getAllByRole('link').map((l) => l.textContent)).toEqual(['Ada Lovelace', 'Bob Builder'])
    await user.type(screen.getByRole('combobox', { name: 'Search customers' }), '@bob')
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('q=%40bob'))
    await waitFor(() => expect(within(screen.getByRole('table', { name: 'Customers' })).getAllByRole('link')).toHaveLength(1))
  })

  it('is a tab of the Orders views, beside Orders, Profit and Parts (#8521)', async () => {
    renderPage(<CustomersPage />, { route: '/customers' })
    const tabs = await screen.findByRole('navigation', { name: 'Orders views' })
    expect(within(tabs).getAllByRole('link').map((l) => l.textContent)).toEqual(['Orders', 'Profit', 'Customers', 'Parts'])
    expect(within(tabs).getByRole('link', { name: 'Customers' })).toHaveAttribute('aria-current', 'page')
  })

  it('lists archived customers too with show:archived, the old ?archived=1 link', async () => {
    const { user } = renderPage(
      <>
        <CustomersPage />
        <Location />
      </>,
      { route: '/customers?archived=1&q=bob' },
    )
    const box = await screen.findByRole('combobox', { name: 'Search customers' })
    expect(box).toHaveValue('show:archived bob')
    await user.clear(box)
    await user.type(box, 'show:')
    expect(await screen.findByRole('option', { name: /Archived customers too/ })).toBeInTheDocument()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/customers?archived=1'))
    await user.click(screen.getByRole('button', { name: 'Clear filters' }))
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/customers$/))
    expect(box).toHaveValue('')
  })

  it('creates a customer from the drawer and moves to it', async () => {
    const { user } = renderPage(
      <>
        <CustomersPage />
        <Location />
      </>,
      { route: '/customers' },
    )
    await screen.findByRole('table', { name: 'Customers' })
    await user.click(screen.getByRole('button', { name: 'New customer' }))
    const drawer = screen.getByRole('dialog', { name: 'New customer' })
    await user.type(within(drawer).getByLabelText('Name'), 'Grace Hopper')
    await user.click(within(drawer).getByRole('button', { name: 'Add contact' }))
    await user.type(within(drawer).getByLabelText('Contact 1 value'), 'grace@example.test')
    await user.click(within(drawer).getByRole('button', { name: 'Create customer' }))
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/customers\/c-/))
  })
})
